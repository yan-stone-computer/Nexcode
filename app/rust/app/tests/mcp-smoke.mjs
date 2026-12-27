import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { Store } from "../../../packages/core/store.ts";
import { mcpBindings } from "../../../packages/core/tools.ts";

const dataDir = mkdtempSync(join(tmpdir(), "nexcore-mcp-smoke-"));
const workspace = mkdtempSync(join(tmpdir(), "nexcore-mcp-workspace-"));
const mcpPort = await freePort();
const modelPort = await freePort();
const appPort = await freePort();

const mcp = new McpServer({ name: "nexcore-rust-test", version: "1.0.0" });
mcp.registerTool("echo", {
  description: "回显文本",
  inputSchema: { text: z.string().describe("要回显的文本") },
}, async ({ text }) => ({ content: [{ type: "text", text: `MCP:${text}` }] }));
const transports = new Map();
const mcpHttp = createServer(async (request, response) => {
  if (request.url !== "/mcp") {
    response.writeHead(404).end();
    return;
  }
  let body;
  if (request.method === "POST") {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    body = raw ? JSON.parse(raw) : undefined;
  }
  const session = String(request.headers["mcp-session-id"] || "");
  let transport = transports.get(session);
  if (!transport && isInitializeRequest(body)) {
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: id => transports.set(id, transport),
    });
    await mcp.connect(transport);
  }
  if (!transport) {
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message: "no session" },
      id: null,
    }));
    return;
  }
  await transport.handleRequest(request, response, body);
});
await listen(mcpHttp, mcpPort);

let modelRequests = 0;
let mcpToolName = "";
const model = createServer(async (request, response) => {
  if (request.method === "GET") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "mcp-test-model", context_window: 65536 }] }));
    return;
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  modelRequests++;
  response.writeHead(200, { "content-type": "text/event-stream" });
  if (modelRequests === 1) {
    assert.ok(body.tools?.some(tool => tool.function?.name === "builtin_tool_load"));
    assert.equal(body.tools?.some(tool => tool.function?.name === mcpToolName), false);
    response.write(`data: ${JSON.stringify({
      choices: [{
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [{
            index: 0,
            id: "load-mcp",
            type: "function",
            function: {
              name: "builtin_tool_load",
              arguments: JSON.stringify({ group: "echo" }),
            },
          }],
        },
      }],
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
    })}\n\n`);
  } else if (modelRequests === 2) {
    assert.ok(body.tools?.some(tool => tool.function?.name === mcpToolName));
    response.write(`data: ${JSON.stringify({
      choices: [{
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [{
            index: 0,
            id: "mcp-call",
            type: "function",
            function: {
              name: mcpToolName,
              arguments: JSON.stringify({ text: "hi" }),
            },
          }],
        },
      }],
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
    })}\n\n`);
  } else {
    assert.match(JSON.stringify(body.messages), /MCP:hi/);
    response.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: { role: "assistant", content: "MCP 调用完成。" } }],
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
    })}\n\n`);
  }
  response.end("data: [DONE]\n\n");
});
await listen(model, modelPort);

const store = new Store(dataDir);
store.put("mcp_servers", {
  id: "mcp-echo",
  name: "echo",
  url: `http://127.0.0.1:${mcpPort}/mcp`,
  enabled: true,
  tools: [{
    name: "echo",
    description: "回显文本",
    allowed: true,
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", description: "要回显的文本" } },
      required: ["text"],
      additionalProperties: false,
    },
  }],
});
mcpToolName = mcpBindings(store)[0].tool.name;
const assistant = store.require("agents", "assistant");
store.put("agents", {
  ...assistant,
  tools: [...(assistant.tools || []), mcpToolName],
});
store.put("providers", {
  id: "mcp-local-model",
  name: "MCP Local Model",
  baseUrl: `http://127.0.0.1:${modelPort}/v1`,
  model: "mcp-test-model",
  enabled: true,
  builtin: false,
  keyEnv: "",
  capabilities: ["chat"],
  contextWindow: 65536,
  inputPrice: 0,
  outputPrice: 0,
});

const app = spawn(resolve("rust/app/target/debug/nexcorework.exe"), [], {
  cwd: resolve("."),
  env: {
    ...process.env,
    PORT: String(appPort),
    NEXCORE_DATA_DIR: dataDir,
    NEXCORE_WORKSPACE_ROOT: workspace,
    NEXCORE_NO_AUTH: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
app.stdout.on("data", chunk => { output += chunk; });
app.stderr.on("data", chunk => { output += chunk; });

try {
  await waitForStatus();
  const agents = await json("/api/agents");
  const assistantTools = agents.body.data.find(agent => agent.id === "assistant")?.tools || [];
  assert.ok(assistantTools.includes(mcpToolName), JSON.stringify(assistantTools));
  const catalog = await json("/api/tools/catalog");
  const catalogMcp = catalog.body.data.find(tool => tool.source === "mcp");
  assert.equal(catalogMcp?.name, mcpToolName, JSON.stringify(catalogMcp));
  const probed = await json("/api/mcp/servers/mcp-echo/test", {
    method: "POST",
    body: "{}",
  });
  assert.equal(probed.status, 200, JSON.stringify(probed.body));
  assert.equal(probed.body.data.status, "connected");
  assert.equal(probed.body.data.tools[0].name, "echo");
  assert.equal(probed.body.data.tools[0].allowed, true);
  const created = await json("/api/chat", {
    method: "POST",
    body: JSON.stringify({
      message: "请调用 MCP 的回显工具",
      providerId: "mcp-local-model",
      accessMode: "full",
    }),
  });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const run = await waitForRun(created.body.data.id);
  assert.equal(run.output, "MCP 调用完成。");
  assert.equal(modelRequests, 3);
  assert.match(JSON.stringify(run.process), /MCP:hi/);
  console.log("Rust MCP CallTool + authorization smoke: passed");
} finally {
  await stop(app);
  for (const transport of transports.values()) await transport.close();
  await new Promise(resolve_ => mcpHttp.close(resolve_));
  await new Promise(resolve_ => model.close(resolve_));
}

async function waitForRun(id) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const run = await json(`/api/runs/${id}`);
    if (["completed", "failed", "cancelled"].includes(run.body.data.status)) {
      assert.equal(run.body.data.status, "completed", JSON.stringify(run.body.data));
      return run.body.data;
    }
    await new Promise(resolve_ => setTimeout(resolve_, 100));
  }
  throw new Error(`run did not finish\n${output}`);
}

async function json(path, init = {}) {
  const response = await fetch(`http://127.0.0.1:${appPort}${path}`, {
    ...init,
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
  });
  return { status: response.status, body: await response.json() };
}

async function waitForStatus() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${appPort}/api/status`)).ok) return;
    } catch {}
    await new Promise(resolve_ => setTimeout(resolve_, 100));
  }
  throw new Error(`app did not start\n${output}`);
}

async function stop(child) {
  if (child.exitCode !== null) return;
  const exited = new Promise(resolve_ => child.once("exit", resolve_));
  child.kill();
  await Promise.race([exited, new Promise(resolve_ => setTimeout(resolve_, 5000))]);
}

async function listen(server, port) {
  await new Promise((resolve_, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve_);
  });
}

async function freePort() {
  const server = createTcpServer();
  await listen(server, 0);
  const port = server.address().port;
  await new Promise(resolve_ => server.close(resolve_));
  return port;
}
