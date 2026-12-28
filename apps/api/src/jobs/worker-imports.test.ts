import { describe, expect, it } from "vitest";
import { createMemoryFileStore, createMemoryProjectStore } from "../store/memory.js";
import { LlmCallError } from "../agent/llm-service.js";
import { processJob } from "./worker.js";

type Behaviour = { createdModule?: string | "fail"; repairedImporter?: string };

// Scripted model. A call for a file that is not in the plan creates a module; a call with importProblems repairs an importer.
async function run(behaviour: Behaviour) {
  const store = createMemoryProjectStore();
  const files = createMemoryFileStore();
  const plan = {
    files: [
      { path: "app/crud.py", purpose: "data access" },
      { path: "app/schemas.py", purpose: "schemas" },
      { path: "test_app.py", purpose: "tests" },
    ],
    assumptions: [],
    todos: [],
  };
  await store.putProject({
    id: "p1", teamId: "t1", name: "demo", discovery: { history: [], specDraft: {} as never, isComplete: true },
    spec: { name: "demo" } as never, adrs: [], plan, framework: "fastapi", updatedAt: "now",
  } as never);
  await store.putJob({ id: "j1", teamId: "t1", projectId: "p1", kind: "generate.files", status: "queued", updatedAt: "now" } as never);

  const repairCalls: string[] = [];
  const createCalls: string[] = [];
  const callStructured = async (args: { context: Record<string, unknown> & { file: { path: string } } }) => {
    const path = args.context.file.path;
    if (args.context["importProblems"]) {
      repairCalls.push(path);
      if (!behaviour.repairedImporter) return { content: "from.database import Base\n" };
      return { content: behaviour.repairedImporter };
    }
    if (path === "app/database.py" && !String((args.context.file as unknown as { purpose: string }).purpose).includes("crud")) {
      createCalls.push(path);
      if (behaviour.createdModule === "fail") throw new LlmCallError("model_error", "emit_file");
      return { content: behaviour.createdModule ?? "Base = object()\ndef get_db():\n    return None\n" };
    }
    if (path === "app/crud.py") return { content: "Base = object()\n" };
    if (path === "test_app.py") return { content: "def test_crud():\n    assert True\n" };
    return { content: "from.database import Base\n" };
  };
  await processJob({ jobId: "j1", teamId: "t1", projectId: "p1" } as never, { store, files, llm: { callStructured } as never, now: () => "now" });
  const job = await store.getJob("t1", "j1");
  const result = job?.resultKey ? ((await files.get(job.resultKey)) as { files: Array<{ path: string; content: string }> }) : null;
  return { job, result, repairCalls, createCalls };
}

describe("generate.files import repair", () => {
  it("generates the missing module, so the importing file resolves without a rewrite", async () => {
    const { job, result, repairCalls, createCalls } = await run({});
    expect(job?.status).toBe("succeeded");
    expect(createCalls).toEqual(["app/database.py"]);
    expect(repairCalls).toEqual([]);
    expect(result?.files.find((f) => f.path === "app/database.py")?.content).toContain("def get_db");
  });

  it("rewrites the importing file when the module cannot be generated", async () => {
    const { job, result, repairCalls } = await run({ createdModule: "fail", repairedImporter: "from app.crud import Base\n" });
    expect(job?.status).toBe("succeeded");
    expect(repairCalls).toEqual(["app/schemas.py"]);
    expect(result?.files.find((f) => f.path === "app/schemas.py")?.content).toBe("from app.crud import Base\n");
  });

  it("fails the job, and saves nothing, when neither the module nor the rewrite can be made", async () => {
    const { job, result } = await run({ createdModule: "fail" });
    expect(job?.status).toBe("failed");
    expect(job?.error).toBe("unresolved_imports");
    expect(result).toBeNull();
  });
});

describe("generate.files test check", () => {
  it("fails the job with no_tests when no test function is generated", async () => {
    const store = createMemoryProjectStore();
    const files = createMemoryFileStore();
    await store.putProject({
      id: "p2", teamId: "t1", name: "demo", discovery: { history: [], specDraft: {} as never, isComplete: true },
      spec: { name: "demo" } as never, adrs: [], plan: { files: [{ path: "app.py", purpose: "app" }], assumptions: [], todos: [] }, framework: "flask", updatedAt: "now",
    } as never);
    await store.putJob({ id: "j2", teamId: "t1", projectId: "p2", kind: "generate.files", status: "queued", updatedAt: "now" } as never);
    const llm = { callStructured: async () => ({ content: "app = 1\n" }) };
    await processJob({ jobId: "j2", teamId: "t1", projectId: "p2" } as never, { store, files, llm: llm as never, now: () => "now" });
    const job = await store.getJob("t1", "j2");
    expect(job?.status).toBe("failed");
    expect(job?.error).toBe("no_tests");
  });
});
