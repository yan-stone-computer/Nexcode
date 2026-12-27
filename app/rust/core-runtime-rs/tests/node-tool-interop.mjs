import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Runtime } from "../../../packages/core/runtime.ts";
import { Store } from "../../../packages/core/store.ts";
import { executeTool } from "../../../packages/core/tools.ts";

const crateDirectory = resolve(import.meta.dirname, "..");
const repositoryRoot = resolve(crateDirectory, "../..");
const manifestPath = join(crateDirectory, "Cargo.toml");
const directory = mkdtempSync(join(tmpdir(), "nexcore-tool-interop-"));
mkdirSync(join(directory, "workspace"), { recursive: true });
mkdirSync(join(directory, "node-write-workspace"), { recursive: true });
mkdirSync(join(directory, "command-workspace"), { recursive: true });
mkdirSync(join(directory, "render-workspace"), { recursive: true });
writeFileSync(
  join(directory, "workspace", "sample.txt"),
  "零一二三四五六七八九十".repeat(30),
);
writeFileSync(
  join(directory, "command-workspace", "tool-command.js"),
  [
    'const fs = require("node:fs");',
    'fs.writeFileSync("made.txt", "ok");',
    "if (process.env.NEXCORE_TEST_SECRET) {",
    '  process.stderr.write("secret leaked");',
    "  process.exit(9);",
    "}",
    'process.stdout.write("hello from command");',
    'process.stderr.write("warn");',
    "process.exit(7);",
  ].join("\n"),
);
writeFileSync(
  join(directory, "render-workspace", "frame.svg"),
  '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#2563eb"/><circle cx="200" cy="150" r="60" fill="white"/></svg>',
);

try {
  const store = new Store(directory);
  const runtime = new Runtime(store, join(directory, "workspace"));
  const run = {
    id: "node-tool-run",
    kind: "chat",
    status: "running",
    accessMode: "ask",
    agentId: "assistant",
    agent: { name: "通用助手", tools: ["builtin_json"] },
    settings: { maxToolCalls: 8, toolLoading: "all", toolTimeoutMs: 0 },
    pending: [
      {
        id: "call-json",
        type: "function",
        function: {
          name: "builtin_json",
          arguments: JSON.stringify({
            text: '{"b":2,"a":1}',
            mode: "pretty",
          }),
        },
      },
    ],
    checkpoint: [],
    process: [{ seq: 1, tools: [] }],
    toolFailures: {},
    citations: [],
    computerMode: false,
  };
  store.put("runs", run);
  await runtime.tools(run, new AbortController().signal);
  const saved = store.require("runs", "node-tool-run");
  const receipt = store
    .list("receipts")
    .find((item) => item.runId === saved.id);
  const checkpoint = JSON.parse(saved.checkpoint[0].content);
  const statsRun = {
    ...run,
    id: "node-stats-run",
    agent: { name: "通用助手", tools: ["builtin_text_stats"] },
    pending: [
      {
        id: "call-stats",
        type: "function",
        function: {
          name: "builtin_text_stats",
          arguments: JSON.stringify({ text: "你好 world\n\n第二段😀" }),
        },
      },
    ],
    checkpoint: [],
    process: [{ seq: 1, tools: [] }],
    toolFailures: {},
  };
  store.put("runs", statsRun);
  await runtime.tools(statsRun, new AbortController().signal);
  const savedStats = store.require("runs", "node-stats-run");
  const statsReceipt = store
    .list("receipts")
    .find((item) => item.runId === savedStats.id);
  const statsCheckpoint = JSON.parse(savedStats.checkpoint[0].content);
  const extraCases = [
    {
      id: "node-convert-run",
      tool: "builtin_text_convert",
      args: { text: "ＡＢＣ\nabc", operation: "halfwidth" },
    },
    {
      id: "node-hash-run",
      tool: "builtin_hash",
      args: { text: "abc", operation: "sha256" },
    },
    {
      id: "node-jwt-run",
      tool: "builtin_jwt",
      args: {
        token:
          "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyIiwiaWF0IjoxNzAwMDAwMDAwfQ.",
      },
    },
  ];
  for (const item of extraCases) {
    const extraRun = {
      ...run,
      id: item.id,
      agent: { name: "通用助手", tools: [item.tool] },
      pending: [
        {
          id: `call-${item.id}`,
          type: "function",
          function: {
            name: item.tool,
            arguments: JSON.stringify(item.args),
          },
        },
      ],
      checkpoint: [],
      process: [{ seq: 1, tools: [] }],
      toolFailures: {},
    };
    store.put("runs", extraRun);
    await runtime.tools(extraRun, new AbortController().signal);
    const savedExtra = store.require("runs", item.id);
    item.receipt = store
      .list("receipts")
      .find((record) => record.runId === savedExtra.id).result;
    item.checkpoint = JSON.parse(savedExtra.checkpoint[0].content).result;
  }
  const workspaceCases = [
    {
      id: "node-list-run",
      tool: "builtin_list_files",
      args: { path: "." },
    },
    {
      id: "node-read-run",
      tool: "builtin_read_file",
      args: { path: "sample.txt", offset: 3, limit: 200 },
    },
  ];
  for (const item of workspaceCases) {
    const workspaceRun = {
      ...run,
      id: item.id,
      agent: { name: "通用助手", tools: [item.tool] },
      pending: [
        {
          id: `call-${item.id}`,
          type: "function",
          function: {
            name: item.tool,
            arguments: JSON.stringify(item.args),
          },
        },
      ],
      checkpoint: [],
      process: [{ seq: 1, tools: [] }],
      toolFailures: {},
    };
    store.put("runs", workspaceRun);
    await runtime.tools(workspaceRun, new AbortController().signal);
    const savedWorkspace = store.require("runs", item.id);
    item.receipt = store
      .list("receipts")
      .find((record) => record.runId === savedWorkspace.id).result;
    item.checkpoint = JSON.parse(savedWorkspace.checkpoint[0].content).result;
  }
  const writeResult = await executeTool(
    store,
    join(directory, "node-write-workspace"),
    "builtin_write_file",
    { path: "nested/node.txt", content: "第一行\n第二行" },
    {},
  );
  const appendResult = await executeTool(
    store,
    join(directory, "node-write-workspace"),
    "builtin_write_file",
    { path: "nested/node.txt", content: "\n第三行", append: true },
    {},
  );
  const editResult = await executeTool(
    store,
    join(directory, "node-write-workspace"),
    "builtin_edit_file",
    { path: "nested/node.txt", oldText: "第二行", newText: "第二段" },
    {},
  );
  const apiDocs = await executeTool(
    store,
    join(directory, "workspace"),
    "builtin_api_docs",
    { query: " DeepSeek " },
    {},
  );
  const renderPreview = await executeTool(
    store,
    join(directory, "render-workspace"),
    "builtin_render_preview",
    {
      path: "frame.svg",
      out: "preview.png",
      width: 400,
      height: 300,
      timeMs: 0,
    },
    {},
  );
  process.env.NEXCORE_TEST_SECRET = "must-not-leak";
  const commandResult = await executeTool(
    store,
    join(directory, "command-workspace"),
    "builtin_run_command",
    { command: "node tool-command.js", cwd: ".", timeoutMs: 10_000 },
    {},
  );
  const commandReceipt = {
    command: commandResult.command,
    cwd: commandResult.cwd,
    exitCode: commandResult.exitCode,
    timedOut: commandResult.timedOut,
    stdout: commandResult.stdout,
    stderr: commandResult.stderr,
    note: commandResult.note,
    changedFiles: commandResult.changedFiles.map(
      ({ path, added, removed, bytes }) => ({
        path: path.replaceAll("\\", "/"),
        added,
        removed,
        bytes,
      }),
    ),
  };
  const fixtureServer = createServer((request, response) => {
    if (request.method === "POST" && request.url === "/search") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          results: [
            {
              title: "Rust",
              url: "https://example.com/rust",
              publishedDate: "2026-11-23T12:00:00Z",
              author: "Ferris",
              highlights: [" one \n two ", "second", "third"],
            },
            {
              title: "",
              url: "https://example.com/second",
              highlights: [],
            },
          ],
        }),
      );
      return;
    }
    if (request.url === "/start") {
      response.writeHead(302, { location: "/page" });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(
      "<html><style>x</style><body>Hello &amp; <b>world</b><script>bad()</script></body></html>",
    );
  });
  await new Promise((resolve, reject) => {
    fixtureServer.once("error", reject);
    fixtureServer.listen(0, "127.0.0.1", resolve);
  });
  const fixtureAddress = fixtureServer.address();
  const fixtureOrigin = `http://127.0.0.1:${fixtureAddress.port}`;
  const fixtureUrl = `${fixtureOrigin}/start`;
  store.put("settings", { ...store.settings(), network: true });
  const fetched = await executeTool(
    store,
    join(directory, "workspace"),
    "builtin_web_fetch",
    { url: fixtureUrl, maxCharacters: 500 },
    { allowPrivateNetwork: true },
  );
  const webFetch = {
    ...fetched,
    url: fetched.url.replace(/^http:\/\/127\.0\.0\.1:\d+/, "http://fixture"),
  };
  store.put("search", { id: "search", baseUrl: fixtureOrigin });
  process.env.NEXCORE_SEARCH_KEY = "secret";
  const webSearch = await executeTool(
    store,
    join(directory, "workspace"),
    "builtin_web_search",
    {
      query: " rust ",
      count: 1,
      freshness: "day",
      domains: "example.com, docs.rs",
    },
    {},
  );
  delete process.env.NEXCORE_SEARCH_KEY;
  await new Promise((resolve, reject) =>
    fixtureServer.close((error) => (error ? reject(error) : resolve())),
  );
  const reviewRules = await executeTool(
    store,
    join(directory, "workspace"),
    "builtin_review_rules",
    { files: "src/a.ts\nREADME.md,lib/x.rs src/a.ts" },
    {},
  );
  const gitWorkspace = join(directory, "git-workspace");
  mkdirSync(gitWorkspace, { recursive: true });
  const git = (...args) => {
    const result = spawnSync("git", args, {
      cwd: gitWorkspace,
      encoding: "utf8",
    });
    assert.equal(
      result.status,
      0,
      `git ${args.join(" ")} failed: ${result.stderr}`,
    );
  };
  writeFileSync(join(gitWorkspace, "tracked.txt"), "before\n");
  git("init", "-q");
  git("add", "tracked.txt");
  git(
    "-c",
    "user.name=Interop",
    "-c",
    "user.email=interop@example.com",
    "commit",
    "-qm",
    "initial",
  );
  writeFileSync(join(gitWorkspace, "tracked.txt"), "after\n");
  writeFileSync(join(gitWorkspace, "new.txt"), "untracked\n");
  const gitDiff = await executeTool(
    store,
    gitWorkspace,
    "builtin_git_diff",
    { scope: "workspace" },
    {},
  );
  store.importDocument(
    "NexcoreWork 知识库",
    "NEXCORE-KB-ALPHA 说明：NexcoreWork 使用蓝白风格，并支持知识库回答。",
  );
  const kbRun = {
    ...run,
    id: "node-kb-run",
    agent: { name: "通用助手", tools: ["builtin_kb_search"] },
    pending: [
      {
        id: "call-kb",
        type: "function",
        function: {
          name: "builtin_kb_search",
          arguments: JSON.stringify({ query: "nexcore-kb-alpha" }),
        },
      },
    ],
    checkpoint: [],
    process: [{ seq: 1, tools: [] }],
    toolFailures: {},
    citations: [],
  };
  store.put("runs", kbRun);
  await runtime.tools(kbRun, new AbortController().signal);
  const savedKb = store.require("runs", "node-kb-run");
  const kbReceipt = store
    .list("receipts")
    .find((item) => item.runId === "node-kb-run");
  const kb = {
    receiptResult: kbReceipt.result,
    checkpointResult: JSON.parse(savedKb.checkpoint[0].content).result,
    citations: savedKb.citations,
  };
  store.put("memory", {
    id: "memory-blue",
    content: "用户喜欢蓝白风格",
    status: "active",
  });
  store.put("memory", {
    id: "memory-other",
    content: "无关内容",
    status: "active",
  });
  store.put("files", {
    id: "file-1",
    name: "上传.md",
    content: "零一二三四五六七八九十",
    characters: 11,
  });
  const pluginRoot = join(directory, "plugin");
  mkdirSync(join(pluginRoot, "refs"), { recursive: true });
  writeFileSync(join(pluginRoot, "refs", "a.md"), "资源正文");
  store.put("plugins", {
    id: "local-test",
    name: "测试技能",
    body: "技能正文",
    resourceRoot: pluginRoot,
    resourceCount: 1,
    resources: [{ path: "refs/a.md", binary: false }],
  });
  store.put("receipts", {
    id: "store-run:ref",
    runId: "store-run",
    tool: "builtin_read_file",
    result: { ok: "😀" },
    duration: 7,
  });
  const storeRun = { id: "store-run", files: ["file-1"] };
  const storeTools = {
    memory: await executeTool(
      store,
      join(directory, "workspace"),
      "builtin_memory_search",
      { query: "蓝白" },
      {},
    ),
    upload: runtime.readUpload(storeRun, {
      id: "file-1",
      offset: 2,
      limit: 200,
    }),
    context: runtime.readContextRef(storeRun, { receipt: "store-run:ref" }),
    skillBody: await executeTool(
      store,
      join(directory, "workspace"),
      "builtin_skill_read",
      { skill: "测试技能" },
      {},
    ),
    skillResource: await executeTool(
      store,
      join(directory, "workspace"),
      "builtin_skill_read",
      { skill: "测试技能", path: "refs/a.md" },
      {},
    ),
  };
  const xerjServer = createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url.includes("_hub")) {
      response.end(
        JSON.stringify({
          corpora: [
            {
              slug: "repo",
              best_score: 3.5,
              licence_spdx: "MIT",
              best_hit: {
                file: "src/lib.rs",
                line: "12",
                text: "hub passage",
                licence_warning: "check notice",
              },
            },
          ],
        }),
      );
    } else {
      response.end(
        JSON.stringify({
          hits: {
            hits: [
              {
                _index: "ax-code",
                _id: "doc-1",
                _score: 2.5,
                _source: {
                  path: "src/main.rs",
                  text: "local passage",
                  start_line: "7",
                },
              },
            ],
          },
        }),
      );
    }
  });
  await new Promise((resolve, reject) => {
    xerjServer.once("error", reject);
    xerjServer.listen(0, "127.0.0.1", resolve);
  });
  const xerjAddress = xerjServer.address();
  const xerjOrigin = `http://127.0.0.1:${xerjAddress.port}`;
  store.put("xerj", {
    id: "config",
    enabled: true,
    baseUrl: xerjOrigin,
    index: "ax-*",
  });
  process.env.XERJ_API_KEY = "secret";
  const xerj = {
    local: await executeTool(
      store,
      join(directory, "workspace"),
      "builtin_xerj_search",
      { query: "main" },
      {},
    ),
    hub: await executeTool(
      store,
      join(directory, "workspace"),
      "builtin_xerj_search",
      { query: "hub", mode: "hub" },
      {},
    ),
  };
  delete process.env.XERJ_API_KEY;
  writeFileSync(join(directory, ".env"), "XERJ_API_KEY=secret\n", {
    flag: "a",
  });
  await new Promise((resolve, reject) =>
    xerjServer.close((error) => (error ? reject(error) : resolve())),
  );
  writeFileSync(
    join(directory, "tool-baseline.json"),
    JSON.stringify({
      receiptResult: receipt.result,
      checkpoint: {
        tool: checkpoint.tool,
        result: checkpoint.result,
      },
      processTool: saved.process[0].tools[0],
      pending: saved.pending,
      stats: {
        receiptResult: statsReceipt.result,
        checkpoint: {
          tool: statsCheckpoint.tool,
          result: statsCheckpoint.result,
        },
      },
      extra: extraCases,
      workspace: workspaceCases,
      write: {
        create: writeResult,
        append: appendResult,
        edit: editResult,
      },
      apiDocs,
      renderPreview,
      command: commandReceipt,
      webFetch,
      webSearch,
      reviewRules,
      gitDiff,
      kb,
      storeTools,
      xerj,
      eventTypes: store
        .trace("node-tool-run", 0)
        .map((event) => event.type),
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
  const cargoTest = `"${rustup}" run stable-x86_64-pc-windows-msvc cargo test --manifest-path "${manifestPath}" tool::tests::node_tool_interop -- --ignored --exact`;
  const command = existsSync(vcvars)
    ? `"${vcvars}" >nul && ${cargoTest}`
    : cargoTest;
  const rust = spawnSync(command, {
    cwd: repositoryRoot,
    env: { ...process.env, NEXCORE_TOOL_INTEROP_DIR: directory },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    shell: true,
  });
  if (rust.status !== 0) {
    throw new Error(
      `Rust tool interop test failed\n${rust.stdout ?? ""}\n${rust.stderr ?? ""}`,
    );
  }

  delete process.env.NEXCORE_TEST_SECRET;
  rmSync(directory, { recursive: true, force: true });
  console.log("Node ↔ Rust tool loop interop: passed");
} catch (error) {
  console.error(`Tool interop directory kept for inspection: ${directory}`);
  throw error;
}
