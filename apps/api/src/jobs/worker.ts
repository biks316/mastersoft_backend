import { AnalyzeIncidentOutputSchema, GenerateFilesResultSchema } from "@architect/shared";
import { LlmCallError, type LlmService } from "../agent/llm-service.js";
import { GENERATE_FILES_V1 } from "../agent/prompts/generate.v1.js";
import { OBSERVE_INCIDENT_V1 } from "../agent/prompts/observe.v1.js";
import type { FileStore, JobRecord, ProjectStore } from "../store/types.js";
import type { JobMessage } from "./queue.js";

export interface WorkerDeps {
  store: ProjectStore;
  files: FileStore;
  llm: LlmService;
  log?: (entry: Record<string, unknown>) => void;
  now?: () => string;
}

const KNOWN_JOB_ERRORS = new Set(["project_not_ready", "plan_missing", "unsafe_file_path", "input_missing"]);

function errorCode(error: unknown): string {
  if (error instanceof LlmCallError) return error.code;
  if (error instanceof Error && KNOWN_JOB_ERRORS.has(error.message)) return error.message;
  return "job_failed";
}

/** Relative paths only: no absolute paths, no "..", no odd characters. */
export const SAFE_PATH = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._\-/]{1,300}$/;

export function resultKeyFor(teamId: string, projectId: string, jobId: string): string {
  return `teams/${teamId}/projects/${projectId}/jobs/${jobId}/result.json`;
}

/**
 * Handles one job message. It is idempotent: a job that is already running or finished is skipped,
 * because SQS delivers at least once. The error stored on the job has a code only, no model output.
 */
export async function processJob(message: JobMessage, deps: WorkerDeps): Promise<void> {
  const now = deps.now ?? (() => new Date().toISOString());
  const log = deps.log ?? ((entry) => console.log(JSON.stringify(entry)));
  const job = await deps.store.getJob(message.teamId, message.jobId);
  if (!job || job.status !== "queued") return;

  const started = Date.now();
  const setJob = (patch: Partial<JobRecord>) =>
    deps.store.putJob({ ...job, ...patch, updatedAt: now() });

  await setJob({ status: "running" });
  try {
    const project = await deps.store.getProject(message.teamId, message.projectId);
    if (!project || !project.spec) throw new Error("project_not_ready");

    const context = { spec: project.spec, adrs: project.adrs };
    let resultKey: string;

    if (job.kind === "generate.files") {
      if (!project.plan) throw new Error("plan_missing");
      const result = await deps.llm.callStructured({
        schema: GenerateFilesResultSchema,
        prompt: GENERATE_FILES_V1,
        toolName: "emit_files",
        toolDescription: "Return the full content of each planned file",
        context: { ...context, plan: project.plan },
        // Nova Micro (the stack model) rejects limits at or near 10,000. Stay well under it.
        maxTokens: 8_000,
        meta: { traceId: job.id, teamId: message.teamId, projectId: message.projectId, operation: job.kind },
      });
      const unsafe = result.files.find((f) => !SAFE_PATH.test(f.path));
      if (unsafe) throw new Error("unsafe_file_path");
      resultKey = resultKeyFor(message.teamId, message.projectId, job.id);
      await deps.files.put(resultKey, result);
    } else {
      if (!job.inputKey) throw new Error("input_missing");
      const input = (await deps.files.get(job.inputKey)) as Record<string, string> | null;
      if (!input) throw new Error("input_missing");
      const result = await deps.llm.callStructured({
        schema: AnalyzeIncidentOutputSchema,
        prompt: OBSERVE_INCIDENT_V1,
        toolName: "emit_incident_analysis",
        toolDescription: "Return the incident analysis",
        context: { ...context, logs: input["logs"], traces: input["traces"], metrics: input["metrics"] },
        meta: { traceId: job.id, teamId: message.teamId, projectId: message.projectId, operation: job.kind },
      });
      resultKey = resultKeyFor(message.teamId, message.projectId, job.id);
      await deps.files.put(resultKey, result);
    }

    await setJob({ status: "succeeded", resultKey });
    log({ event: "job_finished", jobId: job.id, teamId: message.teamId, kind: job.kind, outcome: "succeeded", latencyMs: Date.now() - started });
  } catch (error) {
    const code = errorCode(error);
    await setJob({ status: "failed", error: code });
    log({ event: "job_finished", jobId: job.id, teamId: message.teamId, kind: job.kind, outcome: "failed", errorCode: code, latencyMs: Date.now() - started });
  }
}

