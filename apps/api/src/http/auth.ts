import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

export interface Principal {
  userId: string;
  teamId: string;
}

export interface Authenticator {
  verify(token: string): Promise<Principal | null>;
}

export interface AuthConfig {
  /** Expected "iss" claim, e.g. the Cognito user pool URL. */
  issuer?: string;
  /** Expected "aud" claim, usually the app client id. */
  audience?: string;
  /** Public keys for signature checks. */
  jwksUrl?: string;
  /** JWT claim that holds the team id. Taken only from the verified token, never from the request. */
  teamClaim: string;
}

/**
 * Verifies bearer tokens. If the issuer, audience or keys are not configured, every token is
 * rejected, so the API fails closed rather than open.
 */
export function createAuthenticator(config: AuthConfig, keys?: JWTVerifyGetKey): Authenticator {
  const getKey = keys ?? (config.jwksUrl ? createRemoteJWKSet(new URL(config.jwksUrl)) : undefined);
  if (!config.issuer || !config.audience || !getKey) {
    return { verify: async () => null };
  }
  const keyFn: JWTVerifyGetKey = getKey;
  const issuer: string = config.issuer;
  const audience: string = config.audience;
  return {
    async verify(token) {
      try {
        const { payload } = await jwtVerify(token, keyFn, {
          issuer,
          audience,
        });
        const teamId = payload[config.teamClaim];
        if (typeof teamId !== "string" || teamId.length === 0 || typeof payload.sub !== "string") {
          return null;
        }
        return { userId: payload.sub, teamId };
      } catch {
        return null;
      }
    },
  };
}
