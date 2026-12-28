import { DesignComponentSchema, DesignConnectionSchema } from "@architect/shared";
import { z } from "zod";

// Shape of rules/architecture-rules.json. The file is the team's editable policy, so it is validated
// at startup and the server refuses to run on a broken file. Cross-references (template ids, signal
// ids, connection endpoints) are checked here too, so a typo fails at startup, not in a design.

const shortId = z.string().min(1).max(64);

/** Matches a component by kind and/or public reachability. A field left out matches anything. */
export const MatchSchema = z
  .object({
    type: z.string().min(1).max(50).optional(),
    public: z.boolean().optional(),
  })
  .refine((m) => m.type !== undefined || m.public !== undefined, "a match needs type or public");
export type Match = z.infer<typeof MatchSchema>;

const HardRuleBase = { id: shortId, description: z.string().min(1).max(300) };

export const HardRuleSchema = z.discriminatedUnion("kind", [
  z.object({ ...HardRuleBase, kind: z.literal("exclude_component"), match: MatchSchema }),
  z.object({ ...HardRuleBase, kind: z.literal("exclude_connection"), from: MatchSchema, to: MatchSchema }),
  z.object({
    ...HardRuleBase,
    kind: z.literal("require_neighbor"),
    when: MatchSchema,
    /** A component matching `has` (or, when an array, any of the matches) must be connected to it. */
    has: z.union([MatchSchema, z.array(MatchSchema).min(1).max(10)]),
  }),
  z.object({
    ...HardRuleBase,
    kind: z.literal("exclude_template"),
    templateId: shortId,
    when: z.object({ signal: shortId }),
  }),
]);
export type HardRule = z.infer<typeof HardRuleSchema>;

export const SignalSchema = z.object({
  id: shortId,
  /** Lower-case phrases. A spec that contains any of them raises the signal. */
  keywords: z.array(z.string().min(1).max(60)).min(1).max(30),
  question: z.string().min(1).max(300),
});
export type Signal = z.infer<typeof SignalSchema>;

export const TemplateSchema = z.object({
  id: shortId,
  name: z.string().min(1).max(120),
  decisionTitle: z.string().min(1).max(200),
  components: z.array(DesignComponentSchema).min(1).max(100),
  connections: z.array(DesignConnectionSchema).max(300),
});
export type Template = z.infer<typeof TemplateSchema>;

/** Ranks a template. Weight is added to its base score when the signal is raised (or always, when none). */
export const SoftRuleSchema = z.object({
  id: shortId,
  description: z.string().min(1).max(300),
  templateId: shortId,
  signal: shortId.optional(),
  weight: z.number().min(-1).max(1),
});
export type SoftRule = z.infer<typeof SoftRuleSchema>;

const RulesBaseSchema = z.object({
  version: z.literal(1),
  defaultTemplate: shortId,
  lowConfidenceThreshold: z.number().min(0).max(1),
  maxClarifyingQuestions: z.number().int().min(1).max(3),
  budget: z.object({ maxMonthlyUsd: z.number().min(0).max(1_000_000) }),
  signals: z.array(SignalSchema).max(50),
  templates: z.array(TemplateSchema).min(1).max(50),
  hardRules: z.array(HardRuleSchema).max(100),
  softRules: z.array(SoftRuleSchema).max(100),
});

function unique(values: string[]): boolean {
  return new Set(values).size === values.length;
}

export const ArchitectureRulesSchema = RulesBaseSchema.superRefine((rules, ctx) => {
  const templateIds = rules.templates.map((t) => t.id);
  const signalIds = new Set(rules.signals.map((s) => s.id));
  const hardIds = rules.hardRules.map((r) => r.id);
  const softIds = rules.softRules.map((r) => r.id);

  const fail = (message: string) => ctx.addIssue({ code: "custom", message, path: [] });

  if (!unique(templateIds)) fail("template ids must be unique");
  if (!unique(rules.signals.map((s) => s.id))) fail("signal ids must be unique");
  if (!unique([...hardIds, ...softIds])) fail("rule ids must be unique across hardRules and softRules");
  if (!templateIds.includes(rules.defaultTemplate)) fail(`defaultTemplate "${rules.defaultTemplate}" is not a template`);

  for (const template of rules.templates) {
    const componentIds = new Set(template.components.map((c) => c.id));
    if (componentIds.size !== template.components.length) fail(`template "${template.id}" has duplicate component ids`);
    for (const connection of template.connections) {
      if (!componentIds.has(connection.from) || !componentIds.has(connection.to)) {
        fail(`template "${template.id}" connection "${connection.id}" points at an unknown component`);
      }
    }
  }
  for (const rule of rules.hardRules) {
    if (rule.kind === "exclude_template") {
      if (!templateIds.includes(rule.templateId)) fail(`rule "${rule.id}" names unknown template "${rule.templateId}"`);
      if (!signalIds.has(rule.when.signal)) fail(`rule "${rule.id}" names unknown signal "${rule.when.signal}"`);
    }
  }
  for (const rule of rules.softRules) {
    if (!templateIds.includes(rule.templateId)) fail(`soft rule "${rule.id}" names unknown template "${rule.templateId}"`);
    if (rule.signal !== undefined && !signalIds.has(rule.signal)) fail(`soft rule "${rule.id}" names unknown signal "${rule.signal}"`);
  }
});
export type ArchitectureRules = z.infer<typeof ArchitectureRulesSchema>;
