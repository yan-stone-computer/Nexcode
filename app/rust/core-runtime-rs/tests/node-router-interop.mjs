import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Runtime } from "../../../packages/core/runtime.ts";
import { estimateTokens } from "../../../packages/core/provider.ts";
import { classifyTask, rankProviders } from "../../../packages/core/router.ts";
import { Store } from "../../../packages/core/store.ts";

const crateDirectory = resolve(import.meta.dirname, "..");
const repositoryRoot = resolve(crateDirectory, "../..");
const manifestPath = join(crateDirectory, "Cargo.toml");
const directory = mkdtempSync(join(tmpdir(), "nexcore-router-interop-"));
const workspace = join(directory, "workspace");

try {
  mkdirSync(workspace, { recursive: true });
  const cases = [
    { message: "今天发生什么事了", images: 0 },
    { message: "帮我写一个贪吃蛇网页", images: 0 },
    { message: "这张图里写了什么", images: 1 },
    { message: "你好", images: 0 },
    { message: "帮我画一张赛博朋克风格的海报", images: 0 },
    { message: "DeepSeek 的官方 API 文档和价格页在哪", images: 0 },
    { message: "刚才的项目约定是什么", images: 0 },
    { message: "重构整个项目并跑完整测试", images: 0 },
    { message: "看看这张截图 👨‍👩‍👧‍👦", images: 1 },
  ].map((item) => ({
    ...item,
    expected: classifyTask(item.message, { images: item.images }),
  }));

  const base = {
    createdAt: 1,
    updatedAt: 1,
    keyEnv: "",
    inputPrice: 0,
    outputPrice: 0,
    enabled: true,
    builtin: true,
  };
  const rankingProviders = [
    {
      ...base,
      id: "small",
      name: "小模型",
      baseUrl: "https://a.example",
      model: "glm-4-9b",
      capabilities: ["chat"],
      contextWindow: 131072,
    },
    {
      ...base,
      id: "multimodal",
      name: "多模态",
      baseUrl: "https://b.example",
      model: "agnes-3.0-flash",
      capabilities: ["chat", "vision"],
      contextWindow: 512000,
    },
  ];
  const research = classifyTask("今天发生什么事了");
  const stats = {
    small: { id: "small", latencyMs: 400, samples: 9, failures: 0, lastAt: 1 },
  };
  const rankedIds = rankProviders(rankingProviders, research, stats).map(
    (item) => item.provider.id,
  );

  const store = new Store(directory);
  const local = {
    baseUrl: "http://127.0.0.1:9/v1",
    keyEnv: "",
    builtin: false,
    enabled: true,
    capabilities: ["chat"],
  };
  store.put("providers", {
    ...local,
    id: "gateway",
    name: "FreeLLMAPI · 免费模型路由",
    model: "auto",
    inputPrice: 0,
    outputPrice: 0,
    contextWindow: 65536,
  });
  store.put("providers", {
    ...local,
    id: "agnes3",
    name: "Agnes 3",
    model: "agnes-3.0-flash",
    inputPrice: 0,
    outputPrice: 0,
    contextWindow: 512000,
  });
  store.put("providers", {
    ...local,
    id: "agnes25",
    name: "Agnes 2.5",
    model: "agnes-2.5-flash",
    inputPrice: 0,
    outputPrice: 0,
    contextWindow: 16000,
  });
  store.put("providers", {
    ...local,
    id: "other",
    name: "Other",
    model: "free-other",
    inputPrice: 0,
    outputPrice: 0,
    contextWindow: 131072,
  });
  store.put("providers", {
    ...local,
    id: "paid",
    name: "Paid",
    model: "paid-model",
    inputPrice: 1,
    outputPrice: 2,
    contextWindow: 200000,
  });
  const runtime = new Runtime(store, workspace);
  const routeTask = classifyTask("你好", { tokens: estimateTokens("你好") });
  const auto = runtime.pickAutoProvider(routeTask);
  const first = {
    picked: auto.provider.id,
    considered: auto.ranked.map((item) => item.provider.id),
    paidFallback: auto.usingPaidFallback,
  };
  store.put("router_stats", {
    id: "gateway",
    latencyMs: 1400,
    samples: 0,
    failures: 1,
    lastAt: 1,
  });
  const retried = runtime.pickAutoProvider(routeTask);
  const afterFailure = {
    picked: retried.provider.id,
    considered: retried.ranked.map((item) => item.provider.id),
  };
  runtime.noteRouteResult("stats-test", 1234, true);
  runtime.noteRouteResult("stats-test", 800, true);
  runtime.noteRouteResult("stats-test", 1, false);
  const routeStat = store.require("router_stats", "stats-test");
  delete routeStat.lastAt;
  runtime.shutdown();
  store.close();

  writeFileSync(
    join(directory, "router-baseline.json"),
    JSON.stringify({
      cases,
      providers: rankingProviders,
      stats,
      rankedIds,
      auto: first,
      afterFailure,
      routeStat,
    }),
  );

  const rustup =
    process.env.RUSTUP ?? join(homedir(), ".cargo", "bin", "rustup.exe");
  assert.ok(existsSync(rustup), `rustup not found at ${rustup}`);
  const vcvars =
    process.env.NEXCORE_VCVARS ??
    "D:\\CodeEditor\\VisualStudio\\product\\VC\\Auxiliary\\Build\\vcvars64.bat";
  const cargoTest = `"${rustup}" run stable-x86_64-pc-windows-msvc cargo test --manifest-path "${manifestPath}" tests::router_interop_with_node -- --ignored --exact`;
  const command = existsSync(vcvars)
    ? `"${vcvars}" >nul && ${cargoTest}`
    : cargoTest;
  const rust = spawnSync(command, {
    cwd: repositoryRoot,
    env: { ...process.env, NEXCORE_ROUTER_INTEROP_DB: directory },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    shell: true,
  });
  if (rust.status !== 0) {
    throw new Error(
      `Rust router interop test failed\n${rust.stdout ?? ""}\n${rust.stderr ?? ""}`,
    );
  }

  rmSync(directory, { recursive: true, force: true });
  console.log("Node ↔ Rust router interop: passed");
} catch (error) {
  console.error(`Router interop database kept for inspection: ${directory}`);
  throw error;
}
