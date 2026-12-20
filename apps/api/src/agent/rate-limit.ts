export interface TeamRateLimiterOptions {
  /** Calls allowed per team in one window. */
  limit: number;
  windowMs: number;
  now?: () => number;
}

/**
 * Fixed-window limit per team. State is in process memory, so each ECS task has its own counters.
 * A shared store (DynamoDB or Redis) is needed for a strict team-wide limit across tasks.
 */
export function createTeamRateLimiter(options: TeamRateLimiterOptions) {
  const now = options.now ?? Date.now;
  const windows = new Map<string, { start: number; count: number }>();

  return {
    allow(teamId: string): boolean {
      const current = now();
      const window = windows.get(teamId);
      if (!window || current - window.start >= options.windowMs) {
        windows.set(teamId, { start: current, count: 1 });
        return true;
      }
      if (window.count >= options.limit) {
        return false;
      }
      window.count += 1;
      return true;
    },
  };
}
