import { randomUUID } from "node:crypto";
import type { DesignChecklist, DesignContent, DesignOp, DesignValidation, ProjectSpec } from "@architect/shared";
import type { FileStore } from "../store/types.js";

// Training records for the design flow. Each record is one event: the spec and rules at the start,
// each proposal the model made, each accept or reject, undo, and the final design. Records go to the
// team's own encrypted S3 prefix. They are not written to logs.
// Every string is redacted before it is stored. Redaction is best-effort: it removes the common
// shapes (emails, phone numbers, IP addresses, AWS keys, bearer and JWT tokens), not every possible secret.

const REDACTIONS: Array<[RegExp, string]> = [
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[aws-key]"],
  [/aws_secret_access_key\s*[=:]\s*["']?[A-Za-z0-9/+=]{20,}/gi, "aws_secret_access_key=[redacted]"],
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]"],
  [/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, "[jwt]"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
  [/\+?\d{1,3}[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g, "[phone]"],
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "[ip]"],
];

export function redactText(text: string): string {
  return REDACTIONS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

/** Redacts every string in a value, keeping its shape. */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redactText(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)])) as T;
  }
  return value;
}

export type TrainingEvent =
  | {
      event: "design.start";
      projectId: string;
      spec: ProjectSpec;
      rulesFired: string[];
      draftConfidence: number;
      draft: DesignContent;
    }
  | {
      event: "design.proposal";
      projectId: string;
      proposalId: string;
      baseVersion: number;
      message: string;
      reply: string;
      ops: DesignOp[];
      validation: DesignValidation;
    }
  | {
      event: "design.decision";
      projectId: string;
      proposalId: string;
      decision: "accepted" | "rejected";
      baseVersion: number;
      resultVersion: number | null;
    }
  | { event: "design.undo"; projectId: string; fromVersion: number; toVersion: number }
  | {
      event: "design.finalize";
      projectId: string;
      finalVersion: number;
      content: DesignContent;
      checklist: DesignChecklist;
    };

/**
 * Writes one training record to the team's prefix. Failures are returned, never thrown, so a storage
 * problem cannot fail the design step the developer is working on.
 */
export async function writeTrainingRecord(
  files: FileStore,
  teamId: string,
  event: TrainingEvent,
  stamp: string,
): Promise<boolean> {
  // Ids and stamps go into the key, so anything outside a plain-character set is replaced.
  const safe = (value: string) => value.replace(/[^0-9A-Za-z-]/g, "-");
  const key = `teams/${teamId}/design-training/${safe(event.projectId)}/${safe(stamp)}-${event.event}-${randomUUID()}.json`;
  try {
    await files.put(key, { schema: "design-training.v1", recordedAt: stamp, ...redactDeep(event) });
    return true;
  } catch {
    return false;
  }
}
