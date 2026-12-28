import { describe, expect, it } from "vitest";
import type { DesignContent, ProjectSpec } from "@architect/shared";
import { DEFAULT_RULES_PATH, loadArchitectureRules, parseArchitectureRules } from "./load.js";
import { buildDraft, graphViolations, detectSignals, specText } from "./engine.js";
import { readFileSync } from "node:fs";

const rules = loadArchitectureRules(DEFAULT_RULES_PATH);

function spec(overrides: Partial<ProjectSpec> = {}): ProjectSpec {
  return {
    name: "Orders API",
    summary: "Take and track orders.",
    users: ["shop staff"],
    goals: ["accept orders"],
    functionalRequirements: [{ id: "FR-1", text: "Create an order" }],
    nonFunctionalRequirements: [{ id: "NFR-1", text: "Fast reads", slo: "p95 < 300ms" }],
    constraints: [],
    openQuestions: [],
    ...overrides,
  };
}

describe("starter rules file", () => {
  it("loads and passes every cross-reference check", () => {
    expect(rules.version).toBe(1);
    expect(rules.templates.map((t) => t.id)).toContain(rules.defaultTemplate);
  });

  it("refuses a rules file with a typo in a template id", () => {
    const raw = JSON.parse(readFileSync(DEFAULT_RULES_PATH, "utf8")) as Record<string, unknown>;
    raw["defaultTemplate"] = "serverles-api";
    expect(() => parseArchitectureRules(raw)).toThrow(/defaultTemplate/);
  });

  it("refuses a soft rule that names an unknown signal", () => {
    const raw = JSON.parse(readFileSync(DEFAULT_RULES_PATH, "utf8")) as { softRules: Array<Record<string, unknown>> };
    raw.softRules[0]!["signal"] = "no-such-signal";
    expect(() => parseArchitectureRules(raw)).toThrow(/unknown signal/);
  });

  it("refuses a connection that points at a missing component", () => {
    const raw = JSON.parse(readFileSync(DEFAULT_RULES_PATH, "utf8")) as { templates: Array<{ connections: Array<Record<string, unknown>> }> };
    raw.templates[0]!.connections[0]!["to"] = "ghost";
    expect(() => parseArchitectureRules(raw)).toThrow(/unknown component/);
  });
});

describe("signals", () => {
  it("raises a signal when a keyword appears in the spec, case-insensitively", () => {
    const s = spec({ summary: "Nightly BATCH imports of invoices." });
    expect([...detectSignals(rules, specText(s))]).toEqual(expect.arrayContaining(["background-jobs", "relational-data"]));
  });
});

describe("buildDraft", () => {
  it("uses the serverless template for a plain spec with a confident ranking", () => {
    const draft = buildDraft(rules, spec());
    expect(draft.templateId).toBe("serverless-api");
    expect(draft.questions).toEqual([]);
    expect(draft.confidence).toBeGreaterThanOrEqual(rules.lowConfidenceThreshold);
  });

  it("prefers containers when the spec needs strict transactions", () => {
    const draft = buildDraft(rules, spec({ summary: "Invoices with strict transactions across ledger entries." }));
    expect(draft.templateId).toBe("containerized-api");
    expect(draft.rulesFired).toContain("prefer-relational-containers");
  });

  it("excludes serverless when there are background jobs, so the event-driven template wins", () => {
    const draft = buildDraft(rules, spec({ summary: "A nightly batch sends reminders from a queue." }));
    expect(draft.templateId).toBe("event-driven");
    expect(draft.rulesFired).toContain("no-serverless-for-long-jobs");
  });

  it("falls back to the default template and asks 1 to 3 questions when confidence is low", () => {
    // Scores for the containerized and event-driven templates tie, so there is no clear winner.
    const draft = buildDraft(rules, spec({ summary: "Strict transactions across a nightly batch of invoices." }));
    expect(draft.templateId).toBe(rules.defaultTemplate);
    expect(draft.questions.length).toBeGreaterThanOrEqual(1);
    expect(draft.questions.length).toBeLessThanOrEqual(3);
    expect(draft.rulesFired).toContain("low-confidence:default-template");
  });

  it("returns a draft that passes every hard rule and carries the spec's NFR ids", () => {
    const draft = buildDraft(rules, spec());
    expect(graphViolations(rules, draft.content)).toEqual([]);
    expect(draft.content.decisions[0]?.nfrIds).toEqual(["NFR-1"]);
  });

  it("is deterministic for the same spec", () => {
    const s = spec({ summary: "Live updates for a busy shop." });
    expect(buildDraft(rules, s)).toEqual(buildDraft(rules, s));
  });
});

describe("graphViolations", () => {
  const base: DesignContent = {
    components: [
      { id: "web", name: "Web", type: "frontend", public: true },
      { id: "api", name: "API", type: "api", public: true },
      { id: "db", name: "DB", type: "database" },
    ],
    connections: [{ id: "c1", from: "web", to: "api" }, { id: "c2", from: "api", to: "db" }],
    decisions: [],
  };

  it("flags a public database", () => {
    const content = structuredClone(base);
    content.components[2] = { id: "db", name: "DB", type: "database", public: true };
    expect(graphViolations(rules, content).map((v) => v.ruleId)).toContain("no-public-database");
  });

  it("flags a frontend that connects straight to a database", () => {
    const content = structuredClone(base);
    content.connections.push({ id: "c3", from: "web", to: "db" });
    expect(graphViolations(rules, content).map((v) => v.ruleId)).toContain("no-frontend-to-database");
  });

  it("flags a worker with no queue beside it", () => {
    const content = structuredClone(base);
    content.components.push({ id: "w", name: "Worker", type: "worker" });
    content.connections.push({ id: "c4", from: "w", to: "db" });
    expect(graphViolations(rules, content).map((v) => v.ruleId)).toContain("worker-needs-queue");
  });

  it("passes the base design", () => {
    expect(graphViolations(rules, base)).toEqual([]);
  });
});
