/**
 * 可复现的效果评测：把技术报告里引用的数字跑出来，而不是手写。
 *
 * 用法：node --experimental-strip-types tests/bench.mjs
 *
 * 覆盖四件事，都是本地可复跑、不依赖任何外部服务的：
 *   ① 四区块预算在真实规模上下文下的占用分布
 *   ② 超限时的治理动作序列（清理工具结果 → 结构化压缩 → 缩减注入层 → 拒绝执行）
 *   ③ 中文检索（SQLite FTS5）的延迟分布
 *   ④ 本地服务从启动到就绪的耗时
 *
 * 数字会随机器不同而变化（CPU、磁盘），报告里引用的是某一台开发机的实测值，
 * 任何人都可以用同一条命令复跑对比。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { govern, measure, normalizePolicy } from "../packages/context/index.ts";
import { Store } from "../packages/core/store.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const results = {};

/** 造一段中文文本：用词表循环拼接，长度可控且贴近中文 token 密度。 */
function chinese(paragraphs, wordsPerParagraph = 40) {
  const vocabulary = ["上下文", "预算", "注入层", "工具结果", "压缩", "记忆", "审批", "轨迹", "检索", "回执", "工作区", "权限", "审计", "模型", "配额", "降级"];
  const out = [];
  for (let p = 0; p < paragraphs; p++) {
    const parts = [];
    for (let w = 0; w < wordsPerParagraph; w++) parts.push(vocabulary[(p * 7 + w * 3) % vocabulary.length]);
    out.push(parts.join("，") + "。");
  }
  return out.join("\n");
}

function round(value) {
  return Number(value.toFixed(2));
}

// ── ① 四区块预算：真实规模上下文 ────────────────────────────────────────────
{
  const policy = normalizePolicy(undefined);
  const window = 32768;
  const toolsTokens = 2000;
  const prefix = "你是 NexcoreWork 本地工作台的智能体。\n" + chinese(12, 30) + "\n技能索引：" + chinese(10, 24);
  const injection = chinese(30, 36);
  const session = [];
  for (let turn = 0; turn < 5; turn++) {
    session.push({ role: "user", content: `第 ${turn + 1} 轮：` + chinese(6, 30) });
    session.push({ role: "assistant", content: chinese(10, 40) });
  }
  const input = chinese(4, 40);
  const messages = [
    { role: "system", content: prefix },
    { role: "system", content: injection },
    ...session,
    { role: "user", content: input }
  ];
  const report = measure(messages, toolsTokens, window, policy);
  results.budget = {
    window,
    ceiling: report.ceiling,
    tokens: report.tokens,
    ratio: round(report.ratio * 100),
    overBudget: report.tokens > report.ceiling,
    blocks: Object.fromEntries(report.blocks.map(block => [block.label, { tokens: block.tokens, quota: round(block.quota * 100) }]))
  };
}

// ── ② 超限治理：三档压力下的动作序列 ────────────────────────────────────────
{
  const policy = normalizePolicy(undefined);
  const window = 32768;
  const toolsTokens = 2000;
  const scenarios = [];
  // 第四档用「超长输入」：当前输入区块不可清理也不可压缩，只有缩减注入层与拒绝执行能兜住。
  for (const [name, turns, toolResultSize, inputParagraphs] of [["轻度超限", 16, 3, 4], ["中度超限", 40, 6, 4], ["极端超限", 90, 12, 4], ["输入本身超限", 4, 2, 900]]) {
    const messages = [{ role: "system", content: "身份与安全约束。" + chinese(8, 30) }, { role: "system", content: chinese(20, 36) }];
    for (let turn = 0; turn < turns; turn++) {
      messages.push({ role: "user", content: chinese(5, 30) });
      messages.push({ role: "assistant", content: chinese(8, 40) });
      messages.push({ role: "tool", content: chinese(toolResultSize, 60), tool_call_id: `call-${turn}` });
    }
    messages.push({ role: "user", content: chinese(inputParagraphs, 40) });
    const before = measure(messages, toolsTokens, window, policy);
    const outcome = govern({
      messages, injection: [], safety: "安全约束：不得越权、不得编造工具结果。",
      toolsTokens, window, policy, previous: null, input: "", steps: [], round: 0
    });
    scenarios.push({
      name,
      beforeTokens: before.tokens,
      beforeRatio: round(before.ratio * 100),
      afterTokens: outcome.report.tokens,
      afterRatio: round(outcome.report.ratio * 100),
      freed: Math.max(0, before.tokens - outcome.report.tokens),
      actions: outcome.actions,
      rejected: Boolean(outcome.rejected)
    });
  }
  results.govern = scenarios;
}

// ── ③ 中文检索延迟：SQLite FTS5 ──────────────────────────────────────────────
{
  const store = new Store(mkdtempSync(join(tmpdir(), "nexcore-bench-kb-")));
  const documents = 200;
  const started = Date.now();
  for (let i = 0; i < documents; i++) {
    store.importDocument(`文档 ${i + 1}：预算与治理 ${i % 7}`, chinese(24, 40) + `\n本次编号 ${i}。`);
  }
  const importMs = Date.now() - started;
  const queries = ["上下文预算", "工具结果清理", "结构化压缩", "审批 回执", "记忆 淘汰", "检索 延迟"];
  const samples = [];
  let hits = 0;
  for (let round = 0; round < 30; round++) {
    const query = queries[round % queries.length];
    const t0 = performance.now();
    const found = store.search(query, 6);
    samples.push(performance.now() - t0);
    hits += found.length;
  }
  samples.sort((a, b) => a - b);
  results.search = {
    documents,
    chunks: store.list("documents").reduce((sum, doc) => sum + (doc.chunks || 0), 0),
    importMs,
    queries: samples.length,
    p50: round(samples[Math.floor(samples.length * 0.5)]),
    p95: round(samples[Math.floor(samples.length * 0.95)]),
    mean: round(samples.reduce((a, b) => a + b, 0) / samples.length),
    avgHits: round(hits / samples.length)
  };
  store.close();
}

// ── ④ 服务就绪时间：从拉起进程到 /api/status 返回 200 ───────────────────────
{
  const port = 4700 + Math.floor(Math.random() * 200);
  const dataDir = mkdtempSync(join(tmpdir(), "nexcore-bench-srv-"));
  const child = spawn(process.execPath, ["--experimental-strip-types", "packages/core/server.ts"], {
    cwd: ROOT,
    env: { ...process.env, NEXCORE_PORT: String(port), NEXCORE_DATA_DIR: dataDir, NEXCORE_NO_AUTH: "1" },
    stdio: "ignore"
  });
  const t0 = Date.now();
  let ready = 0;
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) { ready = Date.now() - t0; break; }
    } catch { /* 还没起来，继续等 */ }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  const pageStart = Date.now();
  let pageOk = false;
  try { pageOk = (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) })).ok; } catch { pageOk = false; }
  results.server = { readyMs: ready, pageMs: Date.now() - pageStart, pageOk };
  child.kill();
}

// ── ⑤ 规模指标 ──────────────────────────────────────────────────────────────
{
  const walk = directory => readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.name === "node_modules" || entry.name === ".git") return [];
    const full = join(directory, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
  const countLines = (directory, extensions) => walk(directory)
    .filter(file => extensions.some(extension => file.endsWith(extension)))
    .reduce((total, file) => total + readFileSync(file, "utf8").split("\n").length, 0);
  results.scale = {
    coreLines: countLines(join(ROOT, "packages"), [".ts"]),
    uiLines: countLines(join(ROOT, "apps"), [".tsx", ".ts", ".cjs"]),
    testLines: countLines(join(ROOT, "tests"), [".ts", ".mjs"]) - 0,
    skills: readdirSync(join(ROOT, "packages/catalog/skills")).filter(name => name.endsWith(".md")).length,
    installerBytes: (() => { try { return statSync(join(ROOT, "NexcoreWork-Setup-2.1.0.exe")).size; } catch { return 0; } })()
  };
}

// ── ⑥ 流式增量的写入成本：逐条 vs 合并（对应「做东西太慢」的那一大块）────────
{
  const store = new Store(mkdtempSync(join(tmpdir(), "nexcore-bench-events-")));
  const chunks = 10000;
  const singleStart = performance.now();
  for (let index = 0; index < chunks; index++) store.event("bench-single", "message.delta", { text: "字" });
  const singleMs = performance.now() - singleStart;
  const batchedStart = performance.now();
  for (let index = 0; index < chunks / 100; index++) store.event("bench-batch", "message.delta", { text: "字".repeat(100) });
  const batchedMs = performance.now() - batchedStart;
  results.events = {
    chunks,
    singleMs: Math.round(singleMs),
    batchedMs: Math.round(batchedMs),
    speedup: Number((singleMs / Math.max(batchedMs, 0.01)).toFixed(1))
  };
  store.close();
}

// ── 输出 ────────────────────────────────────────────────────────────────────
const lines = [];
lines.push("## ① 四区块预算（窗口 " + results.budget.window + "，上限 " + results.budget.ceiling + "）");
lines.push("");
lines.push("| 区块 | token | 占窗口配额 |");
lines.push("|---|---|---|");
for (const [label, value] of Object.entries(results.budget.blocks)) lines.push(`| ${label} | ${value.tokens} | ${value.quota}% |`);
lines.push(`| **合计** | **${results.budget.tokens}** | **${results.budget.ratio}%** |`);
lines.push("");
lines.push("## ② 超限治理动作（同一套策略，压力递增）");
lines.push("");
lines.push("| 场景 | 治理前 token | 治理后 token | 释放 | 是否拒绝执行 | 动作 |");
lines.push("|---|---|---|---|---|---|");
for (const scenario of results.govern) {
  lines.push(`| ${scenario.name} | ${scenario.beforeTokens} | ${scenario.afterTokens} | ${scenario.freed} | ${scenario.rejected ? "是" : "否"} | ${scenario.actions.join(" → ") || "无需治理"} |`);
}
lines.push("");
lines.push("## ③ 中文检索（SQLite FTS5，本地）");
lines.push("");
lines.push(`- 文档 ${results.search.documents} 篇 / 分块 ${results.search.chunks} 个，导入耗时 ${results.search.importMs} ms`);
lines.push(`- 查询 ${results.search.queries} 次：P50 ${results.search.p50} ms，P95 ${results.search.p95} ms，均值 ${results.search.mean} ms，平均命中 ${results.search.avgHits} 条`);
lines.push("");
lines.push("## ④ 本地服务启动");
lines.push("");
lines.push(`- 进程拉起 → /api/status 200：**${results.server.readyMs} ms**`);
lines.push(`- 首页可访问：${results.server.pageOk ? "是" : "否"}（${results.server.pageMs} ms）`);
lines.push("");
lines.push("## ⑤ 规模");
lines.push("");
lines.push(`- 内核与上下文引擎：${results.scale.coreLines} 行 TypeScript`);
lines.push(`- 界面与桌面壳：${results.scale.uiLines} 行`);
lines.push(`- 测试：${results.scale.testLines} 行`);
lines.push(`- 内置技能：${results.scale.skills} 个`);
lines.push(`- Windows 安装包：${(results.scale.installerBytes / 1024 / 1024).toFixed(1)} MB`);
lines.push("");
lines.push("## ⑥ 流式增量的写入成本（同样 " + results.events.chunks + " 个片段）");
lines.push("");
lines.push(`- 逐条写入：${results.events.singleMs} ms`);
lines.push(`- 合并写入（每 120ms 一批）：${results.events.batchedMs} ms —— 快 ${results.events.speedup} 倍`);

const markdown = lines.join("\n");
console.log(markdown);

const outFile = join(ROOT, "outputs", "bench-result.json");
writeFileSync(outFile, JSON.stringify({ generatedAt: new Date().toISOString(), node: process.version, platform: process.platform, ...results }, null, 2));
console.log("\n[bench] 结构化结果已写入 outputs/bench-result.json");
