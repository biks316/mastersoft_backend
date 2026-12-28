import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  AnalyzeIncidentInputSchema,
  AnalyzeIncidentOutputSchema,
  DesignAdrInputSchema,
  DesignAdrOutputSchema,
  DesignOptionsOutputSchema,
  DiscoverFinalizeOutputSchema,
  DiscoverMessageInputSchema,
  DiscoverMessageOutputSchema,
  ExplainDiffInputSchema,
  ExplainDiffOutputSchema,
  GenerateFilesStartOutputSchema,
  GeneratePlanOutputSchema,
  MAX_LARGE_TEXT,
  ObserveSuggestionsOutputSchema,
} from "@architect/shared";
import type { LlmService } from "../agent/llm-service.js";
import { DESIGN_ADR_V1, DESIGN_OPTIONS_V1 } from "../agent/prompts/design.v1.js";
import { DEPLOY_EXPLAIN_DIFF_V1 } from "../agent/prompts/deploy.v1.js";
import { GENERATE_PLAN_V1 } from "../agent/prompts/generate.v1.js";
import { OBSERVE_INCIDENT_V1, OBSERVE_SUGGESTIONS_V1 } from "../agent/prompts/observe.v1.js";
import { DISCOVER_FINALIZE_V1, DISCOVER_MESSAGE_V1 } from "../agent/prompts/discover.v1.js";
import type { Route, RouteContext, RouteResult } from "../http/app.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import type { JobQueue } from "../jobs/queue.js";
import { FRAMEWORK_IDS, frameworkById, springStarterUrl } from "../generation/frameworks.js";
import { loadSpringStarter } from "../generation/starter.js";
import { resultKeyFor } from "../jobs/worker.js";
import { CODE_JOB_KINDS, type FileStore, type JobRecord, type ProjectRecord, type ProjectStore, type StoredAdr } from "../store/types.js";
import type { Principal } from "../http/auth.js";

export interface ProjectRouteDeps {
  store: ProjectStore;
  files: FileStore;
  queue: JobQueue;
  llm: LlmService;
  now?: () => string;
  newId?: () => string;
  /** Downloads a URL's bytes; tests replace it so they never reach start.spring.io. */
  fetchBytes?: (url: string) => Promise<Uint8Array>;
}

const MAX_HISTORY_TURNS = 40;
/** Discovery ends after this many rounds, even if the model still has questions. */
export const MAX_DISCOVERY_ROUNDS = 5;
const ObserveSuggestionsInputSchema = z.object({ metrics: z.string().max(MAX_LARGE_TEXT).optional() });

const PlanInputSchema = z.object({ framework: z.enum(FRAMEWORK_IDS) });
const RefineInputSchema = z.object({ instruction: z.string().trim().min(1).max(2000) });

const SaveGeneratedFileSchema = z.object({
  path: z.string().min(1).max(300),
  content: z.string().min(1).max(200_000),
});

export function parse<S extends z.ZodType>(schema: S, body: unknown): z.output<S> {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw badRequest(
      "invalid_body",
      result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    );
  }
  return result.data;
}

export function principalOf(ctx: RouteContext): Principal {
  if (!ctx.principal) throw new ApiError(401, "unauthorized");
  return ctx.principal;
}

/** Looks up the project inside the caller's team. Another team's project is reported as not found. */
export async function loadProject(deps: { store: ProjectStore }, teamId: string, projectId: string): Promise<ProjectRecord> {
  const project = await deps.store.getProject(teamId, projectId);
  if (!project) throw notFound("project_not_found");
  return project;
}

export function requireSpec(project: ProjectRecord): NonNullable<ProjectRecord["spec"]> {
  if (!project.spec) throw new ApiError(409, "spec_not_finalized");
  return project.spec;
}

function emptyProject(id: string, teamId: string, now: string): ProjectRecord {
  return {
    id,
    teamId,
    name: "Untitled project",
    discovery: { history: [], specDraft: {}, isComplete: false },
    adrs: [],
    updatedAt: now,
  };
}

export function createProjectRoutes(deps: ProjectRouteDeps): Route[] {
  const now = deps.now ?? (() => new Date().toISOString());
  const newId = deps.newId ?? (() => randomUUID());
  const llmMeta = (ctx: RouteContext, teamId: string, projectId: string, operation: string) => ({
    traceId: ctx.traceId,
    teamId,
    projectId,
    operation,
  });

  /** Creates a job, stores its input, and queues it. The caller gets the job id right away. */
  async function startJob(
    kind: JobRecord["kind"],
    teamId: string,
    projectId: string,
    input?: unknown,
  ): Promise<RouteResult> {
    const jobId = newId();
    const inputKey = input === undefined ? undefined : `teams/${teamId}/projects/${projectId}/jobs/${jobId}/input.json`;
    if (inputKey !== undefined) await deps.files.put(inputKey, input);
    const stamp = now();
    const job: JobRecord = {
      id: jobId,
      teamId,
      projectId,
      kind,
      status: "queued",
      ...(inputKey !== undefined ? { inputKey } : {}),
      createdAt: stamp,
      updatedAt: stamp,
    };
    await deps.store.putJob(job);
    await deps.queue.send({ jobId, teamId, projectId, kind });
    return { status: 202, body: GenerateFilesStartOutputSchema.parse({ jobId }) };
  }

  return [
    // 1. discover/message
    {
      method: "POST",
      path: "/projects/:projectId/discover/message",
      auth: true,
      llm: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = ctx.params["projectId"] ?? "";
        const input = parse(DiscoverMessageInputSchema, ctx.body);
        const project = (await deps.store.getProject(teamId, projectId)) ?? emptyProject(projectId, teamId, now());
        if (project.spec) throw new ApiError(409, "spec_already_finalized");

        // Each round adds one user turn and one assistant turn, so this round's number is half the history plus one.
        const round = Math.floor(project.discovery.history.length / 2) + 1;
        const reply = await deps.llm.callStructured({
          schema: DiscoverMessageOutputSchema,
          prompt: DISCOVER_MESSAGE_V1,
          toolName: "reply_to_user",
          toolDescription: "Reply to the user, ask questions, and update the spec draft",
          context: {
            history: project.discovery.history.slice(-MAX_HISTORY_TURNS),
            specDraft: project.discovery.specDraft,
            message: input.message,
            round,
            maxRounds: MAX_DISCOVERY_ROUNDS,
          },
          meta: llmMeta(ctx, teamId, projectId, "discover.message"),
        });

        // The round cap is enforced here, not left to the model: at the last round, discovery ends and no questions are asked.
        const finished = reply.isComplete || round >= MAX_DISCOVERY_ROUNDS;
        const result = { ...reply, isComplete: finished, questions: finished ? [] : reply.questions };

        project.discovery.history.push({ role: "user", text: input.message }, { role: "assistant", text: reply.reply });
        project.discovery.history = project.discovery.history.slice(-MAX_HISTORY_TURNS);
        project.discovery.specDraft = { ...project.discovery.specDraft, ...reply.specDraft };
        project.discovery.isComplete = finished;
        if (reply.specDraft.name) project.name = reply.specDraft.name;
        project.updatedAt = now();
        await deps.store.putProject(project);
        return { status: 200, body: result };
      },
    },

    // 2. discover/finalize
    {
      method: "POST",
      path: "/projects/:projectId/discover/finalize",
      auth: true,
      llm: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = ctx.params["projectId"] ?? "";
        const project = await loadProject(deps, teamId, projectId);
        if (project.spec) throw new ApiError(409, "spec_already_finalized");
        if (!project.discovery.isComplete) throw new ApiError(409, "discovery_incomplete");

        const spec = await deps.llm.callStructured({
          schema: DiscoverFinalizeOutputSchema,
          prompt: DISCOVER_FINALIZE_V1,
          toolName: "emit_spec",
          toolDescription: "Return the final project spec",
          context: { history: project.discovery.history, specDraft: project.discovery.specDraft },
          meta: llmMeta(ctx, teamId, projectId, "discover.finalize"),
        });
        project.spec = spec;
        project.name = spec.name;
        project.updatedAt = now();
        await deps.store.putProject(project);
        return { status: 200, body: spec };
      },
    },

    // 3. design/options
    {
      method: "POST",
      path: "/projects/:projectId/design/options",
      auth: true,
      llm: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = ctx.params["projectId"] ?? "";
        const project = await loadProject(deps, teamId, projectId);
        const spec = requireSpec(project);

        const options = await deps.llm.callStructured({
          schema: DesignOptionsOutputSchema,
          prompt: DESIGN_OPTIONS_V1,
          toolName: "emit_options",
          toolDescription: "Return architecture options with a recommendation",
          context: { spec, adrs: project.adrs },
          meta: llmMeta(ctx, teamId, projectId, "design.options"),
        });
        project.options = options;
        project.updatedAt = now();
        await deps.store.putProject(project);
        return { status: 200, body: options };
      },
    },

    // 4. design/adr
    {
      method: "POST",
      path: "/projects/:projectId/design/adr",
      auth: true,
      llm: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = ctx.params["projectId"] ?? "";
        const input = parse(DesignAdrInputSchema, ctx.body);
        const project = await loadProject(deps, teamId, projectId);
        const spec = requireSpec(project);
        if (!project.options) throw new ApiError(409, "options_missing");
        const option = project.options.options.find((o) => o.id === input.optionId);
        if (!option) throw badRequest("unknown_option");

        const adr = await deps.llm.callStructured({
          schema: DesignAdrOutputSchema,
          prompt: DESIGN_ADR_V1,
          toolName: "emit_adr",
          toolDescription: "Return an Architecture Decision Record",
          context: { spec, option, optionsConsidered: project.options.options.map((o) => o.name) },
          meta: llmMeta(ctx, teamId, projectId, "design.adr"),
        });
        const stored: StoredAdr = { ...adr, id: `adr-${project.adrs.length + 1}`, optionId: option.id };
        project.adrs.push(stored);
        project.updatedAt = now();
        await deps.store.putProject(project);
        return { status: 200, body: stored };
      },
    },

    // 5. generate/plan
    {
      method: "POST",
      path: "/projects/:projectId/generate/plan",
      auth: true,
      llm: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = ctx.params["projectId"] ?? "";
        const project = await loadProject(deps, teamId, projectId);
        const spec = requireSpec(project);
        const input = parse(PlanInputSchema, ctx.body);
        const framework = frameworkById(input.framework);
        if (!framework) throw badRequest("unknown_framework");

        const plan = await deps.llm.callStructured({
          schema: GeneratePlanOutputSchema,
          prompt: GENERATE_PLAN_V1,
          toolName: "emit_plan",
          toolDescription: "Return the file plan",
          context: {
            spec,
            adrs: project.adrs,
            recommended: project.options?.recommendedId ?? null,
            framework: { id: framework.id, label: framework.label, language: framework.language, versions: framework.pins },
          },
          meta: llmMeta(ctx, teamId, projectId, "generate.plan"),
        });
        project.framework = framework.id;
        project.plan = plan;
        project.updatedAt = now();
        await deps.store.putProject(project);
        return { status: 200, body: plan };
      },
    },

    // 6. generate/files (background job)
    {
      method: "POST",
      path: "/projects/:projectId/generate/files",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = ctx.params["projectId"] ?? "";
        const project = await loadProject(deps, teamId, projectId);
        requireSpec(project);
        if (!project.plan) throw new ApiError(409, "plan_missing");
        if (!project.framework) throw new ApiError(409, "framework_missing", "Choose a framework and make the plan first.");
        return startJob("generate.files", teamId, projectId);
      },
    },

    // 6d. change generated code. The change is a new job; the previous code stays saved.
    {
      method: "POST",
      path: "/projects/:projectId/jobs/:jobId/refine",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = ctx.params["projectId"] ?? "";
        const input = parse(RefineInputSchema, ctx.body);
        const source = await deps.store.getJob(teamId, ctx.params["jobId"] ?? "");
        if (!source || source.projectId !== projectId) throw notFound("job_not_found");
        if (!CODE_JOB_KINDS.includes(source.kind) || source.status !== "succeeded" || !source.resultKey) {
          throw new ApiError(409, "code_not_ready", "Write the code first, then change it.");
        }
        return startJob("generate.refine", teamId, projectId, { instruction: input.instruction, sourceJobId: source.id });
      },
    },

    // 6a. the team's projects, for the "Old projects" list
    {
      method: "GET",
      path: "/projects",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projects = await deps.store.listProjects(teamId);
        return {
          status: 200,
          body: {
            projects: projects.map((p) => ({
              id: p.id,
              name: p.name,
              specApproved: p.discovery.isComplete,
              hasPlan: Boolean(p.plan),
              hasCode: Boolean(p.filesJobId),
              updatedAt: p.updatedAt,
            })),
          },
        };
      },
    },

    // 6a. clone the framework's starter project and save it as the project's code (no model call)
    {
      method: "POST",
      path: "/projects/:projectId/clone",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = ctx.params["projectId"] ?? "";
        const project = await loadProject(deps, teamId, projectId);
        const framework = project.framework ? frameworkById(project.framework) : undefined;
        if (!framework?.buildTool) throw new ApiError(409, "starter_not_available");
        const files = await loadSpringStarter(springStarterUrl(framework.buildTool), deps.fetchBytes);
        const jobId = newId();
        const stamp = now();
        const resultKey = resultKeyFor(teamId, projectId, jobId);
        await deps.files.put(resultKey, { files });
        await deps.store.putJob({ id: jobId, teamId, projectId, kind: "generate.files", status: "succeeded", resultKey, createdAt: stamp, updatedAt: stamp });
        await deps.store.putProject({ ...project, filesJobId: jobId, updatedAt: stamp });
        return { status: 200, body: { jobId, framework: framework.id, files } };
      },
    },

    // 6c. the latest generated code for a project, served from storage
    {
      method: "GET",
      path: "/projects/:projectId/code",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = ctx.params["projectId"] ?? "";
        const project = await deps.store.getProject(teamId, projectId);
        if (!project) throw notFound("project_not_found");
        if (!project.filesJobId) throw notFound("code_not_found");
        const job = await deps.store.getJob(teamId, project.filesJobId);
        if (!job || job.status !== "succeeded" || !job.resultKey) throw notFound("code_not_found");
        const result = (await deps.files.get(job.resultKey)) as { files: unknown[] } | null;
        if (!result) throw notFound("code_not_found");
        return { status: 200, body: { jobId: job.id, files: result.files } };
      },
    },

    // 6b. project state, so the UI can restore it after a reload
    {
      method: "GET",
      path: "/projects/:projectId",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const project = await deps.store.getProject(teamId, ctx.params["projectId"] ?? "");
        if (!project) throw notFound("project_not_found");
        return {
          status: 200,
          body: {
            id: project.id,
            name: project.name,
            specApproved: project.discovery.isComplete,
            spec: project.spec ?? null,
            options: project.options ?? null,
            plan: project.plan ?? null,
            framework: project.framework ?? null,
            filesJobId: project.filesJobId ?? null,
          },
        };
      },
    },

    // 7. job status (for endpoints 6 and 8)
    {
      method: "GET",
      path: "/projects/:projectId/jobs/:jobId",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = ctx.params["projectId"] ?? "";
        const job = await deps.store.getJob(teamId, ctx.params["jobId"] ?? "");
        if (!job || job.projectId !== projectId) throw notFound("job_not_found");
        const base = {
          id: job.id,
          kind: job.kind,
          status: job.status,
          ...(job.progress ? { progress: job.progress } : {}),
        };
        if (job.status === "failed") return { status: 200, body: { ...base, error: job.error ?? "job_failed" } };
        if (job.status !== "succeeded" || !job.resultKey) return { status: 200, body: base };
        const result = await deps.files.get(job.resultKey);
        return { status: 200, body: { ...base, result } };
      },
    },

    // 7b. save an edited generated file. Only files already in the job's result can change.
    {
      method: "POST",
      path: "/projects/:projectId/jobs/:jobId/files",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = ctx.params["projectId"] ?? "";
        const input = parse(SaveGeneratedFileSchema, ctx.body);
        const job = await deps.store.getJob(teamId, ctx.params["jobId"] ?? "");
        if (!job || job.projectId !== projectId) throw notFound("job_not_found");
        if (!CODE_JOB_KINDS.includes(job.kind) || job.status !== "succeeded" || !job.resultKey) {
          throw badRequest("job_not_editable");
        }
        const result = (await deps.files.get(job.resultKey)) as { files: Array<{ path: string; content: string }> } | null;
        const target = result?.files.find((f) => f.path === input.path);
        if (!result || !target) throw notFound("file_not_found");
        target.content = input.content;
        await deps.files.put(job.resultKey, result);
        return { status: 200, body: { path: input.path, bytes: Buffer.byteLength(input.content, "utf8") } };
      },
    },

    // 8. deploy/explain-diff
    {
      method: "POST",
      path: "/projects/:projectId/deploy/explain-diff",
      auth: true,
      llm: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = ctx.params["projectId"] ?? "";
        const input = parse(ExplainDiffInputSchema, ctx.body);
        // The project is optional here: the diff can be explained without a finalized spec.
        const project = await deps.store.getProject(teamId, projectId);

        const explanation = await deps.llm.callStructured({
          schema: ExplainDiffOutputSchema,
          prompt: DEPLOY_EXPLAIN_DIFF_V1,
          toolName: "emit_diff_explanation",
          toolDescription: "Explain the CDK diff for the approver",
          context: { spec: project?.spec ?? null, adrs: project?.adrs ?? [], cdkDiff: input.cdkDiff },
          meta: llmMeta(ctx, teamId, projectId, "deploy.explain-diff"),
        });
        return { status: 200, body: explanation };
      },
    },

    // 9. observe/analyze-incident (background job)
    {
      method: "POST",
      path: "/projects/:projectId/observe/analyze-incident",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = ctx.params["projectId"] ?? "";
        const input = parse(AnalyzeIncidentInputSchema, ctx.body);
        const project = await loadProject(deps, teamId, projectId);
        requireSpec(project);
        return startJob("observe.incident", teamId, projectId, input);
      },
    },

    // 10. observe/suggestions
    {
      method: "POST",
      path: "/projects/:projectId/observe/suggestions",
      auth: true,
      llm: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = ctx.params["projectId"] ?? "";
        const input = parse(ObserveSuggestionsInputSchema, ctx.body);
        const project = await loadProject(deps, teamId, projectId);
        const spec = requireSpec(project);

        const suggestions = await deps.llm.callStructured({
          schema: ObserveSuggestionsOutputSchema,
          prompt: OBSERVE_SUGGESTIONS_V1,
          toolName: "emit_suggestions",
          toolDescription: "Return improvement suggestions backed by data",
          context: { spec, adrs: project.adrs, metrics: input.metrics ?? null },
          meta: llmMeta(ctx, teamId, projectId, "observe.suggestions"),
        });
        return { status: 200, body: suggestions };
      },
    },
  ];
}

