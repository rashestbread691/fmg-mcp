#!/usr/bin/env node
import express from "express";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer } from "./server-core.js";

const PORT = Number(process.env.PORT ?? 8787);

// Optional shared-secret auth. Set AUTH_TOKEN in your host's environment
// variables and clients must send `Authorization: Bearer <token>`.
// Leave AUTH_TOKEN unset only for local testing — this server drives a
// real browser, so an open URL lets anyone who finds it use it.
const AUTH_TOKEN = process.env.AUTH_TOKEN;

const app = express();
app.use(express.json());

function checkAuth(req: express.Request, res: express.Response): boolean {
  if (!AUTH_TOKEN) return true;
  const header = req.header("authorization") ?? "";
  const ok = header === `Bearer ${AUTH_TOKEN}`;
  if (!ok) res.status(401).json({ error: "Unauthorized" });
  return ok;
}

// One transport (and one underlying Server) per MCP session, keyed by the
// session id the SDK assigns on initialize.
const transports = new Map<string, StreamableHTTPServerTransport>();

app.post("/mcp", async (req, res) => {
  if (!checkAuth(req, res)) return;

  const sessionId = req.header("mcp-session-id");
  let transport = sessionId ? transports.get(sessionId) : undefined;

  if (!transport) {
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => transports.set(id, transport!),
    });
    transport.onclose = () => {
      if (transport!.sessionId) transports.delete(transport!.sessionId);
    };
    const server = createServer();
    await server.connect(transport);
  }

  await transport.handleRequest(req, res, req.body);
});

app.get("/mcp", async (req, res) => {
  if (!checkAuth(req, res)) return;
  const sessionId = req.header("mcp-session-id");
  const transport = sessionId ? transports.get(sessionId) : undefined;
  if (!transport) {
    res.status(400).json({ error: "Unknown or missing session" });
    return;
  }
  await transport.handleRequest(req, res);
});

app.delete("/mcp", async (req, res) => {
  if (!checkAuth(req, res)) return;
  const sessionId = req.header("mcp-session-id");
  const transport = sessionId ? transports.get(sessionId) : undefined;
  if (!transport) {
    res.status(400).json({ error: "Unknown or missing session" });
    return;
  }
  await transport.handleRequest(req, res);
});

app.get("/healthz", (_req, res) => res.status(200).send("ok"));

app.listen(PORT, () => {
  console.log(`fmg-mcp HTTP server listening on :${PORT} (auth ${AUTH_TOKEN ? "ON" : "OFF"})`);
});
