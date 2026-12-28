import { pathToFileURL } from "node:url";
import { createProductionDependencies } from "../composition.js";
import { startDesign } from "../design/service.js";
import { loadArchitectureRules, DEFAULT_RULES_PATH } from "../design/rules/load.js";
import type { FileStore, ProjectStore } from "../store/types.js";

// Backfill: start a collaborative design for every project that has an approved spec and no design yet.
// Idempotent: a project that already has a design is skipped. Dry run is the default. Nothing is written
// unless --apply is given.
//
// Usage (from the backend root, against the deployed table and bucket, with the stack's env vars set):
//   node apps/api/dist/scripts/backfill-design.js --team <teamId> [--team <teamId>] [--apply]

export interface BackfillDeps {
  store: ProjectStore;
  files: FileStore;
  rules: ReturnType<typeof loadArchitectureRules>;
  now: () => string;
}

export interface BackfillLine {
  teamId: string;
  projectId: string;
  action: "skipped_no_spec" | "skipped_has_design" | "would_create" | "created";
}

export async function backfillDesigns(deps: BackfillDeps, teamIds: string[], apply: boolean): Promise<BackfillLine[]> {
  const lines: BackfillLine[] = [];
  for (const teamId of teamIds) {
    for (const project of await deps.store.listProjects(teamId)) {
      const base = { teamId, projectId: project.id };
      if (!project.spec) {
        lines.push({ ...base, action: "skipped_no_spec" });
        continue;
      }
      if (await deps.store.getDesign(teamId, project.id)) {
        lines.push({ ...base, action: "skipped_has_design" });
        continue;
      }
      if (!apply) {
        lines.push({ ...base, action: "would_create" });
        continue;
      }
      await startDesign(deps, teamId, project.id, project.spec);
      lines.push({ ...base, action: "created" });
    }
  }
  return lines;
}

async function main(argv: string[]): Promise<void> {
  const teamIds: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--team" && argv[i + 1]) teamIds.push(argv[++i]!);
  }
  if (teamIds.length === 0) throw new Error("pass at least one --team <teamId>");
  const apply = argv.includes("--apply");
  const log = (entry: Record<string, unknown>) => console.log(JSON.stringify(entry));
  const deps = createProductionDependencies(process.env, log);
  const lines = await backfillDesigns(
    { store: deps.store, files: deps.files, rules: loadArchitectureRules(DEFAULT_RULES_PATH), now: () => new Date().toISOString() },
    teamIds,
    apply,
  );
  for (const line of lines) console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", ...line }));
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
