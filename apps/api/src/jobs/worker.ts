import { z } from "zod";
import { AnalyzeIncidentOutputSchema, GenerateFilesResultSchema } from "@architect/shared";
import { LlmCallError, type CallMeta, type LlmService } from "../agent/llm-service.js";
import { GENERATE_FILE_V1, REFINE_FILE_V1, REFINE_PLAN_V1 } from "../agent/prompts/generate.v1.js";
import { finalizeFiles, frameworkById, springStarterUrl, type FrameworkInfo } from "../generation/frameworks.js";
import { pythonProjectHasNoTests, testFilesWithoutTests } from "../generation/test-files.js";
import {
  findUnresolvedImports,
  importedNames,
  moduleNames,
  packageRoot,
  rewriteBrokenRelativeImports,
  type UnresolvedImport,
} from "../generation/local-imports.js";
import { loadSpringStarter, type StarterFile } from "../generation/starter.js";
import { OBSERVE_INCIDENT_V1 } from "../agent/prompts/observe.v1.js";
import type { FileStore, JobRecord, ProjectStore } from "../store/types.js";
import type { JobMessage } from "./queue.js";

export interface WorkerDeps {
  store: ProjectStore;
  files: FileStore;
  llm: LlmService;
  log?: (entry: Record<string, unknown>) => void;
  now?: () => string;
  /** Downloads a starter zip. Tests replace it; production uses fetch. */
  fetchBytes?: (url: string) => Promise<Uint8Array>;
}

const KNOWN_JOB_ERRORS = new Set([
  "project_not_ready",
  "plan_missing",
  "plan_too_large",
  "unsafe_file_path",
  "input_missing",
  "framework_missing",
  "source_missing",
  "unresolved_imports",
  "no_tests",
]);

// Each file is one model call, so the number of files bounds the time and cost of a job.
export const MAX_FILES_PER_JOB = 40;
const SingleFileSchema = z.object({ content: z.string().min(1).max(60_000) });
const RefinePlanSchema = z.object({
  changes: z.array(z.object({ path: z.string().min(1).max(300), purpose: z.string().min(1).max(500) })).max(MAX_FILES_PER_JOB),
});

interface RefineInput {
  instruction: string;
  sourceJobId: string;
}

/** Downloads the Spring Boot starter for a framework; other frameworks have none. */
async function loadStarter(deps: WorkerDeps, framework: FrameworkInfo): Promise<StarterFile[]> {
  if (!framework.buildTool) return [];
  return loadSpringStarter(springStarterUrl(framework.buildTool), deps.fetchBytes);
}
// Each earlier file is shown to later calls up to this many characters, to keep the prompt small.
const WRITTEN_PREVIEW_CHARS = 4_000;

function errorCode(error: unknown): string {
  if (error instanceof LlmCallError) return error.code;
  if (error instanceof Error && KNOWN_JOB_ERRORS.has(error.message)) return error.message;
  return "job_failed";
}

/**
 * Makes every local import in the generated files resolve, in two steps:
 *  1. A module that an import points at but nobody wrote is generated, with the names the imports use as
 *     its contract. Rewriting the importers alone cannot fix this, because the names still need a home.
 *  2. A file that still has a broken import is rewritten once, with the exact broken imports and the list
 *     of modules that exist as feedback.
 * Anything still broken fails the job, so the project never saves code that cannot import its own modules.
 */
async function repairUnresolvedImports(
  llm: Pick<LlmService, "callStructured">,
  input: { files: StarterFile[]; context: Record<string, unknown>; meta: CallMeta; purposeFor: (path: string) => string },
): Promise<StarterFile[]> {
  // Step 0: a broken relative import whose module exists elsewhere is pointed at it, with no model call.
  const byPath = new Map(rewriteBrokenRelativeImports(input.files).map((f) => [f.path, f]));
  const callFile = (path: string, purpose: string, extra: Record<string, unknown>) =>
    llm.callStructured({
      schema: SingleFileSchema,
      prompt: GENERATE_FILE_V1,
      toolName: "emit_file",
      toolDescription: "Return the complete content of the one file",
      context: { ...input.context, file: { path, purpose }, ...extra, projectModules: [...moduleNames([...byPath.keys()])].sort() },
      maxTokens: 8_000,
      meta: input.meta,
    });

  // Step 1: modules that are imported but do not exist.
  // A relative import means a module next to the importer's package root (app/api/x.py -> app/database.py);
  // an absolute import names its own path. Imports outside the project root cannot be created.
  const missing = new Map<string, UnresolvedImport[]>();
  for (const problem of findUnresolvedImports([...byPath.values()])) {
    if (!/^[A-Za-z_][\w.]*$/.test(problem.target)) continue;
    const leaf = problem.target.split(".").pop() ?? "";
    const path = /^\s*from\s*\./.test(problem.statement)
      ? [packageRoot(problem.path), `${leaf}.py`].filter((part) => part.length > 0).join("/")
      : `${problem.target.split(".").join("/")}.py`;
    missing.set(path, [...(missing.get(path) ?? []), problem]);
  }
  for (const [path, importers] of missing) {
    if (!SAFE_PATH.test(path) || byPath.has(path)) continue;
    const names = [...new Set(importers.flatMap((p) => importedNames(p.statement)))];
    try {
      const created = await callFile(path, `Module imported by ${[...new Set(importers.map((p) => p.path))].join(", ")}. It must define: ${names.join(", ")}`, {
        importers: importers.map((p) => ({ path: p.path, statement: p.statement })),
      });
      byPath.set(path, { path, content: created.content });
    } catch (error) {
      if (!(error instanceof LlmCallError)) throw error;
      // Not created; the check below fails the job.
    }
  }

  // A module created above may now be the one a broken import was looking for: point those imports at it.
  for (const file of rewriteBrokenRelativeImports([...byPath.values()])) byPath.set(file.path, file);

  // Step 2: importers that still have a broken import.
  const problems = findUnresolvedImports([...byPath.values()]);
  for (const path of new Set(problems.map((p) => p.path))) {
    const current = byPath.get(path);
    if (!current) continue;
    try {
      const fixed = await callFile(path, input.purposeFor(path), {
        current: current.content,
        importProblems: problems.filter((p) => p.path === path).map((p) => ({ line: p.line, statement: p.statement, target: p.target })),
      });
      byPath.set(path, { path, content: fixed.content });
    } catch (error) {
      if (!(error instanceof LlmCallError)) throw error;
      // Left as it was; the check below fails the job.
    }
  }

  // Step 3: test files with no test function. The sandbox runs pytest, which fails a project with no tests.
  for (const path of testFilesWithoutTests([...byPath.values()])) {
    const current = byPath.get(path);
    if (!current) continue;
    try {
      const fixed = await callFile(path, "Pytest tests for the project: each test is a function named test_*", {
        current: current.content,
        testProblem: "This file defines no test function. Write pytest tests that exercise the project's code.",
      });
      byPath.set(path, { path, content: fixed.content });
    } catch (error) {
      if (!(error instanceof LlmCallError)) throw error;
      // Left as it was; the check below fails the job.
    }
  }

  const repaired = [...byPath.values()];
  if (findUnresolvedImports(repaired).length > 0) throw new Error("unresolved_imports");
  if (pythonProjectHasNoTests(repaired)) throw new Error("no_tests");
  return repaired;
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

    if (job.kind === "generate.files" || job.kind === "generate.refine") {
      const framework = frameworkById(project.framework);
      if (!framework) throw new Error("framework_missing");
      const frameworkContext = { id: framework.id, label: framework.label, language: framework.language, versions: framework.pins };
      const meta = { traceId: job.id, teamId: message.teamId, projectId: message.projectId, operation: job.kind };
      let files: StarterFile[];
      let base: StarterFile[] = [];

      if (job.kind === "generate.files") {
        const plan = project.plan;
        if (!plan) throw new Error("plan_missing");
        if (plan.files.length > MAX_FILES_PER_JOB) throw new Error("plan_too_large");
        base = await loadStarter(deps, framework);
        const planPaths = plan.files.map((f) => f.path);
        const generated: StarterFile[] = [];
        let lastModelError: LlmCallError | undefined;
        for (const [index, planned] of plan.files.entries()) {
          if (!SAFE_PATH.test(planned.path)) throw new Error("unsafe_file_path");
          await setJob({ progress: { done: index, total: plan.files.length } });
          try {
          const single = await deps.llm.callStructured({
            schema: SingleFileSchema,
            prompt: GENERATE_FILE_V1,
            toolName: "emit_file",
            toolDescription: "Return the complete content of the one file",
            // Files already written, so names, imports and exports stay consistent across files.
            context: {
              ...context,
              framework: frameworkContext,
              starterFiles: base.map((f) => f.path),
              file: planned,
              plan: planPaths,
              written: generated.map((f) => ({ path: f.path, content: f.content.slice(0, WRITTEN_PREVIEW_CHARS) })),
            },
            // Nova Micro (the stack model) rejects limits at or near 10,000. Stay well under it.
            maxTokens: 8_000,
            meta,
          });
          generated.push({ path: planned.path, content: single.content });
          } catch (error) {
            // One file the model cannot produce should not discard the starter and the other files.
            if (!(error instanceof LlmCallError)) throw error;
            lastModelError = error;
            log({ event: "file_skipped", jobId: job.id, teamId: message.teamId, path: planned.path, errorCode: error.code, meta: { traceId: job.id } });
          }
        }
        if (generated.length === 0 && lastModelError) throw lastModelError;
        files = await repairUnresolvedImports(deps.llm, {
          files: generated,
          context: { ...context, framework: frameworkContext },
          meta,
          purposeFor: (path) => plan.files.find((f) => f.path === path)?.purpose ?? "Project file",
        });
      } else {
        // Refine: ask which files the change touches, then rewrite each one with the change applied.
        if (!job.inputKey) throw new Error("input_missing");
        const input = (await deps.files.get(job.inputKey)) as RefineInput | null;
        if (!input) throw new Error("input_missing");
        const source = await deps.store.getJob(message.teamId, input.sourceJobId);
        const sourceResult = source?.resultKey ? ((await deps.files.get(source.resultKey)) as { files: StarterFile[] } | null) : null;
        if (!sourceResult) throw new Error("source_missing");
        const current = sourceResult.files;
        const paths = current.map((f) => f.path);
        const plannedChanges = await deps.llm.callStructured({
          schema: RefinePlanSchema,
          prompt: REFINE_PLAN_V1,
          toolName: "emit_changes",
          toolDescription: "List the files to create or change",
          context: { ...context, framework: frameworkContext, instruction: input.instruction, files: paths },
          maxTokens: 2_000,
          meta,
        });
        const changes = plannedChanges.changes.filter((c) => SAFE_PATH.test(c.path));
        const byPath = new Map(current.map((f) => [f.path, f]));
        for (const [index, change] of changes.entries()) {
          await setJob({ progress: { done: index, total: changes.length } });
          const existing = byPath.get(change.path);
          const single = await deps.llm.callStructured({
            schema: SingleFileSchema,
            prompt: REFINE_FILE_V1,
            toolName: "emit_file",
            toolDescription: "Return the complete changed file",
            context: {
              ...context,
              framework: frameworkContext,
              instruction: input.instruction,
              file: change,
              current: existing?.content ?? null,
              files: paths,
            },
            maxTokens: 8_000,
            meta,
          });
          byPath.set(change.path, { path: change.path, content: single.content });
        }
        files = await repairUnresolvedImports(deps.llm, {
          files: [...byPath.values()],
          context: { ...context, framework: frameworkContext },
          meta,
          purposeFor: () => "Apply the change request to this file",
        });
      }

      await setJob({ progress: { done: files.length, total: files.length } });
      const result = GenerateFilesResultSchema.parse({ files: finalizeFiles(base, files, framework) });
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
    if (job.kind === "generate.files" || job.kind === "generate.refine") {
      // Remember which job holds the code, so the UI can find it again after a page reload.
      const project = await deps.store.getProject(message.teamId, message.projectId);
      if (project) await deps.store.putProject({ ...project, filesJobId: job.id, updatedAt: new Date().toISOString() });
    }
    log({ event: "job_finished", jobId: job.id, teamId: message.teamId, kind: job.kind, outcome: "succeeded", latencyMs: Date.now() - started });
  } catch (error) {
    const code = errorCode(error);
    await setJob({ status: "failed", error: code });
    const detail = error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : String(error).slice(0, 300);
    log({ event: "job_finished", jobId: job.id, teamId: message.teamId, kind: job.kind, outcome: "failed", errorCode: code, errorDetail: detail, latencyMs: Date.now() - started });
  }
}

