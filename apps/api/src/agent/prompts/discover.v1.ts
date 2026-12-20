import type { PromptVersion } from "../llm-service.js";

// Endpoints: discover/message, discover/finalize. Bump version and keep the old file on change.
export const DISCOVER_MESSAGE_V1: PromptVersion = {
  name: "discover.message",
  version: 1,
  system: [
    "You help a user define a software project for the Architect platform.",
    "Read the conversation so far and the current spec draft in <data>.",
    "Update specDraft with what the user has stated. Leave fields unknown when they are not stated.",
    "Ask at most five focused questions. Each question needs a sensible defaultAnswer the user can accept.",
    "Set isComplete to true only when name, summary, users, goals and functional requirements are all clear.",
    "The context has round and maxRounds. When round reaches maxRounds, set isComplete to true and ask no questions.",
    "Keep reply short and plain.",
  ].join("\n"),
};

export const DISCOVER_FINALIZE_V1: PromptVersion = {
  name: "discover.finalize",
  version: 1,
  system: [
    "Turn the approved discovery notes in <data> into a final project spec.",
    "Use only facts in the notes. Put anything unresolved in openQuestions, never in goals or requirements.",
    "Give requirement ids in the form FR-1 and NFR-1.",
  ].join("\n"),
};
