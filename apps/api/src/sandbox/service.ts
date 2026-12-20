import type { GenerateFilesResult } from "@architect/shared";
import { ApiError } from "../http/errors.js";
import { SAFE_PATH } from "../jobs/worker.js";
import { RUNNER_SCRIPT } from "./runner-script.js";

// A sandbox run executes generated code in a temporary Fargate task. Each run lives for 30 minutes.
// After that the task is stopped and every object of the run is deleted. Nothing runs on the API host.

export const RUN_TTL_MS = 30 * 60 * 1000;
export const MAX_WORKSPACE_BYTES = 5 * 1024 * 1024;
const URL_TTL_SECONDS = 30 * 60;

export type RunStatus = "running" | "finished" | "failed" | "expired";

export interface RunRecord {
  id: string;
  teamId: string;
  projectId: string;
  jobId: string;
  status: RunStatus;
  taskArn?: string;
  createdAt: string;
  expiresAt: string;
  error?: string;
}

export interface RunResult {
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  logs: string;
  error: string | null;
}

export interface SandboxObjects {
  putJson(key: string, value: unknown): Promise<void>;
  putText(key: string, text: string, contentType: string): Promise<void>;
  getJson(key: string): Promise<unknown | null>;
  presignGet(key: string, expiresInSeconds: number): Promise<string>;
  presignPut(key: string, expiresInSeconds: number): Promise<string>;
  listKeys(prefix: string): Promise<string[]>;
  deletePrefix(prefix: string): Promise<void>;
}

export interface SandboxTasks {
  start(input: { workspaceUrl: string; resultUrl: string; runnerUrl: string; runId: string }): Promise<string>;
  stop(taskArn: string, reason: string): Promise<void>;
  describe(taskArn: string): Promise<{ lastStatus: string; stoppedReason?: string }>;
}

export interface SandboxDeps {
  objects: SandboxObjects;
  tasks: SandboxTasks;
  now: () => Date;
  newId: () => string;
  log: (entry: Record<string, unknown>) => void;
}

export interface RunView {
  id: string;
  status: RunStatus;
  createdAt: string;
  expiresAt: string;
  result?: RunResult;
  error?: string;
}

const runPrefix = (teamId: string, projectId: string, runId: string) => `sandbox/${teamId}/${projectId}/${runId}/`;
const runKey = (prefix: string) => `${prefix}run.json`;
const resultKey = (prefix: string) => `${prefix}result.json`;

function view(record: RunRecord, result?: RunResult): RunView {
  return {
    id: record.id,
    status: record.status,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    ...(result ? { result } : {}),
    ...(record.error ? { error: record.error } : {}),
  };
}

/** Checks the paths and size of the files before anything is stored or started. */
export function validateWorkspace(files: GenerateFilesResult["files"]): void {
  let bytes = 0;
  for (const file of files) {
    if (!SAFE_PATH.test(file.path)) throw new ApiError(400, "unsafe_file_path");
    bytes += Buffer.byteLength(file.content, "utf8");
  }
  if (bytes > MAX_WORKSPACE_BYTES) throw new ApiError(413, "workspace_too_large");
}

/** Starts a run for the given files. The run record is saved before the task starts, so a failure is visible. */
export async function startRun(
  deps: SandboxDeps,
  input: { teamId: string; projectId: string; jobId: string; files: GenerateFilesResult["files"] },
): Promise<RunView> {
  validateWorkspace(input.files);
  const now = deps.now();
  const id = deps.newId();
  const prefix = runPrefix(input.teamId, input.projectId, id);
  const record: RunRecord = {
    id,
    teamId: input.teamId,
    projectId: input.projectId,
    jobId: input.jobId,
    status: "running",
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + RUN_TTL_MS).toISOString(),
  };

  await deps.objects.putJson(`${prefix}workspace.json`, { files: input.files });
  await deps.objects.putText(`${prefix}runner.mjs`, RUNNER_SCRIPT, "text/javascript");
  await deps.objects.putJson(runKey(prefix), record);

  try {
    record.taskArn = await deps.tasks.start({
      runId: id,
      workspaceUrl: await deps.objects.presignGet(`${prefix}workspace.json`, URL_TTL_SECONDS),
      runnerUrl: await deps.objects.presignGet(`${prefix}runner.mjs`, URL_TTL_SECONDS),
      resultUrl: await deps.objects.presignPut(resultKey(prefix), URL_TTL_SECONDS),
    });
  } catch (err) {
    deps.log({ event: "sandbox_start_failed", runId: id, errorName: (err as Error)?.name ?? "unknown" });
    record.status = "failed";
    record.error = "sandbox_start_failed";
    await deps.objects.putJson(runKey(prefix), record);
    throw new ApiError(502, "sandbox_start_failed", "The sandbox could not start. Try again in a moment.");
  }

  await deps.objects.putJson(runKey(prefix), record);
  deps.log({ event: "sandbox_run_started", runId: id, projectId: input.projectId, files: input.files.length });
  return view(record);
}

/**
 * Returns the run's status. A run past its 30 minutes is torn down here, and the response says so.
 * Only the run's own team and project can read it.
 */
export async function readRun(
  deps: SandboxDeps,
  input: { teamId: string; projectId: string; runId: string },
): Promise<RunView | null> {
  const prefix = runPrefix(input.teamId, input.projectId, input.runId);
  const record = (await deps.objects.getJson(runKey(prefix))) as RunRecord | null;
  if (!record || record.teamId !== input.teamId || record.projectId !== input.projectId) return null;

  if (record.status === "expired") return view(record);
  if (deps.now().getTime() >= Date.parse(record.expiresAt)) return teardown(deps, record);

  const result = (await deps.objects.getJson(resultKey(prefix))) as RunResult | null;
  if (record.status === "running") {
    if (result) {
      record.status = "finished";
      await deps.objects.putJson(runKey(prefix), record);
      return view(record, result);
    }
    if (record.taskArn) {
      const task = await deps.tasks.describe(record.taskArn);
      if (task.lastStatus === "STOPPED") {
        record.status = "failed";
        record.error = "task_stopped_without_result";
        await deps.objects.putJson(runKey(prefix), record);
        deps.log({ event: "sandbox_run_stopped", runId: record.id, stoppedReason: task.stoppedReason ?? null });
      }
    }
    return view(record);
  }
  return view(record, result ?? undefined);
}

/** Stops the task and deletes every object of the run. The record is kept as "expired" only until the next sweep. */
async function teardown(deps: SandboxDeps, record: RunRecord): Promise<RunView> {
  const prefix = runPrefix(record.teamId, record.projectId, record.id);
  if (record.taskArn && record.status === "running") {
    try {
      await deps.tasks.stop(record.taskArn, "sandbox run reached its 30 minute limit");
    } catch (err) {
      deps.log({ event: "sandbox_stop_failed", runId: record.id, errorName: (err as Error)?.name ?? "unknown" });
    }
  }
  await deps.objects.deletePrefix(prefix);
  deps.log({ event: "sandbox_run_expired", runId: record.id });
  return view({ ...record, status: "expired" });
}

/** Tears down every run past its time. Called on a timer by the server. Returns how many runs were removed. */
export async function sweepExpiredRuns(deps: SandboxDeps): Promise<number> {
  const keys = await deps.objects.listKeys("sandbox/");
  let removed = 0;
  for (const key of keys.filter((k) => k.endsWith("/run.json"))) {
    const record = (await deps.objects.getJson(key)) as RunRecord | null;
    if (!record || deps.now().getTime() < Date.parse(record.expiresAt)) continue;
    await teardown(deps, record);
    removed += 1;
  }
  return removed;
}
