import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";
import { createRequestHandler, type RateLimiter, type Route } from "./http/app.js";
import {
  buildRoutes,
  createLocalDependencies,
  createProductionDependencies,
  parseOrigins,
  type Dependencies,
} from "./composition.js";
import { startQueueWorker } from "./jobs/queue.js";
import { processJob } from "./jobs/worker.js";
import { sweepExpiredRuns } from "./sandbox/service.js";

export interface ApiServerOptions {
  /** Defaults to in-process dependencies, which persist nothing and accept no tokens. */
  deps?: Dependencies;
  /** Replaces the route table, for tests. */
  routes?: Route[];
  rateLimiter?: RateLimiter;
  allowedOrigins?: string[];
}

export function createApiServer(options: ApiServerOptions = {}): Server {
  const deps = options.deps ?? createLocalDependencies(options.rateLimiter ? { rateLimiter: options.rateLimiter } : {});
  const handle = createRequestHandler({
    routes: options.routes ?? buildRoutes(deps),
    authenticator: deps.authenticator,
    ...(deps.rateLimiter ? { rateLimiter: deps.rateLimiter } : {}),
    allowedOrigins: options.allowedOrigins ?? [],
  });
  return createServer((req, res) => {
    void handle(req, res);
  });
}

// Start only when run directly, so tests can import createApiServer without listening.
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const log = (entry: Record<string, unknown>) => console.log(JSON.stringify(entry));
  const deps = createProductionDependencies(process.env, log);
  const port = Number(process.env["PORT"] ?? 8080);
  createApiServer({ deps, allowedOrigins: parseOrigins(process.env["ALLOWED_ORIGINS"]) }).listen(port, "0.0.0.0", () => {
    log({ level: "info", message: "api listening", port });
  });

  if (deps.sandbox) {
    const sandbox = deps.sandbox;
    // Tears down sandbox runs past their 30 minutes, including any left behind by a crash.
    setInterval(() => {
      sweepExpiredRuns(sandbox).catch((err: unknown) => {
        log({ level: "error", event: "sandbox_sweep_failed", errorName: (err as Error)?.name ?? "unknown" });
      });
    }, 60_000).unref();
  }

  const queueUrl = process.env["QUEUE_URL"];
  if (queueUrl) {
    startQueueWorker({
      queueUrl,
      handle: (message) => processJob(message, { store: deps.store, files: deps.files, llm: deps.llm, log }),
      log,
    });
  }
}
