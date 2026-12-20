import { describe, expect, it } from "vitest";
import { createEcsSandboxTasks, createS3SandboxObjects } from "./aws.js";
import { readRun, startRun, type SandboxDeps } from "./service.js";

// Real AWS check: starts a sandbox task in the dev account and waits for its result.
// Runs only when RUN_SANDBOX_E2E=1, because it creates a Fargate task and S3 objects.
const enabled = process.env["RUN_SANDBOX_E2E"] === "1";

describe.skipIf(!enabled)("sandbox on AWS (dev)", () => {
  it("runs generated code in a temporary task and cleans up", async () => {
    const bucket = "architect-artifacts-dev-471112955843";
    const objects = createS3SandboxObjects(bucket);
    const deps: SandboxDeps = {
      objects,
      tasks: createEcsSandboxTasks({
        cluster: "architect-dev",
        taskFamily: "architect-sandbox-dev",
        subnets: ["subnet-09a4933889f8b29f3", "subnet-0bd6c14332501dfcf"],
        securityGroup: "sg-09b49ebd1a5577948",
      }),
      now: () => new Date(),
      newId: () => `e2e-${Date.now()}`,
      log: (entry) => console.log(JSON.stringify(entry)),
    };
    const scope = { teamId: "e2e-team", projectId: "e2e-project" };
    const files = [
      { path: "package.json", content: JSON.stringify({ name: "e2e", scripts: { test: "node index.js" } }) },
      { path: "index.js", content: 'console.log("sandbox e2e ok")' },
    ];

    const run = await startRun(deps, { ...scope, jobId: "e2e-job", files });
    try {
      let view = await readRun(deps, { ...scope, runId: run.id });
      const deadline = Date.now() + 8 * 60 * 1000;
      while (view && view.status === "running" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10_000));
        view = await readRun(deps, { ...scope, runId: run.id });
      }
      console.log(JSON.stringify(view, null, 2));
      expect(view?.status).toBe("finished");
      expect(view?.result?.exitCode).toBe(0);
      expect(view?.result?.logs).toContain("sandbox e2e ok");
    } finally {
      // Always stop the task and remove the run's files, whatever the outcome.
      const prefix = `sandbox/${scope.teamId}/${scope.projectId}/${run.id}/`;
      const record = (await objects.getJson(`${prefix}run.json`)) as { taskArn?: string } | null;
      if (record?.taskArn) await deps.tasks.stop(record.taskArn, "e2e cleanup").catch(() => undefined);
      await objects.deletePrefix(prefix);
    }
  }, 10 * 60 * 1000);
});
