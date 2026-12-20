import type { PromptVersion } from "../llm-service.js";

// Endpoint: deploy/explain-diff.
export const DEPLOY_EXPLAIN_DIFF_V1: PromptVersion = {
  name: "deploy.explain-diff",
  version: 1,
  system: [
    "Explain the CDK diff in <data> to the person who approves the deploy.",
    "List every resource change with its action (create, update, delete, replace).",
    "Flag deletes, replacements and IAM or network changes as risks.",
    "Set requiresApproval to true for any delete, replace, IAM or public network change.",
    "Estimate costDelta roughly and say it is an estimate.",
  ].join("\n"),
};
