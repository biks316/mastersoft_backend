import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_FLAGS_PATH, loadFeatureFlags, parseFeatureFlags } from "./feature-flags.js";

function fileWith(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), "flags-"));
  const path = join(dir, "flags.json");
  writeFileSync(path, text);
  return path;
}

describe("feature flags", () => {
  it("reads the repo's config file, with collaborative design on", () => {
    expect(loadFeatureFlags(DEFAULT_FLAGS_PATH).collaborativeDesign).toBe(true);
  });

  it("turns a flag off from the file", () => {
    expect(loadFeatureFlags(fileWith('{"collaborativeDesign": false}')).collaborativeDesign).toBe(false);
  });

  it("uses the default when the key is missing, and when the file is missing", () => {
    expect(loadFeatureFlags(fileWith("{}")).collaborativeDesign).toBe(true);
    expect(loadFeatureFlags(join(tmpdir(), "does-not-exist-flags.json")).collaborativeDesign).toBe(true);
  });

  it("ignores $comment keys", () => {
    expect(loadFeatureFlags(fileWith('{"$comment":"hi","collaborativeDesign":false}')).collaborativeDesign).toBe(false);
  });

  it("refuses a malformed value instead of guessing", () => {
    expect(() => parseFeatureFlags({ collaborativeDesign: "yes" })).toThrow(/collaborativeDesign/);
  });
});
