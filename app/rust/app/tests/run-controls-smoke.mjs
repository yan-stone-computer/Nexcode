import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { Store } from "../../../packages/core/store.ts";

const dataDir = mkdtempSync(join(tmpdir(), "nexcore-controls-smoke-"));
const workspace = mkdtempSync(join(tmpdir(), "nexcore-controls-workspace-"));
const modelPort = await freePort();
const appPort = await freePort();
let calls = 0;
let signalFirstRequest;
const firstRequestStarted = new Promise(resolve_ => { signalFirstRequest = resolve_; });

const model = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (req.url?.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
    return;
  }
  calls++;
  if (calls === 1) signalFirstRequest();
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (calls === 1) {
    await delay(450);
    send(res, "第一版答案");
  } else if (calls === 2) {
    assert.match(JSON.stringify(body.messages), /任务执行中补充/);
    assert.match(JSON.stringify(body.messages), /必须补充蓝色边框/);
    send(res, "已合并补充要求");
  } else if (calls === 3) {
    await delay(2500);
    send(res, "中断前返回值");
  } else {
    send(res, "恢复完成");
  }
});
await listen(model, modelPort);

const store = new Store(dataDir);
store.put("providers", {
  id: "controls-local",
  name: "Controls Local",
  baseUrl: `http://127.0.0.1:${modelPort}/v1`,
  model: "controls-chat",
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
  const first = await post("/api/chat", {
    message: "先做第一版页面",
    providerId: "controls-local",
  });
  await firstRequestStarted;
  await post(`/api/runs/${first.id}/steer`, {
    message: "必须补充蓝色边框，不要重做整个页面",
  });
  const queuedTrace = await get(`/api/runs/${first.id}/trace`);
  assert.ok(queuedTrace.some(event => event.type === "steering.queued"));
  const completed = await waitForRun(first.id, "completed");
  assert.equal(completed.output, "已合并补充要求");
  assert.equal(completed.steps, 2);
  const trace = await get(`/api/runs/${first.id}/trace`);
  assert.ok(trace.some(event => event.type === "steering.queued"));
  assert.ok(trace.some(event => event.type === "steering.consumed"));
  assert.ok(trace.filter(event => event.type === "step.start").length >= 2);
  const journal = await get(`/api/runs/${first.id}/journal`);
  assert.ok(Array.isArray(journal.events));
  assert.ok(Array.isArray(journal.receipts));
  assert.ok(Array.isArray(journal.approvals));

  const second = await post("/api/chat", {
    message: "执行一个可以中断的长任务",
    providerId: "controls-local",
  });
  await delay(120);
  const interrupted = await post(`/api/runs/${second.id}/interrupt`, {});
  assert.equal(interrupted.status, "interrupted");
  const recovered = await post(`/api/runs/${second.id}/recover`, {});
  assert.equal(recovered.status, "queued");
  const resumed = await waitForRun(second.id, "completed", 15_000);
  assert.equal(resumed.output, "恢复完成");
  console.log("Rust steer + interrupt + recover smoke: passed");
} finally {
  app.kill();
  model.close();
}

function send(res, text) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
  });
  res.write(`data: ${JSON.stringify({
    choices: [{ index: 0, delta: { role: "assistant", content: text } }],
  })}\n\n`);
  res.write(`data: ${JSON.stringify({
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
  })}\n\n`);
  res.end("data: [DONE]\n\n");
}

async function post(path, body) {
  const response = await fetch(`http://127.0.0.1:${appPort}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json();
  assert.ok([200, 202].includes(response.status), JSON.stringify(payload));
  return payload.data;
}

async function get(path) {
  const response = await fetch(`http://127.0.0.1:${appPort}${path}`);
  assert.equal(response.status, 200);
  return (await response.json()).data;
}

async function waitForRun(id, status, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const run = await get(`/api/runs/${id}`);
      if (run.status === status) return run;
    } catch {}
    await delay(50);
  }
  let trace = [];
  try {
    trace = await get(`/api/runs/${id}/trace`);
  } catch {}
  throw new Error(`run ${id} did not reach ${status}\n${output}\n${JSON.stringify(trace, null, 2)}`);
}

async function waitForStatus() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${appPort}/api/status`);
      if (response.ok) return;
    } catch {}
    await delay(100);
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

function delay(ms) {
  return new Promise(resolve_ => setTimeout(resolve_, ms));
}
