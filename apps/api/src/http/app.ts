import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Authenticator, Principal } from "./auth.js";
import { ApiError } from "./errors.js";

export interface RouteContext {
  principal: Principal | null;
  params: Record<string, string>;
  body: unknown;
  traceId: string;
}

export interface RouteResult {
  status: number;
  body: unknown;
}

export interface Route {
  method: "GET" | "POST";
  /** Path with named params, e.g. /projects/:projectId/discover/message */
  path: string;
  auth: boolean;
  /** Counted against the team's LLM rate limit. */
  llm?: boolean;
  handler: (ctx: RouteContext) => Promise<RouteResult>;
}

export interface RateLimiter {
  allow(teamId: string): boolean;
}

export interface AppDeps {
  routes: Route[];
  authenticator: Authenticator;
  rateLimiter?: RateLimiter;
  log?: (entry: Record<string, unknown>) => void;
  /** Largest request body accepted, in bytes. */
  maxBodyBytes?: number;
  /** Browser origins allowed to call the API, e.g. http://localhost:3000. Empty means no CORS. */
  allowedOrigins?: string[];
}

const MAX_BODY_DEFAULT = 1_000_000;
const TRACE_ID = /^[A-Za-z0-9-]{1,64}$/;

function matchPath(template: string, actual: string): Record<string, string> | null {
  const t = template.split("/");
  const a = actual.split("/");
  if (t.length !== a.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < t.length; i++) {
    const seg = t[i] ?? "";
    const value = a[i] ?? "";
    if (seg.startsWith(":")) {
      if (value.length === 0) return null;
      params[seg.slice(1)] = decodeURIComponent(value);
    } else if (seg !== value) {
      return null;
    }
  }
  return params;
}

async function readBody(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > limit) throw new ApiError(413, "payload_too_large");
    chunks.push(buf);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new ApiError(400, "invalid_json", "invalid_json");
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function createRequestHandler(deps: AppDeps) {
  const log = deps.log ?? ((entry) => console.log(JSON.stringify(entry)));
  const maxBody = deps.maxBodyBytes ?? MAX_BODY_DEFAULT;

  const allowed = new Set(deps.allowedOrigins ?? []);

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const started = Date.now();
    const origin = req.headers["origin"];
    const originAllowed = typeof origin === "string" && allowed.has(origin);
    if (originAllowed) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "Origin");
    }
    if (req.method === "OPTIONS" && originAllowed) {
      // Preflight: browsers send this before a cross-origin call with a bearer token.
      res.writeHead(204, {
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "authorization, content-type, x-request-id",
        "access-control-max-age": "600",
      });
      res.end();
      return;
    }
    const incoming = req.headers["x-request-id"];
    const traceId = typeof incoming === "string" && TRACE_ID.test(incoming) ? incoming : randomUUID();
    const method = req.method ?? "GET";
    const path = (req.url ?? "/").split("?")[0] ?? "/";

    let routeLabel = "unmatched";
    let teamId: string | undefined;
    let status = 500;

    try {
      let route: Route | undefined;
      let params: Record<string, string> = {};
      let pathMatched = false;
      for (const candidate of deps.routes) {
        const m = matchPath(candidate.path, path);
        if (!m) continue;
        pathMatched = true;
        if (candidate.method === method) {
          route = candidate;
          params = m;
          break;
        }
      }
      if (!route) {
        throw pathMatched ? new ApiError(405, "method_not_allowed") : new ApiError(404, "not_found");
      }
      routeLabel = route.path;

      let principal: Principal | null = null;
      if (route.auth) {
        const header = req.headers["authorization"] ?? "";
        const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
        principal = token ? await deps.authenticator.verify(token) : null;
        if (!principal) throw new ApiError(401, "unauthorized");
        teamId = principal.teamId;
      }

      if (route.llm && principal && deps.rateLimiter && !deps.rateLimiter.allow(principal.teamId)) {
        throw new ApiError(429, "rate_limited");
      }

      const body = method === "POST" ? await readBody(req, maxBody) : {};
      const result = await route.handler({ principal, params, body, traceId });
      status = result.status;
      send(res, status, result.body);
    } catch (error) {
      if (error instanceof ApiError) {
        status = error.status;
        send(res, status, { error: error.code, ...(error.details !== undefined ? { details: error.details } : {}) });
      } else {
        status = 500;
        log({ event: "http_error", traceId, route: routeLabel, errorName: (error as Error)?.name ?? "unknown" });
        send(res, 500, { error: "internal" });
      }
    } finally {
      // Metadata only. Bodies, query strings and tokens are never logged.
      log({
        event: "http_request",
        traceId,
        method,
        route: routeLabel,
        status,
        latencyMs: Date.now() - started,
        teamId,
      });
    }
  };
}
