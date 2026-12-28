import { describe, expect, it } from "vitest";
import { createMemoryFileStore, createMemoryProjectStore } from "../store/memory.js";
import { processJob } from "./worker.js";

// Scripted model: each file has an answer. A repair call (one with importProblems) gets its own answer.
async function run(repairAnswer: string) {
  const store = createMemoryProjectStore();
  const files = createMemoryFileStore();
  const plan = {
    files: [
      { path: "app/crud.py", purpose: "data access" },
      { path: "app/schemas.py", purpose: "schemas" },
    ],
    assumptions: [],
    todos: [],
  };
  await store.putProject({
    id: "p1", teamId: "t1", name: "demo", discovery: { history: [], specDraft: {} as never, isComplete: true },
    spec: { name: "demo" } as never, adrs: [], plan, framework: "fastapi", updatedAt: "now",
  } as never);
  await store.putJob({ id: "j1", teamId: "t1", projectId: "p1", kind: "generate.files", status: "queued", updatedAt: "now" } as never);

  const repairCalls: unknown[] = [];
  const callStructured = async (args: { context: Record<string, unknown> & { file: { path: string } } }) => {
    if (args.context["importProblems"]) {
      repairCalls.push(args.context["importProblems"]);
      return { content: repairAnswer };
    }
    if (args.context.file.path === "app/crud.py") return { content: "Base = object()\n" };
    return { content: "from.database import Base\n" };
  };
  await processJob({ jobId: "j1", teamId: "t1", projectId: "p1" } as never, { store, files, llm: { callStructured } as never, now: () => "now" });
  const job = await store.getJob("t1", "j1");
  return { job, files, repairCalls };
}

describe("generate.files import repair", () => {
  it("repairs a file that imports a missing module, then saves the job", async () => {
    const { job, files, repairCalls } = await run("from app.crud import Base\n");
    expect(job?.status).toBe("succeeded");
    expect(repairCalls).toHaveLength(1);
    expect(repairCalls[0]).toEqual([expect.objectContaining({ target: "app.database", statement: "from.database import Base" })]);
    const result = (await files.get(job!.resultKey!)) as { files: Array<{ path: string; content: string }> };
    expect(result.files.find((f) => f.path === "app/schemas.py")?.content).toBe("from app.crud import Base\n");
  });

  it("fails the job, and saves nothing, when the file is still broken after the repair", async () => {
    const { job } = await run("from.database import Base\n");
    expect(job?.status).toBe("failed");
    expect(job?.error).toBe("unresolved_imports");
  });
});
