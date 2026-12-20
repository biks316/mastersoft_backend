import { describe, expect, it } from "vitest";
import { createTeamRateLimiter } from "./rate-limit.js";

describe("createTeamRateLimiter", () => {
  it("allows up to the limit per team, then denies", () => {
    const limiter = createTeamRateLimiter({ limit: 2, windowMs: 60_000, now: () => 0 });
    expect(limiter.allow("team-a")).toBe(true);
    expect(limiter.allow("team-a")).toBe(true);
    expect(limiter.allow("team-a")).toBe(false);
  });

  it("keeps teams independent", () => {
    const limiter = createTeamRateLimiter({ limit: 1, windowMs: 60_000, now: () => 0 });
    expect(limiter.allow("team-a")).toBe(true);
    expect(limiter.allow("team-b")).toBe(true);
    expect(limiter.allow("team-a")).toBe(false);
  });

  it("resets when the window ends", () => {
    let t = 0;
    const limiter = createTeamRateLimiter({ limit: 1, windowMs: 1000, now: () => t });
    expect(limiter.allow("team-a")).toBe(true);
    expect(limiter.allow("team-a")).toBe(false);
    t = 1000;
    expect(limiter.allow("team-a")).toBe(true);
  });
});
