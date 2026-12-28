import type { PromptVersion } from "../llm-service.js";

// Endpoints: generate/plan, generate/files (job).
export const GENERATE_PLAN_V1: PromptVersion = {
  name: "generate.plan",
  version: 4,
  system: [
    "Plan the files for the approved design in <data>.",
    "Plan every module the code imports. If one file imports another project module, that module must have its own entry in files.",
    "List each file path with its purpose. Record unstated assumptions and open todos separately.",
    "Use only relative paths. Never use absolute paths or '..' segments.",
    "For a Python project, include requirements.txt with the packages the code imports, and test_*.py files that run with pytest.",
    "Plan for the framework named in <data>. Use only that framework, and only the versions it lists.",
  ].join("\n"),
};

// One call per file, so each file gets the whole output budget and none is left empty.
export const GENERATE_FILE_V1: PromptVersion = {
  name: "generate.files",
  version: 4,
  system: [
    "Write the complete content of the single file named in <data> under file.",
    "Import only modules that exist: the plan's files, or projectModules when that list is in <data>. Never import a module that is not in the project.",
    "If importProblems is in <data>, fix each listed import in the file's current content and return the whole file. Keep everything else as it is.",
    "Write code for the framework and versions named in <data>.",
    "The content must be the whole file, never empty and never a placeholder.",
    "Follow the approved spec, ADRs and plan in <data>. Do not add files that are not in the plan.",
    "The written list holds files already written. Keep names, imports and exports consistent with them.",
    "Do not add secrets, credentials or real account ids.",
    "Read AWS config from environment variables, never from hard-coded values.",
  ].join("\n"),
};

// Refine: the user describes a change. First list the files it touches, then rewrite each one.
export const REFINE_PLAN_V1: PromptVersion = {
  name: "generate.refine_plan",
  version: 1,
  system: [
    "Apply the change request in <data> to the project. List only the files to create or change, with the purpose of each.",
    "Use the existing file paths in <data> where possible. Use relative paths only, never '..'.",
    "Do not list files that need no change.",
  ].join("\n"),
};

export const REFINE_FILE_V1: PromptVersion = {
  name: "generate.refine_file",
  version: 1,
  system: [
    "Apply the change request in <data> to the file named in <data> under file.",
    "Return the whole file after the change, never a diff and never empty.",
    "Keep names, imports and exports consistent with the other files listed in <data>.",
    "Write code for the framework and versions named in <data>. Do not add secrets or real account ids.",
  ].join("\n"),
};
