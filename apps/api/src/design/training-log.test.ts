import { describe, expect, it } from "vitest";
import { createMemoryFileStore } from "../store/memory.js";
import { redactDeep, redactText, writeTrainingRecord } from "./training-log.js";

describe("redactText", () => {
  it("removes emails, phone numbers, IP addresses, AWS keys and bearer or JWT tokens", () => {
    const input = [
      "contact ana@example.com or +1 415 555 2671",
      "host 10.0.0.12",
      "key AKIAABCDEFGHIJKLMNOP",
      "Authorization: Bearer abc.def-ghi_123",
      "jwt eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl",
    ].join(" | ");
    const out = redactText(input);
    expect(out).not.toMatch(/ana@example\.com|555 2671|10\.0\.0\.12|AKIAABCDEFGHIJKLMNOP|abc\.def|eyJhbGci/);
    expect(out).toContain("[email]");
    expect(out).toContain("[aws-key]");
    expect(out).toContain("Bearer [redacted]");
  });

  it("keeps ordinary spec text and cost estimates readable", () => {
    expect(redactText("Serverless API, p95 < 300ms, $20-50/mo (est.)")).toBe("Serverless API, p95 < 300ms, $20-50/mo (est.)");
  });
});

describe("redactDeep", () => {
  it("redacts every string in nested values and keeps the shape", () => {
    const value = { a: "ana@example.com", list: ["10.1.2.3", 7], nested: { ok: true, text: "fine" } };
    expect(redactDeep(value)).toEqual({ a: "[email]", list: ["[ip]", 7], nested: { ok: true, text: "fine" } });
  });
});

describe("writeTrainingRecord", () => {
  it("writes under the team's own prefix, with redacted content and a schema tag", async () => {
    const files = createMemoryFileStore();
    const keys: string[] = [];
    const spy = { put: async (key: string, value: unknown) => { keys.push(key); await files.put(key, value); }, get: files.get };
    const ok = await writeTrainingRecord(
      spy,
      "team-a",
      { event: "design.undo", projectId: "p1", fromVersion: 2, toVersion: 3 },
      "2026-01-01T00:00:00.000Z",
    );
    expect(ok).toBe(true);
    expect(keys[0]).toMatch(/^teams\/team-a\/design-training\/p1\/2026-01-01T00-00-00-000Z-design\.undo-/);
    const stored = (await files.get(keys[0]!)) as Record<string, unknown>;
    expect(stored["schema"]).toBe("design-training.v1");
  });

  it("returns false instead of throwing when storage fails", async () => {
    const failing = { put: async () => { throw new Error("S3 down"); }, get: async () => null };
    const ok = await writeTrainingRecord(
      failing,
      "team-a",
      { event: "design.undo", projectId: "p1", fromVersion: 2, toVersion: 3 },
      "2026-01-01T00:00:00.000Z",
    );
    expect(ok).toBe(false);
  });

  it("replaces characters in the project id that would change the key", async () => {
    const keys: string[] = [];
    const spy = { put: async (key: string) => { keys.push(key); }, get: async () => null };
    await writeTrainingRecord(spy, "team-a", { event: "design.undo", projectId: "../../x", fromVersion: 1, toVersion: 2 }, "2026-01-01T00:00:00.000Z");
    expect(keys[0]).toMatch(/^teams\/team-a\/design-training\/------x\//);
  });
});
