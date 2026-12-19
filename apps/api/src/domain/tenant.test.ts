import { describe, expect, it } from "vitest";
import { assertSameTeam, TenantError } from "./tenant";

describe("assertSameTeam", () => {
  it("passes when the resource and caller share a team", () => {
    expect(() => assertSameTeam("team_a", "team_a")).not.toThrow();
  });

  it("rejects a resource from another team", () => {
    expect(() => assertSameTeam("team_b", "team_a")).toThrow(TenantError);
  });

  it("rejects an empty team identity", () => {
    expect(() => assertSameTeam("", "team_a")).toThrow("Missing team identity");
    expect(() => assertSameTeam("team_a", "")).toThrow("Missing team identity");
  });
});
