import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { Store } from "../../../packages/core/store.ts";

const dataDir = mkdtempSync(join(tmpdir(), "nexcore-context-smoke-"));
const workspace = mkdtempSync(join(tmpdir(), "nexcore-context-workspace-"));
const modelPort = await freePort();
const appPort = await freePort();
let calls = 0;

const model = createServer(async (req, res) => {
  for await (const _chunk of req) {}
  if (req.url?.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
    return;
  }
  calls++;
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
  });
  if (calls === 1) {
    writeTool(res, "call-load", "builtin_tool_load", { group: "文本与编码" });
  } else if (calls <= 18) {
    writeTool(res, `call-${calls}`, "builtin_json", {
      text: JSON.stringify({
        index: calls,
        payload: "长任务上下文裁剪验证".repeat(24),
      }),
      mode: "pretty",
    });
  } else {
    res.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: { role: "assistant", content: "长任务完成" } }],
    })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 40, completion_tokens: 5, total_tokens: 45 },
    })}\n\n`);
    res.end("data: [DONE]\n\n");
  }
});
await listen(model, modelPort);

const store = new Store(dataDir);
const settings = store.settings();
store.put("settings", {
  ...settings,
  id: "app",
  contextWindow: 16000,
  outputTokens: 1024,
  maxSteps: 40,
});
store.put("providers", {
  id: "context-local",
  name: "Context Local",
  baseUrl: `http://127.0.0.1:${modelPort}/v1`,
  model: "context-chat",
  enabled: true,
  builtin: false,
  keyEnv: "",
  capabilities: ["chat"],
  contextWindow: 16000,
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
  const response = await fetch(`http://127.0.0.1:${appPort}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "连续做多轮 JSON 校验，最后给出结论",
      providerId: "context-local",
    }),
  });
  assert.equal(response.status, 202);
  const run = (await response.json()).data;
  const completed = await waitForRun(run.id, "completed", 30_000);
  assert.equal(completed.output, "长任务完成");
  const traceResponse = await fetch(`http://127.0.0.1:${appPort}/api/runs/${run.id}/trace`);
  const trace = (await traceResponse.json()).data;
  assert.ok(trace.some(event => event.type === "context.govern"));
  console.log("Rust long-context pruning smoke: passed");
} finally {
  app.kill();
  model.close();
}

function writeTool(res, id, name, args) {
  res.write(`data: ${JSON.stringify({
    choices: [{
      index: 0,
      delta: {
        role: "assistant",
        tool_calls: [{
          index: 0,
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        }],
      },
    }],
  })}\n\n`);
  res.write(`data: ${JSON.stringify({
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
  })}\n\n`);
  res.end("data: [DONE]\n\n");
}

async function waitForRun(id, status, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${appPort}/api/runs/${id}`);
      const payload = await response.json();
      if (payload.data?.status === status) return payload.data;
      if (["failed", "cancelled"].includes(payload.data?.status)) {
        throw new Error(JSON.stringify(payload.data));
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("{")) throw error;
    }
    await new Promise(resolve_ => setTimeout(resolve_, 50));
  }
  throw new Error(`run did not complete\n${output}`);
}

async function waitForStatus() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${appPort}/api/status`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve_ => setTimeout(resolve_, 100));
  }
  throw new Error(`app did not start\n${output}`);
}

async function freePort() {
  const server = createServer();
  await listen(server, 0);
  const port = server.address().port;
  await new Promise(resolve_ => server.close(resolve_));
  return port;
}

function listen(server, port) {
  return new Promise((resolve_, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve_);
  });
}
