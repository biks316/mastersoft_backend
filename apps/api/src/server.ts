import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";

// Entry point for the API container. Dependency-free for now; tRPC and the
// routers are added on top of this in later steps.

export function createApiServer(): Server {
  return createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
}

// Start only when run directly, so tests can import createApiServer without listening.
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = Number(process.env["PORT"] ?? 8080);
  createApiServer().listen(port, "0.0.0.0", () => {
    console.log(JSON.stringify({ level: "info", message: "api listening", port }));
  });
}
