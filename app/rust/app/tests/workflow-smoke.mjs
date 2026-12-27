import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { Store } from "../../../packages/core/store.ts";

const dataDir = mkdtempSync(join(tmpdir(), "nexcore-workflow-smoke-"));
const workspace = mkdtempSync(join(tmpdir(), "nexcore-workflow-workspace-"));
const modelPort = await freePort();
const appPort = await freePort();
let modelCalls = 0;

const model = createServer(async (request, response) => {
  if (request.method === "GET") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "workflow-model", context_window: 65536 }] }));
    return;
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  modelCalls++;
  const prompt = JSON.stringify(body.messages);
  const content = prompt.includes("这是第 2 / 2 遍")
    ? "迭代2"
    : prompt.includes("这是第 1 / 2 遍")
      ? "迭代1"
      : prompt.includes("条件测试")
        ? "abc"
        : "阶段一结果";
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(`data: ${JSON.stringify({
    choices: [{ index: 0, delta: { role: "assistant", content } }],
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
  id: "workflow-provider",
  name: "Workflow Model",
  baseUrl: `http://127.0.0.1:${modelPort}/v1`,
  model: "workflow-model",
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
  const workflow = await json("/api/workflows", {
    method: "POST",
    body: JSON.stringify({
      name: "Rust 完整流程",
      nodes: [
        { id: "start", type: "start", label: "开始", prompt: "" },
        { id: "model", type: "model", label: "模型", prompt: "{{previous}}" },
        { id: "loop", type: "loop", label: "迭代", prompt: "继续完善 {{previous}}", repeat: 2 },
        { id: "condition", type: "condition", label: "检查", prompt: "", when: "迭代2" },
        { id: "end", type: "end", label: "结束", prompt: "{{previous}}" },
      ],
    }),
  });
  assert.equal(workflow.status, 200, JSON.stringify(workflow.body));
  const run = await json(`/api/workflows/${workflow.body.data.id}/run`, {
    method: "POST",
    body: JSON.stringify({
      message: "执行完整流程",
      providerId: "workflow-provider",
    }),
  });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const completed = await waitForRun(run.body.data.id);
  assert.match(completed.output, /条件满足/);
  assert.match(completed.output, /迭代2/);
  assert.equal(completed.nodeIndex, 5);
  assert.equal(modelCalls, 3);
  const trace = await json(`/api/runs/${completed.id}/trace`);
  assert.ok(trace.body.data.some(event => event.type === "node.loop"));
  assert.ok(trace.body.data.some(event => event.type === "node.condition" && event.data.passed === true));
  const beforeTrialRuns = (await json("/api/runs/summary")).body.data.length;
  const trial = await json(`/api/workflows/${workflow.body.data.id}/nodes/1/trial`, {
    method: "POST",
    body: JSON.stringify({
      input: "样本输入",
      providerId: "workflow-provider",
    }),
  });
  assert.equal(trial.status, 200, JSON.stringify(trial.body));
  assert.equal(trial.body.data.steps.length, 1);
  assert.equal(trial.body.data.steps[0].nodeId, "model");
  const trialChain = await json(`/api/workflows/${workflow.body.data.id}/nodes/3/trial`, {
    method: "POST",
    body: JSON.stringify({
      input: "链式样本",
      from: 1,
      providerId: "workflow-provider",
    }),
  });
  assert.equal(trialChain.status, 200, JSON.stringify(trialChain.body));
  assert.equal(trialChain.body.data.steps.length, 3);
  assert.equal(
    (await json("/api/runs/summary")).body.data.length,
    beforeTrialRuns,
    "trial must not leave run records",
  );

  const blockedFlow = await json("/api/workflows", {
    method: "POST",
    body: JSON.stringify({
      name: "条件阻断",
      nodes: [
        { id: "start2", type: "start", label: "开始", prompt: "" },
        { id: "model2", type: "model", label: "模型", prompt: "条件测试" },
        { id: "condition2", type: "condition", label: "阻断", prompt: "", when: "xyz" },
        { id: "end2", type: "end", label: "不应到达", prompt: "" },
      ],
    }),
  });
  assert.equal(blockedFlow.status, 200, JSON.stringify(blockedFlow.body));
  const blockedRun = await json(`/api/workflows/${blockedFlow.body.data.id}/run`, {
    method: "POST",
    body: JSON.stringify({
      message: "执行阻断流程",
      providerId: "workflow-provider",
    }),
  });
  assert.equal(blockedRun.status, 202, JSON.stringify(blockedRun.body));
  const blocked = await waitForRun(blockedRun.body.data.id);
  assert.match(blocked.output, /条件节点「阻断」没通过/);
  assert.equal(blocked.nodeIndex, 4);
  console.log("Rust workflow execution + node trial smoke: passed");
} finally {
  await stop(app);
  await new Promise(resolve_ => model.close(resolve_));
}

async function waitForRun(id) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const response = await json(`/api/runs/${id}`);
    const run = response.body.data;
    if (["completed", "failed", "cancelled"].includes(run.status)) {
      assert.equal(run.status, "completed", JSON.stringify(run));
      return run;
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
