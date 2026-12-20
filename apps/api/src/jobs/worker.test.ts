import { describe, expect, it, vi } from "vitest";
import { createMemoryFileStore, createMemoryProjectStore } from "../store/memory.js";
import { MAX_FILES_PER_JOB, processJob } from "./worker.js";

const spec = { name: "demo" } as never;

async function setup(fileCount: number) {
  const store = createMemoryProjectStore();
  const files = createMemoryFileStore();
  const plan = {
    files: Array.from({ length: fileCount }, (_, i) => ({ path: `src/f${i}.ts`, purpose: `file ${i}` })),
    assumptions: [],
    todos: [],
  };
  await store.putProject({
    id: "p1", teamId: "t1", name: "demo", discovery: { history: [], specDraft: {} as never, isComplete: true },
    spec, adrs: [], plan, updatedAt: "now",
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
    expect(result.files.map((f) => f.content)).toEqual([
      "// src/f0.ts",
      "// src/f1.ts",
      "// src/f2.ts",
    ]);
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
