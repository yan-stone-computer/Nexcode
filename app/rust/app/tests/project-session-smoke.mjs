import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { Store } from "../../../packages/core/store.ts";

const dataDir = mkdtempSync(join(tmpdir(), "nexcore-project-smoke-"));
const workspace = mkdtempSync(join(tmpdir(), "nexcore-project-workspace-"));
const modelPort = await freePort();
const appPort = await freePort();

const model = createServer(async (request, response) => {
  try {
    for await (const _chunk of request) {}
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: { role: "assistant", content: "分支测试完成。" } }],
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
    })}\n\n`);
    response.end("data: [DONE]\n\n");
  } catch (error) {
    console.error("fake model failed", error);
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }
});
model.on("clientError", error => console.error("fake model client error", error));
await listen(model, modelPort);

const store = new Store(dataDir);
store.put("providers", {
  id: "project-smoke-provider",
  name: "Project Smoke",
  baseUrl: `http://127.0.0.1:${modelPort}/v1`,
  model: "project-smoke-model",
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
  const project = await json("/api/projects", {
    method: "POST",
    body: JSON.stringify({ title: "分支与删除测试" }),
  });
  assert.equal(project.status, 200, output);
  const projectId = project.body.data.id;
  const projectWorkspace = project.body.data.workspace;
  assert.ok(existsSync(projectWorkspace));

  const session = await json("/api/sessions", {
    method: "POST",
    body: JSON.stringify({ title: "分支主对话", projectId }),
  });
  assert.equal(session.status, 200, output);
  const sessionId = session.body.data.id;

  const chat = await json("/api/chat", {
    method: "POST",
    body: JSON.stringify({
      message: "请返回一条用于分支测试的回答",
      sessionId,
      projectId,
      providerId: "project-smoke-provider",
    }),
  });
  assert.equal(chat.status, 202, JSON.stringify(chat.body));
  const runId = chat.body.data.id;
  const completed = await waitForRun(runId);
  assert.equal(completed.status, "completed", JSON.stringify(completed));

  const messages = await json(`/api/sessions/${sessionId}/messages`);
  const userMessage = messages.body.data.find(message => message.role === "user");
  assert.ok(userMessage);
  const fork = await json(`/api/sessions/${sessionId}/fork`, {
    method: "POST",
    body: JSON.stringify({ messageId: userMessage.id }),
  });
  assert.equal(fork.status, 200, JSON.stringify(fork.body));
  assert.equal(fork.body.data.draft, "请返回一条用于分支测试的回答");
  const branchId = fork.body.data.session.id;
  const branchMessages = await json(`/api/sessions/${branchId}/messages`);
  assert.equal(branchMessages.body.data.length, 0);

  const deletedBranch = await json(`/api/sessions/${branchId}`, {
    method: "DELETE",
    body: "{}",
  });
  assert.equal(deletedBranch.body.data.deleted, branchId);
  assert.equal(deletedBranch.body.data.runs >= 0, true);

  const deletedProject = await json(`/api/projects/${projectId}`, {
    method: "DELETE",
    body: JSON.stringify({ force: true, deleteWorkspace: true }),
  });
  assert.equal(deletedProject.status, 200, JSON.stringify(deletedProject.body));
  assert.equal(deletedProject.body.data.deleted, projectId);
  assert.ok(deletedProject.body.data.sessions >= 1);
  assert.equal(deletedProject.body.data.workspaceDeleted, true);
  assert.equal(existsSync(projectWorkspace), false);
  const projects = await json("/api/projects");
  assert.equal(projects.body.data.some(item => item.id === projectId), false);
  console.log("Rust project/session fork + cascade delete smoke: passed");
} finally {
  await stop(app);
  await new Promise(resolve_ => model.close(resolve_));
}

async function waitForRun(id) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const response = await json(`/api/runs/${id}`);
    if (["completed", "failed", "cancelled"].includes(response.body.data.status)) {
      return response.body.data;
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
  await Promise.race([
    exited,
    new Promise(resolve_ => setTimeout(resolve_, 5000)),
  ]);
}

async function listen(server, port = 0) {
  await new Promise((resolve_, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve_);
  });
}

async function freePort() {
  const server = createTcpServer();
  await listen(server);
  const port = server.address().port;
  await new Promise(resolve_ => server.close(resolve_));
  return port;
}
