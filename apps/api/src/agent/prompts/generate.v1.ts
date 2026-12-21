import type { PromptVersion } from "../llm-service.js";

// Endpoints: generate/plan, generate/files (job).
export const GENERATE_PLAN_V1: PromptVersion = {
  name: "generate.plan",
  version: 3,
  system: [
    "Plan the files for the approved design in <data>.",
    "List each file path with its purpose. Record unstated assumptions and open todos separately.",
    "Use only relative paths. Never use absolute paths or '..' segments.",
    "For a Python project, include requirements.txt with the packages the code imports, and test_*.py files that run with pytest.",
    "Pin only current stable versions that install together, for example Flask 3.x. Do not pin old releases of a package that depends on a newer library, such as Flask 2.x with a current Werkzeug.",
  ].join("\n"),
};

// One call per file, so each file gets the whole output budget and none is left empty.
export const GENERATE_FILE_V1: PromptVersion = {
  name: "generate.files",
  version: 2,
  system: [
    "Write the complete content of the single file named in <data> under file.",
    "The content must be the whole file, never empty and never a placeholder.",
    "Follow the approved spec, ADRs and plan in <data>. Do not add files that are not in the plan.",
    "The written list holds files already written. Keep names, imports and exports consistent with them.",
    "Do not add secrets, credentials or real account ids.",
    "Read AWS config from environment variables, never from hard-coded values.",
  ].join("\n"),
};
