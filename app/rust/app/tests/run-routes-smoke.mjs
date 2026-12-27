import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { Store } from "../../../packages/core/store.ts";

const dataDir = mkdtempSync(join(tmpdir(), "nexcore-run-routes-"));
const workspace = mkdtempSync(join(tmpdir(), "nexcore-run-workspace-"));
const modelPort = await freePort();
const appPort = await freePort();

const model = createServer(async (request, response) => {
  for await (const _chunk of request) {}
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(`data: ${JSON.stringify({
    choices: [{ index: 0, delta: { role: "assistant", content: "运行路由测试完成。" } }],
  })}\n\n`);
  response.write(`data: ${JSON.stringify({
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
  })}\n\n`);
  response.end("data: [DONE]\n\n");
});
await listen(model, modelPort);

const store = new Store(dataDir);
store.put("providers", {
  id: "run-routes-provider",
  name: "Run Routes",
  baseUrl: `http://127.0.0.1:${modelPort}/v1`,
  model: "run-routes-model",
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
  const agent = await json("/api/agents/assistant/run", {
    method: "POST",
    body: JSON.stringify({ message: "从智能体入口启动" }),
  });
  assert.equal(agent.status, 200, JSON.stringify(agent.body));
  assert.equal((await waitForRun(agent.body.data.id)).status, "completed");

  const chat = await json("/api/chat", {
    method: "POST",
    body: JSON.stringify({
      message: "运行上下文与回放",
      providerId: "run-routes-provider",
    }),
  });
  assert.equal(chat.status, 202, JSON.stringify(chat.body));
  const runId = chat.body.data.id;
  assert.equal((await waitForRun(runId)).status, "completed");

  const context = await json(`/api/runs/${runId}/context`);
  assert.equal(context.status, 200, JSON.stringify(context.body));
  assert.equal(context.body.data.window, 65536);
  assert.ok(context.body.data.policy);
  assert.ok(Array.isArray(context.body.data.compactions));
  assert.ok(Array.isArray(context.body.data.prunes));

  const replay = await json(`/api/runs/${runId}/replay`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(replay.status, 202, JSON.stringify(replay.body));
  assert.equal((await waitForRun(replay.body.data.id)).status, "completed");
  const trace = await json(`/api/runs/${replay.body.data.id}/trace`);
  assert.ok(trace.body.data.some(event => event.type === "run.replay"));
  console.log("Rust agent-run + context detail + replay smoke: passed");
} finally {
  await stop(app);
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
