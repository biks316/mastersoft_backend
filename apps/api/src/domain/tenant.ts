// Tenant isolation: every query result must belong to the caller's team.

export class TenantError extends Error {
  readonly code = "FORBIDDEN";
}

/** Throws unless the resource belongs to the caller's team. Use on every read and write. */
export function assertSameTeam(resourceTeamId: string, callerTeamId: string): void {
  if (resourceTeamId.length === 0 || callerTeamId.length === 0) {
    throw new TenantError("Missing team identity");
  }
  if (resourceTeamId !== callerTeamId) {
    throw new TenantError("Resource is outside the caller's team");
  }
}
