import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

const dataDir = mkdtempSync(join(tmpdir(), "nexcore-provider-smoke-"));
const workspace = mkdtempSync(join(tmpdir(), "nexcore-provider-workspace-"));
mkdirSync(join(workspace, "project-a"));
writeFileSync(join(workspace, "notes.md"), "smoke");
const sessionToken = "c".repeat(64);
const appPort = await freePort();

const model = createHttpServer((request, response) => {
  if (request.method === "GET" && request.url === "/v1/models") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      data: [
        { id: "test-model", context_window: 32768 },
        { id: "second-model", context_length: "64k" },
      ],
    }));
    return;
  }
  if (request.method === "POST" && request.url === "/v1/audio/transcriptions") {
    request.resume();
    request.once("end", () => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        text: "测试音频",
        language: "zh",
        duration: 12.8,
        segments: [
          { start: 1.2, end: 5.9, text: "第一句", speaker: 1 },
          { start: 6, end: 12.8, text: "第二句" },
        ],
      }));
    });
    return;
  }
  if (request.method === "GET" && request.url === "/api/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, service: "NexcoreFileRead Test", version: "1.0.0" }));
    return;
  }
  if (request.method === "POST" && request.url === "/api/convert") {
    request.resume();
    request.once("end", () => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        filename: "document.pdf",
        markdown: "# 文档标题\n\n正文内容",
        ocr: false,
        engine: "test-file-read",
        warnings: ["test warning"],
      }));
    });
    return;
  }
  response.writeHead(404).end();
});
await listen(model);
const modelPort = model.address().port;

const app = spawn(resolve("rust/app/target/debug/nexcorework.exe"), [], {
  cwd: resolve("."),
  env: {
    ...process.env,
    PORT: String(appPort),
    NEXCORE_DATA_DIR: dataDir,
    NEXCORE_WORKSPACE_ROOT: workspace,
    NEXCORE_SESSION_TOKEN: sessionToken,
    NEXCORE_FILE_READ_URL: `http://127.0.0.1:${modelPort}`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
app.stdout.on("data", chunk => { output += chunk; });
app.stderr.on("data", chunk => { output += chunk; });

try {
  await waitForRoot();
  const created = await request("/api/providers", {
    method: "POST",
    body: JSON.stringify({
      name: "Local Provider Smoke",
      baseUrl: `http://127.0.0.1:${modelPort}/v1`,
      model: "test-model",
      keyEnv: "",
      capabilities: ["chat"],
    }),
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const id = created.body.data.id;
  assert.ok(id);

  const models = await request("/api/providers/models", {
    method: "POST",
    body: JSON.stringify({
      baseUrl: `http://127.0.0.1:${modelPort}/v1`,
      apiKey: "temporary-key",
    }),
  });
  assert.equal(models.status, 200, JSON.stringify(models.body));
  assert.deepEqual(models.body.data, ["test-model", "second-model"]);

  const tested = await request(`/api/providers/${id}/test`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(tested.status, 200, JSON.stringify(tested.body));
  assert.equal(tested.body.data.models[0], "test-model");
  assert.match(tested.body.data.message, /未执行收费对话/);

  const context = await request(`/api/providers/${id}/context`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(context.status, 200, JSON.stringify(context.body));
  assert.equal(context.body.data.provider.contextWindow, 32768);
  assert.equal(context.body.data.provider.contextWindowSource, "metadata");

  const probe = await request("/api/providers/probe", {
    method: "POST",
    body: "{}",
  });
  assert.equal(probe.status, 200, JSON.stringify(probe.body));
  assert.equal(probe.body.data.length, 7);
  assert.ok(probe.body.data.some(item => item.name === "Ollama"));

  const emptyAsr = await request("/api/asr");
  assert.equal(emptyAsr.body.data.configured, true);
  assert.match(emptyAsr.body.data.baseUrl, /siliconflow/);
  const savedAsr = await request("/api/asr", {
    method: "POST",
    body: JSON.stringify({
      name: "Local ASR",
      baseUrl: `http://127.0.0.1:${modelPort}/v1`,
      model: "asr-model",
      keyEnv: "NEXCORE_ASR_TEST_KEY",
      apiKey: "asr-secret",
      hotwords: "NexcoreWork",
    }),
  });
  assert.equal(savedAsr.status, 200, JSON.stringify(savedAsr.body));
  assert.equal(savedAsr.body.data.configured, true);
  assert.equal(savedAsr.body.data.hasKey, true);
  assert.match(readFileSync(join(dataDir, ".env"), "utf8"), /NEXCORE_ASR_TEST_KEY=asr-secret/);
  const form = new FormData();
  form.append("file", new Blob(["fake audio"], { type: "audio/wav" }), "sample.wav");
  const transcription = await request("/api/asr/transcribe", {
    method: "POST",
    body: form,
  });
  assert.equal(transcription.status, 200, JSON.stringify(transcription.body));
  assert.equal(transcription.body.data.text, "测试音频");
  assert.equal(transcription.body.data.segments, 2);
  assert.equal(transcription.body.data.diarized, true);
  assert.match(transcription.body.data.formatted, /\[说话人 1\] \[00:01 → 00:05\] 第一句/);
  const deletedAsr = await request("/api/asr", { method: "DELETE" });
  assert.equal(deletedAsr.body.data.deleted, "asr");
  assert.equal((await request("/api/asr")).body.data.configured, false);
  assert.doesNotMatch(readFileSync(join(dataDir, ".env"), "utf8"), /NEXCORE_ASR_TEST_KEY/);

  const listed = await request("/api/fs/list");
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.ok(listed.body.data.some(item => item.name === "project-a" && item.directory));
  assert.ok(listed.body.data.some(item => item.name === "notes.md" && !item.directory));
  const browsed = await request(
    `/api/fs/browse?path=${encodeURIComponent(workspace)}`,
  );
  assert.equal(browsed.status, 200, JSON.stringify(browsed.body));
  assert.ok(browsed.body.data.entries.some(item => item.name === "project-a"));
  const checked = await request(
    `/api/fs/check?path=${encodeURIComponent(workspace)}`,
  );
  assert.equal(checked.body.data.ok, true);
  assert.equal(checked.body.data.absolute, workspace);
  const deepseekPrice = await request("/api/price-hint", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-flash" }),
  });
  assert.equal(deepseekPrice.body.data.found, true);
  assert.equal(deepseekPrice.body.data.currency, "CNY");
  assert.equal(deepseekPrice.body.data.input, 2.13);
  assert.equal(deepseekPrice.body.data.output, 8.52);
  assert.equal(deepseekPrice.body.data.tiers.length, 4);
  const missingPrice = await request("/api/price-hint", {
    method: "POST",
    body: JSON.stringify({ model: "unknown-model" }),
  });
  assert.equal(missingPrice.body.data.found, false);
  assert.match(missingPrice.body.data.reason, /隐私模式/);
  const pricedProvider = await request("/api/providers", {
    method: "POST",
    body: JSON.stringify({
      name: "DeepSeek Price Smoke",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-flash",
      keyEnv: "",
      capabilities: ["chat"],
    }),
  });
  assert.equal(pricedProvider.status, 200, JSON.stringify(pricedProvider.body));
  const corrected = await request(
    `/api/providers/${pricedProvider.body.data.id}/correct-price`,
    { method: "POST", body: "{}" },
  );
  assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
  assert.equal(corrected.body.data.provider.inputPrice, 2.13);
  assert.equal(corrected.body.data.provider.outputPrice, 8.52);
  assert.equal(corrected.body.data.provider.priceOfficial, true);
  const correctedAll = await request("/api/providers/correct-prices", {
    method: "POST",
    body: "{}",
  });
  assert.equal(correctedAll.status, 200, JSON.stringify(correctedAll.body));
  assert.ok(correctedAll.body.data.corrected.length >= 1);

  const fileReadStatus = await request("/api/file-read/status");
  assert.equal(fileReadStatus.body.data.available, true);
  assert.equal(fileReadStatus.body.data.engine, "NexcoreFileRead Test");
  const documentForm = new FormData();
  documentForm.append(
    "file",
    new Blob(["fake pdf"], { type: "application/pdf" }),
    "document.pdf",
  );
  const converted = await request("/api/file-read/convert", {
    method: "POST",
    body: documentForm,
  });
  assert.equal(converted.status, 200, JSON.stringify(converted.body));
  assert.match(converted.body.data.markdown, /文档标题/);
  assert.equal(converted.body.data.engine, "test-file-read");
  assert.deepEqual(converted.body.data.warnings, ["test warning"]);
  console.log("Rust provider + ASR + filesystem + document smoke: passed");
} finally {
  await stop(app);
  await new Promise(resolve_ => model.close(resolve_));
}

async function request(path, init = {}) {
  const response = await fetch(`http://127.0.0.1:${appPort}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${sessionToken}`,
      ...(init.body && !(init.body instanceof FormData)
        ? { "content-type": "application/json" }
        : {}),
      ...init.headers,
    },
  });
  return { status: response.status, body: await response.json() };
}

async function waitForRoot() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${appPort}/`);
      if (response.ok) return;
    } catch {}
    if (app.exitCode !== null) throw new Error(`app exited early\n${output}`);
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

async function listen(server) {
  await new Promise((resolve_, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve_);
  });
}

async function freePort() {
  const server = createTcpServer();
  await listen(server);
  const port = server.address().port;
  await new Promise(resolve_ => server.close(resolve_));
  return port;
}
