import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { Store } from "../../../packages/core/store.ts";

const dataDir = mkdtempSync(join(tmpdir(), "nexcore-chat-smoke-"));
const workspace = join(dataDir, "workspace");
const modelPort = await freePort();
const appPort = await freePort();
let requests = 0;

const model = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (req.url?.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
    return;
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  assert.match(JSON.stringify(body.messages), /ORION-42/);
  assert.match(JSON.stringify(body.messages), /\[K1\]/);
  requests++;
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
  });
  if (requests === 1) {
    res.write(
      `data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [{
              index: 0,
              id: "call-loader",
              type: "function",
              function: {
                name: "builtin_tool_load",
                arguments: JSON.stringify({ group: "文本与编码" }),
              },
            }],
          },
        }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
      })}\n\n`,
    );
  } else if (requests === 2) {
    assert.equal(body.messages.at(-1).role, "tool");
    assert.match(body.messages.at(-1).content, /文本与编码/);
    res.write(
      `data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [{
              index: 0,
              id: "call-json",
              type: "function",
              function: {
                name: "builtin_json",
                arguments: JSON.stringify({ text: '{"x":1}', mode: "pretty" }),
              },
            }],
          },
        }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      })}\n\n`,
    );
  } else {
    assert.equal(body.messages.at(-1).role, "tool");
    res.write(
      `data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: { role: "assistant", content: "工具结果已处理。" },
        }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 },
      })}\n\n`,
    );
  }
  res.end("data: [DONE]\n\n");
});
await listen(model, modelPort);

const store = new Store(dataDir);
store.importDocument("验收样本", "项目验收代号是 ORION-42，发布时不得遗漏这个编号。");
store.put("providers", {
  id: "smoke-local",
  name: "Fake Local",
  baseUrl: `http://127.0.0.1:${modelPort}/v1`,
  model: "fake-chat",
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
let appOutput = "";
app.stdout.on("data", chunk => { appOutput += chunk; });
app.stderr.on("data", chunk => { appOutput += chunk; });
try {
  await waitForStatus(appPort);
  const response = await fetch(`http://127.0.0.1:${appPort}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "验收代号 ORION-42 是什么？并把这段 JSON 格式化",
      providerId: "smoke-local",
    }),
  });
  assert.equal(response.status, 202, appOutput);
  const created = await response.json();
  assert.equal(created.ok, true);
  const runId = created.data.id;
  assert.ok(runId);

  const streamResponse = await fetch(
    `http://127.0.0.1:${appPort}/api/runs/${runId}/stream?after=0`,
  );
  assert.equal(streamResponse.status, 200);
  const controller = new AbortController();
  const text = await readUntil(streamResponse.body, "run.end", controller);
  controller.abort();
  assert.match(text, /tool\.result/);
  assert.match(text, /run\.end/);

  const detail = await json(`/api/runs/${runId}`);
  assert.equal(detail.data.status, "completed");
  assert.equal(detail.data.output, "工具结果已处理。");
  assert.equal(detail.data.steps, 3);
  assert.equal(requests, 3);

  const messages = await json(`/api/sessions/${created.data.sessionId}/messages`);
  assert.equal(messages.data.filter(message => message.role === "assistant").length, 1);
  console.log("Rust chat + tool loop + SSE smoke: passed");
} finally {
  app.kill();
  model.close();
}

async function freePort() {
  const server = createServer();
  await listen(server, 0);
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
}

async function waitForStatus(port) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/status`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`app did not start\n${appOutput}`);
}

async function json(path) {
  const response = await fetch(`http://127.0.0.1:${appPort}${path}`);
  assert.equal(response.status, 200);
  return response.json();
}

async function readUntil(body, needle, controller) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes(needle)) {
    const read = await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    ]);
    if (read.done) break;
    text += decoder.decode(read.value, { stream: true });
  }
  return text;
}
