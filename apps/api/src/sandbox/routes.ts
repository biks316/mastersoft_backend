import { GenerateFilesResultSchema } from "@architect/shared";
import { z } from "zod";
import type { RouteContext, Route } from "../http/app.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { CODE_JOB_KINDS } from "../store/types.js";
import { frameworkById } from "../generation/frameworks.js";
import type { FileStore, ProjectStore } from "../store/types.js";
import { readRun, startRun, type SandboxDeps } from "./service.js";

export interface SandboxRouteDeps {
  store: ProjectStore;
  files: FileStore;
  /** Missing when the server runs without AWS settings. Sandbox routes then answer 503. */
  sandbox?: SandboxDeps;
}

const StartBody = z.object({ jobId: z.string().min(1).max(100) });

function teamOf(ctx: RouteContext): string {
  if (!ctx.principal) throw new ApiError(401, "unauthorized");
  return ctx.principal.teamId;
}

function sandboxOf(deps: SandboxRouteDeps): SandboxDeps {
  if (!deps.sandbox) throw new ApiError(503, "sandbox_not_configured", "Sandbox runs are not enabled on this server.");
  return deps.sandbox;
}

export function createSandboxRoutes(deps: SandboxRouteDeps): Route[] {
  return [
    {
      method: "POST",
      path: "/projects/:projectId/sandbox/runs",
      auth: true,
      handler: async (ctx) => {
        const teamId = teamOf(ctx);
        const projectId = ctx.params["projectId"] ?? "";
        const sandbox = sandboxOf(deps);

        const parsed = StartBody.safeParse(ctx.body);
        if (!parsed.success) throw badRequest("invalid_body");

        // The files must come from a finished generate.files job of this project and team.
        const job = await deps.store.getJob(teamId, parsed.data.jobId);
        if (!job || job.projectId !== projectId) throw notFound("job_not_found");
        if (!CODE_JOB_KINDS.includes(job.kind) || job.status !== "succeeded" || !job.resultKey) {
          throw new ApiError(409, "files_not_ready", "Write the code first, then run it.");
        }
        // The sandbox only has a Python runner. Refuse other languages before any task starts.
        const project = await deps.store.getProject(teamId, projectId);
        const framework = frameworkById(project?.framework);
        if (!framework?.runnable) {
          throw new ApiError(409, "framework_not_runnable", "Only Python projects (Flask, FastAPI, Django) can run in the sandbox. Java and Node projects are saved but not run yet.");
        }
        const files = GenerateFilesResultSchema.safeParse(await deps.files.get(job.resultKey));
        if (!files.success) throw new ApiError(409, "files_not_ready", "Write the code first, then run it.");

        const run = await startRun(sandbox, { teamId, projectId, jobId: job.id, files: files.data.files });
        return { status: 202, body: run };
      },
    },
    {
      method: "GET",
      path: "/projects/:projectId/sandbox/runs/:runId",
      auth: true,
      handler: async (ctx) => {
        const teamId = teamOf(ctx);
        const projectId = ctx.params["projectId"] ?? "";
        const sandbox = sandboxOf(deps);
        const run = await readRun(sandbox, { teamId, projectId, runId: ctx.params["runId"] ?? "" });
        if (!run) throw notFound("run_not_found");
        return { status: 200, body: run };
      },
    },
  ];
}
