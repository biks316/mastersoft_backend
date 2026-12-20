import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { LlmCallError } from "../agent/llm-service.js";
import { createRequestHandler, type Route } from "./app.js";
import { ApiError } from "./errors.js";

// Runs one request through the real handler and returns the status and JSON body.
async function call(routes: Route[]) {
  const logs: Record<string, unknown>[] = [];
  const handler = createRequestHandler({
    routes,
    authenticator: { verify: async () => null },
    log: (entry) => logs.push(entry),
  });
  const req = Object.assign(Readable.from([]), {
    method: "POST",
    url: "/thing",
    headers: { authorization: "Bearer t" },
  }) as unknown as IncomingMessage;
  let status = 0;
  let text = "";
  const res = {
    writeHead(code: number) {
      status = code;
      return this;
    },
    setHeader() {},
    end(body?: string) {
      text = body ?? "";
    },
  } as unknown as ServerResponse;
  await handler(req, res);
  return { status, body: JSON.parse(text) as Record<string, unknown>, logs };
}

const route = (handler: Route["handler"]): Route => ({ method: "POST", path: "/thing", auth: false, handler });

describe("error responses", () => {
  it("returns the model's validation issues for a schema failure", async () => {
    const err = new LlmCallError("schema_invalid", "design.adr", { issues: "consequences.0: too_big" });
    const { status, body, logs } = await call([route(async () => { throw err; })]);
    expect(status).toBe(502);
    expect(body["error"]).toBe("llm_schema_invalid");
    expect(body["message"]).toMatch(/did not match the expected format/);
    expect(body["details"]).toEqual({ operation: "design.adr", issues: "consequences.0: too_big" });
    expect(typeof body["traceId"]).toBe("string");
    expect(logs.find((l) => l["event"] === "http_error")).toMatchObject({ issues: "consequences.0: too_big" });
  });

  it("returns a readable message for a model call failure", async () => {
    const err = new LlmCallError("model_error", "discover.message");
    const { status, body } = await call([route(async () => { throw err; })]);
    expect(status).toBe(502);
    expect(body["error"]).toBe("llm_model_error");
    expect(body["message"]).toMatch(/could not answer/);
  });

  it("keeps API errors and their details", async () => {
    const { status, body, logs } = await call([
      route(async () => { throw new ApiError(400, "unknown_option", "unknown_option", { field: "optionId" }); }),
    ]);
    expect(status).toBe(400);
    expect(body).toMatchObject({ error: "unknown_option", details: { field: "optionId" } });
    expect(logs.some((l) => l["event"] === "http_error")).toBe(false);
  });

  it("hides unexpected error text but returns a traceId", async () => {
    const { status, body, logs } = await call([
      route(async () => { throw new TypeError("secret internal detail"); }),
    ]);
    expect(status).toBe(500);
    expect(body["error"]).toBe("internal");
    expect(JSON.stringify(body)).not.toContain("secret internal detail");
    expect(typeof body["traceId"]).toBe("string");
    expect(logs.find((l) => l["event"] === "http_error")).toMatchObject({ errorName: "TypeError" });
  });
});
