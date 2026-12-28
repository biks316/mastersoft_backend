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
import { createDesignRoutes } from "./routes/design.js";
import { loadFeatureFlags, type FeatureFlags } from "./config/feature-flags.js";
import { loadArchitectureRules } from "./design/rules/load.js";
import type { ArchitectureRules } from "./design/rules/schema.js";
import { createSandboxRoutes } from "./sandbox/routes.js";
import { createEcsSandboxTasks, createS3SandboxObjects } from "./sandbox/aws.js";
import type { SandboxDeps } from "./sandbox/service.js";
import { randomUUID } from "node:crypto";

export interface Dependencies {
  store: ProjectStore;
  files: FileStore;
  queue: JobQueue;
  llm: LlmService;
  authenticator: Authenticator;
  rateLimiter?: RateLimiter;
  /** Sandbox runs. Absent when the server has no sandbox settings. */
  sandbox?: SandboxDeps;
  flags: FeatureFlags;
  /** The team's architecture rules, validated at startup. */
  designRules: ArchitectureRules;
}

export function healthRoute(): Route {
  return {
    method: "GET",
    path: "/health",
    auth: false,
    handler: async () => ({ status: 200, body: { status: "ok" } }),
  };
}

export function buildRoutes(
  deps: Pick<Dependencies, "store" | "files" | "queue" | "llm" | "sandbox" | "flags" | "designRules">,
): Route[] {
  return [
    healthRoute(),
    ...createProjectRoutes(deps),
    // The collaborative design flow sits behind its flag. With the flag off, its endpoints do not exist.
    ...(deps.flags.collaborativeDesign
      ? createDesignRoutes({ store: deps.store, files: deps.files, llm: deps.llm, rules: deps.designRules })
      : []),
    ...createSandboxRoutes({ store: deps.store, files: deps.files, ...(deps.sandbox ? { sandbox: deps.sandbox } : {}) }),
  ];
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
    flags: overrides.flags ?? loadFeatureFlags(),
    designRules: overrides.designRules ?? loadArchitectureRules(),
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
  const sandbox = createSandboxDeps(env, bucket, log);
  // Read at startup. A broken rules file or flags file stops the server here.
  const flags = loadFeatureFlags();
  const designRules = loadArchitectureRules();
  return {
    flags,
    designRules,
    store: createDynamoProjectStore(tableName),
    files: createS3FileStore(bucket),
    queue: createSqsJobQueue(queueUrl),
    llm: createLlmService({ invoke: createBedrockInvoker(), log }),
    authenticator,
    rateLimiter: createTeamRateLimiter({ limit, windowMs: 60_000 }),
    ...(sandbox ? { sandbox } : {}),
  };
}

/** Sandbox wiring from the SANDBOX_* variables that the stack sets. Without SANDBOX_CLUSTER the feature is off. */
export function createSandboxDeps(env: NodeJS.ProcessEnv, bucket: string, log: LogSink): SandboxDeps | undefined {
  const cluster = env["SANDBOX_CLUSTER"];
  if (!cluster) return undefined;
  const subnets = (env["SANDBOX_SUBNETS"] ?? "").split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  const securityGroup = required(env, "SANDBOX_SECURITY_GROUP");
  return {
    objects: createS3SandboxObjects(bucket),
    tasks: createEcsSandboxTasks({
      cluster,
      taskFamily: required(env, "SANDBOX_TASK_FAMILY"),
      subnets,
      securityGroup,
    }),
    now: () => new Date(),
    newId: () => randomUUID(),
    log: (entry) => log({ ...entry }),
  };
}
