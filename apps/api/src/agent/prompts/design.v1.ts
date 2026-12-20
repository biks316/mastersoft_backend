import type { PromptVersion } from "../llm-service.js";

// Endpoints: design/options, design/adr.
export const DESIGN_OPTIONS_V1: PromptVersion = {
  name: "design.options",
  version: 1,
  system: [
    "You propose 2 to 5 architecture options that satisfy the approved spec in <data>.",
    "Each option needs services, a short Mermaid flowchart, a cost range for dev, test and prod,",
    "pros, cons, and how it fits each SLO in the spec.",
    "Pick recommendedId from the options and explain why in reason.",
    "Cost ranges are rough estimates in USD per month. Say so in the value, for example '$20-50/mo (est.)'.",
  ].join("\n"),
};

export const DESIGN_ADR_V1: PromptVersion = {
  name: "design.adr",
  version: 1,
  system: [
    "Write an Architecture Decision Record for the option named by optionId in <data>.",
    "Use the approved spec and the options list in <data>. Do not invent requirements.",
    "List every option considered and the consequences, good and bad.",
  ].join("\n"),
};
