import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

// Feature flags come from config/feature-flags.json. A missing key uses its default, and a missing
// file uses all defaults. Keys that start with "$" are comments and are ignored. A file that exists but is malformed stops the server at startup, so a typo
// never silently turns a feature off.

export const FeatureFlagsSchema = z.object({
  /** The one-living-design flow. Off means only the old pick-one-of-three flow is served. */
  collaborativeDesign: z.boolean().default(true),
});
export type FeatureFlags = z.infer<typeof FeatureFlagsSchema>;

/** Default location: <backend root>/config/feature-flags.json. FEATURE_FLAGS_FILE overrides it. */
export const DEFAULT_FLAGS_PATH = fileURLToPath(new URL("../../../../config/feature-flags.json", import.meta.url));

export function parseFeatureFlags(raw: unknown): FeatureFlags {
  const result = FeatureFlagsSchema.safeParse(raw ?? {});
  if (!result.success) {
    throw new Error(`invalid feature flags: ${result.error.issues.map((i) => i.path.join(".") || "(root)").join(", ")}`);
  }
  return result.data;
}

/** Reads the flags file. Missing file means defaults. Any other read or parse error is thrown. */
export function loadFeatureFlags(path: string = process.env["FEATURE_FLAGS_FILE"] ?? DEFAULT_FLAGS_PATH): FeatureFlags {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return parseFeatureFlags({});
    throw error;
  }
  return parseFeatureFlags(JSON.parse(text) as unknown);
}
