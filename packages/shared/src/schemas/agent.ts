import { z } from "zod";

// Contract v1 for the LLM endpoints. Every endpoint's input and output is a Zod schema here,
// so the API validates model output and the frontend compiles against the same shapes.
// Breaking change: bump the version in packages/shared/package.json and tell the frontend.

const text = (max: number) => z.string().min(1).max(max);
const id = z.string().min(1).max(64);

/** Logs, traces, metrics and diffs can be large. Keep a hard cap on what a call accepts. */
export const MAX_LARGE_TEXT = 100_000;

export const ProjectSpecSchema = z.object({
  name: text(120),
  summary: text(2000),
  users: z.array(text(200)).max(20),
  goals: z.array(text(500)).max(30),
  functionalRequirements: z.array(z.object({ id, text: text(1000) })).max(100),
  nonFunctionalRequirements: z
    .array(z.object({ id, text: text(1000), slo: text(300).optional() }))
    .max(100),
  constraints: z.array(text(500)).max(30),
  openQuestions: z.array(text(500)).max(30),
});
export type ProjectSpec = z.infer<typeof ProjectSpecSchema>;

/** A spec while discovery is still in progress. Every field may be missing. */
export const ProjectSpecDraftSchema = ProjectSpecSchema.partial();
export type ProjectSpecDraft = z.infer<typeof ProjectSpecDraftSchema>;

// 1. discover/message
export const DiscoverMessageInputSchema = z.object({ message: text(4000) });
export const DiscoverQuestionSchema = z.object({
  id,
  text: text(500),
  defaultAnswer: text(500),
  options: z.array(text(200)).max(10).optional(),
});
export const DiscoverMessageOutputSchema = z.object({
  reply: text(4000),
  questions: z.array(DiscoverQuestionSchema).max(10),
  specDraft: ProjectSpecDraftSchema,
  isComplete: z.boolean(),
});
export type DiscoverMessageOutput = z.infer<typeof DiscoverMessageOutputSchema>;

// 2. discover/finalize
export const DiscoverFinalizeOutputSchema = ProjectSpecSchema;

// 3. design/options
export const DesignOptionSchema = z.object({
  id,
  name: text(120),
  summary: text(1000),
  services: z.array(text(100)).max(30),
  mermaid: text(10_000),
  costRange: z.object({ dev: text(100), test: text(100), prod: text(100) }),
  pros: z.array(text(300)).max(10),
  cons: z.array(text(300)).max(10),
  sloFit: z.array(text(300)).max(10),
});
export const DesignOptionsOutputSchema = z.object({
  options: z.array(DesignOptionSchema).min(2).max(5),
  recommendedId: id,
  reason: text(1000),
});
export type DesignOptionsOutput = z.infer<typeof DesignOptionsOutputSchema>;

// 4. design/adr
export const DesignAdrInputSchema = z.object({ optionId: id });
export const DesignAdrOutputSchema = z.object({
  title: text(200),
  context: text(3000),
  decision: text(3000),
  optionsConsidered: z.array(text(200)).min(1).max(5),
  consequences: z.array(text(500)).min(1).max(20),
});
export type DesignAdrOutput = z.infer<typeof DesignAdrOutputSchema>;

// 5. generate/plan
export const GeneratePlanOutputSchema = z.object({
  files: z.array(z.object({ path: text(300), purpose: text(500) })).max(200),
  assumptions: z.array(text(500)).max(30),
  todos: z.array(text(500)).max(30),
});
export type GeneratePlanOutput = z.infer<typeof GeneratePlanOutputSchema>;

// 6. generate/files: the start call returns a job, the job result holds the files.
export const GenerateFilesStartOutputSchema = z.object({ jobId: id });
export const GenerateFilesResultSchema = z.object({
  files: z.array(z.object({ path: text(300), content: z.string().min(1).max(200_000) })).max(200),
});
export type GenerateFilesResult = z.infer<typeof GenerateFilesResultSchema>;

// 7. deploy/explain-diff
export const ExplainDiffInputSchema = z.object({ cdkDiff: text(MAX_LARGE_TEXT) });
export const ExplainDiffOutputSchema = z.object({
  summary: text(2000),
  changes: z
    .array(z.object({ resource: text(200), action: text(50), description: text(500) }))
    .max(200),
  risks: z.array(text(500)).max(30),
  costDelta: text(300),
  requiresApproval: z.boolean(),
});
export type ExplainDiffOutput = z.infer<typeof ExplainDiffOutputSchema>;

// 8. observe/analyze-incident
export const AnalyzeIncidentInputSchema = z.object({
  logs: z.string().max(MAX_LARGE_TEXT),
  traces: z.string().max(MAX_LARGE_TEXT),
  metrics: z.string().max(MAX_LARGE_TEXT),
});
export const AnalyzeIncidentOutputSchema = z.object({
  summary: text(2000),
  affectedSlo: text(300),
  affectedRequirement: text(300),
  rootCause: text(2000),
  evidence: z.array(text(500)).max(20),
  fix: text(2000),
  relatedAdrId: id.nullable(),
  confidence: z.number().min(0).max(1),
});
export type AnalyzeIncidentOutput = z.infer<typeof AnalyzeIncidentOutputSchema>;

// 9. observe/suggestions
export const SuggestionSchema = z.object({
  title: text(200),
  reason: text(1000),
  impact: z.enum(["low", "medium", "high"]),
  effort: z.enum(["low", "medium", "high"]),
  dataEvidence: text(1000),
});
export const ObserveSuggestionsOutputSchema = z.object({
  suggestions: z.array(SuggestionSchema).max(20),
});
export type ObserveSuggestionsOutput = z.infer<typeof ObserveSuggestionsOutputSchema>;
