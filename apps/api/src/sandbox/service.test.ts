import { describe, expect, it } from "vitest";
import { ApiError } from "../http/errors.js";
import { readRun, RUN_TTL_MS, startRun, sweepExpiredRuns, type SandboxDeps, type SandboxTasks } from "./service.js";

function fakeDeps(options: { startFails?: boolean } = {}) {
  let clock = Date.parse("2026-12-20T10:00:00Z");
  const objects = new Map<string, unknown>();
  const stopped: string[] = [];
  const taskState = new Map<string, string>();
  let counter = 0;

  const tasks: SandboxTasks = {
    async start() {
      if (options.startFails) throw new Error("ecs down");
      counter += 1;
      const arn = `arn:task/${counter}`;
      taskState.set(arn, "RUNNING");
      return arn;
    },
    async stop(arn) {
      stopped.push(arn);
      taskState.set(arn, "STOPPED");
    },
    async describe(arn) {
      return { lastStatus: taskState.get(arn) ?? "STOPPED", stoppedReason: "Essential container exited" };
    },
  };

  const deps: SandboxDeps = {
    objects: {
      async putJson(key, value) {
        objects.set(key, JSON.parse(JSON.stringify(value)));
      },
      async putText(key, text) {
        objects.set(key, text);
      },
      async getJson(key) {
        return objects.has(key) ? structuredClone(objects.get(key)) : null;
      },
      async presignGet(key) {
        return `https://s3.test/get/${key}`;
      },
      async presignPut(key) {
        return `https://s3.test/put/${key}`;
      },
      async listKeys(prefix) {
        return [...objects.keys()].filter((k) => k.startsWith(prefix));
      },
      async deletePrefix(prefix) {
        for (const k of [...objects.keys()]) if (k.startsWith(prefix)) objects.delete(k);
      },
    },
    tasks,
    now: () => new Date(clock),
    newId: () => `run-${counter + 1}-${objects.size}`,
    log: () => undefined,
  };
  return {
    deps,
    objects,
    stopped,
    taskState,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const files = [{ path: "src/index.js", content: 'console.log("hi")' }];
const scope = { teamId: "team-a", projectId: "p-1" };

describe("sandbox run lifecycle", () => {
  it("starts a run with presigned URLs and reports it as running", async () => {
    const env = fakeDeps();
    const run = await startRun(env.deps, { ...scope, jobId: "job-1", files });
    expect(run.status).toBe("running");
    expect(run.expiresAt).toBe(new Date(Date.parse(run.createdAt) + RUN_TTL_MS).toISOString());
    expect(await readRun(env.deps, { ...scope, runId: run.id })).toMatchObject({ id: run.id, status: "running" });
  });

  it("returns the result once the runner uploads it", async () => {
    const env = fakeDeps();
    const run = await startRun(env.deps, { ...scope, jobId: "job-1", files });
    env.objects.set(`sandbox/team-a/p-1/${run.id}/result.json`, {
      exitCode: 0,
      timedOut: false,
      durationMs: 1200,
      logs: "ok",
      error: null,
    });
    const done = await readRun(env.deps, { ...scope, runId: run.id });
    expect(done).toMatchObject({ status: "finished", result: { exitCode: 0, logs: "ok" } });
  });

  it("marks the run failed when the task stops without a result", async () => {
    const env = fakeDeps();
    const run = await startRun(env.deps, { ...scope, jobId: "job-1", files });
    env.taskState.set(`arn:task/1`, "STOPPED");
    expect(await readRun(env.deps, { ...scope, runId: run.id })).toMatchObject({
      status: "failed",
      error: "task_stopped_without_result",
    });
  });

  it("stops the task and deletes everything after 30 minutes", async () => {
    const env = fakeDeps();
    const run = await startRun(env.deps, { ...scope, jobId: "job-1", files });
    env.advance(RUN_TTL_MS + 1000);
    const expired = await readRun(env.deps, { ...scope, runId: run.id });
    expect(expired?.status).toBe("expired");
    expect(env.stopped).toEqual(["arn:task/1"]);
    expect([...env.objects.keys()].some((k) => k.includes(run.id))).toBe(false);
    expect(await readRun(env.deps, { ...scope, runId: run.id })).toBeNull();
  });

  it("hides a run from another team or project", async () => {
    const env = fakeDeps();
    const run = await startRun(env.deps, { ...scope, jobId: "job-1", files });
    expect(await readRun(env.deps, { teamId: "team-b", projectId: "p-1", runId: run.id })).toBeNull();
    expect(await readRun(env.deps, { teamId: "team-a", projectId: "p-2", runId: run.id })).toBeNull();
  });

  it("sweeps only the runs past their time", async () => {
    const env = fakeDeps();
    await startRun(env.deps, { ...scope, jobId: "job-1", files });
    env.advance(10 * 60 * 1000);
    const second = await startRun(env.deps, { ...scope, jobId: "job-2", files });
    env.advance(25 * 60 * 1000);
    expect(await sweepExpiredRuns(env.deps)).toBe(1);
    expect(await readRun(env.deps, { ...scope, runId: second.id })).toMatchObject({ status: "running" });
  });

  it("rejects unsafe paths and oversized workspaces before starting anything", async () => {
    const env = fakeDeps();
    await expect(startRun(env.deps, { ...scope, jobId: "j", files: [{ path: "../x", content: "" }] })).rejects.toMatchObject({
      code: "unsafe_file_path",
    });
    const big = [{ path: "big.txt", content: "x".repeat(5 * 1024 * 1024 + 1) }];
    await expect(startRun(env.deps, { ...scope, jobId: "j", files: big })).rejects.toBeInstanceOf(ApiError);
    expect(env.taskState.size).toBe(0);
  });

  it("reports a clear error when the task cannot start", async () => {
    const env = fakeDeps({ startFails: true });
    await expect(startRun(env.deps, { ...scope, jobId: "j", files })).rejects.toMatchObject({
      status: 502,
      code: "sandbox_start_failed",
    });
  });
});
