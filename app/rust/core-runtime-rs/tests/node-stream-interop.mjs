import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { complete } from "../../../packages/core/provider.ts";

const crateDirectory = resolve(import.meta.dirname, "..");
const repositoryRoot = resolve(crateDirectory, "../..");
const manifestPath = join(crateDirectory, "Cargo.toml");
const directory = mkdtempSync(join(tmpdir(), "nexcore-stream-interop-"));

const reasoning = Buffer.from(
  `data: ${JSON.stringify({
    choices: [{ delta: { reasoning_content: "思考" } }],
  })}\n\n`,
);
const content = Buffer.from(
  `data: ${JSON.stringify({
    choices: [{ delta: { content: "你好" } }],
  })}\n\n`,
);
const contentSplit = content.indexOf(Buffer.from("好")) + 1;
const toolStart = Buffer.from(
  `data: ${JSON.stringify({
    choices: [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call-1",
              function: { name: "echo", arguments: '{"x":' },
            },
          ],
        },
      },
    ],
  })}\n\n`,
);
const toolEnd = Buffer.from(
  `data: ${JSON.stringify({
    choices: [
      {
        finish_reason: "tool_calls",
        delta: {
          tool_calls: [{ index: 0, function: { arguments: "1}" } }],
        },
      },
    ],
    usage: { prompt_tokens: 4, completion_tokens: 5 },
  })}\n\n`,
);
const done = Buffer.from("data: [DONE]\n\n");
const chunks = [
  reasoning,
  content.subarray(0, contentSplit),
  content.subarray(contentSplit),
  toolStart,
  toolEnd,
  done,
];

try {
  const server = createServer((request, response) => {
    assert.equal(request.url, "/v1/chat/completions");
    response.writeHead(200, { "content-type": "text/event-stream" });
    let index = 0;
    const send = () => {
      if (index >= chunks.length) {
        response.end();
        return;
      }
      response.write(chunks[index++]);
      setTimeout(send, 2);
    };
    send();
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const provider = {
    id: "local-stream",
    name: "Local Stream",
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    model: "test-model",
    enabled: true,
    keyEnv: "",
    builtin: false,
    capabilities: ["chat"],
    contextWindow: 65536,
    inputPrice: 1,
    outputPrice: 1,
  };
  const deltas = [];
  const completion = await complete(
    provider,
    { network: true, outputTokens: 4096 },
    [{ role: "user", content: "hi" }],
    [],
    new AbortController().signal,
    (text, kind) => deltas.push({ kind: kind || "content", text }),
  );

  writeFileSync(
    join(directory, "stream-baseline.json"),
    JSON.stringify({
      chunks: chunks.map((chunk) => [...chunk]),
      completion: {
        message: completion.message,
        inputTokens: completion.inputTokens,
        outputTokens: completion.outputTokens,
        estimated: completion.estimated,
        reasoning: completion.reasoning,
        finishReason: completion.finishReason,
        bytes: completion.bytes,
      },
      deltas,
    }),
  );

  const rustup =
    process.env.RUSTUP ?? join(homedir(), ".cargo", "bin", "rustup.exe");
  assert.ok(existsSync(rustup), `rustup not found at ${rustup}`);
  const vcvars =
    process.env.NEXCORE_VCVARS ??
    "D:\\CodeEditor\\VisualStudio\\product\\VC\\Auxiliary\\Build\\vcvars64.bat";
  const cargoTest = `"${rustup}" run stable-x86_64-pc-windows-msvc cargo test --manifest-path "${manifestPath}" stream::tests::node_stream_interop -- --ignored --exact`;
  const command = existsSync(vcvars)
    ? `"${vcvars}" >nul && ${cargoTest}`
    : cargoTest;
  const rust = spawn(command, {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      NEXCORE_STREAM_INTEROP_DIR: directory,
      NEXCORE_STREAM_INTEROP_URL: provider.baseUrl,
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
    throw new Error(
      `Rust stream interop test failed\n${stdout}\n${stderr}`,
    );
  }
  await new Promise((resolveClose, reject) =>
    server.close((error) => (error ? reject(error) : resolveClose())),
  );

  rmSync(directory, { recursive: true, force: true });
  console.log("Node ↔ Rust stream interop: passed");
} catch (error) {
  console.error(`Stream interop directory kept for inspection: ${directory}`);
  throw error;
}
