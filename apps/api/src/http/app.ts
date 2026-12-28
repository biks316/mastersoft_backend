import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Authenticator, Principal } from "./auth.js";
import { ApiError } from "./errors.js";
import { LlmCallError } from "../agent/llm-service.js";

export interface RouteContext {
  principal: Principal | null;
  params: Record<string, string>;
  body: unknown;
  traceId: string;
}

/** Writes one event to a streamed response. Each event is one JSON object on its own line. */
export type StreamEmit = (event: Record<string, unknown>) => void;

/**
 * A route answers with a JSON body, or with a stream of newline-delimited JSON events. A stream
 * starts with its status and ends with the handler returning. A failure after the stream starts is
 * sent as a final { type: "error" } event, because the status line has already gone out.
 */
export type RouteResult =
  | { status: number; body: unknown }
  | { status: number; stream: (emit: StreamEmit) => Promise<void> };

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

interface Failure {
  status: number;
  error: string;
  message: string;
  details?: unknown;
  /** Whether to write an http_error line. Expected API errors are not logged here. */
  logged: boolean;
  errorName?: string;
  issues?: string | undefined;
}

const LLM_FAILURE_MESSAGES: Record<string, string> = {
  schema_invalid:
    "The AI model's answer did not match the expected format. Try again. If it keeps failing, shorten the input or pick another option.",
  model_error: "The AI model could not answer. Try again in a moment.",
};

/** Maps any thrown value to an HTTP status, a stable code and a message the UI can show. */
function toFailure(error: unknown): Failure {
  if (error instanceof ApiError) {
    return { status: error.status, error: error.code, message: error.message, details: error.details, logged: false };
  }
  if (error instanceof LlmCallError) {
    return {
      status: 502,
      error: `llm_${error.code}`,
      message: LLM_FAILURE_MESSAGES[error.code] ?? "The AI model could not answer. Try again in a moment.",
      details: { operation: error.operation, ...(error.issues ? { issues: error.issues } : {}) },
      logged: true,
      errorName: error.name,
      issues: error.issues,
    };
  }
  return {
    status: 500,
    error: "internal",
    message: "Unexpected server error. Quote the traceId when you report it.",
    logged: true,
    errorName: (error as Error)?.name ?? "unknown",
  };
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
      if ("stream" in result) {
        res.writeHead(status, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
        try {
          await result.stream((event) => {
            res.write(`${JSON.stringify(event)}\n`);
          });
        } catch (error) {
          const failure = toFailure(error);
          if (failure.logged) {
            log({ event: "http_error", traceId, route: routeLabel, errorName: failure.errorName, errorCode: failure.error, issues: failure.issues });
          }
          res.write(
            `${JSON.stringify({
              type: "error",
              error: failure.error,
              message: failure.message,
              traceId,
              ...(failure.details !== undefined ? { details: failure.details } : {}),
            })}\n`,
          );
        }
        res.end();
      } else {
        send(res, status, result.body);
      }
    } catch (error) {
      // Every error response has { error, message, traceId }. The message is safe to show in the UI.
      const failure = toFailure(error);
      status = failure.status;
      if (failure.logged) {
        log({ event: "http_error", traceId, route: routeLabel, errorName: failure.errorName, errorCode: failure.error, issues: failure.issues });
      }
      send(res, status, {
        error: failure.error,
        message: failure.message,
        traceId,
        ...(failure.details !== undefined ? { details: failure.details } : {}),
      });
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
