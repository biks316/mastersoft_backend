import type {
  DesignChecklist,
  DesignComponent,
  DesignConnection,
  DesignContent,
  DesignOp,
  DesignValidation,
  ProjectSpec,
} from "@architect/shared";
import { graphViolations, totalCost } from "./rules/engine.js";
import type { ArchitectureRules } from "./rules/schema.js";

// Pure functions that apply a patch to a copy of the design and check the result. Nothing here
// writes to storage. A patch that comes back with violations can never be applied.

export interface ApplyResult {
  content: DesignContent;
  /** Problems with the ops themselves, e.g. an update to a component that does not exist. */
  errors: string[];
}

/** Applies ops in order to a copy of `base`. Each op that cannot apply is reported and skipped. */
export function applyOps(base: DesignContent, ops: DesignOp[]): ApplyResult {
  const components = structuredClone(base.components);
  const connections = structuredClone(base.connections);
  const decisions = structuredClone(base.decisions);
  const errors: string[] = [];

  ops.forEach((op, index) => {
    const at = `op ${index + 1} (${op.op})`;
    switch (op.op) {
      case "add_component": {
        if (components.some((c) => c.id === op.component.id)) {
          errors.push(`${at}: component "${op.component.id}" already exists`);
        } else {
          components.push(structuredClone(op.component));
        }
        break;
      }
      case "update_component": {
        const i = components.findIndex((c) => c.id === op.component.id);
        const existing = components[i];
        if (i === -1 || existing === undefined) {
          errors.push(`${at}: component "${op.component.id}" does not exist`);
        } else {
          // The op was validated by zod, so every key it carries is a real field value. Keys it lacks keep their old value.
          components[i] = { ...existing, ...(structuredClone(op.component) as DesignComponent) };
        }
        break;
      }
      case "remove_component": {
        if (!components.some((c) => c.id === op.id)) {
          errors.push(`${at}: component "${op.id}" does not exist`);
          break;
        }
        const kept = components.filter((c) => c.id !== op.id);
        components.splice(0, components.length, ...kept);
        // Connections to a removed component go with it, so the design never holds a dangling link.
        const remaining = connections.filter((c) => c.from !== op.id && c.to !== op.id);
        connections.splice(0, connections.length, ...remaining);
        break;
      }
      case "add_connection": {
        if (connections.some((c) => c.id === op.connection.id)) {
          errors.push(`${at}: connection "${op.connection.id}" already exists`);
        } else {
          connections.push(structuredClone(op.connection));
        }
        break;
      }
      case "update_connection": {
        const i = connections.findIndex((c) => c.id === op.connection.id);
        const existing = connections[i];
        if (i === -1 || existing === undefined) {
          errors.push(`${at}: connection "${op.connection.id}" does not exist`);
        } else {
          connections[i] = { ...existing, ...(structuredClone(op.connection) as DesignConnection) };
        }
        break;
      }
      case "remove_connection": {
        if (!connections.some((c) => c.id === op.id)) {
          errors.push(`${at}: connection "${op.id}" does not exist`);
          break;
        }
        const remaining = connections.filter((c) => c.id !== op.id);
        connections.splice(0, connections.length, ...remaining);
        break;
      }
      case "add_decision": {
        if (decisions.some((d) => d.id === op.decision.id)) {
          errors.push(`${at}: decision "${op.decision.id}" already exists`);
        } else {
          decisions.push(structuredClone(op.decision));
        }
        break;
      }
      case "remove_decision": {
        if (!decisions.some((d) => d.id === op.id)) {
          errors.push(`${at}: decision "${op.id}" does not exist`);
          break;
        }
        const remaining = decisions.filter((d) => d.id !== op.id);
        decisions.splice(0, decisions.length, ...remaining);
        break;
      }
    }
  });

  return { content: { components, connections, decisions }, errors };
}

/**
 * Full check of a design after a patch: op errors, dangling connections, orphan components, hard rules,
 * budget (blocking) and SLO coverage (warning only). `baseErrors` are op errors from applyOps.
 */
export function validateDesign(
  rules: ArchitectureRules,
  content: DesignContent,
  spec: ProjectSpec,
  baseErrors: string[] = [],
): DesignValidation {
  const violations = [...baseErrors];
  const warnings: string[] = [];
  const ids = new Set(content.components.map((c) => c.id));

  for (const conn of content.connections) {
    if (!ids.has(conn.from) || !ids.has(conn.to)) {
      violations.push(`connection "${conn.id}" points at a component that does not exist`);
    }
  }

  if (content.components.length > 1) {
    for (const c of content.components) {
      const connected = content.connections.some((conn) => conn.from === c.id || conn.to === c.id);
      if (!connected) violations.push(`component "${c.id}" has no connections (orphan)`);
    }
  }

  for (const v of graphViolations(rules, content)) violations.push(v.message);

  const cost = totalCost(content);
  if (cost > rules.budget.maxMonthlyUsd) {
    violations.push(`estimated cost $${cost}/mo is over the $${rules.budget.maxMonthlyUsd}/mo budget`);
  }

  const covered = new Set(content.decisions.flatMap((d) => d.nfrIds));
  for (const nfr of spec.nonFunctionalRequirements) {
    if (nfr.slo !== undefined && !covered.has(nfr.id)) {
      warnings.push(`${nfr.id} has an SLO (${nfr.slo}) that no decision addresses yet`);
    }
  }

  return { valid: violations.length === 0, violations, warnings };
}

/** The checklist that finalize must pass before the design is locked. */
export function finalizeChecklist(
  validation: DesignValidation,
  content: DesignContent,
  hasPendingProposal: boolean,
): DesignChecklist {
  const items = [
    { id: "has-components", label: "The design has at least one component", passed: content.components.length > 0 },
    { id: "has-decisions", label: "At least one decision is recorded", passed: content.decisions.length > 0 },
    { id: "no-violations", label: "No hard-rule, orphan, dangling-link or budget violations", passed: validation.valid },
    { id: "slo-covered", label: "Every SLO in the spec is addressed by a decision", passed: validation.warnings.length === 0 },
    { id: "no-pending-proposal", label: "No proposed change is waiting for a decision", passed: !hasPendingProposal },
  ];
  return { passed: items.every((i) => i.passed), items };
}
