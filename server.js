// HTTP layer: POST /tools/<name>, GET /tools, POST /reset.
import http from "node:http";
import { pathToFileURL } from "node:url";
import { Store } from "./lib/store.js";
import { describeTools, runTool, TOOLS_BY_NAME } from "./lib/tools.js";

const MAX_BODY_BYTES = 1_000_000;

function sendJson(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function createApp({ dataDir, logPath } = {}) {
  const store = new Store({ dataDir, logPath });

  async function handle(req, res) {
    const url = new URL(req.url, "http://localhost");
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (req.method === "GET" && pathname === "/tools") {
      return sendJson(res, 200, describeTools());
    }

    if (req.method === "POST" && pathname === "/reset") {
      store.reset();
      return sendJson(res, 200, { ok: true, data: { reset: true } });
    }

    const match = /^\/tools\/([^/]+)$/.exec(pathname);
    if (req.method === "POST" && match) {
      const toolName = decodeURIComponent(match[1]);
      let raw;
      try {
        raw = await readBody(req);
      } catch {
        return sendJson(res, 200, {
          ok: false,
          error: { code: "invalid_request", message: "Request body could not be read or is too large." },
        });
      }
      let body;
      try {
        body = raw.trim() === "" ? {} : JSON.parse(raw);
      } catch {
        return sendJson(res, 200, {
          ok: false,
          error: { code: "invalid_request", message: "Request body must be valid JSON." },
        });
      }
      if (!TOOLS_BY_NAME.has(toolName)) {
        return sendJson(res, 404, {
          ok: false,
          error: { code: "not_found", message: `Unknown tool: ${toolName}` },
        });
      }
      return sendJson(res, 200, runTool(toolName, body, store));
    }

    return sendJson(res, 404, {
      ok: false,
      error: { code: "not_found", message: "Unknown endpoint. Use POST /tools/<tool_name>, GET /tools or POST /reset." },
    });
  }

  return { store, handle };
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  const app = createApp();
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || "127.0.0.1";
  const server = http.createServer((req, res) => {
    app.handle(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: { code: "invalid_request", message: "Internal server error." } });
      }
    });
  });
  server.listen(port, host, () => {
    console.log(`Alcovia tool service listening on http://${host}:${port}`);
  });
}
