import type { DesignContent, DesignRecord, DesignVersion, ProjectSpec } from "@architect/shared";
import { ApiError } from "../http/errors.js";
import type { FileStore, ProjectStore } from "../store/types.js";
import { buildDraft } from "./rules/engine.js";
import type { ArchitectureRules } from "./rules/schema.js";
import { writeTrainingRecord } from "./training-log.js";

// State transitions for the collaborative design. Every write goes through putDesign (rev-checked) and
// versions go through putDesignVersion (create-only). Nothing here overwrites a stored version.

export interface DesignServiceDeps {
  store: ProjectStore;
  files: FileStore;
  rules: ArchitectureRules;
  now: () => string;
}

export interface DesignState {
  record: DesignRecord;
  version: DesignVersion;
}

/** The highest stored version number, or 0. A version that was written but never referenced still counts. */
async function latestVersionNumber(deps: DesignServiceDeps, teamId: string, projectId: string): Promise<number> {
  const all = await deps.store.listDesignVersions(teamId, projectId);
  return all.reduce((max, v) => Math.max(max, v.version), 0);
}

export async function loadDesignState(deps: DesignServiceDeps, teamId: string, projectId: string): Promise<DesignState | null> {
  const record = await deps.store.getDesign(teamId, projectId);
  if (!record) return null;
  const version = await deps.store.getDesignVersion(teamId, projectId, record.currentVersion);
  if (!version) throw new Error(`design ${projectId} points at missing version ${record.currentVersion}`);
  return { record, version };
}

export function requireDesign(state: DesignState | null): DesignState {
  if (!state) throw new ApiError(409, "design_not_started", "Start the design first.");
  return state;
}

/** Builds version 1 from the rules. Starting twice returns the existing design and creates nothing. */
export async function startDesign(
  deps: DesignServiceDeps,
  teamId: string,
  projectId: string,
  spec: ProjectSpec,
): Promise<{ state: DesignState; created: boolean }> {
  const existing = await loadDesignState(deps, teamId, projectId);
  if (existing) return { state: existing, created: false };

  const draft = buildDraft(deps.rules, spec);
  const stamp = deps.now();
  const number = (await latestVersionNumber(deps, teamId, projectId)) + 1;
  const version: DesignVersion = { version: number, status: "draft", source: "rules", basedOn: null, createdAt: stamp, content: draft.content };
  const record: DesignRecord = {
    projectId,
    status: "draft",
    currentVersion: number,
    draftConfidence: draft.confidence,
    draftQuestions: draft.questions,
    pendingProposal: null,
    rev: 1,
    createdAt: stamp,
    updatedAt: stamp,
  };
  await deps.store.putDesignVersion(teamId, projectId, version);
  await deps.store.putDesign(teamId, record, 0);
  await writeTrainingRecord(
    deps.files,
    teamId,
    { event: "design.start", projectId, spec, rulesFired: draft.rulesFired, draftConfidence: draft.confidence, draft: draft.content },
    stamp,
  );
  return { state: { record, version }, created: true };
}

/** Stores a new version built from the current one, and points the design at it. Clears any proposal. */
export async function commitVersion(
  deps: DesignServiceDeps,
  teamId: string,
  state: DesignState,
  next: { content: DesignContent; source: DesignVersion["source"]; status: DesignVersion["status"] },
): Promise<DesignState> {
  const stamp = deps.now();
  const number = (await latestVersionNumber(deps, teamId, state.record.projectId)) + 1;
  const version: DesignVersion = {
    version: number,
    status: next.status,
    source: next.source,
    basedOn: state.version.version,
    createdAt: stamp,
    content: next.content,
  };
  await deps.store.putDesignVersion(teamId, state.record.projectId, version);
  const record: DesignRecord = {
    ...state.record,
    status: next.status,
    currentVersion: number,
    pendingProposal: null,
    rev: state.record.rev + 1,
    updatedAt: stamp,
  };
  await deps.store.putDesign(teamId, record, state.record.rev);
  return { record, version };
}
