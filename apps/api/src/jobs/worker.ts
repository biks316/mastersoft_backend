import { z } from "zod";
import { AnalyzeIncidentOutputSchema, GenerateFilesResultSchema } from "@architect/shared";
import { LlmCallError, type LlmService } from "../agent/llm-service.js";
import { GENERATE_FILE_V1 } from "../agent/prompts/generate.v1.js";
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

const KNOWN_JOB_ERRORS = new Set(["project_not_ready", "plan_missing", "plan_too_large", "unsafe_file_path", "input_missing"]);

// Each file is one model call, so the number of files bounds the time and cost of a job.
export const MAX_FILES_PER_JOB = 40;
const SingleFileSchema = z.object({ content: z.string().min(1).max(60_000) });
// Each earlier file is shown to later calls up to this many characters, to keep the prompt small.
const WRITTEN_PREVIEW_CHARS = 4_000;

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
  // Each update builds on the latest record, so earlier fields such as progress are kept.
  let current: JobRecord = job;
  const setJob = async (patch: Partial<JobRecord>) => {
    current = { ...current, ...patch, updatedAt: now() };
    await deps.store.putJob(current);
  };

  await setJob({ status: "running" });
  try {
    const project = await deps.store.getProject(message.teamId, message.projectId);
    if (!project || !project.spec) throw new Error("project_not_ready");

    const context = { spec: project.spec, adrs: project.adrs };
    let resultKey: string;

    if (job.kind === "generate.files") {
      const plan = project.plan;
      if (!plan) throw new Error("plan_missing");
      if (plan.files.length > MAX_FILES_PER_JOB) throw new Error("plan_too_large");
      const planPaths = plan.files.map((f) => f.path);
      const files: Array<{ path: string; content: string }> = [];
      for (const [index, planned] of plan.files.entries()) {
        if (!SAFE_PATH.test(planned.path)) throw new Error("unsafe_file_path");
        await setJob({ progress: { done: index, total: plan.files.length } });
        const single = await deps.llm.callStructured({
          schema: SingleFileSchema,
          prompt: GENERATE_FILE_V1,
          toolName: "emit_file",
          toolDescription: "Return the complete content of the one file",
          // Files already written, so names, imports and exports stay consistent across files.
          context: {
            ...context,
            file: planned,
            plan: planPaths,
            written: files.map((f) => ({ path: f.path, content: f.content.slice(0, WRITTEN_PREVIEW_CHARS) })),
          },
          // Nova Micro (the stack model) rejects limits at or near 10,000. Stay well under it.
          maxTokens: 8_000,
          meta: { traceId: job.id, teamId: message.teamId, projectId: message.projectId, operation: job.kind },
        });
        files.push({ path: planned.path, content: single.content });
      }
      await setJob({ progress: { done: plan.files.length, total: plan.files.length } });
      const result = GenerateFilesResultSchema.parse({ files });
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
    if (job.kind === "generate.files") {
      // Remember which job holds the code, so the UI can find it again after a page reload.
      const project = await deps.store.getProject(message.teamId, message.projectId);
      if (project) await deps.store.putProject({ ...project, filesJobId: job.id, updatedAt: new Date().toISOString() });
    }
    log({ event: "job_finished", jobId: job.id, teamId: message.teamId, kind: job.kind, outcome: "succeeded", latencyMs: Date.now() - started });
  } catch (error) {
    const code = errorCode(error);
    await setJob({ status: "failed", error: code });
    log({ event: "job_finished", jobId: job.id, teamId: message.teamId, kind: job.kind, outcome: "failed", errorCode: code, latencyMs: Date.now() - started });
  }
}

