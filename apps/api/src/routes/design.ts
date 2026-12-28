import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  DesignPatchOutputSchema,
  type DesignChecklist,
  type DesignProposal,
  type DesignRecord,
  type DesignVersion,
  type ProjectSpec,
} from "@architect/shared";
import { DESIGN_PATCH_V1 } from "../agent/prompts/design-patch.v1.js";
import type { LlmService } from "../agent/llm-service.js";
import type { Route, RouteContext, RouteResult } from "../http/app.js";
import { ApiError, badRequest, notFound } from "../http/errors.js";
import { assertNoAwsSecrets, SecretRejectedError } from "../security/secret-scan.js";
import { finalizeChecklist, applyOps, validateDesign } from "../design/validate.js";
import type { ArchitectureRules } from "../design/rules/schema.js";
import {
  commitVersion,
  type DesignServiceDeps,
  type DesignState,
  loadDesignState,
  requireDesign,
  startDesign,
} from "../design/service.js";
import { writeTrainingRecord } from "../design/training-log.js";
import type { FileStore, ProjectStore, StoredAdr } from "../store/types.js";
import { loadProject, parse, principalOf, requireSpec } from "./projects.js";

export interface DesignRouteDeps {
  store: ProjectStore;
  files: FileStore;
  llm: LlmService;
  rules: ArchitectureRules;
  now?: () => string;
  newId?: () => string;
}

/** Project ids go into storage keys, so only plain characters are accepted here. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

const DesignMessageInputSchema = z.object({ message: z.string().trim().min(1).max(4000) });
const ProposalDecisionSchema = z.object({ proposalId: z.string().min(1).max(64) });

/** The response shape every design endpoint returns. `design` is null until the design is started. */
function designBody(state: DesignState | null): { design: DesignRecord | null; version: DesignVersion | null } {
  return state ? { design: state.record, version: state.version } : { design: null, version: null };
}

function requireProposal(state: DesignState, proposalId: string): DesignProposal {
  const proposal = state.record.pendingProposal;
  if (!proposal) throw new ApiError(409, "no_pending_proposal", "There is no proposed change to decide on.");
  if (proposal.id !== proposalId) throw notFound("proposal_not_found");
  return proposal;
}

export function createDesignRoutes(deps: DesignRouteDeps): Route[] {
  const now = deps.now ?? (() => new Date().toISOString());
  const newId = deps.newId ?? (() => randomUUID());
  const svc: DesignServiceDeps = { store: deps.store, files: deps.files, rules: deps.rules, now };
  const llmMeta = (ctx: RouteContext, teamId: string, projectId: string, operation: string) => ({
    traceId: ctx.traceId,
    teamId,
    projectId,
    operation,
  });

  /** Reads and checks the project id from the URL. */
  function projectIdOf(ctx: RouteContext): string {
    const projectId = ctx.params["projectId"] ?? "";
    if (!SAFE_ID.test(projectId)) throw badRequest("invalid_project_id");
    return projectId;
  }

  /** Shared guard for the decisions that change the design. */
  async function mutableState(teamId: string, projectId: string): Promise<DesignState> {
    const state = requireDesign(await loadDesignState(svc, teamId, projectId));
    if (state.record.status === "final") throw new ApiError(409, "design_final", "The design is final and cannot change.");
    return state;
  }

  return [
    // Read the design, or { design: null } when it has not been started.
    {
      method: "GET",
      path: "/projects/:projectId/design",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = projectIdOf(ctx);
        await loadProject(deps, teamId, projectId);
        return { status: 200, body: designBody(await loadDesignState(svc, teamId, projectId)) };
      },
    },

    // Build version 1 from the spec and the rules. Calling it again returns the existing design.
    {
      method: "POST",
      path: "/projects/:projectId/design/start",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = projectIdOf(ctx);
        const project = await loadProject(deps, teamId, projectId);
        const spec = requireSpec(project);
        const { state, created } = await startDesign(svc, teamId, projectId, spec);
        return { status: created ? 201 : 200, body: designBody(state) };
      },
    },

    // Ask for a change. The answer streams as events: a reply, then a proposal the developer decides on.
    {
      method: "POST",
      path: "/projects/:projectId/design/message",
      auth: true,
      llm: true,
      handler: async (ctx): Promise<RouteResult> => {
        const { teamId } = principalOf(ctx);
        const projectId = projectIdOf(ctx);
        const input = parse(DesignMessageInputSchema, ctx.body);
        try {
          assertNoAwsSecrets(input.message);
        } catch (error) {
          if (error instanceof SecretRejectedError) throw badRequest("secret_rejected", error.kinds);
          throw error;
        }
        const project = await loadProject(deps, teamId, projectId);
        const spec: ProjectSpec = requireSpec(project);
        const state = await mutableState(teamId, projectId);
        if (state.record.pendingProposal) {
          throw new ApiError(409, "proposal_pending", "Apply or reject the proposed change first.");
        }

        return {
          status: 200,
          stream: async (emit) => {
            emit({ type: "status", stage: "proposing" });
            const patch = await deps.llm.callStructured({
              schema: DesignPatchOutputSchema,
              prompt: DESIGN_PATCH_V1,
              toolName: "emit_design_patch",
              toolDescription: "Propose a change to the design, or answer a question without changing it",
              context: { spec, design: state.version.content, message: input.message },
              meta: llmMeta(ctx, teamId, projectId, "design.message"),
            });
            emit({ type: "reply", text: patch.reply, questions: patch.questions });

            if (patch.ops.length === 0) {
              emit({ type: "done" });
              return;
            }

            // The proposal is checked now, so the developer sees the result before applying anything.
            const applied = applyOps(state.version.content, patch.ops);
            const validation = validateDesign(deps.rules, applied.content, spec, applied.errors);
            const stamp = now();
            const proposal: DesignProposal = {
              id: newId(),
              baseVersion: state.record.currentVersion,
              ops: patch.ops,
              explanation: patch.explanation,
              tradeoffs: patch.tradeoffs,
              costDelta: patch.costDelta,
              questions: patch.questions,
              validation,
              createdAt: stamp,
            };
            const record: DesignRecord = {
              ...state.record,
              pendingProposal: proposal,
              rev: state.record.rev + 1,
              updatedAt: stamp,
            };
            await deps.store.putDesign(teamId, record, state.record.rev);
            await writeTrainingRecord(
              deps.files,
              teamId,
              {
                event: "design.proposal",
                projectId,
                proposalId: proposal.id,
                baseVersion: proposal.baseVersion,
                message: input.message,
                reply: patch.reply,
                ops: patch.ops,
                validation,
              },
              stamp,
            );
            emit({ type: "proposal", proposal });
            emit({ type: "done" });
          },
        };
      },
    },

    // Apply the pending proposal. A new version is written; the old one stays.
    {
      method: "POST",
      path: "/projects/:projectId/design/apply",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = projectIdOf(ctx);
        const input = parse(ProposalDecisionSchema, ctx.body);
        const project = await loadProject(deps, teamId, projectId);
        const spec = requireSpec(project);
        const state = await mutableState(teamId, projectId);
        const proposal = requireProposal(state, input.proposalId);
        if (proposal.baseVersion !== state.record.currentVersion) {
          throw new ApiError(409, "proposal_stale", "The design changed after this proposal was made. Ask again.");
        }

        // Checked again against the current design, so a rule change or a concurrent edit cannot slip through.
        const applied = applyOps(state.version.content, proposal.ops);
        const validation = validateDesign(deps.rules, applied.content, spec, applied.errors);
        if (!validation.valid) {
          throw new ApiError(409, "proposal_invalid", "This change breaks the design rules and cannot be applied.", {
            violations: validation.violations,
          });
        }

        const next = await commitVersion(svc, teamId, state, { content: applied.content, source: "patch", status: "draft" });
        await writeTrainingRecord(
          deps.files,
          teamId,
          {
            event: "design.decision",
            projectId,
            proposalId: proposal.id,
            decision: "accepted",
            baseVersion: proposal.baseVersion,
            resultVersion: next.version.version,
          },
          next.version.createdAt,
        );
        return { status: 200, body: designBody(next) };
      },
    },

    // Reject the pending proposal. Nothing changes in the design.
    {
      method: "POST",
      path: "/projects/:projectId/design/reject",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = projectIdOf(ctx);
        const input = parse(ProposalDecisionSchema, ctx.body);
        await loadProject(deps, teamId, projectId);
        const state = await mutableState(teamId, projectId);
        const proposal = requireProposal(state, input.proposalId);
        const stamp = now();
        const record: DesignRecord = { ...state.record, pendingProposal: null, rev: state.record.rev + 1, updatedAt: stamp };
        await deps.store.putDesign(teamId, record, state.record.rev);
        await writeTrainingRecord(
          deps.files,
          teamId,
          {
            event: "design.decision",
            projectId,
            proposalId: proposal.id,
            decision: "rejected",
            baseVersion: proposal.baseVersion,
            resultVersion: null,
          },
          stamp,
        );
        return { status: 200, body: designBody({ record, version: state.version }) };
      },
    },

    // Go back one step: a new version with the content the current one was built from.
    {
      method: "POST",
      path: "/projects/:projectId/design/undo",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = projectIdOf(ctx);
        await loadProject(deps, teamId, projectId);
        const state = await mutableState(teamId, projectId);
        if (state.record.pendingProposal) {
          throw new ApiError(409, "proposal_pending", "Apply or reject the proposed change first.");
        }
        const basedOn = state.version.basedOn;
        if (basedOn === null) throw new ApiError(409, "nothing_to_undo", "This is the first version of the design.");
        const target = await deps.store.getDesignVersion(teamId, projectId, basedOn);
        if (!target) throw new Error(`design ${projectId} is missing version ${basedOn}`);

        const next = await commitVersion(svc, teamId, state, { content: target.content, source: "undo", status: "draft" });
        await writeTrainingRecord(
          deps.files,
          teamId,
          { event: "design.undo", projectId, fromVersion: state.version.version, toVersion: next.version.version },
          next.version.createdAt,
        );
        return { status: 200, body: designBody(next) };
      },
    },

    // Every version, oldest first, without the content.
    {
      method: "GET",
      path: "/projects/:projectId/design/versions",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = projectIdOf(ctx);
        await loadProject(deps, teamId, projectId);
        const state = await loadDesignState(svc, teamId, projectId);
        if (!state) throw notFound("design_not_found");
        const versions = await deps.store.listDesignVersions(teamId, projectId);
        return {
          status: 200,
          body: {
            currentVersion: state.record.currentVersion,
            versions: versions.map((v) => ({
              version: v.version,
              status: v.status,
              source: v.source,
              basedOn: v.basedOn,
              createdAt: v.createdAt,
            })),
          },
        };
      },
    },

    // One version with its content.
    {
      method: "GET",
      path: "/projects/:projectId/design/versions/:version",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = projectIdOf(ctx);
        const number = Number(ctx.params["version"]);
        if (!Number.isInteger(number) || number < 1) throw badRequest("invalid_version");
        await loadProject(deps, teamId, projectId);
        const version = await deps.store.getDesignVersion(teamId, projectId, number);
        if (!version) throw notFound("version_not_found");
        return { status: 200, body: version };
      },
    },

    // Lock the design. It must pass the checklist. The decisions become ADRs on the project.
    {
      method: "POST",
      path: "/projects/:projectId/design/finalize",
      auth: true,
      handler: async (ctx) => {
        const { teamId } = principalOf(ctx);
        const projectId = projectIdOf(ctx);
        const project = await loadProject(deps, teamId, projectId);
        const spec = requireSpec(project);
        const state = await mutableState(teamId, projectId);

        const validation = validateDesign(deps.rules, state.version.content, spec, []);
        const checklist: DesignChecklist = finalizeChecklist(validation, state.version.content, state.record.pendingProposal !== null);
        if (!checklist.passed) {
          throw new ApiError(409, "checklist_failed", "The design does not pass the finalize checklist yet.", checklist);
        }

        const next = await commitVersion(svc, teamId, state, { content: state.version.content, source: "finalize", status: "final" });
        const stamp = next.version.createdAt;
        const content = next.version.content;
        const consequences = [
          `${content.components.length} components and ${content.connections.length} connections`,
          `Estimated cost $${content.components.reduce((s, c) => s + (c.costMonthlyUsd ?? 0), 0)}/mo (est.)`,
        ];
        const adrs: StoredAdr[] = content.decisions.map((d, i) => ({
          id: `adr-${project.adrs.length + i + 1}`,
          optionId: `design-v${next.version.version}`,
          title: d.title,
          context: spec.summary,
          decision: d.rationale,
          optionsConsidered: [`Design v${next.version.version}`],
          consequences,
        }));
        project.adrs.push(...adrs);
        project.updatedAt = stamp;
        await deps.store.putProject(project);

        await writeTrainingRecord(
          deps.files,
          teamId,
          { event: "design.finalize", projectId, finalVersion: next.version.version, content, checklist },
          stamp,
        );
        return { status: 200, body: { ...designBody(next), adrs } };
      },
    },
  ];
}
