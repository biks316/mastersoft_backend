import { describe, expect, it } from "vitest";
import {
  AnalyzeIncidentOutputSchema,
  DesignAdrOutputSchema,
  DesignOptionsOutputSchema,
  DiscoverFinalizeOutputSchema,
  DiscoverMessageOutputSchema,
  ExplainDiffOutputSchema,
  GeneratePlanOutputSchema,
  GenerateFilesResultSchema,
  ObserveSuggestionsOutputSchema,
} from "./agent";

// One schema-validity eval per endpoint: a realistic model answer must pass, and a broken one must fail.
const spec = {
  name: "Orders API",
  summary: "Take and track orders.",
  users: ["shop staff"],
  goals: ["accept orders"],
  functionalRequirements: [{ id: "FR-1", text: "Create an order" }],
  nonFunctionalRequirements: [{ id: "NFR-1", text: "Fast reads", slo: "p95 < 300ms" }],
  constraints: [],
  openQuestions: [],
};
const option = {
  id: "serverless",
  name: "Serverless",
  summary: "Lambda and DynamoDB",
  services: ["Lambda", "DynamoDB"],
  mermaid: "flowchart LR\n  A-->B",
  costRange: { dev: "$5-15/mo (est.)", test: "$5-15/mo (est.)", prod: "$40-120/mo (est.)" },
  pros: ["scales to zero"],
  cons: ["cold starts"],
  sloFit: ["p95 met"],
};

const cases: Array<{ endpoint: string; schema: { safeParse: (v: unknown) => { success: boolean } }; valid: unknown; invalid: unknown }> = [
  {
    endpoint: "discover/message",
    schema: DiscoverMessageOutputSchema,
    valid: {
      reply: "Got it.",
      questions: [{ id: "q1", text: "Who uses it?", defaultAnswer: "Internal staff" }],
      specDraft: { name: "Orders API" },
      isComplete: false,
    },
    invalid: { reply: "", questions: [], specDraft: {}, isComplete: "yes" },
  },
  { endpoint: "discover/finalize", schema: DiscoverFinalizeOutputSchema, valid: spec, invalid: { ...spec, name: "" } },
  {
    endpoint: "design/options",
    schema: DesignOptionsOutputSchema,
    valid: { options: [option, { ...option, id: "containers", name: "Containers" }], recommendedId: "serverless", reason: "Fits the load." },
    invalid: { options: [option], recommendedId: "serverless", reason: "Only one option." },
  },
  {
    endpoint: "design/adr",
    schema: DesignAdrOutputSchema,
    valid: {
      title: "Use serverless",
      context: "Spiky load.",
      decision: "Use Lambda.",
      optionsConsidered: ["Serverless", "Containers"],
      consequences: ["Cold starts to watch"],
    },
    invalid: { title: "x" },
  },
  {
    endpoint: "generate/plan",
    schema: GeneratePlanOutputSchema,
    valid: { files: [{ path: "src/app.ts", purpose: "Entry point" }], assumptions: [], todos: ["Add tests"] },
    invalid: { files: [{ path: "src/app.ts" }], assumptions: [], todos: [] },
  },
  {
    endpoint: "generate/files",
    schema: GenerateFilesResultSchema,
    valid: { files: [{ path: "src/app.ts", content: "export {};" }] },
    invalid: { files: [{ path: "src/app.ts", content: 42 }] },
  },
  {
    endpoint: "deploy/explain-diff",
    schema: ExplainDiffOutputSchema,
    valid: {
      summary: "Adds one queue.",
      changes: [{ resource: "Queue", action: "create", description: "New SQS queue" }],
      risks: [],
      costDelta: "+$1/mo (est.)",
      requiresApproval: false,
    },
    invalid: { summary: "x", changes: [], risks: [], costDelta: "", requiresApproval: "no" },
  },
  {
    endpoint: "observe/analyze-incident",
    schema: AnalyzeIncidentOutputSchema,
    valid: {
      summary: "Timeouts on orders.",
      affectedSlo: "p95 < 300ms",
      affectedRequirement: "NFR-1",
      rootCause: "Connection pool exhausted.",
      evidence: ["pool wait 2s"],
      fix: "Raise pool size.",
      relatedAdrId: null,
      confidence: 0.7,
    },
    invalid: { summary: "x", confidence: 2 },
  },
  {
    endpoint: "observe/suggestions",
    schema: ObserveSuggestionsOutputSchema,
    valid: {
      suggestions: [
        { title: "Cache reads", reason: "Hot key", impact: "high", effort: "low", dataEvidence: "80% of reads hit one key" },
      ],
    },
    invalid: { suggestions: [{ title: "x", impact: "huge" }] },
  },
];

describe("agent endpoint schemas (schema-validity eval)", () => {
  for (const c of cases) {
    it(`${c.endpoint}: accepts a valid answer and rejects a broken one`, () => {
      expect(c.schema.safeParse(c.valid).success).toBe(true);
      expect(c.schema.safeParse(c.invalid).success).toBe(false);
    });
  }
});
