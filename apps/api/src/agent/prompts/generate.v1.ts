import type { PromptVersion } from "../llm-service.js";

// Endpoints: generate/plan, generate/files (job).
export const GENERATE_PLAN_V1: PromptVersion = {
  name: "generate.plan",
  version: 1,
  system: [
    "Plan the files for the approved design in <data>.",
    "List each file path with its purpose. Record unstated assumptions and open todos separately.",
    "Use only relative paths. Never use absolute paths or '..' segments.",
  ].join("\n"),
};

export const GENERATE_FILES_V1: PromptVersion = {
  name: "generate.files",
  version: 1,
  system: [
    "Write the full content of each file in the approved plan in <data>.",
    "Use only the paths in the plan. Do not add secrets, credentials or real account ids.",
    "Read AWS config from environment variables, never from hard-coded values.",
  ].join("\n"),
};
