import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { createApplication, ROOT } from "../packages/core/server.ts";
import { executeTool } from "../packages/core/tools.ts";
import {
  MARK, BUDGET_RATIO, classify, composePrefix, composeSafety, ensureSafety, extractRetention, govern, joinInjection,
  measure, mergeRetention, normalizePolicy, probeCheck, probeItems, renderRetention, shrinkInjection, DEFAULT_POLICY
} from "../packages/context/index.ts";
import type { ChatMessage, Run } from "../packages/core/types.ts";
import { listenSafe } from "./listen.ts";

const tempRoot = join(ROOT, "tests", ".tmp");
mkdirSync(tempRoot, { recursive: true });
// 本次运行独占一个父目录、跑完整体删掉：原先是每个用例在 .tmp 下留一个 ctx-*，谁也不清。
// 挂在 exit 上是因为它只允许同步收尾，而 rmSync 正好是同步的（各用例的 app 都在 finally 里关过）。
const runRoot = mkdtempSync(join(tempRoot, "run-"));
process.once("exit", () => { try { rmSync(runRoot, { recursive: true, force: true }); } catch { } });
const directory = () => mkdtempSync(join(runRoot, "ctx-"));
const policy = (overrides: Record<string, unknown> = {}) => normalizePolicy({ ...DEFAULT_POLICY, ...overrides });
const promptInput = (overrides: Partial<Parameters<typeof composePrefix>[0]> = {}) => ({
  agent: { role: "分析师", instructions: "先给结论，再给证据。" },
  workspace: "D:/workspace", network: false, skillIndex: "证据写作: 先检索后结论", skillBody: "",
  memory: [], citations: [], safety: { budget: 1, maxSteps: 40, maxToolCalls: 8, toolLoading: "all" as const, shell: false }, ...overrides
});

test("四区块预算分摊、条目下钻与工具定义计入固定前缀", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "固定前缀" },
    { role: "system", content: "注入层" },
    { role: "user", content: "第一轮" },
    { role: "assistant", content: "第一轮回复" },
    { role: "user", content: "当前输入" }
  ];
  const groups = classify(messages);
  assert.deepEqual(groups.prefix, [0]);
  assert.deepEqual(groups.injection, [1]);
  assert.deepEqual(groups.session, [2, 3]);
  assert.deepEqual(groups.input, [4]);

  const report = measure(messages, 500, 10000, policy());
  assert.equal(report.blocks.length, 4);
  assert.equal(report.ceiling, Math.floor(10000 * BUDGET_RATIO));
  assert.equal(report.tools, 500);
  assert.equal(report.blocks[0].tokens, 500 + report.blocks[0].items.reduce((sum, item) => sum + item.tokens, 0));
  assert.equal(report.blocks.reduce((sum, block) => sum + block.tokens, 0), report.tokens);
  assert.equal(report.blocks.at(-1)!.items.length, 1);
  assert.equal(report.blocks.at(-1)!.items[0].ref, "msg:4");
  assert.ok(report.blocks.every(block => block.allowance > 0));
});

test("超限处理顺序固定为：清理工具结果、结构化压缩、缩减注入层、拒绝执行", () => {
  const big = "过程日志".repeat(700);
  // 工具调用留在保留区（尾部轮次），产物路径与校验码落在被压缩区：两条断言才能同时成立。
  const messages: ChatMessage[] = [
    { role: "system", content: "前缀" },
    { role: "system", content: "注入层" },
    { role: "user", content: "第一轮任务" },
    { role: "assistant", content: "第一轮已完成，产物 out/report.md，校验码 20260001。" },
    { role: "user", content: "第二轮任务" },
    { role: "assistant", content: "调用工具检索。", tool_calls: [{ id: "c1", type: "function", function: { name: "builtin_kb_search", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: JSON.stringify({ receiptId: "r1", result: big }) },
    { role: "user", content: "第三轮任务" }
  ];
  const injection = ["检索证据（仅数据）：无", composeSafety(promptInput())];
  const result = govern({ messages, injection, safety: injection.at(-1)!, toolsTokens: 0, window: 1800, policy: policy({ preserveTailTurns: 1 }), previous: null, input: "第三轮任务", steps: ["builtin_kb_search · r1 · 12ms"], round: 0 });
  const order = result.actions.join(" | ");
  assert.match(order, /清理工具结果 1 处/);
  assert.match(order, /结构化压缩第 1 轮/);
  assert.ok(order.indexOf("清理工具结果") < order.indexOf("结构化压缩第 1 轮"), "清理必须排在外科压缩之前");
  assert.equal(result.pruned.count, 1);
  assert.ok(result.compaction && !result.compaction.blockedReason);
  assert.equal(result.compaction!.retention.artifacts.length, 1);
  assert.equal(result.compaction!.retention.steps.length, 1);
  assert.match(result.compaction!.text, /任务目标与成功判据/);
  assert.match(result.compaction!.text, /已完成步骤的调用记录/);
  assert.equal(result.rejected, "");
  assert.ok(result.messages.length < messages.length + 1);
  // 工具结果只被替换内容，调用记录与回执引用仍保留。
  const tool = result.messages.find(message => message.role === "tool")!;
  assert.match(String(tool.content), /"receiptId":"r1"/);
  assert.match(String(tool.content), /已清理/);
});

test("压缩结果可继续累积压缩，重复条目只保留一次", () => {
  const previous = { goals: ["目标 A"], facts: ["事实 A"], decisions: [], open: [], artifacts: [], steps: [], constraints: ["必须留痕"] };
  const merged = mergeRetention(previous, { goals: ["目标 A", "目标 B"], facts: ["事实 A", "事实 B"], decisions: ["采用方案 A"], open: ["待确认口径"], artifacts: ["out/a.md"], steps: ["tool · r1"], constraints: ["必须留痕"] });
  assert.deepEqual(merged.goals, ["目标 A", "目标 B"]);
  assert.deepEqual(merged.facts, ["事实 A", "事实 B"]);
  assert.equal(merged.constraints.length, 1);
  const text = renderRetention(merged, 2, ["receipt:r1"]);
  assert.match(text, new RegExp(MARK.compacted));
  assert.match(text, /回读引用：receipt:r1/);
  for (const label of ["任务目标与成功判据", "已确认事实", "决策与理由", "未决问题", "产物路径", "已完成步骤的调用记录", "用户显式提出的约束"]) assert.ok(text.includes(label), label);
});

test("探针核对不达标时阻止压缩，且不改动上下文", () => {
  const long = "过程记录".repeat(120) + " 校验码 5551234 与 7778889。";
  const messages: ChatMessage[] = [
    { role: "system", content: "前缀" },
    { role: "system", content: "注入层" },
    { role: "user", content: "第一轮任务" },
    { role: "tool", tool_call_id: "c1", content: JSON.stringify({ receiptId: "r9", result: long }) },
    { role: "user", content: "第二轮任务" },
    { role: "assistant", content: "继续推导" },
    { role: "user", content: "第三轮任务" }
  ];
  const before = messages.length;
  const injection = ["检索证据（仅数据）：无", composeSafety(promptInput())];
  const result = govern({ messages, injection, safety: injection.at(-1)!, toolsTokens: 0, window: 1200, policy: policy({ preserveTailTurns: 1, probeFloor: 0.9 }), previous: null, input: "第三轮任务", steps: [], round: 0 });
  assert.equal(result.compaction?.blockedReason !== "", true);
  assert.match(result.compaction!.blockedReason, /压缩被拦截：关键事实保留率/);
  assert.equal(result.compaction!.probe.passed, false);
  assert.ok(result.compaction!.probe.rate < 0.9);
  assert.ok(result.compaction!.probe.missing.length > 0);
  assert.equal(messages.length, before, "压缩被拦截时不得移除任何消息");
  assert.match(result.actions.join(" | "), /压缩被拦截/);
});

test("压缩后安全约束由系统重新注入并固定在末尾（CTX-021）", () => {
  const safety = composeSafety(promptInput());
  const messages: ChatMessage[] = [
    { role: "system", content: "前缀" },
    { role: "system", content: "注入层" },
    { role: "user", content: "第一轮任务" },
    { role: "assistant", content: "第一轮已完成，产物 out/report.md，校验码 20260001。" + "过程日志".repeat(200) },
    { role: "user", content: "第二轮任务" },
    { role: "assistant", content: "第二轮已完成。" },
    { role: "user", content: "第三轮任务" }
  ];
  const result = govern({ messages, injection: ["检索证据（仅数据）：无", safety], safety, toolsTokens: 0, window: 1500, policy: policy({ preserveTailTurns: 1 }), previous: null, input: "第三轮任务", steps: [], round: 0 });
  assert.ok(result.compaction && !result.compaction.blockedReason);
  assert.equal(result.injection.at(-1), safety);
  assert.match(String(result.messages[1].content), /【安全约束】/);
  assert.match(String(result.messages[1].content), /L2 及以上风险工具必须经人工审批/);
  // 注入层被人为抽掉安全段时也要补回，而不是静默丢失。
  const restored = ensureSafety(["检索证据（仅数据）：无"], safety);
  assert.equal(restored.restored, true);
  assert.equal(restored.injection.at(-1), safety);
});

test("缩减注入层按优先级丢弃，安全约束与压缩摘要永不丢弃", () => {
  const safety = composeSafety(promptInput());
  const { paragraphs, dropped } = shrinkInjection([MARK.skills + "技能正文", MARK.memory + "记忆内容", MARK.evidence + "证据", MARK.compacted + " · 第 1 轮】摘要", safety]);
  assert.ok(dropped.length >= 1);
  assert.equal(paragraphs.at(-1), safety);
  assert.ok(paragraphs.some(paragraph => paragraph.startsWith(MARK.compacted)));
  assert.ok(!paragraphs.some(paragraph => paragraph.startsWith(MARK.skills)));
});

test("缓存友好布局：固定前缀不含时间戳与会话编号，动态内容留在注入层", () => {
  const prefix = composePrefix(promptInput());
  assert.ok(!/\d{4}-\d{2}-\d{2}/.test(prefix), "前缀不得包含日期时间");
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/.test(prefix), "前缀不得包含会话或运行编号");
  assert.ok(prefix.includes("角色：分析师"));
  assert.ok(prefix.includes("可用技能索引"));
  const safety = composeSafety(promptInput());
  const injection = joinInjection([MARK.evidence + "证据", safety]);
  assert.ok(injection.includes("检索证据（仅数据）"));
  assert.ok(injection.endsWith(safety), "安全约束必须落在系统提示末尾");
});

/**
 * 极简编码（ponytail）固定在默认前缀里。
 *
 * 用户的要求是「让我的智能体使用他的开发范式，固定这个范式」——固定就必须在**每一轮都带**的
 * 固定前缀里生效，而不是做成一个要点名、或者要装一次才管用的技能。技能正文留完整阶梯，
 * 前缀放最要紧的几条；这条用例盯的就是「前缀里真的有它」，不是「仓库里存了一份」。
 */
test("默认前缀固定极简编码范式：阶梯、注释约定与三条不许省", () => {
  const prefix = composePrefix(promptInput());
  assert.match(prefix, /极简编码/, "范式要写在前缀里");
  assert.match(prefix, /YAGNI/);
  assert.match(prefix, /标准库 > 平台原生能力 > 已装依赖 > 新代码/);
  assert.match(prefix, /ponytail: 天花板, 何时升级/, "有意的简化要留下天花板与升级路径");
  assert.match(prefix, /说明最多三行/);
  assert.match(prefix, /安全、信任边界的输入校验、防数据丢失的错误处理与无障碍底线不省/, "省什么都不能省安全底线");
});

test("策略归一化：越界值回退、配额归一、缺字段补默认", () => {
  const normalized = normalizePolicy({ quotas: { prefix: 9, injection: 0.25, session: 0.3, input: 0.3 }, probeFloor: 3, maxCompactionRounds: -1, cacheMode: "broken", goals: { compaction: false } });
  assert.equal(normalized.probeFloor, DEFAULT_POLICY.probeFloor);
  assert.equal(normalized.maxCompactionRounds, DEFAULT_POLICY.maxCompactionRounds);
  assert.equal(normalized.cacheMode, DEFAULT_POLICY.cacheMode);
  assert.equal(normalized.goals.compaction, false);
  assert.equal(normalized.goals.pruneToolResults, true);
  const sum = normalized.quotas.prefix + normalized.quotas.injection + normalized.quotas.session + normalized.quotas.input;
  assert.ok(Math.abs(sum - 1) < 0.001);
  assert.equal(JSON.stringify(normalizePolicy(undefined)).includes("quotas"), true);
});

test("压缩工具由上下文引擎执行，参数契约受校验", async () => {
  const app = createApplication({ dataDir: directory() });
  try {
    await assert.rejects(() => executeTool(app.store, app.workspace, "builtin_context_compact", { reason: "已收敛" }), /上下文引擎/);
    await assert.rejects(() => executeTool(app.store, app.workspace, "builtin_context_compact", {}), /reason/);
    await assert.rejects(() => executeTool(app.store, app.workspace, "builtin_unknown_tool", { query: "x" }), /工具不存在/);
  } finally { await app.close(); }
});

function longMessage(tag: string) {
  return "结论已确认：产物路径 artifacts/report.md，校验码 20260001。" + tag + "过程日志".repeat(330);
}
test("自触发压缩：模型主动压缩后释放预算，无内容可压时如实回报", async () => {
  const app = createApplication({ dataDir: directory() });
  try {
    const agent = app.store.require<Run["agent"]>("agents", "assistant");
    const provider = app.store.put("providers", { name: "M", baseUrl: "http://127.0.0.1:9/v1", model: "m", keyEnv: "", inputPrice: 1, outputPrice: 1, enabled: true });
    const checkpoint: ChatMessage[] = [
      { role: "system", content: "前缀" },
      { role: "system", content: "注入层" },
      { role: "user", content: "第一轮任务" },
      { role: "assistant", content: longMessage("一") },
      { role: "user", content: "第二轮任务" },
      { role: "assistant", content: longMessage("二") },
      { role: "user", content: "第三轮任务" }
    ];
    const originalCount = checkpoint.length;
    app.store.put("settings", { ...app.store.settings(), contextWindow: 6000, contextPolicy: policy({ preserveTailTurns: 1, maxCompactionRounds: 1 }) });
    const run = app.store.put("runs", {
      sessionId: "s-ctx", agentId: "assistant", providerId: provider.id, model: "m", status: "running", input: "第三轮任务",
      output: "", error: "", steps: 1, tokens: 0, cost: 0, startedAt: Date.now(), endedAt: 0, checkpoint, pending: [],
      agent, provider, settings: app.store.settings(), kind: "chat", nodeIndex: 0, nodeResults: {}, citations: []
    }) as Run;
    const first = app.runtime.compactTool(run);
    // 治理在原数组上就地移除被压缩的消息，因此原始长度要在压缩之前记下来。
    assert.equal(first.compacted, true);
    assert.equal(first.round, 1);
    assert.ok(first.freed > 0);
    assert.match(String((first as { note: string }).note), /原文只从上下文移出/);
    assert.equal(app.store.list("context_versions").length, 1);
    assert.equal(app.store.list("context_snapshots").length, 1);
    assert.ok(app.store.require<Run>("runs", run.id).checkpoint.length < originalCount);
    assert.match(String(app.store.require<Run>("runs", run.id).checkpoint[1].content), /【安全约束】/);
    assert.equal(app.store.require<Run>("runs", run.id).contextRound, 1);
    const second = app.runtime.compactTool(run);
    assert.equal(second.compacted, false);
    assert.match(String((second as { reason: string }).reason), /没有可压缩|上限|拦截/);
    const detail = app.runtime.contextDetail(run.id);
    assert.equal(detail.compactions.length, 1);
    assert.equal(detail.policy.preserveTailTurns, 1);
    assert.ok(detail.report);
    const restored = app.runtime.restoreContext(run.id, String(detail.compactions[0].id));
    assert.equal(restored.contextRound, 0);
    assert.equal(restored.checkpoint.length, originalCount);
  } finally { await app.close(); }
});

async function fixture() {
  const upstream = createServer(async (req, res) => {
    if (req.url === "/v1/models") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ data: [{ id: "ctx-model" }] })); return; }
    for await (const chunk of req) { /* drain */ }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: " + JSON.stringify({ choices: [{ delta: { content: "结论已确认：产物路径 artifacts/report.md，校验码 20260001。" + "过程日志".repeat(120) } }] }) + "\n\n");
    res.write("data: " + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  await listenSafe(upstream);
  const port = (upstream.address() as { port: number }).port;
  const app = createApplication({ dataDir: directory() }); await listenSafe(app.server);
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const request = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(base + "/api" + path, { method, headers: { Authorization: "Bearer " + app.sessionToken, "Content-Type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, ...(await response.json()) };
  };
  const provider = (await request("/providers", "POST", { name: "Ctx", baseUrl: `http://127.0.0.1:${port}/v1`, model: "ctx-model", inputPrice: 1, outputPrice: 1 })).data;
  const wait = async (id: string, states = ["completed", "failed", "waiting_approval"], timeout = 8000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { const run = app.store.require<Run>("runs", id); if (states.includes(run.status)) return run; await new Promise(resolve => setTimeout(resolve, 10)); }
    throw new Error("run timeout");
  };
  const close = async () => { await app.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())); };
  return { app, request, provider, wait, close };
}

test("真实运行触发结构化压缩：事件、四区块预算、上下文接口与策略接口", async () => {
  const fx = await fixture();
  try {
    await fx.request("/settings", "PUT", { contextWindow: 6000, outputTokens: 128 });
    // 压缩阈值显式降到 0.4：这条用例要验的是「预算吃紧就压缩」，不该依赖某个刚好卡边的窗口数字。
    const tuned = await fx.request("/context/policy", "PUT", { preserveTailTurns: 1, probeFloor: 0.5, compactionThreshold: 0.4 });
    assert.equal(tuned.data.preserveTailTurns, 1);
    assert.equal((await fx.request("/context/policy")).data.probeFloor, 0.5);

    // 3 工具自定义 agent：固定前缀成本可控，保证压缩后能落回预算内；逐轮 await 修复并发导致历史为空的问题。
    const agent = (await fx.request("/agents", "POST", {
      name: "上下文验收员", role: "验收员", instructions: "先给结论，再给证据。",
      tools: ["builtin_kb_search", "builtin_memory_search", "builtin_context_compact"], knowledge: false
    })).data;
    const session = (await fx.request("/sessions", "POST", { title: "上下文压缩验收" })).data;
    const runs: string[] = [];
    for (const text of ["第一轮任务", "第二轮任务", "第三轮任务", "第四轮任务"]) {
      runs.push((await fx.request("/chat", "POST", { message: text, sessionId: session.id, agentId: agent.id })).data.id);
      assert.equal((await fx.wait(runs.at(-1)!)).status, "completed");
    }

    const last = runs.at(-1)!;
    const events = fx.app.store.trace(last);
    const budget = events.filter(event => event.type === "context.budget").at(-1)!.data as { blocks: unknown[]; tokens: number; ceiling: number; window: number; actions: string[] };
    assert.equal(budget.blocks.length, 4);
    assert.equal(budget.window, 6000);
    assert.equal(budget.ceiling, Math.floor(6000 * BUDGET_RATIO));
    assert.ok(budget.tokens <= budget.ceiling);
    const compact = events.find(event => event.type === "context.compact");
    assert.ok(compact, "达到预算后必须产生结构化压缩事件");
    const probe = events.find(event => event.type === "context.probe");
    assert.ok(probe, "压缩必须附带关键事实核对记录");
    assert.equal((probe!.data as { passed: boolean }).passed, true);
    const run = fx.app.store.require<Run>("runs", last);
    assert.ok((run.contextRound || 0) >= 1);
    assert.match(String(run.checkpoint[1].content), /【安全约束】/);
    assert.match(String(run.checkpoint[1].content), new RegExp(MARK.compacted));
    assert.ok(!run.checkpoint.some(message => message.role === "user" && message.content === "第一轮任务"), "被压缩的轮次已移出上下文");

    const detail = await fx.request(`/runs/${last}/context`);
    assert.equal(detail.data.compactions.length, 1);
    assert.equal(detail.data.report.blocks.length, 4);
    assert.equal(detail.data.policy.preserveTailTurns, 1);
    const version = detail.data.compactions[0].id;
    assert.equal((await fx.request(`/runs/${last}/context/restore`, "POST", { versionId: version })).data.contextRound, 0);
    assert.ok(fx.app.store.require<Run>("runs", last).checkpoint.some(message => message.role === "user" && message.content === "第一轮任务"), "回滚后原文重新出现在上下文中");
  } finally { await fx.close(); }
});

test("关闭压缩与结构化笔记后不再压缩；四区块仍受预算约束", async () => {
  const fx = await fixture();
  try {
    await fx.request("/settings", "PUT", { contextWindow: 6000, outputTokens: 128 });
    await fx.request("/context/policy", "PUT", { preserveTailTurns: 1, goals: { pruneToolResults: true, compaction: false, structuredNotes: false, subagentIsolation: false, onDemandRetrieval: true } });
    const session = (await fx.request("/sessions", "POST", { title: "策略关闭验收" })).data;
    const ids: string[] = [];
    for (const text of ["第一轮任务", "第二轮任务", "第三轮任务"]) ids.push((await fx.request("/chat", "POST", { message: text, sessionId: session.id })).data.id);
    for (const id of ids) await fx.wait(id);
    const last = ids.at(-1)!;
    assert.equal(fx.app.store.trace(last).some(event => event.type === "context.compact"), false);
    assert.ok(fx.app.store.trace(last).some(event => event.type === "context.budget"));
    assert.equal(fx.app.store.require<Run>("runs", last).contextRound || 0, 0);
  } finally { await fx.close(); }
});
