import { describe, expect, it } from "vitest";
import { createMemoryFileStore, createMemoryProjectStore } from "../store/memory.js";
import { DEFAULT_RULES_PATH, loadArchitectureRules } from "../design/rules/load.js";
import { backfillDesigns } from "./backfill-design.js";

const spec = {
  name: "Orders API",
  summary: "Take and track orders.",
  users: [],
  goals: [],
  functionalRequirements: [],
  nonFunctionalRequirements: [],
  constraints: [],
  openQuestions: [],
};

function setup() {
  const store = createMemoryProjectStore();
  const files = createMemoryFileStore();
  const deps = { store, files, rules: loadArchitectureRules(DEFAULT_RULES_PATH), now: () => "2026-01-01T00:00:00.000Z" };
  return { store, deps };
}

async function addProject(store: ReturnType<typeof createMemoryProjectStore>, id: string, withSpec: boolean, teamId = "team-a") {
  await store.putProject({
    id,
    teamId,
    name: id,
    discovery: { history: [], specDraft: {}, isComplete: withSpec },
    ...(withSpec ? { spec } : {}),
    adrs: [],
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
}

describe("backfillDesigns", () => {
  it("dry run reports what it would do and writes nothing", async () => {
    const { store, deps } = setup();
    await addProject(store, "p1", true);
    await addProject(store, "p2", false);
    const lines = await backfillDesigns(deps, ["team-a"], false);
    expect(lines.map((l) => l.action).sort()).toEqual(["skipped_no_spec", "would_create"]);
    expect(await store.getDesign("team-a", "p1")).toBeNull();
  });

  it("apply creates a draft for each project with a spec, and is safe to run twice", async () => {
    const { store, deps } = setup();
    await addProject(store, "p1", true);
    await addProject(store, "p2", false);

    const first = await backfillDesigns(deps, ["team-a"], true);
    expect(first.find((l) => l.projectId === "p1")?.action).toBe("created");
    expect(await store.getDesign("team-a", "p1")).toMatchObject({ currentVersion: 1, status: "draft" });
    expect(await store.getDesign("team-a", "p2")).toBeNull();

    const second = await backfillDesigns(deps, ["team-a"], true);
    expect(second.find((l) => l.projectId === "p1")?.action).toBe("skipped_has_design");
    expect((await store.listDesignVersions("team-a", "p1")).length).toBe(1);
  });

  it("only touches the teams it was given", async () => {
    const { store, deps } = setup();
    await addProject(store, "p1", true, "team-a");
    await addProject(store, "p9", true, "team-b");
    const lines = await backfillDesigns(deps, ["team-a"], true);
    expect(lines.map((l) => l.projectId)).toEqual(["p1"]);
    expect(await store.getDesign("team-b", "p9")).toBeNull();
  });
});
