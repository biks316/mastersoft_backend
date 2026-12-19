// Pure workflow rules. No AWS SDK, no I/O, no zod: these are the safety gates
// the rest of the API relies on, so they must stay trivially testable.

export const PROJECT_STEPS = ["discover", "design", "generate", "deploy", "observe"] as const;
export type ProjectStep = (typeof PROJECT_STEPS)[number];

/** Returns the step after `step`, or null when `step` is the last one. */
export function nextStep(step: ProjectStep): ProjectStep | null {
  const index = PROJECT_STEPS.indexOf(step);
  if (index === -1) {
    throw new Error(`Unknown project step: ${step}`);
  }
  return PROJECT_STEPS[index + 1] ?? null;
}

export type Actor = { kind: "user"; userId: string } | { kind: "agent"; agentRunId: string };

export type Approval = {
  actor: Actor;
  approvedAt: string;
  /** The deployment this approval covers. Approvals never carry over to another deploy. */
  deploymentId: string;
};

export class ApprovalError extends Error {
  readonly code = "APPROVAL_REQUIRED";
}

/**
 * Prod deploys, rollbacks and deletes need an explicit, recorded approval by a
 * human user for this exact deployment. The AI agent can never approve.
 */
export function assertProdApproval(
  approval: Approval | undefined,
  deploymentId: string,
): asserts approval is Approval {
  if (!approval) {
    throw new ApprovalError("Prod action requires an explicit user approval");
  }
  if (approval.actor.kind !== "user") {
    throw new ApprovalError("The AI agent cannot approve prod actions");
  }
  if (approval.deploymentId !== deploymentId) {
    throw new ApprovalError("Approval does not cover this deployment");
  }
}
