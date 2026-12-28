import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuthenticator } from "../http/auth.js";
import { createApiServer } from "../server.js";
import { createLocalDependencies, type Dependencies } from "../composition.js";
import { createLlmService, type ModelInvoker } from "../agent/llm-service.js";
import { createMemoryFileStore, createMemoryProjectStore } from "../store/memory.js";
import { createMemoryJobQueue } from "../jobs/queue.js";
import type { FileStore } from "../store/types.js";
import { DEFAULT_RULES_PATH, loadArchitectureRules } from "../design/rules/load.js";
import { parseFeatureFlags } from "../config/feature-flags.js";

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

const addCache = {
  reply: "Added a cache in front of the data store.",
  ops: [
    { op: "add_component", component: { id: "cache", name: "Read cache", type: "cache", technology: "ElastiCache", costMonthlyUsd: 15 } },
    { op: "add_connection", connection: { id: "c-api-cache", from: "api", to: "cache", protocol: "TCP" } },
  ],
  explanation: "Cuts read latency.",
  tradeoffs: ["Cache invalidation"],
  costDelta: "+$15/mo (est.)",
  questions: [],
};

/** Canned model answers, keyed by tool name. Each test can replace the design patch answer. */
let patchAnswer: unknown = addCache;
/** How many upcoming model calls should fail. The LLM service retries once, so 2 fails the whole call. */
let failCalls = 0;
const invoke: ModelInvoker = async (req) => {
  if (failCalls > 0) {
    failCalls--;
    throw new Error("throttled");
  }
  if (req.toolName === "emit_design_patch") return { toolInput: patchAnswer, inputTokens: 10, outputTokens: 5 };
  throw new Error(`no canned answer for ${req.toolName}`);
};

const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), alg: "RS256", kid: "test-key" };
const keys = createLocalJWKSet({ keys: [jwk] });

async function tokenFor(teamId: string): Promise<string> {
  return new SignJWT({ [TEAM_CLAIM]: teamId })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(ISS)
    .setAudience(AUD)
    .setSubject("user-1")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);
}

/** A file store that remembers every key written, so tests can check the training log. */
function spyFiles(): FileStore & { keys: string[] } {
  const inner = createMemoryFileStore();
  const keys: string[] = [];
  return {
    keys,
    async put(key, value) {
      keys.push(key);
      await inner.put(key, value);
    },
    get: inner.get,
  };
}

let deps: Dependencies;
let files: ReturnType<typeof spyFiles>;
let server: Server;
let baseUrl = "";
let flagsOn = true;

/** Builds dependencies with their own file spy, so each server's writes are checked against its own spy. */
function freshDeps(collaborativeDesign: boolean): { deps: Dependencies; files: ReturnType<typeof spyFiles> } {
  const spy = spyFiles();
  const built = createLocalDependencies({
    store: createMemoryProjectStore(),
    files: spy,
    queue: createMemoryJobQueue(),
    llm: createLlmService({ invoke, log: () => undefined }),
    authenticator: createAuthenticator({ issuer: ISS, audience: AUD, teamClaim: TEAM_CLAIM }, keys),
    flags: parseFeatureFlags({ collaborativeDesign }),
    designRules: loadArchitectureRules(DEFAULT_RULES_PATH),
  });
  return { deps: built, files: spy };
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
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("ndjson")) {
    const events = text.split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l) as Record<string, unknown>);
    return { status: res.status, events, body: null as Record<string, unknown> | null };
  }
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null, events: [] as Record<string, unknown>[] };
}

async function seedProject(projectId: string, teamId = "team-a") {
  await deps.store.putProject({
    id: projectId,
    teamId,
    name: spec.name,
    discovery: { history: [], specDraft: {}, isComplete: true },
    spec,
    adrs: [],
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
}

beforeAll(async () => {
  const made = freshDeps(true);
  files = made.files;
  await startServer(made.deps);
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});

beforeEach(() => {
  patchAnswer = addCache;
  failCalls = 0;
});

describe("collaborative design routes", () => {
  it("a design with the flag off has no endpoints", async () => {
    const offServer = createApiServer({ deps: freshDeps(false).deps });
    await new Promise<void>((resolve) => offServer.listen(0, "127.0.0.1", () => resolve()));
    const url = `http://127.0.0.1:${(offServer.address() as AddressInfo).port}`;
    try {
      const res = await fetch(`${url}/projects/p1/design`, { headers: { authorization: "Bearer x" } });
      expect(res.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => offServer.close(() => resolve()));
    }
  });

  it("returns { design: null } before the design is started", async () => {
    await seedProject("p-empty");
    const res = await call("GET", "/projects/p-empty/design", await tokenFor("team-a"));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ design: null, version: null });
  });

  it("refuses to start a design before the spec is finalized", async () => {
    await deps.store.putProject({
      id: "p-nospec",
      teamId: "team-a",
      name: "Untitled",
      discovery: { history: [], specDraft: {}, isComplete: false },
      adrs: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const res = await call("POST", "/projects/p-nospec/design/start", await tokenFor("team-a"), {});
    expect(res.status).toBe(409);
    expect(res.body?.["error"]).toBe("spec_not_finalized");
  });

  it("starts version 1 from the rules, once, and logs the start", async () => {
    await seedProject("p-start");
    const token = await tokenFor("team-a");
    const first = await call("POST", "/projects/p-start/design/start", token, {});
    expect(first.status).toBe(201);
    const version = first.body?.["version"] as { version: number; source: string; status: string; basedOn: unknown };
    expect(version).toMatchObject({ version: 1, source: "rules", status: "draft", basedOn: null });
    expect((first.body?.["design"] as { rev: number }).rev).toBe(1);

    const again = await call("POST", "/projects/p-start/design/start", token, {});
    expect(again.status).toBe(200);
    const listed = await call("GET", "/projects/p-start/design/versions", token);
    expect(listed.body?.["versions"]).toHaveLength(1);
    expect(files.keys.some((k) => k.includes("/design-training/p-start/") && k.includes("design.start"))).toBe(true);
  });

  it("streams a reply and a proposal, and keeps the proposal pending until it is decided", async () => {
    await seedProject("p-msg");
    const token = await tokenFor("team-a");
    await call("POST", "/projects/p-msg/design/start", token, {});

    const res = await call("POST", "/projects/p-msg/design/message", token, { message: "Add a cache for reads" });
    expect(res.status).toBe(200);
    expect(res.events.map((e) => e["type"])).toEqual(["status", "reply", "proposal", "done"]);
    const proposal = res.events[2]?.["proposal"] as { id: string; baseVersion: number; validation: { valid: boolean } };
    expect(proposal.baseVersion).toBe(1);
    expect(proposal.validation.valid).toBe(true);

    const state = await call("GET", "/projects/p-msg/design", token);
    expect((state.body?.["design"] as { pendingProposal: { id: string } }).pendingProposal.id).toBe(proposal.id);

    const blocked = await call("POST", "/projects/p-msg/design/message", token, { message: "Another change" });
    expect(blocked.status).toBe(409);
    expect(blocked.body?.["error"]).toBe("proposal_pending");
  });

  it("applies a proposal as a new version and keeps the old one", async () => {
    await seedProject("p-apply");
    const token = await tokenFor("team-a");
    await call("POST", "/projects/p-apply/design/start", token, {});
    const msg = await call("POST", "/projects/p-apply/design/message", token, { message: "Add a cache" });
    const proposalId = (msg.events[2]?.["proposal"] as { id: string }).id;

    const applied = await call("POST", "/projects/p-apply/design/apply", token, { proposalId });
    expect(applied.status).toBe(200);
    expect(applied.body?.["version"]).toMatchObject({ version: 2, source: "patch", basedOn: 1 });
    expect((applied.body?.["design"] as { pendingProposal: unknown }).pendingProposal).toBeNull();

    const v1 = await call("GET", "/projects/p-apply/design/versions/1", token);
    const v1Content = v1.body?.["content"] as { components: unknown[] };
    expect(v1Content.components.map((c) => (c as { id: string }).id)).not.toContain("cache");

    const again = await call("POST", "/projects/p-apply/design/apply", token, { proposalId });
    expect(again.status).toBe(409);
    expect(again.body?.["error"]).toBe("no_pending_proposal");
  });

  it("rejects a proposal without changing the design", async () => {
    await seedProject("p-reject");
    const token = await tokenFor("team-a");
    await call("POST", "/projects/p-reject/design/start", token, {});
    const msg = await call("POST", "/projects/p-reject/design/message", token, { message: "Add a cache" });
    const proposalId = (msg.events[2]?.["proposal"] as { id: string }).id;

    const rejected = await call("POST", "/projects/p-reject/design/reject", token, { proposalId });
    expect(rejected.status).toBe(200);
    expect(rejected.body?.["version"]).toMatchObject({ version: 1 });
    expect((rejected.body?.["design"] as { currentVersion: number }).currentVersion).toBe(1);
    expect(files.keys.some((k) => k.includes("/p-reject/") && k.includes("design.decision"))).toBe(true);
  });

  it("shows a proposal that breaks a hard rule, and will not apply it", async () => {
    await seedProject("p-hard");
    const token = await tokenFor("team-a");
    await call("POST", "/projects/p-hard/design/start", token, {});
    patchAnswer = { ...addCache, ops: [{ op: "update_component", component: { id: "db", public: true } }] };
    const msg = await call("POST", "/projects/p-hard/design/message", token, { message: "Expose the database" });
    const proposal = msg.events[2]?.["proposal"] as { id: string; validation: { valid: boolean; violations: string[] } };
    expect(proposal.validation.valid).toBe(false);
    expect(proposal.validation.violations.join(" ")).toMatch(/must not be reachable from the internet/);

    const applied = await call("POST", "/projects/p-hard/design/apply", token, { proposalId: proposal.id });
    expect(applied.status).toBe(409);
    expect(applied.body?.["error"]).toBe("proposal_invalid");
    expect(applied.body?.["details"]).toMatchObject({ violations: expect.any(Array) });
  });

  it("does not apply a patch whose op cannot apply (unknown component)", async () => {
    await seedProject("p-ghost");
    const token = await tokenFor("team-a");
    await call("POST", "/projects/p-ghost/design/start", token, {});
    patchAnswer = { ...addCache, ops: [{ op: "remove_component", id: "ghost" }] };
    const msg = await call("POST", "/projects/p-ghost/design/message", token, { message: "Remove ghost" });
    const proposal = msg.events[2]?.["proposal"] as { id: string; validation: { valid: boolean } };
    expect(proposal.validation.valid).toBe(false);
    expect((await call("POST", "/projects/p-ghost/design/apply", token, { proposalId: proposal.id })).status).toBe(409);
  });

  it("streams a question-only answer with no proposal", async () => {
    await seedProject("p-question");
    const token = await tokenFor("team-a");
    await call("POST", "/projects/p-question/design/start", token, {});
    patchAnswer = { reply: "The API reads from the data store.", ops: [], explanation: "No change.", tradeoffs: [], costDelta: "$0", questions: [] };
    const res = await call("POST", "/projects/p-question/design/message", token, { message: "How do reads work?" });
    expect(res.events.map((e) => e["type"])).toEqual(["status", "reply", "done"]);
    expect((await call("GET", "/projects/p-question/design", token)).body?.["design"]).toMatchObject({ pendingProposal: null });
  });

  it("ends a failed stream with an error event, not a broken response", async () => {
    await seedProject("p-fail");
    const token = await tokenFor("team-a");
    await call("POST", "/projects/p-fail/design/start", token, {});
    failCalls = 2; // both attempts fail, so the LLM call gives up
    const res = await call("POST", "/projects/p-fail/design/message", token, { message: "Add a cache" });
    expect(res.status).toBe(200);
    const last = res.events[res.events.length - 1];
    expect(last).toMatchObject({ type: "error", error: "llm_model_error" });
  });

  it("refuses a message that contains an AWS key", async () => {
    await seedProject("p-secret");
    const token = await tokenFor("team-a");
    await call("POST", "/projects/p-secret/design/start", token, {});
    const res = await call("POST", "/projects/p-secret/design/message", token, { message: "use AKIAABCDEFGHIJKLMNOP" });
    expect(res.status).toBe(400);
    expect(res.body?.["error"]).toBe("secret_rejected");
  });

  it("undo restores the previous version's content as a new version", async () => {
    await seedProject("p-undo");
    const token = await tokenFor("team-a");
    await call("POST", "/projects/p-undo/design/start", token, {});
    const msg = await call("POST", "/projects/p-undo/design/message", token, { message: "Add a cache" });
    await call("POST", "/projects/p-undo/design/apply", token, { proposalId: (msg.events[2]?.["proposal"] as { id: string }).id });

    const undone = await call("POST", "/projects/p-undo/design/undo", token, {});
    expect(undone.status).toBe(200);
    expect(undone.body?.["version"]).toMatchObject({ version: 3, source: "undo", basedOn: 2 });
    const content = (undone.body?.["version"] as { content: { components: Array<{ id: string }> } }).content;
    expect(content.components.map((c) => c.id)).not.toContain("cache");

    const all = await call("GET", "/projects/p-undo/design/versions", token);
    expect((all.body?.["versions"] as unknown[]).length).toBe(3);
  });

  it("undo is refused on the first version", async () => {
    await seedProject("p-first");
    const token = await tokenFor("team-a");
    await call("POST", "/projects/p-first/design/start", token, {});
    const res = await call("POST", "/projects/p-first/design/undo", token, {});
    expect(res.status).toBe(409);
    expect(res.body?.["error"]).toBe("nothing_to_undo");
  });

  it("finalize is blocked by a pending proposal, then locks the design and writes ADRs", async () => {
    await seedProject("p-final");
    const token = await tokenFor("team-a");
    await call("POST", "/projects/p-final/design/start", token, {});
    const msg = await call("POST", "/projects/p-final/design/message", token, { message: "Add a cache" });
    const proposalId = (msg.events[2]?.["proposal"] as { id: string }).id;

    const blocked = await call("POST", "/projects/p-final/design/finalize", token, {});
    expect(blocked.status).toBe(409);
    expect(blocked.body?.["error"]).toBe("checklist_failed");
    const items = (blocked.body?.["details"] as { items: Array<{ id: string; passed: boolean }> }).items;
    expect(items.find((i) => i.id === "no-pending-proposal")?.passed).toBe(false);

    await call("POST", "/projects/p-final/design/apply", token, { proposalId });
    const done = await call("POST", "/projects/p-final/design/finalize", token, {});
    expect(done.status).toBe(200);
    expect(done.body?.["version"]).toMatchObject({ status: "final", source: "finalize" });
    expect((done.body?.["adrs"] as unknown[]).length).toBeGreaterThan(0);

    const project = await deps.store.getProject("team-a", "p-final");
    expect(project?.adrs.length).toBeGreaterThan(0);
    expect(project?.adrs[0]?.optionId).toMatch(/^design-v\d+$/);

    const after = await call("POST", "/projects/p-final/design/message", token, { message: "Change it again" });
    expect(after.status).toBe(409);
    expect(after.body?.["error"]).toBe("design_final");
  });

  it("keeps teams apart", async () => {
    await seedProject("p-private", "team-a");
    const res = await call("GET", "/projects/p-private/design", await tokenFor("team-b"));
    expect(res.status).toBe(404);
  });

  it("refuses a project id that would break the storage key", async () => {
    const res = await call("GET", "/projects/bad%23id/design", await tokenFor("team-a"));
    expect(res.status).toBe(400);
    expect(res.body?.["error"]).toBe("invalid_project_id");
  });
});
