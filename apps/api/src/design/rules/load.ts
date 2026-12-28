import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ArchitectureRulesSchema, type ArchitectureRules } from "./schema.js";

/** Default location: <backend root>/rules/architecture-rules.json. */
export const DEFAULT_RULES_PATH = fileURLToPath(new URL("../../../../../rules/architecture-rules.json", import.meta.url));

/** Parses and validates a rules document. Throws with the failing paths when it is not valid. */
export function parseArchitectureRules(raw: unknown): ArchitectureRules {
  const result = ArchitectureRulesSchema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new Error(`invalid architecture rules: ${problems.join("; ")}`);
  }
  return result.data;
}

/** Reads and validates the rules file at startup. A broken file stops the server. */
export function loadArchitectureRules(path: string = process.env["ARCHITECTURE_RULES_FILE"] ?? DEFAULT_RULES_PATH): ArchitectureRules {
  return parseArchitectureRules(JSON.parse(readFileSync(path, "utf8")) as unknown);
}
