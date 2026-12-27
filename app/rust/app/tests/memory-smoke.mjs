import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { Store } from "../../../packages/core/store.ts";

const dataDir = mkdtempSync(join(tmpdir(), "nexcore-memory-smoke-"));
const workspace = mkdtempSync(join(tmpdir(), "nexcore-memory-workspace-"));
const modelPort = await freePort();
const appPort = await freePort();
let memoryCalls = 0;

const model = createHttpServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (request.method === "GET" && request.url === "/v1/models") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "memory-model", context_window: 65536 }] }));
    return;
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const system = String(body.messages?.[0]?.content || "");
  const extracting = system.includes("你是记忆提炼器");
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
  });
  if (!extracting) {
    response.write(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { role: "assistant", content: "已确认长期约束。" } }],
      })}\n\n`,
    );
    response.write(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
      })}\n\n`,
    );
  } else {
    memoryCalls++;
    const candidates = [
      {
        topic: "发布签名约束",
        layer: "L3",
        content: "NexcoreWork 发布前必须检查签名",
        confidence: 0.96,
        importance: 9,
        pinned: true,
      },
      {
        topic: "发布签名约束",
        layer: "L3",
        content: "NexcoreWork发布前必须检查签名。",
        confidence: 0.8,
      },
      {
        topic: "敏感信息",
        layer: "L1",
        content: "联系邮箱是 test@example.com",
        confidence: 0.9,
      },
      {
        topic: "发布产物",
        layer: "L2",
        content: "发布产物位于 dist/app.exe，验收时检查哈希",
        confidence: 0.88,
      },
    ];
    response.write(
      `data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: { role: "assistant", content: JSON.stringify(candidates) },
        }],
      })}\n\n`,
    );
    response.write(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 18, completion_tokens: 20, total_tokens: 38 },
      })}\n\n`,
    );
  }
  response.end("data: [DONE]\n\n");
});
await listen(model, modelPort);

const seed = new Store(dataDir);
seed.put("providers", {
  id: "memory-local",
  name: "Memory Fake",
  baseUrl: `http://127.0.0.1:${modelPort}/v1`,
  model: "memory-model",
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
  const first = await chat(
    "请长期记住：NexcoreWork 发布前必须检查签名。联系邮箱是 test@example.com。",
  );
  const firstId = first.id;
  const firstRun = await waitForRun(firstId);
  assert.equal(firstRun.status, "completed");
  assert.equal(firstRun.output, "已确认长期约束。");
  const stepsBeforeMemory = firstRun.steps;

  const extracted = await request(`/api/runs/${firstId}/memory`, { method: "POST" });
  assert.equal(extracted.created, 2, JSON.stringify(extracted));
  assert.equal(extracted.duplicates, 1);
  assert.equal(extracted.evicted, 0);
  assert.equal(extracted.suppressed, 0);
  assert.equal(extracted.skipped.length, 1);
  assert.match(extracted.skipped[0].reason, /敏感信息/);
  assert.equal(extracted.entries.length, 2);
  assert.equal(memoryCalls, 1);

  const afterMemory = await request(`/api/runs/${firstId}`);
  assert.equal(afterMemory.steps, stepsBeforeMemory);
  assert.equal(afterMemory.output, "已确认长期约束。");

  const memoryRows = await request("/api/memory");
  const projectRows = memoryRows.filter(item => item.workspace === workspace);
  assert.equal(projectRows.length, 2);
  assert.ok(projectRows.every(item => item.status === "active"));
  assert.ok(projectRows.some(item => item.pinned === true && item.layer === "L3"));

  const graph = await request(`/api/memory/graph?workspace=${encodeURIComponent(workspace)}`);
  assert.ok(graph.nodes.some(item => item.type === "workspace"));
  assert.ok(graph.nodes.some(item => item.type === "session"));
  assert.ok(graph.nodes.some(item => item.type === "file" && item.name === "dist/app.exe"));
  assert.ok(graph.edges.some(item => item.relation === "applies_to"));
  assert.ok(graph.edges.some(item => item.relation === "references"));

  const logs = await request("/api/memory/log");
  assert.ok(logs.some(item => item.runId === firstId && item.created === 2));
  const usage = seed.list("usage");
  assert.ok(usage.some(item => item.runId === firstId && item.kind === "memory"));

  const projectDir = join(workspace, ".NexcoreWork");
  assert.equal(existsSync(join(projectDir, "memory.md")), true);
  assert.equal(existsSync(join(projectDir, "facts.json")), true);
  const memoryFile = readFileSync(join(projectDir, "memory.md"), "utf8");
  assert.match(memoryFile, /发布签名约束/);
  assert.doesNotMatch(memoryFile, /test@example\.com/);
  const facts = JSON.parse(readFileSync(join(projectDir, "facts.json"), "utf8"));
  assert.equal(facts.version, 1);
  assert.equal(facts.workspace, workspace);
  assert.equal(facts.memories.length, 2);
  assert.ok(facts.nodes.length >= 4);
  assert.ok(facts.edges.length >= 4);

  const settings = await request("/api/settings", {
    method: "PUT",
    body: {
      memoryInterval: 1,
      memoryIdleMinutes: 0,
    },
  });
  assert.equal(settings.memoryInterval, 1);
  assert.equal(settings.memoryIdleMinutes, 0);
  const second = await chat("继续遵守发布签名约束。");
  await waitForRun(second.id);
  try {
    await waitFor(async () => {
      const rows = await request("/api/memory/log");
      return rows.some(item => item.runId === second.id);
    }, "automatic memory extraction");
  } catch (error) {
    const trace = await request(`/api/runs/${second.id}/trace`);
    throw new Error(`${error.message}\ntrace=${JSON.stringify(trace)}`);
  }
  const automaticLogs = await request("/api/memory/log");
  const automatic = automaticLogs.find(item => item.sessionId === second.sessionId && item.runId === second.id);
  assert.ok(automatic);
  assert.match(automatic.trigger, /每 1 轮对话触发/);
  assert.equal(memoryCalls, 2);
  console.log("Rust memory extraction + graph + eviction path + project persistence: passed");
} finally {
  await stop(app);
  await new Promise(resolve_ => model.close(resolve_));
}

async function chat(message) {
  const payload = await request("/api/chat", {
    method: "POST",
    body: {
      message,
      providerId: "memory-local",
      workspace,
    },
    expected: 202,
  });
  return payload;
}

async function waitForRun(id) {
  return waitFor(async () => {
    const run = await request(`/api/runs/${id}`);
    return run.status === "completed" ? run : false;
  }, `run ${id}`);
}

async function waitFor(check, label) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    if (app.exitCode !== null) throw new Error(`app exited early\n${output}`);
    await new Promise(resolve_ => setTimeout(resolve_, 100));
  }
  throw new Error(`timed out waiting for ${label}\n${output}`);
}

async function request(path, init = {}) {
  const response = await fetch(`http://127.0.0.1:${appPort}${path}`, {
    method: init.method || "GET",
    headers: init.body ? { "content-type": "application/json" } : undefined,
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const expected = init.expected || 200;
  assert.equal(response.status, expected, output);
  const payload = await response.json();
  assert.equal(payload.ok, true, JSON.stringify(payload));
  return payload.data;
}

async function waitForStatus() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${appPort}/api/status`);
      if (response.ok) return;
    } catch {}
    if (app.exitCode !== null) throw new Error(`app exited early\n${output}`);
    await new Promise(resolve_ => setTimeout(resolve_, 100));
  }
  throw new Error(`app did not start\n${output}`);
}

async function freePort() {
  const server = createTcpServer();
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

async function stop(child) {
  if (child.exitCode !== null) return;
  const exited = new Promise(resolve_ => child.once("exit", resolve_));
  child.kill();
  await Promise.race([
    exited,
    new Promise(resolve_ => setTimeout(resolve_, 5000)),
  ]);
}
