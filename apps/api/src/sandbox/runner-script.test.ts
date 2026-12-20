import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RUNNER_SCRIPT } from "./runner-script.js";

// Runs the real runner script against a local server that plays S3: GET serves the workspace, PUT captures the result.
let server: Server;
let baseUrl: string;
let workspace: { files: Array<{ path: string; content: string }> };
let captured: Record<string, unknown> | null;

beforeEach(async () => {
  captured = null;
  server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/workspace") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(workspace));
      return;
    }
    if (req.method === "PUT" && req.url === "/result") {
      let body = "";
      req.on("data", (d: Buffer) => (body += d.toString()));
      req.on("end", () => {
        captured = JSON.parse(body) as Record<string, unknown>;
        res.writeHead(200).end();
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function runRunner(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "runner-test-"));
  const script = join(dir, "runner.mjs");
  await writeFile(script, RUNNER_SCRIPT);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      env: {
        PATH: process.env.PATH,
        WORKSPACE_URL: `${baseUrl}/workspace`,
        RESULT_URL: `${baseUrl}/result`,
        WORK_DIR: join(dir, "work"),
      },
      stdio: "ignore",
    });
    child.on("error", reject);
    child.on("close", () => resolve());
  });
}

describe("sandbox runner", () => {
  it("runs npm test in the workspace and uploads the result", async () => {
    workspace = {
      files: [
        { path: "package.json", content: JSON.stringify({ name: "demo", scripts: { test: "node index.js" } }) },
        { path: "index.js", content: 'console.log("hello from sandbox")' },
      ],
    };
    await runRunner();
    expect(captured).toMatchObject({ exitCode: 0, timedOut: false, error: null });
    expect(String(captured?.["logs"])).toContain("hello from sandbox");
  }, 120_000);

  it("reports a workspace with no package.json without failing", async () => {
    workspace = { files: [{ path: "README.md", content: "# demo" }] };
    await runRunner();
    expect(captured).toMatchObject({ exitCode: 0, error: null });
    expect(String(captured?.["logs"])).toContain("no package.json");
  }, 60_000);

  it("refuses a path that escapes the work folder", async () => {
    workspace = { files: [{ path: "../escape.js", content: "x" }] };
    await runRunner();
    expect(captured).toMatchObject({ exitCode: 1, error: "unsafe path in workspace" });
  }, 60_000);
});
