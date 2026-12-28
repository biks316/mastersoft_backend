import type { DesignComponent, DesignContent, ProjectSpec } from "@architect/shared";
import type { ArchitectureRules, Match, Template } from "./schema.js";

// Rules engine. Pure functions, no I/O. It does two jobs:
//  1. buildDraft: pick a starter template for a spec (hard rules exclude, soft rules score).
//  2. graphViolations: check a design graph against the hard rules.
// Hard rules never score. A design either passes them or it does not.

export interface Violation {
  ruleId: string;
  message: string;
}

export interface DraftResult {
  templateId: string;
  content: DesignContent;
  /** How sure the ranking is, from 0 to 1. Below the file's threshold the default template is used. */
  confidence: number;
  /** Only set when confidence was low. 1 to maxClarifyingQuestions questions. */
  questions: string[];
  /** Rule ids and "signal:<id>" entries that influenced the draft. Stored for the training log. */
  rulesFired: string[];
}

export function matchesComponent(component: DesignComponent, match: Match): boolean {
  if (match.type !== undefined && component.type !== match.type) return false;
  if (match.public !== undefined && (component.public ?? false) !== match.public) return false;
  return true;
}

/** Lower-cased text of a spec, for keyword matching. */
export function specText(spec: ProjectSpec): string {
  return [
    spec.name,
    spec.summary,
    ...spec.users,
    ...spec.goals,
    ...spec.functionalRequirements.map((r) => r.text),
    ...spec.nonFunctionalRequirements.map((r) => `${r.text} ${r.slo ?? ""}`),
    ...spec.constraints,
  ]
    .join("\n")
    .toLowerCase();
}

export function detectSignals(rules: ArchitectureRules, text: string): Set<string> {
  return new Set(
    rules.signals.filter((s) => s.keywords.some((k) => text.includes(k.toLowerCase()))).map((s) => s.id),
  );
}

export function totalCost(content: Pick<DesignContent, "components">): number {
  return content.components.reduce((sum, c) => sum + (c.costMonthlyUsd ?? 0), 0);
}

function templateCost(template: Template): number {
  return template.components.reduce((sum, c) => sum + (c.costMonthlyUsd ?? 0), 0);
}

/** Hard rules that check the graph. exclude_template is checked when a draft is chosen, not here. */
export function graphViolations(rules: ArchitectureRules, content: DesignContent): Violation[] {
  const byId = new Map(content.components.map((c) => [c.id, c]));
  const neighbors = (componentId: string): DesignComponent[] =>
    content.connections.flatMap((conn) => {
      const otherId = conn.from === componentId ? conn.to : conn.to === componentId ? conn.from : null;
      const other = otherId === null ? undefined : byId.get(otherId);
      return other ? [other] : [];
    });

  const found: Violation[] = [];
  for (const rule of rules.hardRules) {
    switch (rule.kind) {
      case "exclude_component":
        for (const c of content.components) {
          if (matchesComponent(c, rule.match)) found.push({ ruleId: rule.id, message: `${rule.description} (${c.id})` });
        }
        break;
      case "exclude_connection":
        for (const conn of content.connections) {
          const from = byId.get(conn.from);
          const to = byId.get(conn.to);
          if (from && to && matchesComponent(from, rule.from) && matchesComponent(to, rule.to)) {
            found.push({ ruleId: rule.id, message: `${rule.description} (${conn.id})` });
          }
        }
        break;
      case "require_neighbor": {
        const wanted = Array.isArray(rule.has) ? rule.has : [rule.has];
        for (const c of content.components) {
          if (!matchesComponent(c, rule.when)) continue;
          const ok = neighbors(c.id).some((n) => wanted.some((m) => matchesComponent(n, m)));
          if (!ok) found.push({ ruleId: rule.id, message: `${rule.description} (${c.id})` });
        }
        break;
      }
      case "exclude_template":
        break;
    }
  }
  return found;
}

function clarifyingQuestions(rules: ArchitectureRules, detected: Set<string>, topTemplateIds: string[]): string[] {
  const max = rules.maxClarifyingQuestions;
  const relevant = new Set(
    rules.softRules
      .filter((r) => topTemplateIds.includes(r.templateId) && r.signal !== undefined)
      .map((r) => r.signal as string),
  );
  // Signals that separate the top candidates come first, then the rest, skipping ones already detected.
  const open = rules.signals.filter((s) => !detected.has(s.id));
  const ordered = [...open.filter((s) => relevant.has(s.id)), ...open.filter((s) => !relevant.has(s.id))];
  const questions = ordered.slice(0, max).map((s) => s.question);
  if (questions.length === 0) {
    const names = topTemplateIds.join(" or ");
    questions.push(`Which starting point fits your team best: ${names}?`);
  }
  return questions;
}

/** Builds the first draft from the spec. Deterministic: the same spec and rules always give the same draft. */
export function buildDraft(rules: ArchitectureRules, spec: ProjectSpec): DraftResult {
  const detected = detectSignals(rules, specText(spec));
  const rulesFired = [...detected].map((id) => `signal:${id}`);
  const ranked: Array<{ template: Template; score: number }> = [];

  for (const template of rules.templates) {
    const excluded = rules.hardRules.find(
      (r) => r.kind === "exclude_template" && r.templateId === template.id && detected.has(r.when.signal),
    );
    if (excluded) {
      rulesFired.push(excluded.id);
      continue;
    }
    const violations = graphViolations(rules, {
      components: template.components,
      connections: template.connections,
      decisions: [],
    });
    if (violations.length > 0) {
      rulesFired.push(...violations.map((v) => v.ruleId));
      continue;
    }
    if (templateCost(template) > rules.budget.maxMonthlyUsd) {
      rulesFired.push(`budget:${template.id}`);
      continue;
    }

    let score = 0.5;
    for (const soft of rules.softRules) {
      if (soft.templateId !== template.id) continue;
      if (soft.signal !== undefined && !detected.has(soft.signal)) continue;
      score += soft.weight;
      rulesFired.push(soft.id);
    }
    ranked.push({ template, score: Math.max(score, 0.01) });
  }

  ranked.sort((a, b) => b.score - a.score || a.template.id.localeCompare(b.template.id));
  const best = ranked[0];
  const second = ranked[1]?.score ?? 0;
  // Confidence is the margin over the runner-up, centred on 0.5: a tie gives 0.5, a clear lead gives more.
  const confidence = best === undefined ? 0 : Math.round(Math.min(1, Math.max(0, 0.5 + best.score - second)) * 100) / 100;

  const useRanked = best !== undefined && confidence >= rules.lowConfidenceThreshold;
  const template = useRanked ? best.template : rules.templates.find((t) => t.id === rules.defaultTemplate);
  if (!template) throw new Error(`default template "${rules.defaultTemplate}" is missing`);

  const questions = useRanked
    ? []
    : clarifyingQuestions(rules, detected, ranked.slice(0, 2).map((r) => r.template.id));
  if (!useRanked) rulesFired.push("low-confidence:default-template");

  const nfrIds = spec.nonFunctionalRequirements.map((r) => r.id).slice(0, 30);
  return {
    templateId: template.id,
    content: {
      components: structuredClone(template.components),
      connections: structuredClone(template.connections),
      decisions: [
        {
          id: "d-1",
          title: template.decisionTitle,
          rationale: `Starter design from the "${template.name}" template (rules confidence ${confidence.toFixed(2)}). Review it before you finalize.`,
          nfrIds,
        },
      ],
    },
    confidence,
    questions,
    rulesFired,
  };
}
