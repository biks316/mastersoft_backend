import { describe, expect, it } from "vitest";
import type { DesignContent, ProjectSpec } from "@architect/shared";
import { DEFAULT_RULES_PATH, loadArchitectureRules } from "./rules/load.js";
import { applyOps, finalizeChecklist, validateDesign } from "./validate.js";

const rules = loadArchitectureRules(DEFAULT_RULES_PATH);

const spec: ProjectSpec = {
  name: "Orders API",
  summary: "Take and track orders.",
  users: [],
  goals: [],
  functionalRequirements: [],
  nonFunctionalRequirements: [{ id: "NFR-1", text: "Fast reads", slo: "p95 < 300ms" }],
  constraints: [],
  openQuestions: [],
};

const base: DesignContent = {
  components: [
    { id: "web", name: "Web", type: "frontend", public: true, costMonthlyUsd: 0 },
    { id: "api", name: "API", type: "api", public: true, costMonthlyUsd: 20 },
    { id: "db", name: "DB", type: "database", costMonthlyUsd: 25 },
  ],
  connections: [{ id: "c1", from: "web", to: "api" }, { id: "c2", from: "api", to: "db" }],
  decisions: [{ id: "d-1", title: "Managed DB", rationale: "Less ops.", nfrIds: ["NFR-1"] }],
};

describe("applyOps", () => {
  it("adds, updates and removes components and connections without touching the base", () => {
    const { content, errors } = applyOps(base, [
      { op: "add_component", component: { id: "cache", name: "Cache", type: "cache", costMonthlyUsd: 15 } },
      { op: "update_component", component: { id: "api", notes: "Behind WAF" } },
      { op: "add_connection", connection: { id: "c3", from: "api", to: "cache" } },
    ]);
    expect(errors).toEqual([]);
    expect(content.components.map((c) => c.id)).toEqual(["web", "api", "db", "cache"]);
    expect(content.components.find((c) => c.id === "api")?.notes).toBe("Behind WAF");
    expect(base.components).toHaveLength(3); // base is not mutated
  });

  it("removing a component also removes its connections", () => {
    const { content, errors } = applyOps(base, [{ op: "remove_component", id: "db" }]);
    expect(errors).toEqual([]);
    expect(content.connections.map((c) => c.id)).toEqual(["c1"]);
  });

  it("reports ops that cannot apply, and skips them", () => {
    const { content, errors } = applyOps(base, [
      { op: "add_component", component: { id: "api", name: "Dup", type: "api" } },
      { op: "update_component", component: { id: "ghost", name: "X" } },
      { op: "remove_connection", id: "nope" },
    ]);
    expect(errors).toHaveLength(3);
    expect(errors[0]).toMatch(/op 1.*already exists/);
    expect(content).toEqual(base);
  });
});

describe("validateDesign", () => {
  it("passes a clean design that covers its SLO", () => {
    const result = validateDesign(rules, base, spec);
    expect(result.violations).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it("blocks a patch that leaves a component orphaned", () => {
    const { content, errors } = applyOps(base, [{ op: "remove_connection", id: "c2" }]);
    const result = validateDesign(rules, content, spec, errors);
    expect(result.valid).toBe(false);
    expect(result.violations.join(" ")).toMatch(/"db" has no connections/);
  });

  it("blocks a patch that goes over the monthly budget", () => {
    const { content, errors } = applyOps(base, [
      { op: "add_component", component: { id: "gpu", name: "GPU", type: "compute", costMonthlyUsd: 9999 } },
      { op: "add_connection", connection: { id: "c9", from: "api", to: "gpu" } },
    ]);
    const result = validateDesign(rules, content, spec, errors);
    expect(result.valid).toBe(false);
    expect(result.violations.join(" ")).toMatch(/over the \$300\/mo budget/);
  });

  it("blocks a hard-rule violation introduced by a patch", () => {
    const { content, errors } = applyOps(base, [
      { op: "update_component", component: { id: "db", public: true } },
    ]);
    const result = validateDesign(rules, content, spec, errors);
    expect(result.valid).toBe(false);
    expect(result.violations.join(" ")).toMatch(/must not be reachable from the internet/);
  });

  it("blocks a connection that points at a missing component", () => {
    const { content, errors } = applyOps(base, [
      { op: "add_connection", connection: { id: "c9", from: "api", to: "missing" } },
    ]);
    const result = validateDesign(rules, content, spec, errors);
    expect(result.violations.join(" ")).toMatch(/does not exist/);
  });

  it("warns, not blocks, when an SLO has no decision", () => {
    const withoutDecision = { ...base, decisions: [] };
    const result = validateDesign(rules, withoutDecision, spec);
    expect(result.valid).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/NFR-1/);
  });
});

describe("finalizeChecklist", () => {
  it("passes only when every item passes", () => {
    const validation = validateDesign(rules, base, spec);
    expect(finalizeChecklist(validation, base, false).passed).toBe(true);
    expect(finalizeChecklist(validation, base, true).passed).toBe(false);
  });

  it("fails on an SLO warning and names the failed item", () => {
    const withoutDecision = { ...base, decisions: [] };
    const checklist = finalizeChecklist(validateDesign(rules, withoutDecision, spec), withoutDecision, false);
    expect(checklist.passed).toBe(false);
    expect(checklist.items.filter((i) => !i.passed).map((i) => i.id)).toEqual(expect.arrayContaining(["has-decisions", "slo-covered"]));
  });
});
