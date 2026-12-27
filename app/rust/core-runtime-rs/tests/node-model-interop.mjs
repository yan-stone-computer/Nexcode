import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Runtime } from "../../../packages/core/runtime.ts";
import { Store } from "../../../packages/core/store.ts";

const crateDirectory = resolve(import.meta.dirname, "..");
const repositoryRoot = resolve(crateDirectory, "../..");
const manifestPath = join(crateDirectory, "Cargo.toml");
const directory = mkdtempSync(join(tmpdir(), "nexcore-model-interop-"));

try {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const packet = JSON.parse(body);
    if (packet.model === "agnes-3.0-flash") {
      response.writeHead(429, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "rate limited" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: "ok" } }],
      })}\n\n`,
    );
    response.write(
      `data: ${JSON.stringify({
        choices: [{ finish_reason: "stop", delta: {} }],
        usage: { prompt_tokens: 4, completion_tokens: 5 },
      })}\n\n`,
    );
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const store = new Store(directory);
  const providers = [
    {
      id: "n-first",
      name: "First",
      model: "agnes-3.0-flash",
      baseUrl,
      keyEnv: "",
      builtin: false,
      enabled: true,
      capabilities: ["chat"],
      inputPrice: 0,
      outputPrice: 0,
      contextWindow: 512000,
    },
    {
      id: "n-second",
      name: "Second",
      model: "agnes-2.5-flash",
      baseUrl,
      keyEnv: "",
      builtin: false,
      enabled: true,
      capabilities: ["chat"],
      inputPrice: 0,
      outputPrice: 0,
      contextWindow: 16000,
    },
  ];
  for (const provider of providers) store.put("providers", provider);
  const runtime = new Runtime(store, join(directory, "workspace"));
  const run = {
    id: "node-model-run",
    providerId: "n-first",
    provider: providers[0],
    model: "agnes-3.0-flash",
    agent: { name: "通用助手" },
    agentId: "assistant",
    status: "running",
    steps: 0,
    tokens: 0,
    cost: 0,
    process: [],
    pending: [],
    checkpoint: [],
    settings: {
      contextWindow: 65536,
      outputTokens: 4096,
      budget: 100,
      fallback: ["n-second"],
    },
  };
  store.put("runs", run);
  const completion = await runtime.modelOnce(
    run,
    [{ role: "user", content: "hello" }],
    [],
    new AbortController().signal,
    true,
  );
  const saved = store.require("runs", "node-model-run");
  const events = store.trace("node-model-run", 0);
  writeFileSync(
    join(directory, "model-baseline.json"),
    JSON.stringify({
      baseUrl,
      completion: {
        message: completion.message,
        inputTokens: completion.inputTokens,
        outputTokens: completion.outputTokens,
      },
      run: {
        providerId: saved.providerId,
        model: saved.model,
        steps: saved.steps,
        tokens: saved.tokens,
        cost: saved.cost,
        process: saved.process,
      },
      eventTypes: events.map((event) => event.type),
      usage: store.list("usage").filter((item) => item.runId === saved.id).length,
      firstFailures: store.require("router_stats", "n-first").failures,
      secondSamples: store.require("router_stats", "n-second").samples,
      secondFailures: store.require("router_stats", "n-second").failures,
    }),
  );
  runtime.shutdown();
  store.close();

  const rustup =
    process.env.RUSTUP ?? join(homedir(), ".cargo", "bin", "rustup.exe");
  assert.ok(existsSync(rustup), `rustup not found at ${rustup}`);
  const vcvars =
    process.env.NEXCORE_VCVARS ??
    "D:\\CodeEditor\\VisualStudio\\product\\VC\\Auxiliary\\Build\\vcvars64.bat";
  const cargoTest = `"${rustup}" run stable-x86_64-pc-windows-msvc cargo test --manifest-path "${manifestPath}" model::tests::node_model_interop -- --ignored --exact`;
  const command = existsSync(vcvars)
    ? `"${vcvars}" >nul && ${cargoTest}`
    : cargoTest;
  const rust = spawn(command, {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      NEXCORE_MODEL_INTEROP_DIR: directory,
    },
    shell: true,
  });
  let stdout = "";
  let stderr = "";
  rust.stdout.setEncoding("utf8");
  rust.stderr.setEncoding("utf8");
  rust.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  rust.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const status = await new Promise((resolveExit, rejectExit) => {
    rust.once("error", rejectExit);
    rust.once("close", resolveExit);
  });
  if (status !== 0) {
    throw new Error(`Rust model interop test failed\n${stdout}\n${stderr}`);
  }
  await new Promise((resolveClose, reject) =>
    server.close((error) => (error ? reject(error) : resolveClose())),
  );

  rmSync(directory, { recursive: true, force: true });
  console.log("Node ↔ Rust model fallback interop: passed");
} catch (error) {
  console.error(`Model interop directory kept for inspection: ${directory}`);
  throw error;
}
