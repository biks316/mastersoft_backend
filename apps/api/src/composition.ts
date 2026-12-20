import { createAuthenticator, type Authenticator } from "./http/auth.js";
import type { RateLimiter, Route } from "./http/app.js";
import { createLlmService, type LlmService, type LogSink } from "./agent/llm-service.js";
import { createBedrockInvoker } from "./agent/bedrock.js";
import { createTeamRateLimiter } from "./agent/rate-limit.js";
import { createSqsJobQueue, createMemoryJobQueue, type JobQueue } from "./jobs/queue.js";
import { createMemoryFileStore, createMemoryProjectStore } from "./store/memory.js";
import { createDynamoProjectStore, createS3FileStore } from "./store/aws.js";
import type { FileStore, ProjectStore } from "./store/types.js";
import { createProjectRoutes } from "./routes/projects.js";

export interface Dependencies {
  store: ProjectStore;
  files: FileStore;
  queue: JobQueue;
  llm: LlmService;
  authenticator: Authenticator;
  rateLimiter?: RateLimiter;
}

export function healthRoute(): Route {
  return {
    method: "GET",
    path: "/health",
    auth: false,
    handler: async () => ({ status: 200, body: { status: "ok" } }),
  };
}

export function buildRoutes(deps: Pick<Dependencies, "store" | "files" | "queue" | "llm">): Route[] {
  return [healthRoute(), ...createProjectRoutes(deps)];
}

/** In-process dependencies for tests and local runs. Nothing persists, and no token is accepted. */
export function createLocalDependencies(overrides: Partial<Dependencies> = {}): Dependencies {
  const llm = overrides.llm ?? createLlmService({ invoke: async () => { throw new Error("no model configured"); }, log: () => undefined });
  return {
    store: overrides.store ?? createMemoryProjectStore(),
    files: overrides.files ?? createMemoryFileStore(),
    queue: overrides.queue ?? createMemoryJobQueue(),
    llm,
    authenticator: overrides.authenticator ?? createAuthenticator({ teamClaim: "custom:team_id" }),
    ...(overrides.rateLimiter ? { rateLimiter: overrides.rateLimiter } : {}),
  };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`missing required environment variable ${name}`);
  return value;
}

/**
 * Production wiring from environment variables. Storage and the queue are required, so the server
 * refuses to start without them instead of falling back to memory. Auth without an issuer is not an
 * error: every protected route then returns 401.
 */
/** Comma-separated list from ALLOWED_ORIGINS. Blank entries are dropped. */
export function parseOrigins(value: string | undefined): string[] {
  return (value ?? "").split(",").map((o) => o.trim()).filter((o) => o.length > 0);
}

export function createProductionDependencies(env: NodeJS.ProcessEnv, log: LogSink): Dependencies {
  const tableName = required(env, "TABLE_NAME");
  const bucket = required(env, "BUCKET_NAME");
  const queueUrl = required(env, "QUEUE_URL");

  const authenticator = createAuthenticator({
    ...(env["AUTH_ISSUER"] ? { issuer: env["AUTH_ISSUER"] } : {}),
    ...(env["AUTH_AUDIENCE"] ? { audience: env["AUTH_AUDIENCE"] } : {}),
    ...(env["AUTH_JWKS_URL"] ? { jwksUrl: env["AUTH_JWKS_URL"] } : {}),
    teamClaim: env["AUTH_TEAM_CLAIM"] ?? "custom:team_id",
  });
  if (!env["AUTH_ISSUER"]) {
    log({ event: "config_warning", message: "AUTH_ISSUER not set; all protected routes will return 401" });
  }

  const limit = Number(env["LLM_RATE_LIMIT_PER_MINUTE"] ?? 20);
  return {
    store: createDynamoProjectStore(tableName),
    files: createS3FileStore(bucket),
    queue: createSqsJobQueue(queueUrl),
    llm: createLlmService({ invoke: createBedrockInvoker(), log }),
    authenticator,
    rateLimiter: createTeamRateLimiter({ limit, windowMs: 60_000 }),
  };
}
