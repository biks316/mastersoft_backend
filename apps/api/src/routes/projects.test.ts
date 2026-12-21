import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuthenticator } from "../http/auth.js";
import { createApiServer } from "../server.js";
import { createLocalDependencies, type Dependencies } from "../composition.js";
import { createLlmService, type ModelInvoker } from "../agent/llm-service.js";
import { createTeamRateLimiter } from "../agent/rate-limit.js";
import { createMemoryFileStore, createMemoryProjectStore } from "../store/memory.js";
import { createMemoryJobQueue, type JobMessage, type JobQueue } from "../jobs/queue.js";
import { processJob } from "../jobs/worker.js";

const ISS = "https://auth.example.test/pool";
const AUD = "architect-app";
const TEAM_CLAIM = "custom:team_id";

const spec = {
  name: "Orders API",
  summary: "Take and track orders.",
  users: ["shop staff"],
  goals: ["accept orders"],
  functionalRequirements: [{ id: "FR-1", text: "Create an order" }],
  nonFunctionalRequirements: [{ id: "NFR-1", text: "Fast reads", slo: "p95 < 300ms" }],
  constraints: [],
  openQuestions: [],
};
const option = (id: string, name: string) => ({
  id,
  name,
  summary: `${name} summary`,
  services: ["Lambda"],
  mermaid: "flowchart LR\n  A-->B",
  costRange: { dev: "$5/mo (est.)", test: "$5/mo (est.)", prod: "$40/mo (est.)" },
  pros: ["simple"],
  cons: ["cold starts"],
  sloFit: ["p95 met"],
});

/** Canned model answers keyed by tool name. Tests can override them per case. */
const canned: Record<string, unknown> = {
  reply_to_user: { reply: "Got it.", questions: [], specDraft: { name: "Orders API" }, isComplete: true },
  emit_spec: spec,
  emit_options: {
    options: [option("serverless", "Serverless"), option("containers", "Containers")],
    recommendedId: "serverless",
    reason: "Fits the load.",
  },
  emit_adr: {
    title: "Use serverless",
    context: "Spiky load.",
    decision: "Use Lambda.",
    optionsConsidered: ["Serverless", "Containers"],
    consequences: ["Cold starts to watch"],
  },
  emit_plan: { files: [{ path: "src/app.ts", purpose: "Entry point" }], assumptions: [], todos: [] },
  emit_changes: { changes: [{ path: "src/app.ts", purpose: "Change" }] },
  emit_file: { content: "export {};" },
  emit_diff_explanation: {
    summary: "Adds a queue.",
    changes: [{ resource: "Queue", action: "create", description: "New queue" }],
    risks: [],
    costDelta: "+$1/mo (est.)",
    requiresApproval: false,
  },
  emit_incident_analysis: {
    summary: "Timeouts.",
    affectedSlo: "p95 < 300ms",
    affectedRequirement: "NFR-1",
    rootCause: "Pool exhausted.",
    evidence: ["pool wait 2s"],
    fix: "Raise pool size.",
    relatedAdrId: null,
    confidence: 0.6,
  },
  emit_suggestions: { suggestions: [] },
};

let overrides: Record<string, unknown> = {};
const invoke: ModelInvoker = async (req) => ({
  toolInput: overrides[req.toolName] ?? canned[req.toolName],
  inputTokens: 10,
  outputTokens: 5,
});

const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), alg: "RS256", kid: "test-key" };
const keys = createLocalJWKSet({ keys: [jwk] });

async function tokenFor(teamId: string, sub = "user-1"): Promise<string> {
  return new SignJWT({ [TEAM_CLAIM]: teamId })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(ISS)
    .setAudience(AUD)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);
}

let deps: Dependencies;
let server: Server;
let baseUrl = "";

function freshDeps(extra: Partial<Dependencies> = {}): Dependencies {
  return createLocalDependencies({
    store: createMemoryProjectStore(),
    files: createMemoryFileStore(),
    queue: createMemoryJobQueue(),
    llm: createLlmService({ invoke, log: () => undefined }),
    authenticator: createAuthenticator({ issuer: ISS, audience: AUD, teamClaim: TEAM_CLAIM }, keys),
    ...extra,
  });
}

async function startServer(d: Dependencies) {
  deps = d;
  server = createApiServer({ deps: d });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function call(method: "GET" | "POST", path: string, token?: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

/** Runs the queued jobs against the server's own dependencies. */
async function drainJobs() {
  const queue = deps.queue as JobQueue & { messages: JobMessage[] };
  for (const message of queue.messages.splice(0)) {
    await processJob(message, { store: deps.store, files: deps.files, llm: deps.llm, log: () => undefined });
  }
}

beforeAll(async () => {
  await startServer(freshDeps());
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});

describe("auth", () => {
  it("rejects a protected route without a token", async () => {
    const res = await call("POST", "/projects/p1/discover/message", undefined, { message: "hi" });
    expect(res.status).toBe(401);
  });

  it("rejects a token signed by another key", async () => {
    const other = await generateKeyPair("RS256");
    const forged = await new SignJWT({ [TEAM_CLAIM]: "team-a" })
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(ISS)
      .setAudience(AUD)
      .setSubject("u")
      .setExpirationTime("1h")
      .sign(other.privateKey);
    const res = await call("POST", "/projects/p1/discover/message", forged, { message: "hi" });
    expect(res.status).toBe(401);
  });

  it("fails closed when no issuer is configured", async () => {
    const d = freshDeps({ authenticator: createAuthenticator({ teamClaim: TEAM_CLAIM }) });
    const s = createApiServer({ deps: d });
    await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", () => resolve()));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const res = await fetch(`${url}/projects/p1/discover/message`, {
      method: "POST",
      headers: { authorization: `Bearer ${await tokenFor("team-a")}`, "content-type": "application/json" },
      body: JSON.stringify({ message: "hi" }),
    });
    expect(res.status).toBe(401);
    await new Promise<void>((resolve) => s.close(() => resolve()));
  });

  it("answers health without a token", async () => {
    const res = await call("GET", "/health");
    expect(res.status).toBe(200);
  });
});

describe("project flow", () => {
  it("runs discovery through design, plan and a background file job", async () => {
    const t = await tokenFor("team-flow");
    const pid = "flow-1";

    const msg = await call("POST", `/projects/${pid}/discover/message`, t, { message: "An orders API" });
    expect(msg.status).toBe(200);
    expect(msg.body).toMatchObject({ reply: "Got it.", isComplete: true });

    const fin = await call("POST", `/projects/${pid}/discover/finalize`, t, {});
    expect(fin.status).toBe(200);
    expect(fin.body).toMatchObject({ name: "Orders API" });

    const opts = await call("POST", `/projects/${pid}/design/options`, t, {});
    expect(opts.status).toBe(200);
    expect(opts.body).toMatchObject({ recommendedId: "serverless" });

    const adr = await call("POST", `/projects/${pid}/design/adr`, t, { optionId: "serverless" });
    expect(adr.status).toBe(200);
    expect(adr.body).toMatchObject({ id: "adr-1", optionId: "serverless", title: "Use serverless" });

    const plan = await call("POST", `/projects/${pid}/generate/plan`, t, { framework: "flask" });
    expect(plan.status).toBe(200);

    const start = await call("POST", `/projects/${pid}/generate/files`, t, {});
    expect(start.status).toBe(202);
    const jobId = start.body?.["jobId"] as string;

    const queued = await call("GET", `/projects/${pid}/jobs/${jobId}`, t);
    expect(queued.body).toMatchObject({ status: "queued" });

    await drainJobs();

    const done = await call("GET", `/projects/${pid}/jobs/${jobId}`, t);
    expect(done.body).toMatchObject({
      status: "succeeded",
      result: { files: expect.arrayContaining([{ path: "src/app.ts", content: "export {};" }]) },
    });
  });

  it("ends discovery at the fifth round, even if the model still asks questions", async () => {
    const t = await tokenFor("team-cap");
    overrides = {
      reply_to_user: {
        reply: "One more?",
        questions: [{ id: "q", text: "More?", defaultAnswer: "No" }],
        specDraft: {},
        isComplete: false,
      },
    };
    const rounds = [];
    for (let i = 0; i < 5; i++) {
      rounds.push(await call("POST", "/projects/cap-1/discover/message", t, { message: `round ${i + 1}` }));
    }
    overrides = {};
    expect(rounds[3]?.body).toMatchObject({ isComplete: false, questions: [{ id: "q" }] });
    expect(rounds[4]?.body).toMatchObject({ isComplete: true, questions: [] });
    const fin = await call("POST", "/projects/cap-1/discover/finalize", t, {});
    expect(fin.status).toBe(200);
  });

  it("rejects finalize before discovery is complete", async () => {
    const t = await tokenFor("team-early");
    overrides = { reply_to_user: { reply: "More?", questions: [], specDraft: {}, isComplete: false } };
    await call("POST", "/projects/early-1/discover/message", t, { message: "hi" });
    overrides = {};
    const res = await call("POST", "/projects/early-1/discover/finalize", t, {});
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "discovery_incomplete" });
  });

  it("rejects an ADR for an option that does not exist", async () => {
    const t = await tokenFor("team-opt");
    await call("POST", "/projects/opt-1/discover/message", t, { message: "hi" });
    await call("POST", "/projects/opt-1/discover/finalize", t, {});
    await call("POST", "/projects/opt-1/design/options", t, {});
    const res = await call("POST", "/projects/opt-1/design/adr", t, { optionId: "nope" });
    expect(res.status).toBe(400);
  });

  it("returns 400 with issue paths for an invalid body", async () => {
    const t = await tokenFor("team-body");
    const res = await call("POST", "/projects/body-1/discover/message", t, { message: "" });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "invalid_body" });
    expect(JSON.stringify(res.body)).toContain("message");
  });

  it("returns 400 for malformed JSON", async () => {
    const t = await tokenFor("team-json");
    const res = await fetch(`${baseUrl}/projects/json-1/discover/message`, {
      method: "POST",
      headers: { authorization: `Bearer ${t}`, "content-type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(400);
  });

  it("does not let a job from one team be read by another", async () => {
    const owner = await tokenFor("team-owner");
    const other = await tokenFor("team-other");
    await call("POST", "/projects/iso-1/discover/message", owner, { message: "hi" });
    await call("POST", "/projects/iso-1/discover/finalize", owner, {});
    await call("POST", "/projects/iso-1/design/options", owner, {});
    await call("POST", "/projects/iso-1/design/adr", owner, { optionId: "serverless" });
    await call("POST", "/projects/iso-1/generate/plan", owner, { framework: "flask" });
    const start = await call("POST", "/projects/iso-1/generate/files", owner, {});
    const jobId = start.body?.["jobId"] as string;

    const leak = await call("GET", `/projects/iso-1/jobs/${jobId}`, other);
    expect(leak.status).toBe(404);
    const project = await call("POST", "/projects/iso-1/design/options", other, {});
    expect(project.status).toBe(404);
  });

  it("refuses generate/files until a plan exists", async () => {
    const t = await tokenFor("team-noplan");
    await call("POST", "/projects/np-1/discover/message", t, { message: "hi" });
    await call("POST", "/projects/np-1/discover/finalize", t, {});
    const res = await call("POST", "/projects/np-1/generate/files", t, {});
    expect(res.status).toBe(409);
  });

  it("fails the job, not the server, when the model returns an unsafe path", async () => {
    const t = await tokenFor("team-unsafe");
    await call("POST", "/projects/us-1/discover/message", t, { message: "hi" });
    await call("POST", "/projects/us-1/discover/finalize", t, {});
    // The plan itself names an unsafe path, so the files job must refuse it before any file is written.
    overrides = { emit_plan: { files: [{ path: "../../etc/passwd", purpose: "x" }], assumptions: [], todos: [] } };
    await call("POST", "/projects/us-1/generate/plan", t, { framework: "flask" });
    const start = await call("POST", "/projects/us-1/generate/files", t, {});
    await drainJobs();
    overrides = {};
    const job = await call("GET", `/projects/us-1/jobs/${start.body?.["jobId"] as string}`, t);
    expect(job.body).toMatchObject({ status: "failed", error: "unsafe_file_path" });
  });
});

describe("other endpoints", () => {
  it("explains a CDK diff", async () => {
    const t = await tokenFor("team-diff");
    const res = await call("POST", "/projects/diff-1/deploy/explain-diff", t, { cdkDiff: "[+] AWS::SQS::Queue Q" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ requiresApproval: false });
  });

  it("queues an incident analysis job and returns its result", async () => {
    const t = await tokenFor("team-inc");
    await call("POST", "/projects/inc-1/discover/message", t, { message: "hi" });
    await call("POST", "/projects/inc-1/discover/finalize", t, {});
    const start = await call("POST", "/projects/inc-1/observe/analyze-incident", t, {
      logs: "ERROR pool wait",
      traces: "span 2.4s",
      metrics: "p95 2400ms",
    });
    expect(start.status).toBe(202);
    await drainJobs();
    const job = await call("GET", `/projects/inc-1/jobs/${start.body?.["jobId"] as string}`, t);
    expect(job.body).toMatchObject({ status: "succeeded", result: { affectedSlo: "p95 < 300ms" } });
  });

  it("returns observe suggestions", async () => {
    const t = await tokenFor("team-sug");
    await call("POST", "/projects/sug-1/discover/message", t, { message: "hi" });
    await call("POST", "/projects/sug-1/discover/finalize", t, {});
    const res = await call("POST", "/projects/sug-1/observe/suggestions", t, {});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ suggestions: [] });
  });
});

describe("rate limit", () => {
  it("returns 429 for LLM routes after the team's limit", async () => {
    const d = freshDeps({ rateLimiter: createTeamRateLimiter({ limit: 1, windowMs: 60_000 }) });
    const s = createApiServer({ deps: d });
    await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", () => resolve()));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const t = await tokenFor("team-rl");
    const send = () =>
      fetch(`${url}/projects/rl-1/discover/message`, {
        method: "POST",
        headers: { authorization: `Bearer ${t}`, "content-type": "application/json" },
        body: JSON.stringify({ message: "hi" }),
      });
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(429);
    await new Promise<void>((resolve) => s.close(() => resolve()));
  });
});

describe("routing", () => {
  it("returns 404 for unknown paths and 405 for the wrong method", async () => {
    const t = await tokenFor("team-route");
    expect((await call("GET", "/nope")).status).toBe(404);
    expect((await call("GET", "/projects/p1/discover/message", t)).status).toBe(405);
  });
});

describe("saving an edited generated file", () => {
  async function finishedJob(team: string, pid: string): Promise<{ token: string; jobId: string }> {
    const token = await tokenFor(team);
    await call("POST", `/projects/${pid}/discover/message`, token, { message: "An orders API" });
    await call("POST", `/projects/${pid}/discover/finalize`, token, {});
    await call("POST", `/projects/${pid}/design/options`, token, {});
    await call("POST", `/projects/${pid}/design/adr`, token, { optionId: "serverless" });
    await call("POST", `/projects/${pid}/generate/plan`, token, { framework: "flask" });
    const start = await call("POST", `/projects/${pid}/generate/files`, token, {});
    const jobId = start.body?.["jobId"] as string;
    await drainJobs();
    return { token, jobId };
  }

  it("replaces the content of a file in the job's result", async () => {
    const { token, jobId } = await finishedJob("team-save", "save-1");
    const saved = await call("POST", `/projects/save-1/jobs/${jobId}/files`, token, {
      path: "src/app.ts",
      content: "export const edited = true;",
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ path: "src/app.ts" });

    const job = await call("GET", `/projects/save-1/jobs/${jobId}`, token);
    expect(job.body).toMatchObject({
      result: { files: expect.arrayContaining([{ path: "src/app.ts", content: "export const edited = true;" }]) },
    });
  });

  it("refuses a path that is not in the job's result", async () => {
    const { token, jobId } = await finishedJob("team-save-2", "save-2");
    const res = await call("POST", `/projects/save-2/jobs/${jobId}/files`, token, {
      path: "src/new-file.ts",
      content: "export {};",
    });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: "file_not_found" });
  });

  it("refuses empty content and another team's job", async () => {
    const { token, jobId } = await finishedJob("team-save-3", "save-3");
    const empty = await call("POST", `/projects/save-3/jobs/${jobId}/files`, token, { path: "src/app.ts", content: "" });
    expect(empty.status).toBe(400);

    const other = await tokenFor("team-save-intruder");
    const leak = await call("POST", `/projects/save-3/jobs/${jobId}/files`, other, {
      path: "src/app.ts",
      content: "export {};",
    });
    expect(leak.status).toBe(404);
  });

  it("restores the project and its latest files job after a reload", async () => {
    const { token, jobId } = await finishedJob("team-restore", "restore-1");
    const project = await call("GET", "/projects/restore-1", token);
    expect(project.status).toBe(200);
    expect(project.body).toMatchObject({
      id: "restore-1",
      filesJobId: jobId,
      plan: { files: expect.any(Array) },
    });

    const job = await call("GET", `/projects/restore-1/jobs/${jobId}`, token);
    expect(job.body).toMatchObject({ result: { files: expect.arrayContaining([expect.objectContaining({ path: "src/app.ts" })]) } });
  });

  it("does not show another team's project", async () => {
    await finishedJob("team-restore-owner", "restore-2");
    const other = await tokenFor("team-restore-stranger");
    const res = await call("GET", "/projects/restore-2", other);
    expect(res.status).toBe(404);
  });

  it("lists the team's projects and serves the latest code", async () => {
    const { token, jobId } = await finishedJob("team-list", "list-1");
    await call("POST", "/projects/list-2/discover/message", token, { message: "Another idea" });

    const list = await call("GET", "/projects", token);
    expect(list.status).toBe(200);
    const projects = list.body?.["projects"] as Array<{ id: string; hasCode: boolean }>;
    expect(projects.map((p) => p.id).sort()).toEqual(["list-1", "list-2"]);
    expect(projects.find((p) => p.id === "list-1")).toMatchObject({ hasCode: true });

    const code = await call("GET", "/projects/list-1/code", token);
    expect(code.status).toBe(200);
    expect(code.body).toMatchObject({ jobId, files: expect.arrayContaining([{ path: "src/app.ts", content: "export {};" }]) });

    const none = await call("GET", "/projects/list-2/code", token);
    expect(none.status).toBe(404);
  });

  it("keeps one team's projects out of another team's list", async () => {
    await finishedJob("team-list-owner", "list-3");
    const other = await tokenFor("team-list-stranger");
    const list = await call("GET", "/projects", other);
    expect(list.body?.["projects"]).toEqual([]);
  });

  it("changes saved code as a new job and keeps the old one", async () => {
    const { token, jobId } = await finishedJob("team-refine", "refine-1");
    const change = await call("POST", `/projects/refine-1/jobs/${jobId}/refine`, token, { instruction: "add a comment" });
    expect(change.status).toBe(202);
    const newJobId = change.body?.["jobId"] as string;
    await drainJobs();

    const updated = await call("GET", `/projects/refine-1/jobs/${newJobId}`, token);
    expect(updated.body).toMatchObject({ status: "succeeded", result: { files: expect.arrayContaining([{ path: "src/app.ts", content: "export {};" }]) } });
    const project = await call("GET", "/projects/refine-1", token);
    expect(project.body).toMatchObject({ filesJobId: newJobId, framework: "flask" });
    const original = await call("GET", `/projects/refine-1/jobs/${jobId}`, token);
    expect(original.status).toBe(200);
  });

  it("has no starter for a Python framework", async () => {
    const { token } = await finishedJob("team-starter", "starter-1");
    const res = await call("POST", "/projects/starter-1/clone", token, {});
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "starter_not_available" });
  });

  it("refuses an empty change and an unknown framework", async () => {
    const { token, jobId } = await finishedJob("team-refine-2", "refine-2");
    const empty = await call("POST", `/projects/refine-2/jobs/${jobId}/refine`, token, { instruction: "   " });
    expect(empty.status).toBe(400);
    const plan = await call("POST", "/projects/refine-2/generate/plan", token, { framework: "cobol" });
    expect(plan.status).toBe(400);
  });
});
