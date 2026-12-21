import { describe, expect, it, vi } from "vitest";
import { strToU8, zipSync } from "fflate";
import { createMemoryFileStore, createMemoryProjectStore } from "../store/memory.js";
import { MAX_FILES_PER_JOB, processJob } from "./worker.js";
import { LlmCallError } from "../agent/llm-service.js";

const spec = { name: "demo" } as never;

async function setup(fileCount: number, framework = "flask") {
  const store = createMemoryProjectStore();
  const files = createMemoryFileStore();
  const plan = {
    files: Array.from({ length: fileCount }, (_, i) => ({ path: `src/f${i}.ts`, purpose: `file ${i}` })),
    assumptions: [],
    todos: [],
  };
  await store.putProject({
    id: "p1", teamId: "t1", name: "demo", discovery: { history: [], specDraft: {} as never, isComplete: true },
    spec, adrs: [], plan, framework, updatedAt: "now",
  } as never);
  await store.putJob({ id: "j1", teamId: "t1", projectId: "p1", kind: "generate.files", status: "queued", updatedAt: "now" } as never);
  return { store, files, plan };
}

describe("generate.files job", () => {
  it("makes one model call per file and stores every file with content", async () => {
    const { store, files } = await setup(3);
    const callStructured = vi.fn(async (args: { context: { file: { path: string } } }) => ({
      content: `// ${args.context.file.path}`,
    }));
    await processJob(
      { jobId: "j1", teamId: "t1", projectId: "p1" } as never,
      { store, files, llm: { callStructured } as never, now: () => "now" },
    );
    expect(callStructured).toHaveBeenCalledTimes(3);
    const job = await store.getJob("t1", "j1");
    expect(job?.status).toBe("succeeded");
    const result = (await files.get(job!.resultKey!)) as { files: Array<{ path: string; content: string }> };
    const generated = result.files.filter((f) => f.path !== "requirements.txt");
    expect(generated.map((f) => f.content)).toEqual([
      "// src/f0.ts",
      "// src/f1.ts",
      "// src/f2.ts",
    ]);
    expect(result.files.find((f) => f.path === "requirements.txt")?.content).toContain("flask==3.0.3");
  });

  it("passes the files written so far to each later call and reports progress", async () => {
    const { store, files } = await setup(3);
    const calls: Array<{ written: Array<{ path: string }>; file: { path: string } }> = [];
    const callStructured = vi.fn(async (args: { context: { written: Array<{ path: string }>; file: { path: string } } }) => {
      calls.push({ written: args.context.written, file: args.context.file });
      return { content: `// ${args.context.file.path}` };
    });
    await processJob(
      { jobId: "j1", teamId: "t1", projectId: "p1" } as never,
      { store, files, llm: { callStructured } as never, now: () => "now" },
    );
    expect(calls.map((c) => c.written.length)).toEqual([0, 1, 2]);
    expect(calls[2]?.written.map((w) => w.path)).toEqual(["src/f0.ts", "src/f1.ts"]);
    expect(await store.getJob("t1", "j1")).toMatchObject({ progress: { done: 3, total: 3 } });
  });

  it("fails clearly when the plan has too many files, without calling the model", async () => {
    const { store, files } = await setup(MAX_FILES_PER_JOB + 1);
    const callStructured = vi.fn();
    await processJob(
      { jobId: "j1", teamId: "t1", projectId: "p1" } as never,
      { store, files, llm: { callStructured } as never, now: () => "now" },
    );
    expect(callStructured).not.toHaveBeenCalled();
    expect(await store.getJob("t1", "j1")).toMatchObject({ status: "failed", error: "plan_too_large" });
  });
});

describe("frameworks and refine", () => {
  it("pins Python requirements from the framework, whatever versions the model chose", async () => {
    const { store, files } = await setup(1);
    const callStructured = vi.fn(async (args: { toolName: string }) => ({ content: "print(1)" }));
    await processJob({ jobId: "j1", teamId: "t1", projectId: "p1" } as never, { store, files, llm: { callStructured } as never, now: () => "now" });
    const job = await store.getJob("t1", "j1");
    const result = (await files.get(job!.resultKey!)) as { files: Array<{ path: string; content: string }> };
    const req = result.files.find((f) => f.path === "requirements.txt")?.content ?? "";
    expect(req).toContain("flask==3.0.3");
    expect(req).toContain("werkzeug==3.0.4");
  });

  it("skips a file the model cannot produce and keeps the starter and the other files", async () => {
    const { store, files } = await setup(2, "spring-boot-maven");
    const zip = zipSync({ "app/pom.xml": strToU8("<project>starter</project>") });
    const callStructured = vi.fn(async (args: { context: { file: { path: string } } }) => {
      if (args.context.file.path === "src/f0.ts") throw new LlmCallError("model_error", "bad tool use");
      return { content: "// ok" };
    });
    await processJob({ jobId: "j1", teamId: "t1", projectId: "p1" } as never, {
      store,
      files,
      llm: { callStructured } as never,
      fetchBytes: async () => zip,
      now: () => "now",
    });
    const job = await store.getJob("t1", "j1");
    expect(job?.status).toBe("succeeded");
    const result = (await files.get(job!.resultKey!)) as { files: Array<{ path: string; content: string }> };
    const byPath = new Map(result.files.map((f) => [f.path, f.content]));
    expect(byPath.get("pom.xml")).toBe("<project>starter</project>");
    expect(byPath.get("src/f1.ts")).toBe("// ok");
    expect(byPath.has("src/f0.ts")).toBe(false);
  });

  it("starts a Spring Boot project from the starter and keeps generated files on top", async () => {
    const { store, files } = await setup(1, "spring-boot-maven");
    const zip = zipSync({
      "app/pom.xml": strToU8("<project>starter</project>"),
      "app/src/main/java/com/example/app/AppApplication.java": strToU8("class AppApplication {}"),
    });
    const fetchBytes = vi.fn(async () => zip);
    const callStructured = vi.fn(async () => ({ content: "// generated" }));
    await processJob({ jobId: "j1", teamId: "t1", projectId: "p1" } as never, {
      store,
      files,
      llm: { callStructured } as never,
      fetchBytes,
      now: () => "now",
    });
    expect(fetchBytes).toHaveBeenCalledWith(expect.stringContaining("start.spring.io"));
    const job = await store.getJob("t1", "j1");
    const result = (await files.get(job!.resultKey!)) as { files: Array<{ path: string; content: string }> };
    const byPath = new Map(result.files.map((f) => [f.path, f.content]));
    expect(byPath.get("pom.xml")).toBe("<project>starter</project>");
    expect(byPath.get("src/main/java/com/example/app/AppApplication.java")).toBe("class AppApplication {}");
    expect(byPath.has("requirements.txt")).toBe(false);
  });

  it("refines saved code: edits the files the model names and keeps the rest", async () => {
    const { store, files } = await setup(2);
    // The source job already finished, with two files.
    await store.putJob({ id: "src-job", teamId: "t1", projectId: "p1", kind: "generate.files", status: "succeeded", resultKey: "src-result", updatedAt: "now" } as never);
    await files.put("src-result", { files: [{ path: "src/a.ts", content: "old a" }, { path: "src/b.ts", content: "old b" }] });
    await store.putJob({ id: "r1", teamId: "t1", projectId: "p1", kind: "generate.refine", status: "queued", inputKey: "in.json", updatedAt: "now" } as never);
    await files.put("in.json", { instruction: "rename a to c", sourceJobId: "src-job" });

    const callStructured = vi.fn(async (args: { toolName: string; context: { file?: { path: string }; current?: string } }) => {
      if (args.toolName === "emit_changes") return { changes: [{ path: "src/a.ts", purpose: "rename" }] };
      return { content: `new ${args.context.current}` };
    });
    await processJob({ jobId: "r1", teamId: "t1", projectId: "p1" } as never, { store, files, llm: { callStructured } as never, now: () => "now" });

    expect(await store.getJob("t1", "r1")).toMatchObject({ status: "succeeded" });
    const result = (await files.get((await store.getJob("t1", "r1"))!.resultKey!)) as { files: Array<{ path: string; content: string }> };
    const byPath = new Map(result.files.map((f) => [f.path, f.content]));
    expect(byPath.get("src/a.ts")).toBe("new old a");
    expect(byPath.get("src/b.ts")).toBe("old b");
    expect((await store.getProject("t1", "p1"))?.filesJobId).toBe("r1");
  });
});
