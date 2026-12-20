import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiServer } from "./server";

const server = createApiServer();
let baseUrl = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});

describe("api server", () => {
  it("answers GET /health with status ok", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("returns 404 for unknown routes", async () => {
    const res = await fetch(`${baseUrl}/nope`);
    expect(res.status).toBe(404);
  });
});

describe("CORS", () => {
  const origin = "http://localhost:3000";
  const corsServer = createApiServer({ allowedOrigins: [origin] });
  let corsUrl = "";
  beforeAll(async () => {
    await new Promise<void>((resolve) => corsServer.listen(0, "127.0.0.1", () => resolve()));
    corsUrl = `http://127.0.0.1:${(corsServer.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => corsServer.close(() => resolve()));
  });

  it("answers preflight from an allowed origin", async () => {
    const res = await fetch(`${corsUrl}/projects/p1/discover/message`, {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "POST" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(origin);
    expect(res.headers.get("access-control-allow-headers")).toContain("authorization");
  });

  it("adds the allow-origin header to responses for an allowed origin", async () => {
    const res = await fetch(`${corsUrl}/health`, { headers: { origin } });
    expect(res.headers.get("access-control-allow-origin")).toBe(origin);
  });

  it("does not allow other origins", async () => {
    const res = await fetch(`${corsUrl}/health`, { headers: { origin: "https://evil.example" } });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});
