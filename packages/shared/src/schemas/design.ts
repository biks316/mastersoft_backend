import { z } from "zod";

// Contract for the collaborative architecture design. One living design that the developer and the
// AI change together, in small patches. Every version is stored and none is overwritten.
// Additive to contract v1: the existing options and ADR endpoints are unchanged.

const text = (max: number) => z.string().min(1).max(max);
const id = z.string().min(1).max(64);

export const DesignComponentSchema = z.object({
  id,
  name: text(120),
  /** Free-form kind, e.g. "api", "database", "queue", "worker", "frontend". Rules match on it. */
  type: text(50),
  technology: text(100).optional(),
  /** Reachable from the internet. */
  public: z.boolean().optional(),
  /** Rough monthly cost in USD. An estimate, not a bill. */
  costMonthlyUsd: z.number().min(0).max(100_000).optional(),
  notes: text(500).optional(),
});
export type DesignComponent = z.infer<typeof DesignComponentSchema>;

export const DesignConnectionSchema = z.object({
  id,
  from: id,
  to: id,
  protocol: text(50).optional(),
});
export type DesignConnection = z.infer<typeof DesignConnectionSchema>;

export const DesignDecisionSchema = z.object({
  id,
  title: text(200),
  rationale: text(1000),
  /** Spec NFR ids this decision addresses. */
  nfrIds: z.array(id).max(30),
});
export type DesignDecision = z.infer<typeof DesignDecisionSchema>;

export const DesignContentSchema = z.object({
  components: z.array(DesignComponentSchema).max(100),
  connections: z.array(DesignConnectionSchema).max(300),
  decisions: z.array(DesignDecisionSchema).max(100),
});
export type DesignContent = z.infer<typeof DesignContentSchema>;

/** One change to the design. The model answers with a list of these; the server validates each one. */
export const DesignOpSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add_component"), component: DesignComponentSchema }),
  z.object({ op: z.literal("update_component"), component: DesignComponentSchema.partial().extend({ id }) }),
  z.object({ op: z.literal("remove_component"), id }),
  z.object({ op: z.literal("add_connection"), connection: DesignConnectionSchema }),
  z.object({ op: z.literal("update_connection"), connection: DesignConnectionSchema.partial().extend({ id }) }),
  z.object({ op: z.literal("remove_connection"), id }),
  z.object({ op: z.literal("add_decision"), decision: DesignDecisionSchema }),
  z.object({ op: z.literal("remove_decision"), id }),
]);
export type DesignOp = z.infer<typeof DesignOpSchema>;

/** What the model returns for one message. Forced through a tool call, then validated with this schema. */
export const DesignPatchOutputSchema = z.object({
  reply: text(1000),
  ops: z.array(DesignOpSchema).max(20),
  explanation: text(1000),
  tradeoffs: z.array(text(300)).max(10),
  costDelta: text(300),
  questions: z.array(text(300)).max(3),
});
export type DesignPatchOutput = z.infer<typeof DesignPatchOutputSchema>;

export const DesignStatusSchema = z.enum(["draft", "final"]);
export type DesignStatus = z.infer<typeof DesignStatusSchema>;

export const DesignVersionSourceSchema = z.enum(["rules", "patch", "undo", "finalize"]);

export const DesignVersionSchema = z.object({
  version: z.number().int().min(1),
  status: DesignStatusSchema,
  source: DesignVersionSourceSchema,
  /** The version this one was built from. Null for the first draft. */
  basedOn: z.number().int().min(1).nullable(),
  createdAt: text(40),
  content: DesignContentSchema,
});
export type DesignVersion = z.infer<typeof DesignVersionSchema>;

export const DesignValidationSchema = z.object({
  valid: z.boolean(),
  /** Blocking problems. A proposal with any violation cannot be applied. */
  violations: z.array(text(300)).max(50),
  /** Non-blocking notes, e.g. an SLO that no decision mentions yet. */
  warnings: z.array(text(300)).max(50),
});
export type DesignValidation = z.infer<typeof DesignValidationSchema>;

/** A patch the model proposed. It is never applied until the developer applies it. */
export const DesignProposalSchema = z.object({
  id,
  baseVersion: z.number().int().min(1),
  ops: z.array(DesignOpSchema).max(20),
  explanation: text(1000),
  tradeoffs: z.array(text(300)).max(10),
  costDelta: text(300),
  questions: z.array(text(300)).max(3),
  validation: DesignValidationSchema,
  createdAt: text(40),
});
export type DesignProposal = z.infer<typeof DesignProposalSchema>;

/** The design's current state. Points at the latest version and at any proposal awaiting a decision. */
export const DesignRecordSchema = z.object({
  projectId: id,
  status: DesignStatusSchema,
  currentVersion: z.number().int().min(1),
  /** Confidence of the rules-built draft, from 0 to 1. Null when the design was not built from rules. */
  draftConfidence: z.number().min(0).max(1).nullable(),
  /** Clarifying questions from the rules draft, when confidence was low. */
  draftQuestions: z.array(text(300)).max(3),
  pendingProposal: DesignProposalSchema.nullable(),
  /** Bumped on every write. Writes check it, so two edits cannot both apply to the same state. */
  rev: z.number().int().min(0),
  createdAt: text(40),
  updatedAt: text(40),
});
export type DesignRecord = z.infer<typeof DesignRecordSchema>;

export const DesignChecklistItemSchema = z.object({
  id,
  label: text(200),
  passed: z.boolean(),
});
export const DesignChecklistSchema = z.object({
  passed: z.boolean(),
  items: z.array(DesignChecklistItemSchema).max(20),
});
export type DesignChecklist = z.infer<typeof DesignChecklistSchema>;
