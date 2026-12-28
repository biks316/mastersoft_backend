import { describe, expect, it } from "vitest";
import { DesignOpSchema, DesignPatchOutputSchema, DesignContentSchema } from "./design";

const api = { id: "api", name: "Orders API", type: "api", public: true };

describe("design patch contract", () => {
  it("accepts a patch with every op kind", () => {
    const patch = {
      reply: "Added a cache.",
      ops: [
        { op: "add_component", component: api },
        { op: "update_component", component: { id: "api", notes: "Behind WAF" } },
        { op: "remove_component", id: "old" },
        { op: "add_connection", connection: { id: "c1", from: "api", to: "db" } },
        { op: "update_connection", connection: { id: "c1", protocol: "sdk" } },
        { op: "remove_connection", id: "c0" },
        { op: "add_decision", decision: { id: "d1", title: "Managed DB", rationale: "Less ops.", nfrIds: ["NFR-1"] } },
        { op: "remove_decision", id: "d0" },
      ],
      explanation: "Adds a cache.",
      tradeoffs: ["Extra cost"],
      costDelta: "+$15/mo (est.)",
      questions: [],
    };
    expect(DesignPatchOutputSchema.safeParse(patch).success).toBe(true);
  });

  it("rejects an unknown op and a component without an id", () => {
    expect(DesignOpSchema.safeParse({ op: "delete_everything", id: "x" }).success).toBe(false);
    expect(DesignOpSchema.safeParse({ op: "add_component", component: { name: "No id", type: "api" } }).success).toBe(false);
  });

  it("caps a patch at 20 ops and 3 questions", () => {
    const base = { reply: "r", explanation: "e", tradeoffs: [], costDelta: "$0", };
    const ops = Array.from({ length: 21 }, (_, i) => ({ op: "remove_component", id: `c${i}` }));
    expect(DesignPatchOutputSchema.safeParse({ ...base, ops, questions: [] }).success).toBe(false);
    expect(DesignPatchOutputSchema.safeParse({ ...base, ops: [], questions: ["a", "b", "c", "d"] }).success).toBe(false);
  });

  it("validates a whole design version's content", () => {
    expect(
      DesignContentSchema.safeParse({ components: [api], connections: [], decisions: [] }).success,
    ).toBe(true);
    expect(DesignContentSchema.safeParse({ components: [{ ...api, costMonthlyUsd: -1 }], connections: [], decisions: [] }).success).toBe(false);
  });
});
