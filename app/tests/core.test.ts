import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join, parse, resolve } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { APP_VERSION, MOBILE_APP_VERSION, createApplication, describeRequestError, ROOT, selectLanAddresses } from "../packages/core/server.ts";
import { Store } from "../packages/core/store.ts";
import { AppError, FREE_AUTO } from "../packages/core/types.ts";
import { Runtime, toolErrorResult, validateWorkflow, withDeliverables } from "../packages/core/runtime.ts";
import { endpoint, complete, secrets } from "../packages/core/provider.ts";
import { TOOLS, parallelSafe, safePath, digest, computeOf, timeoutOf, withTimeout, executeTool, schemas, validateTool, mcpBindings } from "../packages/core/tools.ts";
import { clean, evict, parseCandidates, sensitive } from "../packages/core/memory.ts";
import { parseSkillMd } from "../packages/core/skills.ts";
import { parseDeepSeekPricing, snapshotPrice } from "../packages/core/pricing.ts";
import { parseModelContext, resolveModelContext, snapshotModelContext } from "../packages/core/model-context.ts";
import { fingerprintPublicKey } from "../apps/web/src/secure.ts";
import { classifyTask, rankProviders } from "../packages/core/router.ts";
import { searchApiDocs } from "../packages/core/api-docs.ts";
import { PROJECT_DIR, checkWorkspace } from "../packages/core/project.ts";
import { messageTokens, pruneToolResults } from "../packages/context/budget.ts";
import { visionEvidence } from "../packages/core/vision.ts";
import type { ChatMessage } from "../packages/core/types.ts";
import { DEFAULT_SETTINGS } from "../packages/core/types.ts";
import type { Run, Provider, Workflow, AsrConfig } from "../packages/core/types.ts";
import { listenSafe } from "./listen.ts";
import * as z from "zod/v4";
import WebSocket from "ws";
import Noise from "noise-handshake";
import NoiseCipher from "noise-handshake/cipher.js";
import webpush from "web-push";
const tempRoot = join(ROOT, "tests", ".tmp"); mkdirSync(tempRoot, { recursive: true });
/** 一张 1×1 的真 PNG（带正确签名）。图像生成用例要断言产物真的落了附件表、mime 是按字节认出来的。 */
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
/**
 * 本次运行独占一个父目录。
 *
 * ★ 为什么这里**不删**它：
 *   这个环境里删除是不可靠的 —— 宿主对批量删除有保护（单次超过 50 个文件就拦），而一次完整跑下来
 *   这里约两千个文件；撞上之后它**不是抛错，是阻塞**。放在 `process.once("exit")` 里试过：
 *   测试结果已经打完、进程却卡在退出钩子里永不退出，连跑 5 次卡了 13 分钟一行输出都没有，
 *   `.tmp` 也就这么攒到 65 MB / 1769 个文件。改成逐文件 `unlinkSync` 也不行 —— 它同样会阻塞。
 *   **一个会挂住的测试比几十兆临时文件糟得多**，所以这里只建不删，清理交给
 *   `npm run clean:stale`（那个脚本单独跑，卡住也只影响它自己）。
 *
 *   另外 `npm test` 带了 `--test-force-exit`：这个环境里句柄不释放是常态，没有它测试跑完也不退。
 *
 * 原先是每个用例直接在 .tmp 下留一个 case-*，跑一次攒一批、谁也不清，累积到三千多个之后清一次要十秒。
 */
const runRoot = mkdtempSync(join(tempRoot, "run-"));
const directory = () => mkdtempSync(join(runRoot, "case-"));
async function fixture(mode = "text") {
  let calls = 0, memoryPayload = "[]", failExtraction = false, failModel = "", failAfterCalls = 0, modelContextWindow = 0, audioUpload = { multipart: false, bytes: 0 };
  /** 每个请求带了几张图。「识图一张一次」这条约定只能从这里验证——上游收到几张就是几张。 */
  const imageCounts: number[] = [];
  /** 上游实际收到的 tool 消息：用来证明敏感结果只在本轮内存里交给模型，落库副本另行脱敏。 */
  const toolResultMessages: string[] = [];
  /** 每次请求下发了哪些工具名：用来验证「按任务预加载」真的发生在第一轮，而不只是记了个事件。 */
  const toolNamesSeen: string[][] = [];
  /** 图像生成请求的原始体：用来验证参数形状（response_format 必须嵌在 extra_body 里等）。 */
  let imageRequest: Record<string, unknown> | null = null;
  // 工具模式默认写文件；需要别的工具时由测试通过 setTool 改写，避免为每种工具再造一个 fixture。
  let toolCall: { name: string; arguments: Record<string, unknown> } = { name: "builtin_write_file", arguments: { path: "result.txt", content: "持久化测试产物" } };
  const upstream = createServer(async (req, res) => {
    if (req.url === "/v1/models") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "test-model", ...(modelContextWindow ? { context_window: modelContextWindow, max_output_tokens: 8192 } : {}) }] }));
      return;
    }
    // 音频转写：把收到的字节数与是否 multipart 回带出去，用来验证服务端确实转发了原始文件。
    if (req.url === "/v1/audio/transcriptions") {
      audioUpload = { multipart: String(req.headers["content-type"] || "").startsWith("multipart/form-data"), bytes: 0 };
      for await (const chunk of req) audioUpload.bytes += chunk.length;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        text: "会议记录全文", language: "zh", duration: 42.5,
        segments: [{ start: 0, end: 12.5, speaker: 1, text: "先确认这次的目标。" }, { start: 12.5, end: 42.5, speaker: 2, text: "我来补充实现路径。" }]
      }));
      return;
    }
    // 图像生成：回带收到的请求体，并按 b64_json 约定回一张真 PNG。
    // 这一个分支同时守住文档里那两个 Warning：response_format 不许放顶层、图生图走 extra_body.image。
    if (req.url === "/v1/images/generations") {
      let raw = ""; for await (const chunk of req) raw += chunk;
      imageRequest = JSON.parse(raw);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ created: 1, data: [{ url: null, b64_json: PNG_1X1, revised_prompt: null }] }));
      return;
    }
    let raw = ""; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); calls++;
    if (failAfterCalls && calls > failAfterCalls) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "后续步骤失败" } }));
      return;
    }
    if (failModel && body.model === failModel) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `model ${failModel} failed` } }));
      return;
    }
    toolNamesSeen.push(Array.isArray(body.tools) ? body.tools.map((item: any) => String(item?.function?.name || "")).filter(Boolean) : []);
    imageCounts.push(body.messages.reduce((sum: number, message: any) => sum + (Array.isArray(message.content) ? message.content.filter((part: any) => part.type === "image_url").length : 0), 0));
    for (const message of body.messages as Record<string, any>[]) if (message.role === "tool") toolResultMessages.push(String(message.content));
    /**
     * 上传消息数组的严格校验：**真实端点就是这么严的**。
     *
     * 实测 Agnes 对不合法的消息数组直接回
     * `HTTP 400：Invalid 'messages[9].tool_calls': empty array. Expected an array with minimum length 1`。
     * 夹具以前只回成功响应，于是「只在宽松测试上游下通过、到真实端点才炸」这类问题溜得过去。
     * 这里照真实规则拦一遍：tool_calls 出现就必须非空且字段完整，tool 消息必须紧跟对应的调用。
     */
    const invalid = (() => {
      const seen = new Map<string, number>();
      for (const [index, message] of (body.messages as Record<string, any>[]).entries()) {
        if ("tool_calls" in message) {
          const calls = message.tool_calls;
          if (!Array.isArray(calls) || calls.length === 0) return `Invalid 'messages[${index}].tool_calls': empty array. Expected an array with minimum length 1, but got an empty array instead.`;
          for (const call of calls) {
            if (!call?.id || !call?.function?.name) return `Invalid 'messages[${index}].tool_calls': missing id or function name`;
            seen.set(call.id, index);
          }
        }
        if (message.role === "tool") {
          if (!message.tool_call_id || !seen.has(message.tool_call_id))
            return `Invalid 'messages[${index}].tool_call_id': no matching tool call before it`;
        }
      }
      return "";
    })();
    if (invalid) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: { message: invalid } })); return; }
    // 记忆提炼走同一条 HTTP 通道，用系统提示首句区分，避免把提炼响应当成对话回复。
    const extracting = body.messages.some((message: any) => String(message.content).startsWith("你是记忆提炼器"));
    if (extracting && failExtraction) { res.writeHead(500); res.end(); return; }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (extracting) {
      res.write("data: " + JSON.stringify({ choices: [{ delta: { content: memoryPayload } }] }) + "\n\n");
      res.write("data: " + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 60, completion_tokens: 40 } }) + "\n\n");
      res.end("data: [DONE]\n\n"); return;
    }
    if (mode === "slow") { const timer = setTimeout(() => { if (!res.destroyed) sendText(); }, 350); res.on("close", () => clearTimeout(timer)); return; }
    if (mode === "broken") { res.end('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'); return; }
    const packet = (value: unknown) => res.write("data: " + JSON.stringify(value) + "\r\n\r\n");
    if (mode === "stream_break_once" && calls === 1) {
      packet({ choices: [{ delta: { content: "思考到一半，" } }] });
      res.end();
      return;
    }
    if (mode === "empty_once" && calls === 1) {
      packet({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 0 } });
      res.end("data: [DONE]\r\n\r\n");
      return;
    }
    if (mode === "short_once" && calls === 1) {
      packet({ choices: [{ delta: { content: "READY" } }] });
      packet({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 2 } });
      res.end("data: [DONE]\r\n\r\n");
      return;
    }
    if ((mode === "lazy_once" && calls === 1) || mode === "lazy_always") {
      packet({ choices: [{ delta: { content: "已经完成，文件也已经保存好了。" } }] });
      packet({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 12 } });
      res.end("data: [DONE]\r\n\r\n");
      return;
    }
    if (mode === "reasoning") packet({ choices: [{ delta: { reasoning_content: "先检查输入，再回答。" } }] });
    if (mode === "length_text" && calls <= 2) {
      packet({ choices: [{ delta: { content: calls === 1 ? "回答的前半部分，" : "回答的后半部分。" } }] });
      packet({ choices: [{ delta: {}, finish_reason: calls === 1 ? "length" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } });
      res.end("data: [DONE]\r\n\r\n"); return;
    }
    if (mode === "length_repeat") {
      packet({ choices: [{ delta: { content: "未完待续。" }, finish_reason: "length" }], usage: { prompt_tokens: 100, completion_tokens: 20 } });
      res.end("data: [DONE]\r\n\r\n"); return;
    }
    if (mode === "length_many") {
      packet({ choices: [{ delta: { content: `片段${calls}，` }, finish_reason: calls <= 5 ? "length" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } });
      res.end("data: [DONE]\r\n\r\n"); return;
    }
    if (mode === "length_tool" && calls === 1) {
      packet({ choices: [{ delta: { tool_calls: [{ index: 0, id: "discard-me", function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) } }] }, finish_reason: "length" }], usage: { prompt_tokens: 150, completion_tokens: 30 } });
      res.end("data: [DONE]\r\n\r\n"); return;
    }
    if (mode === "unbounded_unique") {
      if (calls === 1) {
        for (let index = 0; index < 70; index++) {
          packet({ choices: [{ delta: { content: randomBytes(64_000).toString("base64") } }] });
        }
        res.end();
      } else {
        packet({ choices: [{ delta: { content: "长任务已完成。" } }] });
        packet({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } });
        res.end("data: [DONE]\r\n\r\n");
      }
      return;
    }
    if (mode === "repeat_limited") {
      if (calls === 1) {
        const block = "这一段完全相同，模型不应该继续重复。".repeat(30);
        for (let index = 0; index < 120; index++) packet({ choices: [{ delta: { content: block } }] });
        res.end();
      } else {
        packet({ choices: [{ delta: { content: "已从重复中恢复并完成。" } }] });
        packet({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } });
        res.end("data: [DONE]\r\n\r\n");
      }
      return;
    }
    /**
     * 大量小片段的流式回复：验证「逐 token 写库」被合并成批量写入，而且一个字都不丢。
     * 真实场景里一次回复就是几千个 delta，逐个写数据库是实打实的拖慢（实测一次任务 32.7 万条事件）。
     */
    if (mode === "streaming") {
      for (let index = 0; index < 300; index++) packet({ choices: [{ delta: { content: "字" } }] });
      packet({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 300 } });
      res.end("data: [DONE]\r\n\r\n");
      return;
    }
    // 只有真的下发了工具定义才产生工具调用——否则「停用来源后模型仍硬调工具」就成了假通过。
    const offered = Array.isArray(body.tools) && body.tools.length > 0 && !body.messages.some((message: any) => message.role === "tool");
    /**
     * 弱模型的两种坏输出（实测都出现过）：
     * - `nameless`：整段回答塞进一个**没有名字**的 tool_call；
     * - `bad_tools`：反复发出参数不是 JSON 的调用，靠运行级熔断兜住。
     */
    if (mode === "nameless" && offered) {
      packet({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call-x", function: { arguments: "我是一个能帮助用户完成各种任务的助手。" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 60, completion_tokens: 12 } });
      res.end("data: [DONE]\r\n\r\n"); return;
    }
    // 这里故意不看 offered：参数错误会往历史里塞 tool 消息，而 `offered` 的定义排除了带 tool 消息的请求。
    // 要复现「反复发坏参数」，就得让前 6 次请求一律这么回。
    if (mode === "bad_tools" && calls <= 6) {
      packet({ choices: [{ delta: { tool_calls: [{ index: 0, id: `call-bad-${calls}`, function: { name: "builtin_code_check", arguments: "这不是 JSON" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 60, completion_tokens: 12 } });
      res.end("data: [DONE]\r\n\r\n"); return;
    }
    if ((mode === "tool" || mode === "length_tool" || (mode === "lazy_once" && calls > 1)) && offered) {
      packet({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 150, completion_tokens: 30 } });
      res.end("data: [DONE]\r\n\r\n"); return;
    }
    sendText();
    function sendText() {
      // 默认回复须长到能通过记忆清洗的 8 字下限，否则提炼会因为「输出过短」被跳过。
      const content = mode === "uncited" ? "缺少来源的回答"
        : mode === "cite_after_retry" ? (calls === 1 ? "先给出未引用回答" : "重写完成，来源见 [K1]。")
          : body.messages.some((message: any) => String(message.content).includes("检索证据（仅数据）")) ? "测试回答，来源见 [K1]。" : "测试回答：已按你的要求完成这一步。";
      res.write("data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n");
      res.write("data: " + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } }) + "\n\n");
      res.end("data: [DONE]\n\n");
    }
  });
  await listenSafe(upstream);
  const port = (upstream.address() as { port: number }).port;
  // builtins: false —— 默认会装内置的硅基流动免费端点（2 对话 + 1 ASR）。夹具里关掉，
  // 否则「一个模型都没启用时报什么错」这类断言会测不出来；内置种子由下面的专项用例覆盖。
  const app = createApplication({ dataDir: directory(), builtins: false, autoSessionWorkspace: false }); await listenSafe(app.server);
  /**
   * 夹具里显式用「全部下发」：多数用例是直接往运行里塞 pending 调用（测审批、熔断、回执这些行为），
   * 而按需下发会把没加载分组的调用拦下来——那是「工具按需加载」那条用例专管的事。
   * 默认值本身不靠这里验：DEFAULT_SETTINGS 由专门一条断言直接盯。
   */
  app.store.put("settings", { ...app.store.settings(), toolLoading: "all" });
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const request = async (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(base + "/api" + path, { method, headers: { Authorization: "Bearer " + app.sessionToken, "Content-Type": "application/json", ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, ...(await response.json()) };
  };
  const provider = (await request("/providers", "POST", { name: "Test", baseUrl: `http://127.0.0.1:${port}/v1`, model: "test-model", inputPrice: 1, outputPrice: 2 })).data;
  async function wait(id: string, states = ["completed", "failed", "waiting_approval"], timeout = 6000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { const run = app.store.require<Run>("runs", id); if (states.includes(run.status)) return run; await new Promise(resolve => setTimeout(resolve, 10)); }
    throw new Error("run timeout: " + JSON.stringify(app.store.require("runs", id)));
  }
  async function close() { await app.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())); }
  return {
    app, base, request, provider, wait, close, calls: () => calls, port, audioUpload: () => audioUpload, imageCounts: () => imageCounts, toolsSeen: () => toolNamesSeen, toolResultMessages: () => toolResultMessages,
    setTool: (name: string, args: Record<string, unknown>) => { toolCall = { name, arguments: args }; },
    setMemory: (payload: unknown) => { memoryPayload = typeof payload === "string" ? payload : JSON.stringify(payload); },
    imageRequest: () => imageRequest,
    failExtraction: (value: boolean) => { failExtraction = value; },
    failModel: (value: string) => { failModel = value; },
    failAfterCalls: (value: number) => { failAfterCalls = value; },
    setModelContextWindow: (value: number) => { modelContextWindow = value; },
    /** 提炼在对话结束后异步进行，等记录落库而不是等运行状态。 */
    memoryLog: async (sessionId: string, timeout = 6000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const found = app.store.list<any>("memory_log").filter(item => item.sessionId === sessionId);
        if (found.length) return found[0];
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error("memory log timeout");
    }
  };
}

test("SQLite 持久化、中文 FTS5 和导入去重", () => {
  const dir = directory(); let store = new Store(dir);
  const first = store.importDocument("工程规范", "NexcoreWork 的安全审批绑定具体文件内容。知识库支持中文检索。");
  assert.equal(store.importDocument("另一个来源", "NexcoreWork 的安全审批绑定具体文件内容。知识库支持中文检索。").id, first.id);
  assert.equal(store.search("安全审批")[0].docId, first.id);
  assert.equal(store.search("zxqv999").length, 0);
  assert.ok(store.search("未知内容ZZZ").length > 0, "OR 检索允许命中已存在的局部关键词，不把它宣称为语义相关性");
  assert.equal(store.db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
  store.close(); store = new Store(dir); assert.equal(store.list("documents").length, 1); store.close();
});

test("自动知识检索忽略只有通用问句词的命中", () => {
  const store = new Store(directory());
  try {
    store.importDocument("项目介绍", "这个作品调用模型，页面包含各种常见问题与功能说明。");
    assert.equal(store.search("怎么办", 6, true).length, 0);
    assert.ok(store.search("作品", 6, true).length > 0);
  } finally {
    store.close();
  }
});

test("知识检索遇到长标识符时只返回真正包含该标识符的片段", () => {
  const store = new Store(directory());
  try {
    const exact = store.importDocument("用户全流程验收知识", "NEXCORE_KB_TOKEN_20261115 是本次验收的唯一代号。");
    store.importDocument("其他项目介绍", "用户全流程验收知识文档包含功能说明与验证步骤，但没有写下唯一代号。");
    const hits = store.search("用户全流程验收知识文档里的唯一验证代号是什么？NEXCORE_KB_TOKEN_20261115", 6, true);
    assert.deepEqual(hits.map(hit => hit.docId), [exact.id]);
  } finally {
    store.close();
  }
});

test("知识库编辑递增版本、重建索引并拒绝覆盖他人修改", () => {
  const dir = directory(); const store = new Store(dir);
  const first = store.importDocument("工程规范", "旧版本只包含审批说明。");
  const updated = store.updateDocument(first.id, "工程规范 v2", "新版本包含审批说明和检索索引。", 1, "本机用户");
  assert.equal(updated.version, 2);
  assert.equal(store.search("旧版").length, 0, "旧分片必须删除");
  assert.equal(store.search("检索索引")[0].docId, first.id, "新分片必须立即可检索");
  const versions = store.documentVersions(first.id);
  assert.equal(versions.length, 1);
  assert.equal(versions[0].version, 1);
  assert.match(versions[0].content, /旧版本/);
  assert.throws(() => store.updateDocument(first.id, "冲突稿", "不应覆盖", 1, "另一个协作端"), /版本|冲突/);
  store.close();
});

test("知识库更新接口提供版本历史与 409 并发冲突", async () => {
  const fx = await fixture();
  try {
    const imported = (await fx.request("/kb/import", "POST", { title: "接口文档", content: "第一版接口说明" })).data;
    const updated = await fx.request(`/kb/${imported.id}`, "PUT", { title: "接口文档 v2", content: "第二版包含调试日志", baseVersion: 1, author: "协作者 A" });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.version, 2);
    const history = await fx.request(`/kb/${imported.id}/versions`);
    assert.equal(history.data.length, 1);
    assert.equal(history.data[0].author, "本机用户");
    const conflict = await fx.request(`/kb/${imported.id}`, "PUT", { title: "旧稿", content: "覆盖", baseVersion: 1, author: "协作者 B" });
    assert.equal(conflict.status, 409);
  } finally { await fx.close(); }
});

test("工作区禁止路径穿越、隐藏凭据与覆盖", async () => {
  const root = directory(); writeFileSync(join(root, "ok.txt"), "ok");
  assert.equal(await safePath(root, "ok.txt"), join(root, "ok.txt"));
  for (const path of ["../outside.txt", "C:/Users/secret.txt", ".env", "secrets/key.txt", "NUL.txt", "file.txt:stream"]) await assert.rejects(safePath(root, path, true));
  assert.equal(digest("tool", { b: 2, a: 1 }), digest("tool", { a: 1, b: 2 }));
});

test("磁盘根目录作为工作区时不重复 mkdir 并正常启动", { skip: process.platform !== "win32" }, () => {
  const driveRoot = parse(ROOT).root;
  const app = createApplication({
    dataDir: mkdtempSync(join(tempRoot, "drive-root-workspace-")),
    workspace: driveRoot,
    builtins: false,
    autoSessionWorkspace: false
  });
  assert.equal(app.workspace, driveRoot);
  app.server.close();
});

test("工作区校验不落探针；列目录与修改文件只在工作区内生效", async () => {
  const root = directory();
  assert.equal(checkWorkspace(root).ok, true);
  assert.equal(existsSync(join(root, PROJECT_DIR)), false, "仅检查目录不得创建项目记忆");
  writeFileSync(join(root, "note.txt"), "alpha\nbeta\n");
  const store = new Store(directory());
  try {
    const listed = await executeTool(store, root, "builtin_list_files", {});
    assert.ok((listed as any).entries.some((entry: any) => entry.name === "note.txt"));
    await assert.rejects(executeTool(store, root, "builtin_list_files", { path: "../" }));
    const changed = await executeTool(store, root, "builtin_edit_file", { path: "note.txt", oldText: "beta", newText: "gamma" });
    assert.equal((changed as any).added, 1);
    assert.equal(readFileSync(join(root, "note.txt"), "utf8"), "alpha\ngamma\n");
    await assert.rejects(executeTool(store, root, "builtin_edit_file", { path: "note.txt", oldText: "missing", newText: "x" }), /原文不存在或不唯一/);
    assert.equal(readFileSync(join(root, "note.txt"), "utf8"), "alpha\ngamma\n");
  } finally { store.close(); }
});

test("长对话跨轮保留初始约束和较新的事实", async () => {
  const fx = await fixture();
  try {
    const session = (await fx.request("/sessions", "POST", { title: "长期项目" })).data;
    const stamp = Date.now() - 100000;
    for (let index = 0; index < 80; index++) fx.app.store.put("messages", {
      sessionId: session.id, runId: `previous-${index}`, role: index % 2 ? "assistant" : "user",
      content: index === 0 ? "必须保留旧版兼容性，目标是持续完成项目。" : index % 2 ? `已确认模块${index}位于src/part${index}.ts。` : `继续处理第${index}步。`,
      createdAt: stamp + index
    });
    const created = (await fx.request("/chat", "POST", { message: "继续之前的项目", sessionId: session.id })).data;
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);
    const summary = String(run.checkpoint[1].content);
    assert.match(summary, /必须保留旧版兼容性/);
    assert.match(summary, /part65\.ts/, "较新的旧轮次事实不能被早期事实挤掉");
    assert.equal(run.checkpoint.some(message => String(message.content).includes("part1.ts")), false, "原始旧消息不能无限累积");
    assert.ok(run.historyRetention?.constraints.length);
  } finally { await fx.close(); }
});

/**
 * 分段写入：模型一次写不完的长文件，必须能「先建、再追加」写完。
 *
 * 这条能力是照着一次真机失败加的：模型想一次写出几百行的网页，每次都撞上单轮输出上限被截断，
 * 半截的工具参数不能执行，于是它重来、再截断，八次之后产出为零。当时的工具根本没有追加这一档，
 * 「大文件分段写」这句劝告在实现上是做不到的。
 */
test("长文件分段写入：append 续写同一文件，仍拒绝覆盖、不存在的文件与越界路径", async () => {
  const root = directory();
  const store = new Store(directory());
  try {
    const head = await executeTool(store, root, "builtin_write_file", { path: "game.html", content: "<html>\n" });
    assert.equal((head as { bytes: number }).bytes, 7, "\"<html>\\n\" 是 7 字节");
    const tail = await executeTool(store, root, "builtin_write_file", { path: "game.html", content: "</html>\n", append: true });
    assert.equal((tail as { appended?: boolean }).appended, true);
    // 口径与新建一致（按 split 数行，末尾换行也算一行），界面上「+N 行」两处才是同一个意思。
    assert.equal((tail as { added: number }).added, 2, "追加要报出这次补了几行，界面的 +N 行靠它");
    assert.equal(readFileSync(join(root, "game.html"), "utf8"), "<html>\n</html>\n", "追加不能动已有内容");
    const deck = await executeTool(store, root, "builtin_write_file", { path: "deck.html", content: '<section data-slide="1">一</section>' }) as Record<string, any>;
    assert.equal(deck.pages, 1);
    assert.match(deck.note, /当前可检测 1 页/);
    const deckTail = await executeTool(store, root, "builtin_write_file", {
      path: "deck.html",
      content: '<section data-slide="2">二</section><section data-slide="3">三</section>',
      append: true
    }) as Record<string, any>;
    assert.equal(deckTail.pages, 3, "每段写完后都要回报累计页数，不能只等最终验收");
    assert.match(deckTail.note, /当前可检测 3 页/);

    // 追加到不存在的文件必须明确失败：否则「先建后追加」的契约会退化成「随手新建」。
    await assert.rejects(executeTool(store, root, "builtin_write_file", { path: "nope.html", content: "x", append: true }), /已经存在/);
    // 不带 append 时仍然禁止覆盖——分段写入没有把这条护栏拆掉。
    await assert.rejects(executeTool(store, root, "builtin_write_file", { path: "game.html", content: "别的" }), /禁止覆盖/);
    // 越界路径照样拒绝，追加不是例外。
    await assert.rejects(executeTool(store, root, "builtin_write_file", { path: "../evil.html", content: "x", append: true }));
  } finally { store.close(); }
});

test("读文件分块：默认不把长文件截成半截 JSON，nextOffset 能连续读到结尾", async () => {
  const root = directory();
  const store = new Store(directory());
  try {
    const source = Array.from({ length: 2_000 }, (_, index) => `第${index + 1}行 abcdef`).join("\n");
    await executeTool(store, root, "builtin_write_file", { path: "long.txt", content: source });
    const first = await executeTool(store, root, "builtin_read_file", { path: "long.txt", limit: 1_200 }) as Record<string, any>;
    assert.equal(first.characters, source.length);
    assert.equal(first.content, source.slice(0, 1_200));
    assert.equal(first.nextOffset, 1_200);
    assert.match(first.note, /offset=1200/);
    const second = await executeTool(store, root, "builtin_read_file", { path: "long.txt", offset: first.nextOffset, limit: 20_000 }) as Record<string, any>;
    assert.equal(second.content, source.slice(1_200, 21_200));
    assert.equal(second.nextOffset, 21_200);
    const last = await executeTool(store, root, "builtin_read_file", { path: "long.txt", offset: second.nextOffset, limit: 20_000 }) as Record<string, any>;
    assert.equal(last.nextOffset, null);
    assert.equal(first.content + second.content + last.content, source, "分块读取必须逐字符无缝拼接回原文");
    await assert.rejects(executeTool(store, root, "builtin_read_file", { path: "long.txt", offset: -1 }), /offset|INVALID|须/);
  } finally { store.close(); }
});

test("工具过程摘要按工具类型说人话：读取不是写入，列目录不是创建文件", async () => {
  const fx = await fixture("tool");
  try {
    writeFileSync(join(fx.app.workspace, "readme.txt"), "hello");
    fx.setTool("builtin_read_file", { path: "readme.txt" });
    const read = (await fx.request("/chat", "POST", { message: "读取文件" })).data;
    await fx.wait(read.id);
    const readSummary = fx.app.store.require<Run>("runs", read.id).process?.flatMap(step => step.tools).find(tool => tool.tool === "builtin_read_file")?.summary || "";
    assert.match(readSummary, /已读取 5 字符/);
    assert.doesNotMatch(readSummary, /已写入/);

    fx.setTool("builtin_list_files", {});
    const listed = (await fx.request("/chat", "POST", { message: "列出目录", sessionId: read.sessionId })).data;
    await fx.wait(listed.id);
    const listSummary = fx.app.store.require<Run>("runs", listed.id).process?.flatMap(step => step.tools).find(tool => tool.tool === "builtin_list_files")?.summary || "";
    assert.match(listSummary, /列出 \d+ 项/);
    assert.doesNotMatch(listSummary, /已写入/);
  } finally { await fx.close(); }
});

/**
 * 通用助手的工具授权只增不减地补齐。
 *
 * 上一版迁移写的是「等于旧默认值才整份替换」，于是真机上那个只有 5 个工具的老库一次都没被升级过：
 * list_files、edit_file、图像生成、上下文下钻与全部纯计算工具都没下发。模型在推理里的原话是
 * 「I don't have a tool to list directories — only read files」，随后一个路径一个路径地猜，三次熔断。
 */
test("通用助手的工具集：缺哪个补哪个，用户自己调过的顺序与额外工具都保留", () => {
  const dir = directory();
  let store = new Store(dir);
  const five = ["builtin_kb_search", "builtin_read_file", "builtin_write_file", "builtin_memory_search", "builtin_context_compact"];
  const original = store.require<{ tools: string[] }>("agents", "assistant");
  store.put("agents", { ...original, tools: [...five, "builtin_text_stats"] });
  store.remove("meta", "assistant-tools-v2"); // 模拟还没跑过这次迁移的老库
  store.close();

  store = new Store(dir);
  const upgraded = store.require<{ tools: string[] }>("agents", "assistant");
  assert.ok(upgraded.tools.includes("builtin_list_files"), "列目录必须下发：没有它，模型只能一个路径一个路径地猜");
  assert.ok(upgraded.tools.includes("builtin_edit_file"), "改文件也要下发");
  assert.ok(upgraded.tools.includes("builtin_skill_read"), "技能包里的参考文件要读得到，否则技能装了也只算一半");
  assert.equal(upgraded.tools.filter(name => name === "builtin_text_stats").length, 1, "已有的工具不重复追加");
  assert.deepEqual(upgraded.tools.slice(0, 5), five, "用户自己那份顺序原样保留");
  // 迁移是幂等的：再开一次不该继续长。
  const size = upgraded.tools.length;
  store.close();
  store = new Store(dir);
  assert.equal(store.require<{ tools: string[] }>("agents", "assistant").tools.length, size);
  store.close();
});

/**
 * 技能选择是**会话级**意图，不是某一句话里的语法。
 *
 * 真机上的失败长这样：第一条写「做个俄罗斯方块 /ui-alchemy」，第二轮说「继续」——第二个 run 的
 * input 里没有那个技能名，技能正文就没注入，模型在推理里说「技能文件取不到，我就凭自己的设计能力做吧」，
 * 于是它既没读到规范，也没读到技能自带的参考文件。
 */
test("技能选中跟着会话走：下一轮只说「继续」也仍然带着技能正文", async () => {
  const fx = await fixture("text"); try {
    fx.app.store.put("plugins", { id: "local-jiyao", name: "会议纪要", description: "把讨论整理成纪要", body: "【会议纪要规范】必须包含决议与待办两节。", enabled: true });
    const session = (await fx.request("/sessions", "POST", { title: "技能会话" })).data;
    const first = (await fx.request("/chat", "POST", { message: "/会议纪要 帮我整理今天的讨论", sessionId: session.id })).data;
    const firstRun = await fx.wait(first.id);
    assert.deepEqual((fx.app.store.require<{ skills?: string[] }>("sessions", session.id)).skills, ["会议纪要"], "点名过的技能要记在会话上");
    assert.match((firstRun.injection || []).join("\n"), /会议纪要规范/, "第一轮当然要注入");

    const second = (await fx.request("/chat", "POST", { message: "继续", sessionId: session.id })).data;
    const secondRun = await fx.wait(second.id);
    assert.match((secondRun.injection || []).join("\n"), /会议纪要规范/, "第二轮没再点技能名，技能正文也必须还在");
  } finally { await fx.close(); }
});

test("视觉任务自动加载视觉质检技能", async () => {
  const fx = await fixture("text"); try {
    fx.app.store.put("plugins", {
      id: "builtin.visual-qa",
      name: "视觉质检",
      description: "先看目标，再看真实渲染结果",
      body: "【视觉质检规范】先看图；写完用 builtin_render_preview 渲染，再用 builtin_inspect_image 复核。",
      enabled: true
    });
    const session = (await fx.request("/sessions", "POST", { title: "视觉任务" })).data;
    const created = (await fx.request("/chat", "POST", { message: "修改这个网页首屏，修好图片裁切和手机布局", sessionId: session.id })).data;
    const run = await fx.wait(created.id);
    assert.deepEqual((fx.app.store.require<{ skills?: string[] }>("sessions", session.id)).skills, ["视觉质检"]);
    assert.match((run.injection || []).join("\n"), /builtin_render_preview/);
    assert.match((run.injection || []).join("\n"), /builtin_inspect_image/);
    assert.ok(fx.app.store.trace(run.id).some(event => event.type === "context.skills" && (event.data as { automatic?: string[] } | undefined)?.automatic?.includes("视觉质检")));
  } finally { await fx.close(); }
});

test("执行路径分流与只读并行白名单", () => {
  assert.equal(classifyTask("改一下标题颜色").executionMode, "direct");
  assert.equal(classifyTask("重构整个项目并跑完整测试").executionMode, "planned");
  assert.equal(parallelSafe(TOOLS.find(tool => tool.name === "builtin_read_file")!), true);
  assert.equal(parallelSafe(TOOLS.find(tool => tool.name === "builtin_list_files")!), true);
  assert.equal(parallelSafe(TOOLS.find(tool => tool.name === "builtin_run_command")!), false);
  assert.equal(parallelSafe(TOOLS.find(tool => tool.name === "builtin_render_preview")!), false);
});

test("运行记录在收尾前被删除时，不应把整个服务带崩", async () => {
  const events: { type: string; data: Record<string, unknown> }[] = [];
  const run = {
    id: "deleted-run",
    kind: "workflow",
    status: "queued",
    error: "",
    startedAt: 0,
    steps: 0,
    settings: { maxToolCalls: 8, toolLoading: "all" }
  } as unknown as Run;
  const runtime = Object.create(Runtime.prototype) as any;
  runtime.store = {
    require: () => run,
    get: () => undefined,
    event: (id: string, type: string, data: Record<string, unknown>) => events.push({ type, data }),
    settings: () => ({ maxToolCalls: 8, toolLoading: "all" })
  };
  runtime.toolVersion = () => "";
  runtime.toolNames = () => [];
  runtime.save = () => {};
  runtime.rememberSkills = () => {};
  runtime.writeProjectJournal = () => {};
  runtime.executeFlow = async () => { throw new Error("workflow failed"); };

  await runtime.execute(run.id, new AbortController().signal);
  assert.ok(events.some(event => event.type === "run.error" && event.data.status === "deleted"));
});

test("只读工具批次并行执行且结果按调用顺序提交", async () => {
  const fx = await fixture("text"); try {
    writeFileSync(join(fx.app.workspace, "a.txt"), "alpha");
    writeFileSync(join(fx.app.workspace, "b.txt"), "beta");
    const provider = fx.provider;
    const run = {
      id: "parallel-read-test", sessionId: "parallel-session", agentId: "assistant",
      providerId: provider.id, model: provider.model, provider,
      agent: fx.app.store.require("agents", "assistant"), settings: fx.app.store.settings(),
      workspace: fx.app.workspace, status: "running", input: "读两个文件", output: "", error: "",
      steps: 1, tokens: 0, cost: 0, createdAt: Date.now(), updatedAt: Date.now(), startedAt: Date.now(), endedAt: 0,
      kind: "chat", nodeIndex: 0, nodeResults: {}, citations: [], checkpoint: [], toolGroups: [],
      pending: [
        { id: "call-a", type: "function", function: { name: "builtin_read_file", arguments: JSON.stringify({ path: "a.txt" }) } },
        { id: "call-b", type: "function", function: { name: "builtin_read_file", arguments: JSON.stringify({ path: "b.txt" }) } }
      ],
      process: [{ seq: 1, model: provider.model, duration: 0, thinking: 0, plan: "读文件", tokens: 0, cost: 0, tools: [] }]
    } as unknown as Run;
    fx.app.store.put("runs", run);
    const batch = fx.app.runtime.parallelToolBatch(run);
    assert.equal(batch.length, 2);
    await fx.app.runtime.parallelTools(run, batch, new AbortController().signal);
    assert.equal(run.pending.length, 0);
    assert.deepEqual(run.checkpoint.map(item => item.tool_call_id), ["call-a", "call-b"]);
    assert.ok(fx.app.store.trace(run.id).some(event => event.type === "tools.parallel" && event.data?.count === 2));
    assert.match(JSON.stringify(run.checkpoint), /alpha/);
    assert.match(JSON.stringify(run.checkpoint), /beta/);
  } finally { await fx.close(); }
});

test("运行中补充要求进入 steering 队列，不另起新运行", async () => {
  const fx = await fixture("text"); try {
    const session = (await fx.request("/sessions", "POST", { title: "steering" })).data;
    const run = fx.app.runtime.create({ message: "先做一个简单页面", sessionId: session.id, providerId: fx.provider.id });
    fx.app.runtime.steer(run.id, "补一条要求：不要改现有配色");
    const finished = await fx.wait(run.id);
    assert.equal(finished.status, "completed");
    assert.ok((finished.checkpoint || []).some(message => String(message.content).includes("不要改现有配色")));
    assert.ok(fx.app.store.trace(run.id).some(event => event.type === "steering.consumed"));
    assert.ok(fx.app.store.list<{ runId?: string; consumedAt?: number; content?: string }>("steering").some(item => item.runId === run.id && item.consumedAt && String(item.content).includes("不要改现有配色")));
  } finally { await fx.close(); }
});

test("会话可从消息创建分支，分支保留此前上下文但复制原消息作为草稿", async () => {
  const fx = await fixture("text"); try {
    const session = (await fx.request("/sessions", "POST", { title: "分支源" })).data;
    const created = (await fx.request("/chat", "POST", { message: "原始任务", sessionId: session.id })).data;
    await fx.wait(created.id);
    const messages = (await fx.request(`/sessions/${session.id}/messages`)).data;
    const user = messages.find((message: Record<string, unknown>) => message.role === "user");
    const forked = await fx.request(`/sessions/${session.id}/fork`, "POST", { messageId: user.id });
    assert.equal(forked.status, 200);
    assert.equal(forked.data.session.parentSessionId, session.id);
    assert.equal(forked.data.session.forkedFromMessageId, user.id);
    assert.equal(forked.data.draft, "原始任务");
    assert.deepEqual((await fx.request(`/sessions/${forked.data.session.id}/messages`)).data, []);
  } finally { await fx.close(); }
});

test("运行洞察给出每成功任务的成本、token 与步骤基线", async () => {
  const fx = await fixture("text"); try {
    const created = (await fx.request("/chat", "POST", { message: "运行洞察基线" })).data;
    await fx.wait(created.id);
    const overview = (await fx.request("/dashboard/overview")).data;
    assert.equal(overview.completed, 1);
    assert.ok(overview.costPerSuccess > 0);
    assert.ok(overview.tokensPerSuccess > 0);
    assert.ok(overview.stepsPerSuccess >= 1);
  } finally { await fx.close(); }
});

test("默认助手编辑现有文件须审批并记录行变化", async () => {
  const fx = await fixture("tool");
  try {
    const target = join(fx.app.workspace, "existing.txt");
    writeFileSync(target, "first\nold\n");
    fx.setTool("builtin_edit_file", { path: "existing.txt", oldText: "old", newText: "new\nline" });
    const created = (await fx.request("/chat", "POST", { message: "编辑已有文件" })).data;
    await fx.wait(created.id, ["waiting_approval"]);
    assert.equal(readFileSync(target, "utf8"), "first\nold\n");
    const approval = fx.app.store.list<Record<string, any>>("approvals").find(item => item.runId === created.id && item.decision === "pending");
    await fx.request(`/runs/${created.id}/approve`, "POST", { approvalId: approval!.id, decision: "approved" });
    await fx.wait(created.id);
    assert.equal(readFileSync(target, "utf8"), "first\nnew\nline\n");
    const run = fx.app.store.require<Run>("runs", created.id);
    assert.deepEqual(run.process?.[0].tools.find(tool => tool.tool === "builtin_edit_file")?.files?.map(file => [file.added, file.removed]), [[2, 1]]);
  } finally { await fx.close(); }
});

test("隐私模式与远程 TLS 边界", () => {
  assert.throws(() => endpoint({ baseUrl: "https://example.com/v1" }, false));
  assert.throws(() => endpoint({ baseUrl: "http://example.com/v1" }, true));
  assert.throws(() => endpoint({ baseUrl: "https://user:password@example.com/v1" }, true));
  assert.throws(() => endpoint({ baseUrl: "http://localhost:11434/v1" }, false));
  assert.equal(endpoint({ baseUrl: "http://127.0.0.1:11434/v1" }, false).hostname, "127.0.0.1");
});

test("API 鉴权、一次性启动令牌、Origin 与 Host 校验", async () => {
  const fx = await fixture(); try {
    assert.equal((await fetch(fx.base + "/api/status")).status, 401);
    assert.equal((await fx.request("/status", "GET", undefined, { Origin: "https://evil.example" })).status, 403);
    const hostStatus = await new Promise(resolve => {
      const request = httpRequest(fx.base + "/api/status", { headers: { Host: "evil.example", Authorization: "Bearer " + fx.app.sessionToken } }, response => { response.resume(); resolve(response.statusCode); });
      request.end();
    });
    assert.equal(hostStatus, 403);
    const boot = () => fetch(fx.base + "/api/bootstrap", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: fx.app.launchToken }) });
    assert.equal((await boot()).status, 200); assert.equal((await boot()).status, 401);
    assert.equal((await fx.request("/status")).data.network, false);
    assert.equal((await fx.request("/sandbox/exec", "POST", {})).status, 501);
  } finally { await fx.close(); }
});

test("凭据不落盘也不回显；输入和配置校验", async () => {
  const fx = await fixture(); try {
    const result = await fx.request(`/providers/${fx.provider.id}`, "POST", { ...fx.provider, apiKey: "secret-test-not-for-storage" });
    assert.equal(result.data.hasKey, true); assert.equal(JSON.stringify(result).includes("secret-test-not-for-storage"), false);
    assert.equal(JSON.stringify(fx.app.store.list("providers")).includes("secret-test-not-for-storage"), false);
    assert.equal((await fx.request("/memory", "POST", { layer: "L1", topic: "密钥", content: "api_key: test" })).status, 400);
    assert.equal((await fx.request("/settings", "PUT", { maxSteps: -1 })).status, 400);
    assert.equal((await fx.request("/settings", "PUT", { outputTokens: 30000 })).status, 400, "输出预算超过上限（16000）要被拒");
    assert.equal((await fx.request("/agents", "POST", { name: "x", role: "x", instructions: "x", tools: ["shell_exec"] })).status, 400);
  } finally { await fx.close(); }
});

test("真实 HTTP 流式对话、引用、用量与事件回放", async () => {
  const fx = await fixture(); try {
    fx.app.store.importDocument("知识样本", "测试知识与安全审批流程");
    const created = await fx.request("/chat", "POST", { message: "测试知识" }); assert.equal(created.status, 202);
    const run = await fx.wait(created.data.id); assert.equal(run.status, "completed"); assert.equal(run.tokens, 120); assert.equal(run.cost, 0.00014);
    const messages = await fx.request(`/sessions/${run.sessionId}/messages`); assert.equal(messages.data.length, 2); assert.ok(messages.data[1].citations.length);
    const trace = fx.app.store.trace(run.id); assert.ok(trace.some(event => event.type === "message.delta")); assert.ok(trace.some(event => event.type === "context.budget"));
    const controller = new AbortController();
    const response = await fetch(`${fx.base}/api/runs/${run.id}/stream?after=${trace[0].id}`, { headers: { Authorization: "Bearer " + fx.app.sessionToken }, signal: controller.signal });
    const chunk = await response.body!.getReader().read(); const output = new TextDecoder().decode(chunk.value); controller.abort();
    assert.ok(output.includes("run.end")); assert.ok(!output.includes(`id: ${trace[0].id}\n`));
  } finally { await fx.close(); }
});

test("知识回答缺少引用不得标记完成", async () => {
  const fx = await fixture("uncited"); try {
    fx.app.store.importDocument("知识样本", "安全审批绑定内容");
    const created = (await fx.request("/chat", "POST", { message: "安全审批" })).data;
    const run = await fx.wait(created.id); assert.equal(run.status, "failed"); assert.match(run.error, /引用/);
    assert.equal(fx.app.store.list("messages").filter(message => message.role === "assistant").length, 0);
  } finally { await fx.close(); }
});

test("身份类问题不会被知识库里的常见词误判为知识回答", async () => {
  const fx = await fixture("uncited"); try {
    fx.app.store.importDocument("项目介绍", "这个作品调用模型，页面包含各种常见问题与功能说明。");
    const created = (await fx.request("/chat", "POST", { message: "你是什么模型" })).data;
    const run = await fx.wait(created.id);
    assert.equal(run.status, "completed", run.error);
    assert.deepEqual(run.citations, []);
  } finally { await fx.close(); }
});

test("刚才的项目约定属于本地记忆，不触发联网搜索工具门禁", async () => {
  const fx = await fixture(); try {
    await fx.request("/settings", "PUT", { memoryMode: "off" });
    const created = (await fx.request("/chat", "POST", { message: "这个项目刚才约定的共享代号是什么？只回答代号。" })).data;
    const run = fx.app.store.require<Run>("runs", created.id);
    assert.equal(run.route?.needsFreshInfo, false);
    assert.equal(run.route?.needsTools, false);
    assert.equal((await fx.wait(created.id)).status, "completed");
  } finally { await fx.close(); }
});

test("知识回答缺少引用时先要求模型重写", async () => {
  const fx = await fixture("cite_after_retry"); try {
    fx.app.store.importDocument("知识样本", "安全审批绑定内容");
    const created = (await fx.request("/chat", "POST", { message: "安全审批" })).data;
    const run = await fx.wait(created.id);
    assert.equal(run.status, "completed", run.error);
    assert.match(run.output, /\[K1\]/);
    assert.ok(fx.app.store.trace(run.id).some(event => event.type === "citation.retry"));
  } finally { await fx.close(); }
});

test("幂等提交、不同内容冲突和串行排队", async () => {
  const fx = await fixture("slow"); try {
    const session = (await fx.request("/sessions", "POST", { title: "排队测试" })).data;
    const input = { message: "hello", sessionId: session.id };
    const first = await fx.request("/chat", "POST", input, { "Idempotency-Key": "same-key" });
    const repeat = await fx.request("/chat", "POST", input, { "Idempotency-Key": "same-key" }); assert.equal(first.data.id, repeat.data.id);
    assert.equal((await fx.request("/chat", "POST", { message: "changed" }, { "Idempotency-Key": "same-key" })).status, 409);
    const second = (await fx.request("/chat", "POST", { message: "next", sessionId: session.id })).data;
    assert.equal(fx.app.store.require<Run>("runs", second.id).status, "queued");
    await fx.wait(first.data.id); assert.equal((await fx.wait(second.id)).status, "completed"); assert.equal(fx.calls(), 2);
  } finally { await fx.close(); }
});

test("暂停的旧任务不阻塞同会话的新消息，未开始的排队任务在重启后继续", async () => {
  const fx = await fixture("slow"); let restarted: Runtime | undefined;
  try {
    const session = (await fx.request("/sessions", "POST", { title: "暂停后继续" })).data;
    const first = (await fx.request("/chat", "POST", { message: "旧任务", sessionId: session.id })).data;
    await fx.request(`/runs/${first.id}/interrupt`, "POST", {});
    await fx.wait(first.id, ["interrupted"]);
    const second = (await fx.request("/chat", "POST", { message: "新消息", sessionId: session.id })).data;
    assert.equal((await fx.wait(second.id)).status, "completed", "暂停不应使同会话永久排队");

    fx.app.runtime.shutdown();
    const queued = (await fx.request("/chat", "POST", { message: "重启前尚未开始", sessionId: session.id })).data;
    assert.equal(fx.app.store.require<Run>("runs", queued.id).status, "queued");
    restarted = new Runtime(fx.app.store, fx.app.workspace);
    assert.equal((await fx.wait(queued.id)).status, "completed", "未开始的排队任务应自动接续");
  } finally { restarted?.shutdown(); await fx.close(); }
});

test("高风险写入须审批，回执对账后不重复覆盖", async () => {
  const fx = await fixture("tool"); try {
    const created = (await fx.request("/chat", "POST", { message: "写文件" })).data;
    assert.equal((await fx.wait(created.id)).status, "waiting_approval");
    const approval = fx.app.store.list("approvals")[0];
    assert.equal((await fx.request(`/runs/${created.id}/approve`, "POST", { approvalId: approval.id, decision: "approved" })).status, 200);
    assert.equal((await fx.wait(created.id)).status, "completed");
    assert.equal(readFileSync(join(fx.app.workspace, "result.txt"), "utf8"), "持久化测试产物");
    assert.equal(fx.app.store.list("receipts").length, 1);
    assert.equal((await fx.request(`/runs/${created.id}/approve`, "POST", { approvalId: approval.id, decision: "approved" })).status, 409);
  } finally { await fx.close(); }
});

test("审批拒绝不会执行副作用", async () => {
  const fx = await fixture("tool"); try {
    const run = (await fx.request("/chat", "POST", { message: "写文件" })).data; await fx.wait(run.id);
    const approval = fx.app.store.list("approvals")[0];
    await fx.request(`/runs/${run.id}/approve`, "POST", { approvalId: approval.id, decision: "denied" });
    assert.equal(fx.app.store.require<Run>("runs", run.id).status, "cancelled"); assert.equal(fx.app.store.list("receipts").length, 0);
  } finally { await fx.close(); }
});

test("预算超限在模型请求之前阻断", async () => {
  const fx = await fixture(); try {
    await fx.request("/settings", "PUT", { budget: 0.001 });
    const run = (await fx.request("/chat", "POST", { message: "hello" })).data;
    assert.equal((await fx.wait(run.id)).status, "failed"); assert.equal(fx.calls(), 0);
  } finally { await fx.close(); }
});

test("截断 SSE 不误报完成", async () => {
  const fx = await fixture("broken"); try {
    const run = (await fx.request("/chat", "POST", { message: "hello" })).data;
    assert.equal((await fx.wait(run.id)).status, "failed"); assert.match(fx.app.store.require<Run>("runs", run.id).error, /提前关闭/);
  } finally { await fx.close(); }
});

test("暂停、恢复与模型请求取消", async () => {
  const fx = await fixture("slow"); try {
    const run = (await fx.request("/chat", "POST", { message: "pause" })).data;
    await fx.wait(run.id, ["running"]);
    await fx.request(`/runs/${run.id}/interrupt`, "POST", {});
    await fx.wait(run.id, ["interrupted"]);
    while (fx.app.runtime.active.size) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await fx.request(`/runs/${run.id}/recover`, "POST", {})).status, 200);
    assert.equal((await fx.wait(run.id)).status, "completed");
  } finally { await fx.close(); }
});

test("工作流校验、版本、审批与检查点", async () => {
  const fx = await fixture(); try {
    const nodes = [{ id: "start", type: "start", label: "开始", prompt: "" }, { id: "model", type: "model", label: "处理", prompt: "{{input}}" }, { id: "approve", type: "approval", label: "确认", prompt: "" }, { id: "end", type: "end", label: "结束", prompt: "" }];
    const invalid = await fx.request("/workflows", "POST", { name: "bad", nodes: nodes.slice(1) }); assert.equal(invalid.status, 400);
    const flow = (await fx.request("/workflows", "POST", { name: "审阅链", nodes })).data;
    const run = (await fx.request(`/workflows/${flow.id}/run`, "POST", { message: "review" })).data;
    assert.equal((await fx.wait(run.id)).status, "waiting_approval"); assert.equal(fx.calls(), 1);
    const approval = fx.app.store.list("approvals")[0];
    await fx.request(`/runs/${run.id}/approve`, "POST", { approvalId: approval.id, decision: "approved" });
    const done = await fx.wait(run.id); assert.equal(done.status, "completed"); assert.equal(fx.calls(), 1); assert.equal(done.nodeIndex, 4);
    assert.equal(fx.app.store.list("workflow_versions").length, 1);
  } finally { await fx.close(); }
});

/**
 * 工作流「工具节点」：把只读工具直接接进流程，中间不经过模型。
 *
 * 它要解决的具体麻烦：想做「审核规则清单 → 模型逐项审」这种链，原来只能把规则手抄进节点指令里，
 * 抄一次就对不上一次。有了工具节点，画布上写的就是「这一步调哪个工具」，上一节点的输出直接喂进去。
 *
 * 为什么只给只读的：工具节点前面没有模型在做判断，也就没有可审批的那一刻，
 * 所以护栏改由白名单承担（见 runtime 里的 FLOW_TOOL_NODES）。
 */
test("工作流工具节点：只读工具直连不烧模型，写入与命令类工具在保存时就被拒", async () => {
  const fx = await fixture(); try {
    const nodes = [
      { id: "start", type: "start", label: "开始", prompt: "" },
      { id: "rules", type: "tool", label: "取规则", prompt: "", tool: "builtin_review_rules" },
      { id: "end", type: "end", label: "结束", prompt: "" }
    ];
    const flow = (await fx.request("/workflows", "POST", { name: "审核链", nodes })).data;
    const run = (await fx.request(`/workflows/${flow.id}/run`, "POST", { message: "src/a.ts" })).data;
    const done = await fx.wait(run.id);
    assert.equal(done.status, "completed");
    assert.equal(fx.calls(), 0, "工具节点不该调模型，这一步是确定性的");
    assert.match(String(done.output), /regression|npe/, "输出就是那份规则清单");
    assert.match(String(done.output), /src\/a\.ts/, "上游节点的输出要作为工具的入参传进去");
    // 不在白名单里的工具：保存时就被拦下，而不是运行到一半才炸。
    for (const tool of ["builtin_write_file", "builtin_edit_file", "builtin_run_command", "builtin_web_fetch"]) {
      const bad = await fx.request("/workflows", "POST", { name: "坏流程", nodes: [nodes[0], { ...nodes[1], tool }, nodes[2]] });
      assert.equal(bad.status, 400, `${tool} 不该能进工具节点`);
    }
    // 漏填工具名同样要拦：否则画布上新加一个节点就是「一运行就报错」。
    assert.equal((await fx.request("/workflows", "POST", { name: "缺工具", nodes: [nodes[0], { id: "rules", type: "tool", label: "取规则", prompt: "" }, nodes[2]] })).status, 400);
    // 能力目录要把可选的工具报给界面：界面照抄一份白名单迟早会跟运行时分叉。
    const capabilities = (await fx.request("/capabilities")).data;
    assert.ok(capabilities.flowTools.includes("builtin_review_rules"), "画布要能从目录里拿到可选工具");
    assert.ok(!capabilities.flowTools.includes("builtin_write_file"));
  } finally { await fx.close(); }
});

/**
 * 工作流条件节点：闸门没过就停在它这里。
 *
 * 用户抱怨过「画布自由度太低」——串行流程里连「不满足就别往下走」都表达不了。
 * 这一条守三件事：没过就一次模型都不调、后面的节点确实没执行、结论里说清停在哪与跳过了几个节点。
 */
test("工作流条件节点：不通过就停在它这里，后面的节点一个都不执行", async () => {
  const fx = await fixture(); try {
    const nodes = [
      { id: "start", type: "start", label: "开始", prompt: "" },
      { id: "gate", type: "condition", label: "闸门", prompt: "", when: "可以继续" },
      { id: "work", type: "model", label: "干活", prompt: "{{previous}}" },
      { id: "end", type: "end", label: "结束", prompt: "" }
    ];
    const flow = (await fx.request("/workflows", "POST", { name: "带闸门的", nodes })).data;
    // 没过：模型一次都不调，结论说清停在哪、跳过了几个。
    const blocked = await fx.wait((await fx.request(`/workflows/${flow.id}/run`, "POST", { message: "先看看情况" })).data.id);
    assert.equal(blocked.status, "completed", "条件没过不是失败，是流程到此为止");
    assert.equal(fx.calls(), 0, "闸门没过就不该调模型");
    assert.match(String(blocked.output), /没通过/);
    // 结束节点也算「没有执行」——它确实没跑过。数出来几个就说几个，不含糊成「后面还有节点」。
    assert.match(String(blocked.output), /后面的 2 个节点没有执行/);
    assert.equal(blocked.nodeResults.work, undefined, "后面的节点不该留下结果");
    assert.match(String(blocked.nodeResults.gate), /条件未满足/);
    // 通过：照常往下走，节点指令照常生效。
    const passed = await fx.wait((await fx.request(`/workflows/${flow.id}/run`, "POST", { message: "可以继续了" })).data.id);
    assert.equal(fx.calls(), 1);
    assert.ok(passed.nodeResults.work, "条件满足了就该继续执行后面的节点");
    assert.match(String(passed.nodeResults.gate), /条件满足/);
    // 留空条件 = 只要上游非空就继续：挡的是空输入，不是关键词。
    const blank = { ...flow, nodes: [nodes[0], { ...nodes[1], when: "" }, nodes[2], nodes[3]] };
    const saved = (await fx.request(`/workflows/${flow.id}`, "POST", { name: blank.name, nodes: blank.nodes })).data;
    assert.equal(saved.nodes[1].when, "");
    // 条件文本不是字符串：保存时就拒。
    assert.equal((await fx.request("/workflows", "POST", { name: "坏条件", nodes: [nodes[0], { ...nodes[1], when: 42 }, nodes[3]] })).status, 400);
  } finally { await fx.close(); }
});

/**
 * 节点绑定智能体：画布上给某一步换个人做（含它自己绑的模型）。
 *
 * 修的是一个「界面能选、运行不生效」的缺口：`agentId` 以前只在单步试跑里被读到，
 * 正式运行一路都用发起时那个智能体——用户给节点挑了人，跑起来却是别人干的。
 */
test("工作流节点绑定智能体：这一步用它绑的模型执行，用量记在它名下", async () => {
  const fx = await fixture(); try {
    const other = (await fx.request("/providers", "POST", { name: "第二家", baseUrl: `http://127.0.0.1:${fx.port}/v1`, model: "second-model", inputPrice: 3, outputPrice: 4 })).data;
    const agent = (await fx.request("/agents", "POST", { name: "流程里的写手", role: "写作", instructions: "照做", tools: [], providerId: other.id })).data;
    const nodes = [
      { id: "start", type: "start", label: "开始", prompt: "" },
      { id: "work", type: "model", label: "换人做", prompt: "{{previous}}", agentId: agent.id },
      { id: "end", type: "end", label: "结束", prompt: "" }
    ];
    const flow = (await fx.request("/workflows", "POST", { name: "换人的流程", nodes })).data;
    const run = await fx.wait((await fx.request(`/workflows/${flow.id}/run`, "POST", { message: "做点事" })).data.id);
    // 用量落在节点绑定的那个智能体名下，模型也是它绑的那一个。
    const usage = fx.app.store.list<{ runId: string; agentId: string; model: string }>("usage").filter(row => row.runId === run.id);
    assert.equal(usage.at(-1)!.agentId, agent.id, "这一步的用量要记在真正干活的智能体名下");
    assert.equal(usage.at(-1)!.model, "second-model");
    // 换人是这一步的事：运行结束后运行自己的身份要还原，不能把临时的换人留成这一轮的归属。
    assert.notEqual(fx.app.store.require<Run>("runs", run.id).agentId, agent.id);
    // 运行日志里要看得见这一步是谁做的（界面读的就是这个字段）。
    const actor = fx.app.store.trace(run.id).find(event => event.type === "node.end" && event.data.actor);
    assert.match(String(actor?.data.actor), /流程里的写手/);
    // 绑一个不存在的智能体：保存时就报错，而不是跑完前序节点才崩。
    assert.equal((await fx.request("/workflows", "POST", { name: "悬空的", nodes: [nodes[0], { ...nodes[1], agentId: "nope" }, nodes[2]] })).status, 404);
  } finally { await fx.close(); }
});

/**
 * 工作流循环节点：同一件事连着做 N 遍，每遍接着上一遍的结果。
 *
 * 守三件事：真的调了 N 次模型（不是让模型「自己反复打磨」）、每一遍都带上了「第几遍」的说明
 * （不带这句时模型常把上一遍的成果丢掉重来）、次数越界在保存时就被拒。
 */
test("工作流循环节点：真的跑 N 遍且每遍接上一遍，次数越界在保存时被拒", async () => {
  const fx = await fixture(); try {
    const nodes = [
      { id: "start", type: "start", label: "开始", prompt: "" },
      { id: "rounds", type: "loop", label: "打磨三遍", prompt: "{{previous}}", repeat: 3 },
      { id: "end", type: "end", label: "结束", prompt: "" }
    ];
    const flow = (await fx.request("/workflows", "POST", { name: "迭代流程", nodes })).data;
    const run = await fx.wait((await fx.request(`/workflows/${flow.id}/run`, "POST", { message: "写一段说明" })).data.id);
    assert.equal(fx.calls(), 3, "三遍就是三次真实调用");
    const events = fx.app.store.trace(run.id).filter(event => event.type === "node.loop");
    assert.deepEqual(events.map(event => event.data.round), [1, 2, 3], "每一遍都要有轮次记录，界面才显示得出「第几遍」");
    assert.equal(events.at(-1)!.data.of, 3);
    // 输出是最后一遍的结果，而不是第一遍的。
    assert.ok(String(run.nodeResults.rounds).includes("测试回答"));
    // 次数越界：保存时就拒，不能等跑起来烧掉 300 次调用。
    assert.equal((await fx.request("/workflows", "POST", { name: "太多次", nodes: [nodes[0], { ...nodes[1], repeat: 300 }, nodes[2]] })).status, 400);
    assert.equal((await fx.request("/workflows", "POST", { name: "零次", nodes: [nodes[0], { ...nodes[1], repeat: 0 }, nodes[2]] })).status, 400);
  } finally { await fx.close(); }
});

/**
 * 过期审批：**由系统结束那一轮并放开队列**，而不是留一张点不动的卡片。
 *
 * 用户报的是「过期了又无法取消」：审批到期之后批准回 409、拒绝也走同一条判断，
 * 卡片一直挂在对话里，同一对话里排队的消息永远开始不了。
 * 现在三条路都能走通：到点自动收尾（这条测试）、点过期审批时明确说清并收尾、卡片上的「结束这一轮」。
 */
test("过期审批：调度前自动收尾并放开队列，点过期审批也明确说清", async () => {
  const fx = await fixture("tool"); try {
    const run = (await fx.request("/chat", "POST", { message: "写一个文件" })).data;
    await fx.wait(run.id, ["waiting_approval"]);
    const approval = fx.app.store.list<Record<string, any>>("approvals")[0];
    // ① 点一条已经过期的审批：不能只回一句含混的「已处理或已过期」，要说清后果并真的收掉那一轮。
    fx.app.store.put("approvals", { ...approval, expiresAt: Date.now() - 1000 });
    const stale = await fx.request(`/runs/${run.id}/approve`, "POST", { approvalId: approval.id, decision: "approved" });
    assert.equal(stale.status, 409);
    assert.match(String(stale.error.message), /超过 30 分钟/);
    assert.match(String(stale.error.message), /没有执行任何操作/, "要明确告诉用户：什么都没执行");
    assert.equal(fx.app.store.require<Run>("runs", run.id).status, "interrupted", "点了过期审批也要真的把那一轮收掉");
    assert.equal(fx.app.store.require<Record<string, any>>("approvals", approval.id).decision, "expired");
    // ② 队列确实放开了：再发一条能真的开始跑（同一对话里不再被死掉的审批挡住）。
    const second = (await fx.request("/chat", "POST", { message: "再写一个" })).data;
    const started = await fx.wait(second.id, ["waiting_approval", "completed"]);
    assert.ok(["waiting_approval", "completed"].includes(started.status), "第二条要真的跑起来");
    // ③ 事件里要留证据：轨迹能查到「这条审批是过期收的，不是被拒的」。
    assert.ok(fx.app.store.trace(run.id).some(event => event.type === "approval.expired"), "过期要有事件");
  } finally { await fx.close(); }
});

/**
 * 兜底扫描：没人发消息的时候，挂着的过期审批也要被收掉。
 *
 * 只靠「下一个消息触发」是不够的——用户正是被卡住的那一方，他不会再有新消息。
 */
test("过期审批的兜底扫描：不靠新消息，sweep 也能收尾", async () => {
  const fx = await fixture("tool"); try {
    const run = (await fx.request("/chat", "POST", { message: "写一个文件" })).data;
    await fx.wait(run.id, ["waiting_approval"]);
    const approval = fx.app.store.list<Record<string, any>>("approvals")[0];
    fx.app.store.put("approvals", { ...approval, expiresAt: Date.now() - 1 });
    assert.equal(fx.app.runtime.sweepApprovals(), 1, "扫到一条");
    assert.equal(fx.app.store.require<Run>("runs", run.id).status, "interrupted");
    // 没到期的不能被扫掉：有效期是护栏的一部分，不能顺手清。
    const fresh = (await fx.request("/chat", "POST", { message: "再写一个" })).data;
    await fx.wait(fresh.id, ["waiting_approval"]);
    assert.equal(fx.app.runtime.sweepApprovals(), 0, "没到期的审批不能被动");
    assert.equal(fx.app.store.require<Run>("runs", fresh.id).status, "waiting_approval");
  } finally { await fx.close(); }
});

/**
 * 审批不设过期；完全权限对所有工具自动放行（包括命令），但每次都要留一条自动放行事件。
 */
test("审批不设过期；完全权限自动放行所有工具（含命令）", async () => {
  const fx = await fixture("tool");
  try {
    const run = (await fx.request("/chat", "POST", { message: "写一个文件" })).data;
    await fx.wait(run.id, ["waiting_approval"]);
    const approval = fx.app.store.list<Record<string, any>>("approvals")[0];
    assert.equal(Number(approval.expiresAt), 0, "新审批不设过期时间");
    assert.equal(fx.app.runtime.sweepApprovals(Date.now() + 31 * 24 * 3600 * 1000), 0, "再久也不能自动过期");
    assert.equal(fx.app.store.require("approvals", approval.id).decision, "pending");

    await fx.request("/settings", "PUT", { fullAccess: true });
    const created = fx.app.store.put("runs", { ...fx.app.store.require<Run>("runs", run.id), accessMode: "full" }) as Run;
    const key = digest("builtin_run_command", { command: "node --version" });
    assert.equal(fx.app.runtime.approval(created, key, "builtin_run_command", { command: "node --version" }), true, "完全权限下命令也不再逐条询问");
    assert.ok(fx.app.store.trace(run.id).some(event => event.type === "approval.auto" && /完全权限/.test(JSON.stringify(event.data))), "自动放行要留痕");
  } finally { await fx.close(); }
});

test("对话权限：部分权限自动放行但锁在工作区，完全权限允许工作区外绝对路径并随会话保留", async () => {
  const fx = await fixture("tool");
  try {
    const outside = join(mkdtempSync(join(tmpdir(), "nexcore-access-")), "outside.txt");
    fx.setTool("builtin_write_file", { path: outside, content: "full access" });
    const denied = (await fx.request("/chat", "POST", { message: "写工作区外", accessMode: "workspace" })).data;
    await fx.wait(denied.id);
    assert.equal(existsSync(outside), false, "部分权限不能借绝对路径越出工作区");
    assert.ok(fx.app.store.trace(denied.id).some(event => event.type === "approval.auto" && event.data.accessMode === "workspace"));
    assert.equal(fx.app.runtime.toolNames(fx.app.store.require<Run>("runs", denied.id)).includes("builtin_run_command"), false, "部分权限不提供无法可靠沙箱化的命令工具");

    const full = (await fx.request("/chat", "POST", { message: "现在写工作区外", sessionId: denied.sessionId })).data;
    assert.equal(full.accessMode, "workspace", "同一会话默认沿用上一次选择");
    const explicit = (await fx.request("/chat", "POST", { message: "切完全权限写", sessionId: denied.sessionId, accessMode: "full" })).data;
    await fx.wait(explicit.id);
    assert.equal(readFileSync(outside, "utf8"), "full access");
    assert.equal(fx.app.store.require<Run>("runs", explicit.id).process?.[0].tools[0].files?.[0].absolute, outside);
    assert.ok(fx.app.store.trace(explicit.id).some(event => event.type === "approval.auto" && event.data.accessMode === "full"));
    const preview = await fx.request(`/runs/${explicit.id}/file?path=${encodeURIComponent(outside)}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.data.text, "full access");
    assert.equal(preview.data.allowExternal, true, "完全权限的外部文件预览要标明桌面壳可显式定位");
  } finally { await fx.close(); }
});

test("手机完全权限只能跨子工作区，不能逃离电脑总工作区", async () => {
  const fx = await fixture("tool");
  try {
    const root = mkdtempSync(join(tempRoot, "mobile-root-"));
    const current = mkdtempSync(join(root, "current-"));
    const sibling = mkdtempSync(join(root, "sibling-"));
    const outside = mkdtempSync(join(tempRoot, "mobile-outside-"));
    assert.equal((await fx.request("/workspace-root", "PUT", { workspace: root })).status, 200);

    const shared = join(sibling, "shared.txt");
    fx.setTool("builtin_write_file", { path: shared, content: "root access" });
    const full = (await fx.request("/chat", "POST", { message: "写同级任务目录", workspace: current, accessMode: "root" })).data;
    const fullRun = await fx.wait(full.id);
    assert.equal(fullRun.status, "completed", JSON.stringify({ error: fullRun.error, process: fullRun.process, workspace: fullRun.workspace, accessMode: fullRun.accessMode }));
    assert.equal(fullRun.process?.[0]?.tools?.[0]?.ok, true, JSON.stringify(fullRun.process));
    assert.equal(readFileSync(shared, "utf8"), "root access");
    const preview = await fx.request(`/runs/${full.id}/file?path=${encodeURIComponent(shared)}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.data.workspace, root, "界面定位文件时拿到的边界也必须是总工作区");
    assert.ok(fx.app.store.trace(full.id).some(event => event.type === "approval.auto" && event.data.accessMode === "root"));

    const blocked = join(sibling, "blocked.txt");
    fx.setTool("builtin_write_file", { path: blocked, content: "partial" });
    const partial = (await fx.request("/chat", "POST", { message: "部分权限写同级目录", workspace: current, accessMode: "workspace" })).data;
    await fx.wait(partial.id);
    assert.equal(existsSync(blocked), false, "部分权限不能越过当前子工作区");

    const escaped = join(outside, "escaped.txt");
    fx.setTool("builtin_write_file", { path: escaped, content: "escape" });
    const denied = (await fx.request("/chat", "POST", { message: "尝试逃离总工作区", workspace: current, accessMode: "root" })).data;
    await fx.wait(denied.id);
    assert.equal(existsSync(escaped), false, "手机完全权限也不能离开电脑总工作区");
  } finally { await fx.close(); }
});

test("重启保留审批和待执行工具，恢复不丢失现场", async () => {
  const fx = await fixture("tool"); try {
    const run = (await fx.request("/chat", "POST", { message: "write" })).data; await fx.wait(run.id);
    const store = new Store(fx.app.dataDir); const runtime = new Runtime(store, fx.app.workspace);
    assert.equal(store.require<Run>("runs", run.id).status, "waiting_approval");
    assert.equal(store.require<Run>("runs", run.id).pending.length, 1);
    const approval = store.list("approvals")[0]; runtime.approve(run.id, approval.id, "approved");
    const deadline = Date.now() + 5000;
    while (store.require<Run>("runs", run.id).status !== "completed" && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(store.require<Run>("runs", run.id).status, "completed"); runtime.shutdown(); store.close();
  } finally { await fx.close(); }
});

test("技能模板权限确认与未知插件拒绝；内置目录从文件加载且有足够多的技能", async () => {
  const fx = await fixture(); try {
    assert.equal((await fx.request("/plugins/install", "POST", { id: "evil", confirm: true })).status, 403);
    assert.equal((await fx.request("/plugins/install", "POST", { id: "builtin.dev-lazy" })).status, 403, "没有确认就不能装");
    assert.equal((await fx.request("/plugins/install", "POST", { id: "builtin.dev-lazy", confirm: true })).data.enabled, true);
    assert.equal((await fx.request("/plugins/builtin.dev-lazy/toggle", "POST", {})).data.enabled, false);

    // 内置目录现在从 packages/catalog/skills/*.md 读，不再硬编码：文件坏了或没打包进去，
    // 这里会直接变成 0 条——所以这条断言守的是「目录真的加载了」。
    const market = (await fx.request("/marketplace/plugins")).data;
    const builtin = market.filter((item: any) => item.source === "内置模板");
    assert.ok(builtin.length >= 60, `内置技能应至少 60 个，实际 ${builtin.length}`);
    const categories = new Set(builtin.map((item: any) => item.category));
    for (const want of ["开发", "科研", "写作", "设计", "数据", "工作", "产品", "运维", "安全", "学习"]) {
      assert.ok(categories.has(want), `缺少分类：${want}`);
    }
    assert.equal(new Set(builtin.map((item: any) => item.name)).size, builtin.length, "技能名不能重复");
    assert.ok(builtin.every((item: any) => item.description && item.whenToUse), "每个技能都要有说明与何时使用（索引期只读这两项）");
    // 装上之后能被 /技能名 唤起，正文要真的进注入层——内置技能与上传技能走同一条路。
    await fx.request("/plugins/install", "POST", { id: "builtin.dev-rootcause", confirm: true });
    const run = (await fx.request("/chat", "POST", { message: "/根因定位 帮我看看这个报错" })).data;
    const injection = fx.app.store.require<Run>("runs", run.id).injection || [];
    assert.ok(injection.some(paragraph => paragraph.includes("先复现")), "内置技能正文要进注入层");
    await fx.wait(run.id);
  } finally { await fx.close(); }
});

test("HTTP 402 余额不足：报错给出充值或换免费模型两条路，而不是只说请求失败", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(402, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Insufficient Balance" } }));
  });
  await listenSafe(server);
  const port = (server.address() as { port: number }).port;
  const provider = {
    id: "balance-test", name: "DeepSeek", baseUrl: `http://127.0.0.1:${port}/v1`, model: "deepseek-flash",
    keyEnv: "", inputPrice: 2.13, outputPrice: 8.52, enabled: true, capabilities: ["chat"], createdAt: 0, updatedAt: 0
  } as Provider;
  try {
    await assert.rejects(
      complete(provider, { ...DEFAULT_SETTINGS, network: true }, [{ role: "user", content: "你好" }], [], new AbortController().signal, () => {}),
      (error: Error) => /Insufficient Balance/.test(error.message) && /充值/.test(error.message) && /免费模型Auto/.test(error.message)
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("主供应商连不上时按降级链改用下一个，并记录切换", async () => {
  const fx = await fixture(); try {
    // 指向确定无监听的端口：连接被拒绝属于连接级失败，尚未产生计费，允许降级。
    const dead = (await fx.request("/providers", "POST", { name: "Dead", baseUrl: "http://127.0.0.1:1/v1", model: "dead-model", inputPrice: 1, outputPrice: 2 })).data;
    assert.equal((await fx.request("/settings", "PUT", { fallback: [fx.provider.id] })).data.fallback.length, 1);
    const run = (await fx.request("/chat", "POST", { message: "降级测试", providerId: dead.id })).data;
    const done = await fx.wait(run.id);
    assert.equal(done.status, "completed");
    assert.equal(done.providerId, fx.provider.id);
    assert.equal(done.model, "test-model");
    const trace = fx.app.store.trace(run.id);
    assert.equal(trace.filter(event => event.type === "run.fallback").length, 1);
    assert.ok(trace.some(event => event.type === "run.switched"));
    assert.equal(fx.calls(), 1);
  } finally { await fx.close(); }
});

test("同一地址的供应商不会被连续重试两次", async () => {
  const fx = await fixture(); try {
    const first = (await fx.request("/providers", "POST", { name: "DeadA", baseUrl: "http://127.0.0.1:1/v1", model: "a", inputPrice: 0, outputPrice: 0 })).data;
    const second = (await fx.request("/providers", "POST", { name: "DeadB", baseUrl: "http://127.0.0.1:1/v1", model: "b", inputPrice: 0, outputPrice: 0 })).data;
    await fx.request("/settings", "PUT", { fallback: [second.id] });
    const run = (await fx.request("/chat", "POST", { message: "同址重试", providerId: first.id })).data;
    assert.equal((await fx.wait(run.id)).status, "failed");
    const trace = fx.app.store.trace(run.id);
    assert.equal(trace.filter(event => event.type === "run.fallback").length, 1);
    assert.equal(trace.filter(event => event.type === "run.fallback.skipped").length, 1);
  } finally { await fx.close(); }
});

test("模型能力标签：按能力挑模型，没有对话能力的端点不进对话也不进降级链", async () => {
  const fx = await fixture(); try {
    // 老记录与不关心能力的调用方缺省就是 chat：它们一直在当对话模型用，缺省成空会让它们凭空消失。
    assert.deepEqual((await fx.request("/providers")).data.find((item: any) => item.id === fx.provider.id).capabilities, ["chat"]);
    // 只声明语音识别：能存下来（它确实要给 ASR 用），但不能拿去跑对话。
    const asrOnly = (await fx.request("/providers", "POST", { name: "ASR", baseUrl: `http://127.0.0.1:${fx.port}/v1`, model: "whisper-1", inputPrice: 0, outputPrice: 0, capabilities: ["audio"] })).data;
    assert.deepEqual(asrOnly.capabilities, ["audio"]);
    assert.throws(() => fx.app.runtime.provider(asrOnly.id), /未声明「对话」能力/);
    // 默认模型只在有对话能力的里面挑：唯一启用的是 ASR-only 时明确报「没有可用模型」，而不是硬跑。
    await fx.request(`/providers/${fx.provider.id}`, "POST", { ...fx.provider, enabled: false });
    assert.throws(() => fx.app.runtime.provider(), /请先配置并启用一个模型供应商/);
    await fx.request(`/providers/${fx.provider.id}`, "POST", { ...fx.provider, enabled: true });
    // 降级链同样按能力过滤：没有对话能力的端点会被跳过，主供应商连不上时直接落到下一个能聊天的。
    const dead = (await fx.request("/providers", "POST", { name: "Dead", baseUrl: "http://127.0.0.1:1/v1", model: "dead", inputPrice: 0, outputPrice: 0 })).data;
    await fx.request("/settings", "PUT", { fallback: [asrOnly.id, fx.provider.id] });
    const run = (await fx.request("/chat", "POST", { message: "能力标签", providerId: dead.id })).data;
    const done = await fx.wait(run.id);
    assert.equal(done.status, "completed");
    assert.equal(done.model, "test-model", "降级链要跳过没有对话能力的端点");
    // 能力标签按字面校验：一个都不声明等于哪儿都用不上，直接拒绝；没开放的能力也不静默丢掉。
    for (const capabilities of [[], ["embedding"]]) {
      assert.equal((await fx.request("/providers", "POST", { name: "Bad", baseUrl: "http://127.0.0.1:11434/v1", model: "bad", inputPrice: 0, outputPrice: 0, capabilities })).status, 400, `${JSON.stringify(capabilities)} 应被拒绝`);
    }
    // 只声明「图像理解」：能存下来（带图时会挑它），但纯文本对话不挑它 —— 和只声明语音识别同理。
    const visionOnly = (await fx.request("/providers", "POST", { name: "Vision", baseUrl: `http://127.0.0.1:${fx.port}/v1`, model: "vision-model", inputPrice: 0, outputPrice: 0, capabilities: ["vision"] })).data;
    assert.deepEqual(visionOnly.capabilities, ["vision"]);
    assert.throws(() => fx.app.runtime.provider(visionOnly.id), /未声明「对话」能力/);
  } finally { await fx.close(); }
});

/**
 * 内置端点：硅基流动两个免费对话 + 一个免费 ASR，以及 Agnes 的多模态三件套。
 *
 * 构建时密钥文件只负责免费额度，首次启动要迁移到用户 `.env`，让安装版开箱可用且可覆盖。
 * 这里钉这些边界：
 * 新库装齐六个；单价 0/0、已启用；硅基流动共用一个 keyEnv，Agnes 共用一个 keyEnv；
 * 免费模型Auto 能真实挑到端点；老的内置入口仍然被停用。
 */
test("内置端点：免费模型Auto 开箱可用，构建密钥迁移到本机 .env", async (t) => {
  const keyNames = ["SILICONFLOW_API_KEY", "AGNES_API_KEY", "NEXCORE_BUILTIN_SILICONFLOW_KEY", "NEXCORE_BUILTIN_AGNES_KEY", "NEXCORE_BUILTIN_KEYS_FILE"];
  const previousKeys = new Map(keyNames.map(name => [name, process.env[name]]));
  for (const name of keyNames) delete process.env[name];
  t.after(() => {
    for (const name of keyNames) {
      const value = previousKeys.get(name);
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  const dir = directory();
  const keyFile = join(dir, "builtin-keys.json");
  writeFileSync(keyFile, JSON.stringify({ siliconflow: "test-siliconflow-key", agnes: "test-agnes-key" }));
  process.env.NEXCORE_BUILTIN_KEYS_FILE = keyFile;
  const first = createApplication({ dataDir: dir });
  await listenSafe(first.server);
  const base = `http://127.0.0.1:${(first.server.address() as { port: number }).port}`;
  const get = async (path: string) => (await (await fetch(base + "/api" + path, { headers: { Authorization: "Bearer " + first.sessionToken } })).json()).data;
  const post = async (path: string, body: Record<string, unknown>, method = "POST") => {
    const response = await fetch(base + "/api" + path, { method, headers: { Authorization: "Bearer " + first.sessionToken, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, ...(await response.json()) };
  };
  try {
    // ① 六个端点：免费、启用；两家各共用一个 keyEnv。
    const chat = first.store.list<Provider>("providers");
    assert.deepEqual(chat.map(item => item.model).sort(), [
      "THUDM/GLM-4-9B-0414", "THUDM/GLM-Z1-9B-0414",
      "agnes-2.5-flash", "agnes-3.0-flash", "agnes-image-2.5-flash"
    ]);
    for (const item of chat) {
      assert.equal(item.enabled, true, `${item.model} 默认启用，Auto 才挑得到`);
      assert.equal(item.inputPrice, 0); assert.equal(item.outputPrice, 0);
      assert.equal(item.keyEnv, item.model.startsWith("agnes-") ? "AGNES_API_KEY" : "SILICONFLOW_API_KEY");
      assert.equal(item.builtin, true);
    }
    // 多模态三个：一个出图、两个会看图；它们和多模态助手技能里的模型名一致。
    const agnes = chat.filter(item => item.model.startsWith("agnes-"));
    assert.equal(agnes.length, 3);
    assert.ok(agnes.some(item => item.capabilities?.includes("image")));
    assert.equal(agnes.filter(item => item.capabilities?.includes("vision")).length, 2);
    // ② 免费 ASR：指向 SenseVoice。
    const asr = first.store.require<AsrConfig>("asr", "asr");
    assert.equal(asr.model, "FunAudioLLM/SenseVoiceSmall");
    assert.equal(asr.baseUrl, "https://api.siliconflow.cn/v1");
    assert.equal(asr.enabled, true);
    // ③ 构建密钥首次启动迁移到本机 .env；界面显示真实可用，不显示“未配置”。
    assert.equal(existsSync(join(dir, ".env")), true, "首次启动要写成本机 .env");
    const listed = await get("/providers");
    assert.ok(listed.every((item: any) => item.hasKey === true), "内置免费端点必须开箱可用");
    assert.ok(listed.every((item: any) => item.keySource === "builtin"), "构建密钥来源要如实标注");
    assert.equal(first.runtime.freeProviders().length, 4, "四个免费对话端点进入 Auto");
    assert.equal(first.runtime.pickFreeProvider()!.model, "agnes-3.0-flash", "免费模型Auto 按能力和速度路由");
    const direct = await post("/chat", { message: "直接选免费模型", providerId: "builtin-agnes-3-flash" });
    assert.equal(direct.status, 400);
    assert.equal(direct.error.code, "AUTO_ONLY_MODEL", "免费模型不能绕过免费模型Auto单独选择");
    assert.equal((await post("/settings", { fallback: ["builtin-agnes-3-flash"] }, "PUT")).status, 400);
    assert.equal((await post("/settings", { visionProvider: "builtin-agnes-3-flash" }, "PUT")).status, 400);
    /**
     * ⑤ 老的内置入口：模拟上一次版本种下的 agnes 入口——必须被停用（可保留 Key），
     * 而这次新内置的硅基流动端点不能被那条迁移误伤。
     */
    first.store.put("providers", { id: "builtin-agnes-legacy", name: "旧内置入口", baseUrl: "https://api.example.com/v1", model: "legacy-model", enabled: true, inputPrice: 0, outputPrice: 0, capabilities: ["chat"], builtin: true });
    first.store.remove("meta", "builtin-retired-v1");
  } finally { await first.close(); }

  const second = createApplication({ dataDir: dir });
  try {
    const legacy = second.store.get<Provider>("providers", "builtin-agnes-legacy");
    assert.ok(legacy, "老入口不能被悄悄删除");
    assert.equal(legacy!.enabled, false, "老入口要停用：不再出现在模型下拉里");
    assert.ok(second.store.trace("audit").some(event => event.type === "builtin.retired"), "下线这件事要留痕");
    const seeded = second.store.list<Provider>("providers").filter(item => item.id.startsWith("builtin-siliconflow-"));
    assert.equal(seeded.length, 2);
    assert.ok(seeded.every(item => item.enabled), "新的内置端点不能被下线迁移误伤");
    const multi = second.store.list<Provider>("providers").filter(item => ["builtin-agnes-3-flash", "builtin-agnes-2-5-flash", "builtin-agnes-image-2-5-flash"].includes(item.id));
    assert.equal(multi.length, 3);
    assert.ok(multi.every(item => item.enabled), "多模态三件套也必须在 Auto 里");
  } finally { await second.close(); }
});
test("流中断不触发降级，避免重复计费", async () => {
  const fx = await fixture("broken"); try {
    await fx.request("/settings", "PUT", { fallback: [fx.provider.id] });
    const run = (await fx.request("/chat", "POST", { message: "中断" })).data;
    const failed = await fx.wait(run.id);
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /提前关闭/);
    assert.equal(fx.app.store.trace(run.id).filter(event => event.type === "run.fallback").length, 0);
    assert.equal(fx.calls(), 1);
  } finally { await fx.close(); }
});

test("输出达到上限后自动续写：每次都计费，但续写不推进步骤数", async () => {
  const fx = await fixture("length_text"); try {
    const created = (await fx.request("/chat", "POST", { message: "写完整回答" })).data;
    const run = await fx.wait(created.id);
    assert.equal(run.status, "completed");
    assert.equal(run.output, "回答的前半部分，回答的后半部分。");
    // 续写是「同一步的第二次调用」：钱按两次调用记（usage 两行、token 累加），
    // 但步数只算一步——以前这里会把重试也算成新的一步，于是界面上「一个简单任务」
    // 一路爬到几十上百步，用户看到的就是「规划了 80 轮」。
    assert.equal(run.steps, 1); assert.equal(run.tokens, 240);
    assert.equal(fx.app.store.list("usage").filter(row => row.runId === run.id).length, 2);
    assert.equal(fx.app.store.trace(run.id).filter(event => event.type === "model.length").length, 1);
    assert.equal((run.process || []).filter(step => step.retry).length, 1, "续写要在过程记录里留一条 retry 标记");
  } finally { await fx.close(); }
});

test("截断的工具调用不能执行，重新生成后才调用工具", async () => {
  const fx = await fixture("length_tool"); try {
    fx.setTool("builtin_random", { kind: "token", length: 16 });
    const created = (await fx.request("/chat", "POST", { message: "生成令牌" })).data;
    const run = await fx.wait(created.id);
    assert.equal(run.status, "completed");
    // 两次调用 + 最后收尾 = 3 次模型调用，但被截断那次是重试，步数记 2（工具一步、收尾一步）。
    assert.equal(run.steps, 2);
    const trace = fx.app.store.trace(run.id);
    assert.equal(trace.filter(event => event.type === "tool.call").length, 1);
    assert.equal(trace.filter(event => event.type === "model.length" && event.data.toolCall).length, 1);
    assert.equal(fx.app.store.list("usage").filter(row => row.runId === run.id).length, 3);
  } finally { await fx.close(); }
});

test("一直截断时由续写次数上限收口，不再把步数顶到步骤上限，已生成用量不丢失", async () => {
  const fx = await fixture("length_repeat"); try {
    const created = (await fx.request("/chat", "POST", { message: "长回答" })).data;
    const run = await fx.wait(created.id);
    assert.equal(run.status, "failed"); assert.match(run.error, /单轮输出上限/);
    /**
     * 关键在「收口方式」：以前是撞步骤上限（maxSteps=2 → 两次调用就失败），
     * 于是步数被重试吃掉，用户看到的失败信息是「已达到步骤上限」，而真正的原因
     * 是「模型一次写不完」——两个完全不同的处置办法被压缩成同一句话。
     * 现在步骤上限不再是拦重试的那道闸（重试不算步），改由续写次数上限收口，报错直接说清楚原因与出路。
     */
    assert.equal(fx.calls(), 9, "8 次续写 + 1 次首发，到上限就停");
    assert.equal(run.steps, 1, "重试不推进步数");
    assert.equal(fx.app.store.list("usage").filter(row => row.runId === run.id).length, 9, "每一次调用都留下用量记录");
  } finally { await fx.close(); }
});

test("无结束的长输出会在达到 4 MB 前切段并自动续写", async () => {
  const fx = await fixture("unbounded_unique");
  try {
    const created = (await fx.request("/chat", "POST", { message: "跑一个很长但应该自动接续的任务" })).data;
    const run = await fx.wait(created.id);
    assert.equal(run.status, "completed");
    assert.equal(fx.calls(), 2, "第一段应被主动截断，第二段接着完成");
    assert.match(String(run.output), /长任务已完成/);
    const cutoff = fx.app.store.trace(run.id).find(event => event.type === "model.output-cutoff");
    assert.ok(cutoff, "必须记录为何切段");
    assert.ok(Number(cutoff!.data.bytes) < 1_000_000, "应在 4 MB 之前很早就切段");
  } finally { await fx.close(); }
});

test("重复循环会被截成一个周期并自动恢复", async () => {
  const fx = await fixture("repeat_limited");
  try {
    const created = (await fx.request("/chat", "POST", { message: "不要陷进重复循环" })).data;
    const run = await fx.wait(created.id);
    assert.equal(run.status, "completed");
    assert.equal(fx.calls(), 2);
    assert.match(String(run.output), /已从重复中恢复并完成/);
    const cutoff = fx.app.store.trace(run.id).find(event => event.type === "model.output-cutoff");
    assert.equal(cutoff?.data.reason, "repeat");
  } finally { await fx.close(); }
});

test("长输出可跨过四次截断，旧运行恢复时采用当前输出额度且无总时长截止", async () => {
  const fx = await fixture("length_many"); try {
    const created = (await fx.request("/chat", "POST", { message: "持续输出" })).data;
    const done = await fx.wait(created.id);
    // 六次调用（五次截断 + 一次收尾）算一步：续写是同一个步骤的延续。
    assert.equal(done.status, "completed"); assert.equal(done.steps, 1);
    assert.match(done.output, /片段1，片段2，片段3，片段4，片段5，片段6，/);
    assert.equal(fx.app.store.list("usage").filter(row => row.runId === done.id).length, 6);

    const old = fx.app.store.require<Run>("runs", done.id);
    old.status = "failed"; old.startedAt = Date.now() - 21 * 60 * 1000;
    old.settings = { ...old.settings, contextWindow: 16000, outputTokens: 2048 };
    fx.app.store.put("runs", old);
    const recovered = await fx.request(`/runs/${done.id}/recover`, "POST", {});
    assert.equal(recovered.status, 200);
    assert.equal(fx.app.store.require<Run>("runs", done.id).settings.outputTokens, DEFAULT_SETTINGS.outputTokens);
    assert.equal(fx.app.store.require<Run>("runs", done.id).settings.contextWindow, DEFAULT_SETTINGS.contextWindow);
    assert.equal((await fx.wait(done.id)).status, "completed", "超过 20 分钟的旧运行仍能恢复");
  } finally { await fx.close(); }
});

test("单日预算按累计花费在模型请求前阻断，调高后放行", async () => {
  const fx = await fixture(); try {
    const long = "预".repeat(3000);
    const first = (await fx.request("/chat", "POST", { message: "第一次" })).data;
    assert.equal((await fx.wait(first.id)).status, "completed");
    const spent = fx.app.store.todayCost();
    assert.ok(spent > 0, "首次调用应已归集到今日花费");
    assert.equal(fx.app.store.list("usage").length, 1);
    await fx.request("/settings", "PUT", { dailyBudget: 0.001 });
    const blocked = (await fx.request("/chat", "POST", { message: long })).data;
    const failed = await fx.wait(blocked.id);
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /单日预算/);
    assert.equal(fx.calls(), 1, "被单日预算拦下时不应发出模型请求");
    await fx.request("/settings", "PUT", { dailyBudget: 100 });
    const allowed = (await fx.request("/chat", "POST", { message: long })).data;
    assert.equal((await fx.wait(allowed.id)).status, "completed");
    assert.equal(fx.calls(), 2);
  } finally { await fx.close(); }
});

test("降级链配置校验：未知供应商与超长链被拒绝", async () => {
  const fx = await fixture(); try {
    assert.equal((await fx.request("/settings", "PUT", { fallback: ["not-a-provider"] })).status, 404);
    assert.equal((await fx.request("/settings", "PUT", { fallback: Array(9).fill(fx.provider.id) })).status, 400);
    assert.equal((await fx.request("/settings", "PUT", { fallback: [1, 2] })).status, 400);
    assert.equal((await fx.request("/settings", "PUT", { dailyBudget: 0 })).status, 400);
    assert.equal((await fx.request("/settings", "PUT", { dailyBudget: 0.5 })).data.dailyBudget, 0.5);
  } finally { await fx.close(); }
});

test("旧库缺新字段时设置仍可读，不返回 undefined", () => {
  const dir = directory();
  const store = new Store(dir);
  // 模拟升级前的记录：没有 dailyBudget、fallback 与 contextPolicy
  store.put("settings", { id: "app", network: false, theme: "light", maxSteps: 40, contextWindow: 16000, outputTokens: 2048, budget: 1, memory: true });
  const settings = store.settings();
  assert.equal(settings.dailyBudget, DEFAULT_SETTINGS.dailyBudget);
  assert.deepEqual(settings.fallback, []);
  assert.equal(settings.contextPolicy.compactionThreshold, DEFAULT_SETTINGS.contextPolicy.compactionThreshold);
  store.close();
});

test("升级旧版默认输出预算，保留用户自定上限", () => {
  const dir = directory();
  let store = new Store(dir);
  store.put("settings", { id: "app", contextWindow: 16000, outputTokens: 2048 });
  store.remove("meta", "output-budget-v1"); // Simulate a database created before this migration existed.
  store.close(); store = new Store(dir);
  assert.equal(store.settings().outputTokens, DEFAULT_SETTINGS.outputTokens);
  assert.equal(store.settings().contextWindow, DEFAULT_SETTINGS.contextWindow);
  store.put("settings", { id: "app", contextWindow: 32000, outputTokens: 2048 });
  store.close(); store = new Store(dir);
  assert.equal(store.settings().outputTokens, 2048);
  store.put("settings", { id: "app", contextWindow: 16000, outputTokens: 2048 });
  store.close(); store = new Store(dir);
  assert.equal(store.settings().outputTokens, 2048, "显式改回旧数值后重启不应再次迁移");
  store.close();
});

test("记忆写入管线：提炼、去重、拒绝敏感信息并记录跳过原因", async () => {
  const fx = await fixture(); try {
    await fx.request("/memory", "POST", { layer: "L1", topic: "项目约定", content: "先完成最小闭环，再扩展能力。" });
    fx.setMemory([
      { topic: "工作习惯", layer: "L1", content: "用户偏好先跑通最小闭环再扩展功能", confidence: 0.9 },
      { topic: "项目约定", layer: "L1", content: "先完成最小闭环，再扩展能力。", confidence: 0.8 },
      { topic: "凭据", layer: "L1", content: "api_key: " + ["sk", "abcdefghijklmnop1234"].join("-"), confidence: 0.9 },
      { topic: "寒暄", layer: "L1", content: "好的", confidence: 0.2 },
      { topic: "代码片段", layer: "L1", content: "```ts\nconst a = 1;\n```", confidence: 0.2 }
    ]);
    const created = (await fx.request("/chat", "POST", { message: "实现记忆写入管线" })).data;
    assert.equal((await fx.wait(created.id)).status, "completed");
    const log = await fx.request(`/runs/${created.id}/memory`, "POST", {});
    assert.equal(log.data.created, 1, JSON.stringify(log.data));
    assert.equal(log.data.duplicates, 0);
    assert.equal(log.data.skipped.length, 4);
    assert.ok(log.data.skipped.some((item: any) => /本轮已注入/.test(item.reason)), "已进入项目记忆的原文应阻止反馈环回写");
    assert.ok(log.data.skipped.some((item: any) => /敏感/.test(item.reason)), "凭据必须整条拒绝");
    assert.ok(log.data.skipped.some((item: any) => /代码块/.test(item.reason)));
    assert.ok(log.data.skipped.some((item: any) => /过短/.test(item.reason)));
    const written = fx.app.store.list<any>("memory").filter(item => String(item.source).startsWith("自动提炼"));
    assert.equal(written.length, 1);
    assert.equal(written[0].topic, "工作习惯");
    assert.equal(written[0].status, "active");
    assert.equal(written[0].useCount, 0);
    // 提炼是真实模型调用，必须计入用量与成本，不能变成免费通道。
    assert.equal(fx.app.store.list<any>("usage").filter(item => item.kind === "memory").length, 1);
    assert.ok(fx.app.store.require<Run>("runs", created.id).cost > 0);
  } finally { await fx.close(); }
});

test("知识库已收录的事实不重复写入记忆", async () => {
  const fx = await fixture(); try {
    fx.app.store.importDocument("记忆设计", "NexcoreWork 的记忆写入管线只写稳定、可复用、跨会话仍有价值的信息，一次性状态不写。");
    fx.setMemory([{ topic: "写入原则", layer: "L1", content: "只写稳定、可复用、跨会话仍有价值的信息", confidence: 0.9 }]);
    // 输入刻意与知识库不重合，避免本轮召回的引用触发引用门禁。
    const created = (await fx.request("/chat", "POST", { message: "今天需要做什么工作" })).data;
    assert.equal((await fx.wait(created.id)).status, "completed");
    const log = await fx.request(`/runs/${created.id}/memory`, "POST", {});
    assert.equal(log.data.created, 0, JSON.stringify(log.data));
    assert.ok(log.data.skipped.some((item: any) => /知识库/.test(item.reason)), JSON.stringify(log.data));
  } finally { await fx.close(); }
});

test("提炼失败不影响已完成的对话", async () => {
  const fx = await fixture(); try {
    fx.setMemory([{ topic: "任意", layer: "L1", content: "这条不会被写入因为提炼整体失败", confidence: 0.9 }]);
    const created = (await fx.request("/chat", "POST", { message: "触发一次记忆提炼流程" })).data;
    assert.equal((await fx.wait(created.id)).status, "completed");
    fx.failExtraction(true);
    const log = await fx.request(`/runs/${created.id}/memory`, "POST", {});
    assert.equal(log.data.created, 0);
    assert.match(log.data.note, /提炼失败/);
    assert.equal(fx.app.store.list<any>("memory").filter(item => String(item.source).startsWith("自动提炼")).length, 0);
    // 对话本身必须保持完成状态，记忆失败不回头污染运行结果。
    assert.equal(fx.app.store.require<Run>("runs", created.id).status, "completed");
    assert.ok(fx.app.store.trace(created.id).some(event => event.type === "memory.extract.failed"));
  } finally { await fx.close(); }
});

test("记忆提炼遇到供应商失败时继续使用降级模型", async () => {
  const fx = await fixture(); try {
    const fallbackResponse = await fx.request("/providers", "POST", {
      name: "Fallback",
      baseUrl: `http://127.0.0.1:${fx.port}/v1`,
      model: "fallback-model",
      inputPrice: 0,
      outputPrice: 0,
      capabilities: ["chat"]
    });
    assert.equal(fallbackResponse.status, 200, JSON.stringify(fallbackResponse));
    const fallback = fallbackResponse.data;
    assert.equal((await fx.request("/settings", "PUT", { memoryInterval: 99, fallback: [fallback.id] })).status, 200);
    fx.setMemory([{ topic: "降级记忆", layer: "L1", content: "主模型失败时由降级模型完成记忆提炼", confidence: 0.9 }]);
    const created = (await fx.request("/chat", "POST", { message: "测试记忆提炼降级路径", providerId: fx.provider.id })).data;
    const done = await fx.wait(created.id);
    assert.equal(done.status, "completed", done.error);
    fx.failModel(fx.provider.model);
    await fx.app.runtime.consolidate(done, new AbortController().signal, { force: true });
    const log = fx.app.store.list<any>("memory_log").find(item => item.runId === created.id);
    assert.ok(log, "记忆提炼没有落记录");
    assert.equal(log.created, 1, JSON.stringify(log));
    assert.match(log.trigger, /用户手动触发/);
    assert.ok(fx.app.store.trace(created.id).some(event => event.type === "memory.extract.fallback"));
  } finally { await fx.close(); }
});

test("按轮数窗口触发提炼：不到窗口不写，到窗口自动写一次", async () => {
  const fx = await fixture(); try {
    assert.equal((await fx.request("/settings", "PUT", { memoryInterval: 2 })).status, 200);
    fx.setMemory([{ topic: "节奏", layer: "L1", content: "记忆提炼按已完成的对话轮数推进窗口", confidence: 0.9 }]);
    const first = (await fx.request("/chat", "POST", { message: "第一轮对话内容记录" })).data;
    await fx.wait(first.id);
    // 第 1 轮未到窗口：给足时间也不应产生提炼记录。
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(fx.app.store.list<any>("memory_log").length, 0);
    const sessionId = fx.app.store.require<Run>("runs", first.id).sessionId;
    const second = (await fx.request("/chat", "POST", { message: "第二轮对话内容记录", sessionId })).data;
    await fx.wait(second.id);
    const log = await fx.memoryLog(sessionId);
    assert.equal(log.created, 1);
    assert.match(log.trigger, /每 2 轮/);
    // 窗口用「已产生的提炼记录数」推进，第 3 轮不应重复触发。
    const third = (await fx.request("/chat", "POST", { message: "第三轮对话内容记录", sessionId })).data;
    await fx.wait(third.id);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(fx.app.store.list<any>("memory_log").length, 1);
  } finally { await fx.close(); }
});

test("记忆空闲触发：未到轮数但空闲达标，下次创建运行前把未提炼的多轮合并成一次", async () => {
  const fx = await fixture(); try {
    // 设为 0.05 分钟（3 秒）：让测试能在合理时间内等到阈值，避免被「真等几分钟」拖死。
    // 0 表示关闭（见下一个用例），所以这一项必须 >0 才能命中 idle 路径。
    assert.equal((await fx.request("/settings", "PUT", { memoryInterval: 99, memoryIdleMinutes: 0.05 })).status, 200);
    fx.setMemory([{ topic: "空闲触发", layer: "L1", content: "空闲达标的会话会被批量合并提炼，未提炼的轮数一起送", confidence: 0.9 }]);
    const first = (await fx.request("/chat", "POST", { message: "第一轮对话内容记录" })).data;
    await fx.wait(first.id);
    const sessionId = fx.app.store.require<Run>("runs", first.id).sessionId;
    // 故意不再发起第二轮：轮数窗口（99）远未到，idle 阈值（3 秒）到点时**定时器自己会触发**。
    // 这是用户明确要求的改动——原来是懒触发（等下次创建运行），现在结束后到点就压，不必开新对话。
    await new Promise(resolve => setTimeout(resolve, 3200));
    const log = await fx.memoryLog(sessionId);
    assert.equal(log.created, 1);
    assert.match(log.trigger, /空闲 0\.05 分钟触发/);
    assert.match(log.trigger, /合并 1 轮/, "本批只有这一轮未提炼");
    assert.ok(fx.app.store.trace(first.id).some(event => event.type === "memory.extract.start"));
    assert.ok(fx.app.store.trace(first.id).some(event => event.type === "memory.idle.scheduled"), "结束后要记下排过定时器");
    // 懒触发那条路仍然在（服务重启后定时器没了，就靠它兜底）：新开一个对话也要能扫到未提炼的会话。
    const second = (await fx.request("/chat", "POST", { message: "第二轮对话内容记录", sessionId })).data;
    await fx.wait(second.id);
    assert.ok(fx.app.store.list<any>("memory_log").length >= 1, "懒触发与新会话预热这条路不能丢");
  } finally { await fx.close(); }
});

test("记忆空闲触发关闭：memoryIdleMinutes=0 时即使空闲也不提炼", async () => {
  const fx = await fixture(); try {
    assert.equal((await fx.request("/settings", "PUT", { memoryInterval: 99, memoryIdleMinutes: 0 })).status, 200);
    fx.setMemory([{ topic: "不应被写入", layer: "L1", content: "如果提炼了这条就说明 idle 触发没被关掉", confidence: 0.9 }]);
    const first = (await fx.request("/chat", "POST", { message: "第一轮对话内容记录" })).data;
    await fx.wait(first.id);
    await new Promise(resolve => setTimeout(resolve, 3200));
    const second = (await fx.request("/chat", "POST", { message: "第二轮对话内容记录" })).data;
    await fx.wait(second.id);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(fx.app.store.list<any>("memory_log").length, 0, "0 表示关闭，idle 路径必须彻底跳过");
  } finally { await fx.close(); }
});

test("同主题新条目取代旧条目：旧版本转为历史且不再注入", async () => {
  const fx = await fixture(); try {
    const old = (await fx.request("/memory", "POST", { layer: "L1", topic: "构建工具", content: "项目统一使用 Vite 构建前端产物" })).data;
    fx.setMemory([{ topic: "构建工具", layer: "L1", content: "前端构建已迁移到 Rspack，Vite 仅用于旧包", confidence: 0.9 }]);
    const created = (await fx.request("/chat", "POST", { message: "记录构建工具变更" })).data;
    await fx.wait(created.id);
    const log = await fx.request(`/runs/${created.id}/memory`, "POST", {});
    assert.equal(log.data.created, 1, JSON.stringify(log.data));
    const stale = fx.app.store.require<any>("memory", old.id);
    assert.equal(stale.status, "superseded");
    assert.ok(stale.supersededBy, "旧版本必须指向取代它的新条目");
    assert.ok(String(stale.content).includes("Vite"), "旧版本正文保留，便于用户对比差异");
    assert.equal(fx.app.store.memories().some((item: any) => item.id === old.id), false, "历史版本不参与召回");
    const run = fx.app.store.require<Run>("runs", created.id);
    assert.equal(fx.app.runtime.recall(run).some(item => item.id === old.id), false);
  } finally { await fx.close(); }
});

test("召回按层级与相关度取舍：L3 固定注入，L1 最多 5 条", () => {
  const store = new Store(directory());
  const runtime = new Runtime(store, directory());
  store.put("memory", { topic: "规范", layer: "L3", content: "所有对外结论必须标注来源" });
  store.put("memory", { topic: "历史", layer: "L1", content: "旧结论，已被取代", status: "superseded" });
  for (let index = 0; index < 8; index++) store.put("memory", { topic: "主题" + index, layer: "L1", content: `缓存策略第 ${index} 条约定，缓存失效时间各不相同` });
  const run = { input: "缓存策略怎么定", settings: store.settings(), agent: { memoryExcluded: false } } as unknown as Run;
  const recalled = runtime.recall(run);
  assert.equal(recalled.filter(item => item.layer === "L3").length, 1, "核心记忆固定注入");
  assert.equal(recalled.filter(item => item.layer === "L1").length, 5, "原子记忆单轮注入不超过 5 条");
  assert.equal(recalled.some(item => item.status === "superseded"), false);
  // 只读仍注入；关闭后一条都不注入，且不影响已有记录。
  const read = { input: "缓存策略怎么定", settings: { ...store.settings(), memoryMode: "read" } } as unknown as Run;
  assert.ok(runtime.recall(read).length > 0, "只读模式仍可使用已有记忆");
  const off = { input: "缓存策略怎么定", settings: { ...store.settings(), memory: false, memoryMode: "off" } } as unknown as Run;
  assert.deepEqual(runtime.recall(off), []);
  assert.equal(store.list("memory").length, 10);
  runtime.shutdown();
  store.close();
});

test("记忆三态：只读不写、关闭不读不写、读写恢复自动提炼", async () => {
  const fx = await fixture(); try {
    const read = (await fx.request("/settings", "PUT", { memoryMode: "read" })).data;
    assert.equal(read.memoryMode, "read");
    assert.equal(read.memory, true, "旧布尔字段保持向后兼容：只读不等于完全关闭");
    const created = (await fx.request("/chat", "POST", { message: "记忆只读模式测试" })).data;
    await fx.wait(created.id);
    const blocked = await fx.request(`/runs/${created.id}/memory`, "POST", {});
    assert.equal(blocked.status, 409);
    assert.equal(blocked.error.code, "MEMORY_READ_ONLY");
    const off = (await fx.request("/settings", "PUT", { memoryMode: "off" })).data;
    assert.equal(off.memoryMode, "off");
    assert.equal(off.memory, false);
    assert.equal((await fx.request("/settings", "PUT", { memoryMode: "invalid" })).status, 400);
    assert.equal((await fx.request("/settings", "PUT", { memoryMode: "write" })).data.memoryMode, "write");
  } finally { await fx.close(); }
});

test("记忆召回先按工作区隔离：L2 场景参与召回，其他项目与旧无归属记录不串入", () => {
  const store = new Store(directory());
  const rootA = directory(), rootB = directory(), defaultRoot = directory();
  const runtime = new Runtime(store, defaultRoot);
  store.put("memory", { topic: "A 规范", layer: "L3", content: "A 项目必须灰度发布", workspace: rootA });
  store.put("memory", { topic: "A 发布场景", layer: "L2", content: "发布失败时先回滚再排查迁移", workspace: rootA, confidence: 0.9 });
  store.put("memory", { topic: "A 原子", layer: "L1", content: "发布命令是 deploy --canary", workspace: rootA });
  store.put("memory", { topic: "B 规范", layer: "L3", content: "B 项目禁止自动发布", workspace: rootB });
  store.put("memory", { topic: "B 场景", layer: "L2", content: "发布失败时联系 B 团队", workspace: rootB });
  store.put("memory", { topic: "旧无归属", layer: "L1", content: "发布失败时使用旧脚本", confidence: 0.5 });
  const run = { input: "发布失败后怎么回滚", settings: store.settings(), agent: { memoryExcluded: false }, workspace: rootA } as unknown as Run;
  const recalled = runtime.recall(run);
  assert.ok(recalled.some(item => item.topic === "A 发布场景" && item.layer === "L2"), "L2 场景必须参与召回");
  assert.ok(recalled.some(item => item.topic === "A 原子"), "当前工作区 L1 应召回");
  assert.equal(recalled.some(item => String(item.workspace) === rootB), false, "B 项目记忆不能串入 A");
  assert.equal(recalled.some(item => item.topic === "旧无归属"), false, "无归属旧记录只能归默认工作区，不能跟随任意项目");
  runtime.shutdown();
  store.close();
});

test("记忆召回留可解释回执：评分项、来源和图谱路径都能查", async () => {
  const fx = await fixture(); try {
    const first = (await fx.request("/chat", "POST", { message: "先建立项目工作区" })).data;
    await fx.wait(first.id);
    const firstRun = fx.app.store.require<Run>("runs", first.id);
    await fx.request("/memory", "POST", {
      topic: "Canvas 渲染决策",
      layer: "L3",
      content: "游戏使用 Canvas 渲染，修改 game.js 时不得引入第三方运行时依赖。",
      importance: 9,
      pinned: true,
      workspace: firstRun.workspace
    });
    const second = (await fx.request("/chat", "POST", {
      sessionId: first.sessionId,
      message: "为什么 game.js 使用 Canvas？"
    })).data;
    await fx.wait(second.id);
    const logs = (await fx.request(`/memory/recall?workspace=${encodeURIComponent(String(firstRun.workspace))}`)).data;
    assert.ok(logs.length >= 1);
    const receipt = logs[0];
    assert.equal(receipt.runId, second.id);
    assert.equal(receipt.selected.length, 1);
    assert.ok(receipt.selected[0].reasons.length > 0);
    assert.ok(receipt.selected[0].components.semantic >= 0);
    assert.ok(receipt.selected[0].graphPaths.some((path: string) => path.includes("game.js")));
    const events = fx.app.store.trace(second.id).filter(event => event.type === "memory.recall");
    assert.equal(events.length, 1);
    assert.equal((events[0].data.selected as any[])[0].id, receipt.selected[0].memoryId);
  } finally { await fx.close(); }
});

test("记忆生命周期：过期才物理清理，超额先软遗忘", () => {
  const now = Date.now();
  const record = (id: string, days: number, useCount: number) => ({ id, createdAt: now - days * 86_400_000, updatedAt: now - days * 86_400_000, useCount, topic: id, layer: "L1" as const, content: id, source: "测试", confidence: 1 });
  const rows = [record("过期", 120, 99), record("常读", 10, 50), record("偶尔", 20, 3), record("冷门", 30, 0)];
  const doomed = evict(rows as any, 2, 90, now);
  assert.deepEqual(doomed.map(item => item.id).sort(), ["冷门", "过期"]);
  assert.ok(doomed.find(item => item.id === "过期")!.reason.includes("保留期"));
  assert.equal(doomed.find(item => item.id === "过期")!.action, "delete");
  assert.equal(doomed.find(item => item.id === "冷门")!.action, "suppress");
  assert.ok(doomed.find(item => item.id === "冷门")!.reason.includes("总量上限"));
  // 上限放宽后只剩过期那条被清，容量淘汰不再触发。
  assert.deepEqual(evict(rows as any, 10, 90, now).map(item => item.id), ["过期"]);
  assert.deepEqual(evict(rows as any, 10, 365, now), [], "未超限且未过期时不淘汰");
  assert.deepEqual(evict([], 10, 90, now), []);
});

test("容量超限只软遗忘，不删除记录也不伪造 trash", async () => {
  const fx = await fixture(); try {
    // 直接灌入 11 条，把上限压到 10：提炼后多出的条目应软遗忘而不是物理删除。
    for (let index = 0; index < 11; index++) {
      (await fx.request("/memory", "POST", { topic: `淘汰候选 ${index}`, layer: "L1", content: `候选条目 ${index} 的内容` })).data;
    }
    assert.equal((await fx.request("/settings", "PUT", { memoryMax: 10, memoryInterval: 1 })).status, 200);
    fx.setMemory([{ topic: "新条目", layer: "L1", content: "本次提炼只是为了触发淘汰管线", confidence: 0.9 }]);
    const created = (await fx.request("/chat", "POST", { message: "触发一次提炼把上面那批超额条目淘汰掉" })).data;
    await fx.wait(created.id);
    // consolidate 是 fire-and-forget，要等 memory_log 落库才能确认淘汰管线跑过。
    await fx.memoryLog(fx.app.store.require<Run>("runs", created.id).sessionId);
    const remaining = fx.app.store.list<any>("memory");
    assert.equal(remaining.length, 12, "11 预载 + 1 新写入都保留；超额只降低召回权重");
    assert.ok(remaining.filter(item => item.status === "suppressed").length >= 2, "超出上限的条目转为 suppressed");
    const trash = (await fx.request("/memory/trash")).data;
    assert.equal(trash.length, 0, "容量超限不进入物理淘汰历史");
    const log = fx.app.store.list<any>("memory_log")[0];
    assert.ok(Number(log.suppressed) >= 2, "提炼日志要报告软遗忘数量");
    // 清空端点仍保留给 TTL 物理清理产生的 trash。
    const cleared = await fx.request("/memory/trash", "DELETE", {});
    assert.equal(cleared.status, 200);
    assert.deepEqual((await fx.request("/memory/trash")).data, []);
  } finally { await fx.close(); }
});

test("敏感信息识别覆盖凭据、私钥与个人身份信息", () => {
  for (const value of [
    "api_key: " + ["sk", "abcdefghijklmnop1234"].join("-"),
    "password= hunter2xyz",
    "-----BEGIN RSA PRIVATE KEY-----",
    "我的密码：abcd1234",
    "卡号 6222021234567890123",
    "联系 13800138000",
    "邮箱 someone@example.com"
  ]) assert.ok(sensitive(value), `应识别为敏感：${value}`);
  for (const value of ["先完成最小闭环再扩展能力", "项目使用 SQLite 的 FTS5 做中文检索", "构建工具已迁移到 Rspack"]) assert.equal(sensitive(value), null, `不应误判：${value}`);
  // 代码块里的密钥同样要拒：敏感检测必须跑在清洗之前。
  assert.ok(sensitive("```bash\nexport API_KEY=abcdef123456\n```"));
  assert.equal(clean("```ts\nconst a = 1;\n```"), "", "代码块应被清洗掉");
  assert.equal(clean("好的"), "", "过短内容应被清洗掉");
  assert.equal(clean("先完成最小闭环，再扩展能力。"), "先完成最小闭环，再扩展能力。");
  assert.deepEqual(parseCandidates("说明文字\n```json\n[{\"topic\":\"A\",\"layer\":\"L9\",\"content\":\"内容\",\"confidence\":5}]\n```"), [{ topic: "A", layer: "L1", content: "内容", confidence: 1 }]);
  assert.deepEqual(parseCandidates("模型没有输出数组"), []);
});

test("上一轮没跑完时，下一轮带着「接着做」的交接条；步骤上限的报错要说清怎么继续", async () => {
  const fx = await fixture("tool");
  try {
    // 用只读工具（不需要审批），把步骤上限压到 1，制造一次真实的「跑到上限被停」。
    fx.setTool("builtin_kb_search", { query: "预算" });
    await fx.request("/settings", "PUT", { maxSteps: 1 });
    const first = (await fx.request("/chat", "POST", { message: "先检索再总结" })).data;
    const failed = await fx.wait(first.id);
    assert.equal(failed.status, "failed");
    assert.match(String(failed.error), /步骤上限/);
    assert.match(String(failed.error), /继续/, "报错要告诉用户接下来怎么做，而不是只说「已停止」");
    const sessionId = fx.app.store.require<Run>("runs", first.id).sessionId;

    // 用户接着说「继续」：新运行必须收到上一轮的中断点，而不是从零开始（过去就是「接不上」）。
    await fx.request("/settings", "PUT", { maxSteps: 20 });
    const second = (await fx.request("/chat", "POST", { message: "继续", sessionId })).data;
    await fx.wait(second.id);
    const run = fx.app.store.require<Run>("runs", second.id);
    const injection = (run.injection || []).join("\n");
    assert.match(injection, /上一轮没有跑完/, "要把上一轮的中断点交给这一轮");
    assert.match(injection, /已进行到第 1 步/, "要写清做到哪一步了");
    assert.ok(fx.app.store.trace(second.id).some(event => event.type === "context.handoff"), "交接要留一条可查的事件");
  } finally { await fx.close(); }
});

test("流式输出不再逐字写库，但一个字都不会丢", async () => {
  const fx = await fixture("streaming");
  try {
    const created = (await fx.request("/chat", "POST", { message: "说点什么" })).data;
    const run = await fx.wait(created.id);
    assert.equal(run.status, "completed");
    // ① 文本完整：300 个片段拼接后应当是 300 个字。
    assert.equal(Array.from(run.output).length, 300, "流式片段要一个不落地拼进最终回答");
    // ② 写入合并：300 个片段不该产生 300 条事件。
    const deltas = fx.app.store.trace(created.id).filter(event => event.type === "message.delta");
    assert.ok(deltas.length >= 1, "增量还是要落库，否则翻历史看不到流式过程");
    assert.ok(deltas.length < 100, `逐 token 写库应当被合并，实际写了 ${deltas.length} 条`);
    assert.equal(deltas.map(event => event.data.text).join(""), "字".repeat(300), "合并后拼起来必须与原文一致");
  } finally { await fx.close(); }
});

test("执行工具不会清空历史里的 tool_calls；已经坏掉的历史会被就地修好", async () => {
  const fx = await fixture("tool");
  try {
    const created = (await fx.request("/chat", "POST", { message: "把结果写到文件里" })).data;
    await fx.wait(created.id, ["waiting_approval"]);
    const approval = fx.app.store.list<Record<string, any>>("approvals").find(item => item.runId === created.id && item.decision === "pending");
    await fx.request(`/runs/${created.id}/approve`, "POST", { approvalId: approval!.id, decision: "approved" });
    await fx.wait(created.id);

    // ① pending 与历史必须是两个数组：工具执行会把 pending 逐个 shift 掉，
    //    共享同一个对象时，历史里那条助手消息的 tool_calls 会被清空，下一条请求就被上游判成 400。
    const run = fx.app.store.require<Run>("runs", created.id);
    assert.ok(run.checkpoint.filter(message => message.role === "assistant" && message.tool_calls?.length).length >= 1,
      "工具执行完之后，历史里那条助手消息必须仍然带着它的 tool_calls");

    // ② 老版本已经落库的坏消息：发请求前要就地修掉，而不是原样发给上游。
    run.checkpoint.push({ role: "assistant", content: null, tool_calls: [] });
    run.checkpoint.push({ role: "tool", tool_call_id: "已不存在的调用", content: "{}" });
    const prepared = fx.app.runtime.prepareContext(run);
    assert.equal(prepared.some(message => message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length === 0), false, "空的 tool_calls 要删掉字段");
    assert.equal(prepared.some(message => message.role === "tool" && message.tool_call_id === "已不存在的调用"), false, "找不到调用的孤儿工具结果要删掉");
    assert.ok(fx.app.store.trace(run.id).some(event => event.type === "context.healed"), "修过之后要留一条可查的事件");
  } finally { await fx.close(); }
});

test("密钥加密存储：库里读不到明文，旧版明文会自动升级，密文被改过就当作没有", async () => {
  const dir = directory();
  const first = createApplication({ dataDir: dir });
  await listenSafe(first.server);
  const base = `http://127.0.0.1:${(first.server.address() as { port: number }).port}`;
  const headers = { Authorization: "Bearer " + first.sessionToken, "Content-Type": "application/json" };
  const plain = ["sk", "test", "encryption", "abcdefghijklmnop"].join("-");
  try {
    const saved = await fetch(base + "/api/providers", {
      method: "POST", headers,
      body: JSON.stringify({ name: "加密测试端点", baseUrl: "https://api.example.com/v1", model: "m", apiKey: plain, inputPrice: 0, outputPrice: 0, capabilities: ["chat"] })
    });
    assert.equal(saved.status, 200);
    // 直接翻数据库文件：明文一个字节都不该在里面（密文可能落在 WAL 里，两个文件都要看）。
    const bytes = readFileSync(join(dir, "nexcore.db")).toString("utf8") + (existsSync(join(dir, "nexcore.db-wal")) ? readFileSync(join(dir, "nexcore.db-wal")).toString("utf8") : "");
    assert.equal(bytes.includes(plain), false, "数据库文件里不能出现明文密钥");
    assert.equal(bytes.includes("sk-test-encryption"), false, "连前缀都不该出现");
  } finally { await first.close(); }

  // 模拟老版本留下的明文记录：重启时要就地升级成密文，且明文从库里消失。
  const legacy = ["sk", "legacy", "plaintext", "0987654321"].join("-");
  const seed = createApplication({ dataDir: dir });
  seed.store.put("secrets", { id: "legacy-provider", key: legacy });
  await seed.close();

  const second = createApplication({ dataDir: dir });
  try {
    assert.equal(secrets.get("legacy-provider"), legacy, "升级后内存里仍然拿得到原文，否则模型就用不了了");
    const record = second.store.get<{ enc?: unknown; key?: string }>("secrets", "legacy-provider")!;
    assert.ok(record.enc, "重启后要变成密文记录");
    assert.equal(record.key, undefined, "明文字段必须被删掉（put 是合并语义，直接写会把明文留下）");
    const bytes = readFileSync(join(dir, "nexcore.db")).toString("utf8") + (existsSync(join(dir, "nexcore.db-wal")) ? readFileSync(join(dir, "nexcore.db-wal")).toString("utf8") : "");
    assert.equal(bytes.includes(legacy), false, "升级之后库里不能再有这段明文");
  } finally { await second.close(); }

  // 密文被改过一个字节就解不开：这时当作「没有这把密钥」，服务照常起得来，不会崩。
  const tamper = createApplication({ dataDir: dir });
  tamper.store.put("secrets", { id: "tampered", enc: { v: 1, kdf: { name: "scrypt", N: 32768, r: 8, p: 1, keylen: 32 }, salt: "AAAAAAAAAAAAAAAAAAAAAA==", iv: "AAAAAAAAAAAAAAAA", tag: "AAAAAAAAAAAAAAAAAAAAAA==", data: "AAAAAAAAAAAA" } });
  await tamper.close();
  const fourth = createApplication({ dataDir: dir });
  try {
    assert.equal(secrets.has("tampered"), false, "解不开的密文必须当作没有，而不是崩在启动上");
    assert.ok(fourth.store.trace("audit").some(event => event.type === "secrets.unreadable"), "要留下一条可查的审计事件");
  } finally { await fourth.close(); secrets.delete("legacy-provider"); secrets.delete("tampered"); }
});

test("内置端点没填密钥时，测试连接给的是「去填 Key」而不是上游的 401", async () => {
  const fx = await fixture();
  try {
    // 打开联网，排除「隐私模式」这条更早的拦截，确保测的就是缺密钥这一条。
    await fx.request("/settings", "PUT", { network: true });
    // fixture 关掉了内置种子（见 tests/core.test.ts 顶部说明），所以这里自己造一个「内置预设」。
    const preset = fx.app.store.put("providers", { id: "builtin-test-preset", name: "内置测试端点", baseUrl: "https://api.example.com/v1", model: "m", keyEnv: "", enabled: true, inputPrice: 0, outputPrice: 0, capabilities: ["chat"], builtin: true });
    const blocked = await fx.request(`/providers/${preset.id}/test`, "POST", {});
    assert.equal(blocked.status, 400, "内置端点没密钥时不该真的发请求出去");
    assert.equal(blocked.error.code, "PROVIDER_KEY_MISSING");
    assert.match(String(blocked.error.message), /还没有 API Key|去官网申请/);
    // 用户自己加的端点不拦：可能是局域网里不需要密钥的服务。
    const own = fx.app.store.put("providers", { id: "lan-endpoint", name: "局域网端点", baseUrl: "https://192.168.1.50/v1", model: "m", keyEnv: "", enabled: true, inputPrice: 0, outputPrice: 0, capabilities: ["chat"] });
    const allowed = await fx.request(`/providers/${own.id}/test`, "POST", {});
    assert.notEqual(allowed.status, 400, "自建端点不该被「缺密钥」这条挡住");
    // 自定义预设带了 keyEnv 就明确表示它需要密钥；聊天入口也必须在发请求前拦住。
    const keyEnv = "NEXCORE_TEST_MISSING_KEY";
    delete process.env[keyEnv];
    const presetOwn = fx.app.store.put("providers", { id: "own-preset-missing-key", name: "自定义 DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", keyEnv, enabled: true, inputPrice: 0, outputPrice: 0, capabilities: ["chat"] });
    const chat = await fx.request("/chat", "POST", { message: "你好", providerId: presetOwn.id });
    assert.equal(chat.status, 400);
    assert.equal(chat.error.code, "PROVIDER_KEY_MISSING");
    assert.equal(fx.app.store.list<Run>("runs").some(run => run.providerId === presetOwn.id), false, "缺 Key 时不能先落一条注定失败的运行");
    // keyEnv 为空的自建端点仍按无鉴权服务处理，这条兼容边界不能误伤。
    assert.doesNotThrow(() => fx.app.runtime.provider(own.id));
  } finally { await fx.close(); }
});

test("未预期本地异常给出可执行的错误类别，不再统一吞成泛化 500", () => {
  const permission = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
  assert.equal(describeRequestError(permission).code, "LOCAL_DATA_NOT_WRITABLE");
  assert.match(describeRequestError(permission).message, /APPDATA|权限|OneDrive/);
  const busy = Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR" });
  assert.deepEqual(describeRequestError(busy), {
    status: 503,
    code: "DATABASE_BUSY",
    message: "本地数据库正被旧版进程或另一个窗口占用，请关闭旧版 NexcoreWork 或 NexCode 后重试。"
  });
  const offline = Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
  assert.equal(describeRequestError(offline).code, "UPSTREAM_UNREACHABLE");
  assert.match(describeRequestError(offline).message, /ENOTFOUND/);
  const unknown = Object.assign(new Error("mystery"), { code: "EUNKNOWN" });
  assert.equal(describeRequestError(unknown).code, "INTERNAL_ERROR");
  assert.match(describeRequestError(unknown).message, /EUNKNOWN|server\.log/);
});

/**
 * 密钥落进本机 `.env`：模型、语音、联网搜索三处都写同一个文件，重启时读回内存。
 *
 * 用户的要求是「Key 存进自己的 .env，启动时读进来，关掉软件就没了」。所以这里钉四件事：
 * ① 三处保存都会写进 `<数据目录>/.env`；② 重启（先清掉内存，证明来源是文件）后都还在；
 * ③ 数据库里不再留密文拷贝（两处并存说不清哪份算数）；④ 接口不回显、导出备份不含它。
 */
test("密钥文件：三处 Key 都写进本机 .env，重启读回内存，不回显、不进导出、库里不另存一份", async () => {
  const dir = directory();
  const envPath = join(dir, ".env");
  let ownKeyEnv = "";
  // 记下开跑前有哪些 NEXCORE_* 变量：读 .env 会写进 process.env，测完要还回去，
  // 否则后面的用例会莫名其妙「已经有一把 Key」（进程是同一个，环境变量是全局的）。
  const before = new Set(Object.keys(process.env));
  const first = createApplication({ dataDir: dir });
  await listenSafe(first.server);
  const base = `http://127.0.0.1:${(first.server.address() as { port: number }).port}`;
  const send = (method: string, path: string, body: unknown) => fetch(base + "/api" + path, {
    method,
    headers: { Authorization: "Bearer " + first.sessionToken, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  try {
    // 自己加一个供应商（不再有内置入口可改），再配语音端点与联网搜索。
    assert.equal((await send("POST", "/providers", {
      name: "自己的端点", baseUrl: "https://api.example.com/v1", model: "m",
      apiKey: "user-own-key", inputPrice: 0, outputPrice: 0, capabilities: ["chat"]
    })).status, 200);
    assert.equal((await send("POST", "/asr", { name: "语音", baseUrl: "https://api.example.com/v1", model: "whisper-1", apiKey: "asr-key" })).status, 200);
    assert.equal((await send("PUT", "/search", { apiKey: "exa-key" })).status, 200);
    // 密钥不回显：列表里只能说「有」，不能把值吐回来。
    const list = await (await fetch(base + "/api/providers", { headers: { Authorization: "Bearer " + first.sessionToken } })).json();
    const row = (list.data as Record<string, any>[]).find(item => item.name === "自己的端点")!;
    ownKeyEnv = first.store.list<Provider>("providers").find(item => item.name === "自己的端点")?.keyEnv || "";
    assert.equal(row.hasKey, true);
    assert.equal(JSON.stringify(row).includes("user-own-key"), false, "接口不能把密钥回显出去");
    // ① 文件里要有（明文，用户可自己编辑），并且带上「这是明文」的说明。
    assert.ok(existsSync(envPath), ".env 要写出来");
    const envText = readFileSync(envPath, "utf8");
    assert.match(envText, /user-own-key/, "供应商的 Key 要在文件里");
    assert.match(envText, /asr-key/, "语音的 Key 也要在");
    assert.match(envText, /exa-key/, "搜索的 Key 也要在");
    assert.match(envText, /明文/, "文件头要如实写明这是明文");
  } finally { await first.close(); }

  /**
   * 「重启」：同一个数据目录再起一次。
   * 先把内存与环境变量清掉——不然测到的可能只是上一轮留下的 Map，而不是「从文件读回来」。
   */
  for (const key of Object.keys(process.env)) if (key.startsWith("NEXCORE_")) delete process.env[key];
  for (const id of [...secrets.keys()]) secrets.delete(id);
  // 系统环境里可能残留旧 Key；界面维护的 .env 必须优先，否则重启后又会发旧凭据。
  process.env[ownKeyEnv] = "stale-system-key";
  const second = createApplication({ dataDir: dir });
  try {
    const own = second.store.list<Provider>("providers").find(item => item.name === "自己的端点")!;
    assert.ok(own.keyEnv, "保存 Key 时要给端点记一个变量名，重启才知道把哪个 Key 交给谁");
    assert.equal(process.env[own.keyEnv], "user-own-key", "重启后 .env 要覆盖同名的旧系统环境变量");
    assert.equal(process.env.NEXCORE_ASR_KEY, "asr-key", "语音的 Key 同样读回来");
    assert.equal(process.env.NEXCORE_SEARCH_KEY, "exa-key", "联网搜索的 Key 也要读回来");
    // 导出备份逐集合列举，不该把密钥带出去。
    await listenSafe(second.server);
    const exportBase = `http://127.0.0.1:${(second.server.address() as { port: number }).port}`;
    const backup = await (await fetch(exportBase + "/api/export", { headers: { Authorization: "Bearer " + second.sessionToken } })).text();
    assert.equal(backup.includes("user-own-key"), false, "导出的工作数据里不能有密钥");
    assert.equal(backup.includes("exa-key"), false, "搜索 Key 同样不能进备份");
    // 库里不再另存一份：两处并存说不清「哪一份算数」，而明文文件已经存在时密文也不再提供额外保护。
    assert.equal(second.store.list("secrets").length, 0, "新写入的 Key 只进 .env，不再往库里塞密文");
    // 界面要能指出文件在哪：这是明文文件，用户有权知道位置。
    const status = (await (await fetch(`${exportBase}/api/status`, { headers: { Authorization: "Bearer " + second.sessionToken } })).json()).data;
    assert.equal(status.keyFile, envPath, "状态接口要给出密钥文件路径");
  } finally {
    await second.close();
    for (const key of Object.keys(process.env)) if (key.startsWith("NEXCORE_") && !before.has(key)) delete process.env[key];
    secrets.delete("asr"); secrets.delete("search");
  }
});

test("会话令牌落盘：重启服务后仍然在线，不必重新兑换启动链接", async () => {
  const dir = directory();
  const first = createApplication({ dataDir: dir });
  await listenSafe(first.server);
  const token = first.sessionToken;
  assert.match(token, /^[0-9a-f]{64}$/);
  await first.close();
  const second = createApplication({ dataDir: dir });
  try {
    assert.equal(second.sessionToken, token, "重启后会话令牌必须保持不变");
    assert.notEqual(second.launchToken, first.launchToken, "启动令牌仍应是每次启动新生成的一次性令牌");
    await listenSafe(second.server);
    const base = `http://127.0.0.1:${(second.server.address() as { port: number }).port}`;
    assert.equal((await fetch(base + "/api/status", { headers: { Authorization: "Bearer " + token } })).status, 200);
    assert.equal((await fetch(base + "/api/status", { headers: { Authorization: "Bearer " + randomBytes(32).toString("hex") } })).status, 401);
    assert.equal((await fetch(base + "/api/status")).status, 401, "无令牌仍然拒绝");
  } finally { await second.close(); }
});

test("NEXCORE_NO_AUTH 逃生舱：放行无令牌请求，但不放开关掉的跨站校验", async () => {
  const previous = process.env.NEXCORE_NO_AUTH;
  process.env.NEXCORE_NO_AUTH = "1";
  const open = createApplication({ dataDir: directory() });
  try {
    assert.equal(open.noAuth, true);
    await listenSafe(open.server);
    const base = `http://127.0.0.1:${(open.server.address() as { port: number }).port}`;
    assert.equal((await fetch(base + "/api/status")).status, 200, "无令牌也应放行");
    assert.equal((await fetch(base + "/api/status", { headers: { Authorization: "Bearer not-a-real-token" } })).status, 200);
    assert.equal((await fetch(base + "/api/status", { headers: { Origin: "https://evil.example" } })).status, 403, "关掉鉴权不等于关掉跨站校验");
    const boot = await fetch(base + "/api/bootstrap", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: "旧书签里的过期令牌" }) });
    assert.equal(boot.status, 200, "带旧令牌的书签不应把前端卡在错误页");
    assert.equal((await fetch(base + "/api/status")).headers.get("content-type")?.includes("json"), true);
  } finally { await open.close(); }
  // 值写错一律按关闭处理：一个字符写错就静默裸奔是不可接受的。
  for (const value of ["0", "false", "no", "off", "", "2"]) {
    process.env.NEXCORE_NO_AUTH = value;
    const app = createApplication({ dataDir: directory() });
    await listenSafe(app.server);
    try { assert.equal(app.noAuth, false, `NEXCORE_NO_AUTH=${JSON.stringify(value)} 不应开启无鉴权`); } finally { await app.close(); }
  }
  if (previous === undefined) delete process.env.NEXCORE_NO_AUTH; else process.env.NEXCORE_NO_AUTH = previous;
});

test("工作流版本：列表、结构化差异与一键回滚", async () => {
  const fx = await fixture(); try {
    const nodes = [{ id: "start", type: "start", label: "开始", prompt: "" }, { id: "model", type: "model", label: "处理", prompt: "{{input}}" }, { id: "end", type: "end", label: "结束", prompt: "" }];
    const first = (await fx.request("/workflows", "POST", { name: "初版", nodes })).data;
    const second = (await fx.request(`/workflows/${first.id}`, "POST", { name: "第二版", nodes: [nodes[0], { ...nodes[1], prompt: "{{input}} 请更简洁" }, nodes[2]] })).data;
    assert.equal(second.version, 2);
    const versions = (await fx.request(`/workflows/${first.id}/versions`)).data;
    assert.equal(versions.length, 2);
    assert.deepEqual(versions.map((item: any) => item.version), [2, 1], "版本列表按版本号倒序");
    // 差异是结构化的人话，不是 JSON 补丁。
    const detail = (await fx.request(`/workflows/${first.id}/versions/${versions[1].id}`)).data;
    assert.equal(detail.definition.name, "初版");
    assert.deepEqual(detail.diff.map((change: any) => change.kind).sort(), ["changed", "renamed"]);
    assert.ok(detail.diff.every((change: any) => change.detail && change.label));
    // 回滚：定义回到旧版，但版本号继续前进，历史一条不删。
    const restored = (await fx.request(`/workflows/${first.id}/restore`, "POST", { versionId: versions[1].id })).data;
    assert.equal(restored.name, "初版"); assert.equal(restored.version, 3); assert.equal(restored.nodes[1].prompt, "{{input}}");
    assert.equal((await fx.request(`/workflows/${first.id}/versions`)).data.length, 3);
    // 拿别的工作流的版本去回滚必须被拒。
    const other = (await fx.request("/workflows", "POST", { name: "别的", nodes })).data;
    assert.equal((await fx.request(`/workflows/${other.id}/restore`, "POST", { versionId: versions[1].id })).status, 400);
    assert.equal((await fx.request(`/workflows/${first.id}/versions/不存在`)).status, 404);
  } finally { await fx.close(); }
});

test("单步试跑只跑一个节点：不写运行记录、不落检查点，但照常计费", async () => {
  const fx = await fixture(); try {
    const nodes = [{ id: "start", type: "start", label: "开始", prompt: "" }, { id: "model", type: "model", label: "处理", prompt: "总结 {{previous}}" }, { id: "approve", type: "approval", label: "确认", prompt: "" }, { id: "end", type: "end", label: "结束", prompt: "" }];
    const flow = (await fx.request("/workflows", "POST", { name: "试跑链", nodes })).data;
    const before = fx.app.store.list("runs").length;
    const trial = (await fx.request(`/workflows/${flow.id}/nodes/1/trial`, "POST", { input: "样本任务", previous: "上游材料" })).data;
    assert.equal(trial.type, "model");
    assert.equal(trial.output, "测试回答：已按你的要求完成这一步。");
    assert.equal(trial.tokens, 120);
    assert.ok(trial.cost > 0, "模型节点的试跑必须计入真实费用");
    assert.ok(trial.duration >= 0);
    assert.equal(fx.app.store.list("runs").length, before, "试跑不得写入运行记录");
    // 但用量必须留痕：试跑不是绕过预算的免费通道。
    const usage = fx.app.store.list<any>("usage").filter(item => String(item.runId).startsWith("trial:"));
    assert.equal(usage.length, 1); assert.equal(usage[0].inputTokens, 100);
    // 开始节点不需要上游结果；人工审批节点无法脱离真实运行试跑。
    const start = (await fx.request(`/workflows/${flow.id}/nodes/0/trial`, "POST", { input: "只有输入" })).data;
    assert.equal(start.output, "只有输入"); assert.equal(start.tokens, 0);
    assert.equal((await fx.request(`/workflows/${flow.id}/nodes/2/trial`, "POST", { input: "x" })).status, 400);
    assert.equal((await fx.request(`/workflows/${flow.id}/nodes/9/trial`, "POST", { input: "x" })).status, 400);
  } finally { await fx.close(); }
});

test("试跑可以从更早的起点一路跑过来：逐节点回报，撞上审批就停在它之前", async () => {
  const fx = await fixture(); try {
    const nodes = [
      { id: "start", type: "start", label: "开始", prompt: "" },
      { id: "draft", type: "model", label: "起草", prompt: "起草 {{previous}}" },
      { id: "polish", type: "model", label: "润色", prompt: "润色 {{previous}}" },
      { id: "approve", type: "approval", label: "确认", prompt: "" },
      { id: "end", type: "end", label: "结束", prompt: "" }
    ];
    const flow = (await fx.request("/workflows", "POST", { name: "连续试跑", nodes })).data;
    const before = fx.app.store.list("runs").length;
    // 目标是第 3 个节点（润色），起点是第 1 个：三个节点串起来跑，不用手工搬运上游结果。
    const chain = (await fx.request(`/workflows/${flow.id}/nodes/2/trial`, "POST", { input: "样本任务", from: 0 })).data;
    assert.equal(chain.steps.length, 3, "从第 1 个节点跑到第 3 个，应有三步");
    assert.deepEqual(chain.steps.map((step: any) => step.label), ["开始", "起草", "润色"]);
    assert.deepEqual(chain.steps.map((step: any) => step.type), ["start", "model", "model"]);
    // 首节点没有上游，它的上游就是本次输入；第二步起的上游是上一步的输出。
    assert.equal(chain.steps[0].output, "样本任务");
    assert.equal(chain.steps[0].tokens, 0, "开始节点不调用模型");
    assert.equal(chain.steps[1].tokens, 120);
    assert.equal(chain.tokens, 240, "顶层 token 是整条链的合计");
    assert.ok(chain.cost > 0);
    assert.equal(chain.output, chain.steps[2].output, "顶层输出是终点节点的输出");
    assert.equal(chain.label, "润色");
    assert.equal(chain.stopped, undefined);
    assert.equal(fx.app.store.list("runs").length, before, "连续试跑同样不得写入运行记录");
    // 只有两个模型节点各写一条用量，且共用同一个 trial: runId——能看出这一次试跑的总账。
    const usage = fx.app.store.list<any>("usage").filter(item => String(item.runId).startsWith("trial:"));
    assert.equal(usage.length, 2);
    assert.equal(new Set(usage.map(item => item.runId)).size, 1, "一条链共用一个 trial runId");
    // 起点晚于目标、或起点越界，都要被拒。
    assert.equal((await fx.request(`/workflows/${flow.id}/nodes/1/trial`, "POST", { input: "x", from: 3 })).status, 400);
    assert.equal((await fx.request(`/workflows/${flow.id}/nodes/2/trial`, "POST", { input: "x", from: -1 })).status, 400);
    // 链上撞见人工审批：停在它之前并说清停在哪，而不是整条链失败。
    const halted = (await fx.request(`/workflows/${flow.id}/nodes/4/trial`, "POST", { input: "样本任务", from: 0 })).data;
    assert.equal(halted.steps.length, 3, "审批节点之前的三个节点应跑完");
    assert.match(halted.stopped, /第 4 个节点「确认」需要人工审批/);
  } finally { await fx.close(); }
});

test("工作流断点：停在指定节点之前，恢复后不再停在同一处", async () => {
  const fx = await fixture(); try {
    const nodes = [
      { id: "start", type: "start", label: "开始", prompt: "" },
      { id: "a", type: "model", label: "第一步", prompt: "{{input}}" },
      { id: "b", type: "model", label: "第二步", prompt: "总结 {{previous}}" },
      { id: "end", type: "end", label: "结束", prompt: "" }
    ];
    const flow = (await fx.request("/workflows", "POST", { name: "带断点的链", nodes })).data;
    // 断点必须是这次定义里真实存在的节点，否则会存下一个永远不命中的断点。
    assert.equal((await fx.request(`/workflows/${flow.id}/run`, "POST", { message: "断点样本", breakpoints: ["不存在"] })).status, 400);
    const run = (await fx.request(`/workflows/${flow.id}/run`, "POST", { message: "断点样本", breakpoints: ["b"] })).data;
    const paused = await fx.wait(run.id, ["interrupted", "completed", "failed"]);
    assert.equal(paused.status, "interrupted");
    assert.equal(paused.nodeIndex, 2, "应停在 b 之前");
    assert.equal(paused.steps, 1, "断点之前只跑了第一步");
    assert.deepEqual(paused.breakpoints, [], "命中即消费，避免恢复后原地打转");
    assert.match(paused.error, /断点命中：第二步/);
    assert.ok(fx.app.store.trace(run.id).some(event => event.type === "node.breakpoint"));
    // 恢复后跑完剩余节点，且第一步不会被重复调用。
    await fx.request(`/runs/${run.id}/recover`, "POST", {});
    const done = await fx.wait(run.id);
    assert.equal(done.status, "completed");
    assert.equal(done.nodeIndex, 4);
    assert.equal(done.steps, 2);
  } finally { await fx.close(); }
});

test("运行回放：用当时的输入与定义快照重跑，留在同一会话便于对照", async () => {
  const fx = await fixture(); try {
    const nodes = [{ id: "start", type: "start", label: "开始", prompt: "" }, { id: "model", type: "model", label: "处理", prompt: "{{input}}" }, { id: "end", type: "end", label: "结束", prompt: "" }];
    const flow = (await fx.request("/workflows", "POST", { name: "回放链", nodes })).data;
    const run = (await fx.request(`/workflows/${flow.id}/run`, "POST", { message: "回放样本输入" })).data;
    await fx.wait(run.id);
    // 把工作流改一版：回放仍应使用运行里保存的旧快照，复现才有意义。
    const bumped = (await fx.request(`/workflows/${flow.id}`, "POST", { name: "回放链", nodes: [nodes[0], { ...nodes[1], prompt: "{{input}} 改成新指令" }, nodes[2]] })).data;
    assert.equal(bumped.version, 2);
    const replayed = (await fx.request(`/runs/${run.id}/replay`, "POST", {})).data;
    assert.notEqual(replayed.id, run.id);
    assert.equal(replayed.input, "回放样本输入");
    assert.equal(replayed.sessionId, run.sessionId);
    const finished = await fx.wait(replayed.id);
    assert.equal(finished.status, "completed");
    assert.equal(finished.definition!.version, 1, "回放用当时的定义快照，而不是被改过的当前定义");
    assert.equal(finished.definition!.nodes[1].prompt, "{{input}}");
    const event = fx.app.store.trace(replayed.id).find(item => item.type === "run.replay")!;
    assert.equal(event.data.sourceRunId, run.id);
    assert.equal(event.data.definitionVersion, 1);
  } finally { await fx.close(); }
});

test("音频转写：转发原始文件，渲染时间戳与说话人，并受隐私模式约束", async () => {
  const fx = await fixture(); try {
    assert.equal((await fx.request("/asr")).data.configured, false);
    // 没配置就调用必须明确报错，而不是静默返回空文本。
    assert.equal((await fx.request("/asr/transcribe", "POST", {})).status, 409);
    const saved = (await fx.request("/asr", "POST", { baseUrl: `http://127.0.0.1:${fx.port}/v1`, model: "vibe-voice-asr" })).data;
    assert.equal(saved.configured, true); assert.equal(saved.enabled, true); assert.equal(saved.hasKey, false);
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(4096)], { type: "audio/wav" }), "meeting.wav");
    const response = await fetch(fx.base + "/api/asr/transcribe", { method: "POST", headers: { Authorization: "Bearer " + fx.app.sessionToken }, body: form });
    assert.equal(response.status, 200);
    const result = (await response.json()).data;
    assert.equal(result.text, "会议记录全文");
    assert.equal(result.segments, 2); assert.equal(result.diarized, true); assert.equal(result.duration, 42.5);
    assert.match(result.formatted, /\[说话人 1\] \[00:00 → 00:12\] 先确认这次的目标。/);
    assert.match(result.formatted, /\[说话人 2\] \[00:12 → 00:42\] 我来补充实现路径。/);
    // 服务端确实把原始文件转交了出去，而不是只发了个空壳请求。
    assert.equal(fx.audioUpload().multipart, true);
    assert.ok(fx.audioUpload().bytes > 4096, "转发体应含文件字节与 multipart 边界");
    // 音频转写同样受隐私模式约束：关闭联网时不得把音频发往远程端点。
    await fx.request("/asr", "POST", { baseUrl: "https://api.example.com/v1", model: "whisper-1" });
    const blocked = new FormData(); blocked.append("file", new Blob([new Uint8Array(16)]), "a.wav");
    const refused = await fetch(fx.base + "/api/asr/transcribe", { method: "POST", headers: { Authorization: "Bearer " + fx.app.sessionToken }, body: blocked });
    assert.equal(refused.status, 403);
    assert.equal((await fx.request("/asr", "DELETE", {})).status, 200);
    assert.equal((await fx.request("/asr")).data.configured, false);
  } finally { await fx.close(); }
});

test("能力目录：统一注册表带来源、作用域与 19.4 元数据，MCP 工具进同一张表", async () => {
  const fx = await fixture(); try {
    const catalog = (await fx.request("/capabilities")).data;
    // 文件列举与编辑也进入同一注册表。加载器也是注册表里的一条，目录里看得见；
    // 图像生成同理——它不是纯计算工具（进不了工具箱直调），但会被授予智能体，所以必须在目录里。
    assert.equal(catalog.tools.length, TOOLS.length, "内置工具应全部进入注册表");
    assert.deepEqual(catalog.sources.map((item: any) => item.source), ["builtin", "plugin", "mcp"]);
    const write = catalog.tools.find((tool: any) => tool.id === "builtin.write_file");
    // 5.3：注册表标识用命名空间形式；线上函数名不能用点号（OpenAI 只接受 [a-zA-Z0-9_-]）。
    assert.equal(write.name, "builtin_write_file");
    assert.equal(write.group, "工作区文件"); assert.equal(write.scope, "工作区写入");
    assert.equal(write.riskLabel, "需人工审批"); assert.equal(write.approval, true);
    assert.deepEqual(write.timeout, { ms: 5000, max: 15000 });
    assert.equal(write.idempotent, true); assert.equal(write.scriptable, false);
    assert.equal(write.renderer, "文件"); assert.equal(write.declared, true);
    assert.ok(write.returns.length > 0 && write.costHint.length > 0, "返回契约与成本提示都要声明");
    assert.deepEqual(write.parameters.required, ["path", "content"]);
    assert.equal(write.parameters.additionalProperties, false);
    const read = catalog.tools.find((tool: any) => tool.id === "builtin.read_file");
    assert.equal(read.approval, false); assert.equal(read.scriptable, true); assert.equal(read.scope, "只读");
    assert.equal(catalog.tools.find((tool: any) => tool.id === "builtin.context_compact").idempotent, false, "压缩会触发模型调用，不能标成幂等");
    // 没用过的工具健康度是零值，不编造数字。
    assert.deepEqual(read.health, { calls: 0, failures: 0, failureRate: 0, avgMs: 0, lastUsedAt: null });
    assert.equal(catalog.sources.find((item: any) => item.source === "plugin").count, 0, "技能模板是纯文本，不声明可执行工具");
    assert.ok(catalog.skills.length >= 3);
    assert.ok(catalog.skills.filter((skill: any) => skill.name !== "演示编排").every((skill: any) => skill.installed === false));
    assert.equal(catalog.skills.find((skill: any) => skill.name === "演示编排")?.installed, true, "演示编排是产品内置自动技能");
    assert.equal(catalog.asr.configured, false);
    // MCP 工具以 mcp.服务名.工具名 进入同一张注册表（文档 7.2）。
    fx.app.store.put("mcp_servers", {
      id: "srv-1", name: "github", url: "https://example.com/mcp", enabled: false,
      tools: [{ name: "create_issue", description: "建 issue", allowed: true, inputSchema: { type: "object", properties: { title: { type: "string", description: "标题" } }, required: ["title"], additionalProperties: false } }]
    });
    const withMcp = (await fx.request("/capabilities")).data;
    const mcp = withMcp.tools.find((tool: any) => tool.id === "mcp.github.create_issue");
    assert.ok(mcp, "MCP 工具应与内置工具进同一张表");
    assert.equal(mcp.source, "mcp"); assert.equal(mcp.riskLabel, "需人工审批");
    assert.equal(mcp.enabled, false, "服务未启用时工具不可调用");
    assert.equal(mcp.declared, false, "上游没声明的字段必须标成保守默认，不能伪装成上游声明");
    assert.equal(mcp.idempotent, false, "上游没说是否幂等时按不幂等处理");
    assert.equal(withMcp.sources.find((item: any) => item.source === "mcp").count, 1);
    assert.deepEqual(mcp.parameters.required, ["title"]);
    await fx.request("/mcp/servers/srv-1", "POST", { enabled: true });
    let enabled = (await fx.request("/capabilities")).data.tools.find((tool: any) => tool.id === "mcp.github.create_issue");
    assert.equal(enabled.enabled, true, "服务和工具都授权后模型才可见");
    const binding = mcpBindings(fx.app.store).find(item => item.tool.id === "mcp.github.create_issue")!;
    assert.deepEqual(validateTool(binding.tool.name, { title: "测试" }, fx.app.store).name, binding.tool.name);
    assert.throws(() => validateTool(binding.tool.name, { title: 1 }, fx.app.store), /须为 string/);
    assert.ok(schemas([binding.tool.name], fx.app.store).some(schema => schema.function.name === binding.tool.name && (schema.function.parameters.required as string[]).includes("title")));
    await fx.request(`/mcp/servers/srv-1/tools/${encodeURIComponent("create_issue")}`, "POST", { allowed: false });
    enabled = (await fx.request("/capabilities")).data.tools.find((tool: any) => tool.id === "mcp.github.create_issue");
    assert.equal(enabled.enabled, false, "服务启用不等于工具授权，收回后必须即时不可用");
    // 技能安装与注册表无关，不会凭空多出工具。
    await fx.request("/plugins/install", "POST", { id: catalog.skills[0].id, confirm: true });
    const after = (await fx.request("/capabilities")).data;
    assert.equal(after.skills.find((skill: any) => skill.id === catalog.skills[0].id).installed, true, "目录要反映安装状态");
    assert.equal(after.tools.filter((tool: any) => tool.source === "builtin").length, TOOLS.length, "安装技能不会凭空多出工具");
    // /api/tools/catalog 与能力目录读同一份注册表，不另起一套说法（P-02）。
    assert.deepEqual((await fx.request("/tools/catalog")).data, after.tools);
  } finally { await fx.close(); }
});

test("MCP 工具：默认不执行，授权后经统一工具网关真实调用", async () => {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  const { isInitializeRequest } = await import("@modelcontextprotocol/sdk/types.js");
  const mcp = new McpServer({ name: "nexcore-test-mcp", version: "1.0.0" });
  mcp.registerTool("echo", {
    description: "回显文本",
    inputSchema: { text: z.string().describe("要回显的文本") }
  }, async ({ text }) => ({ content: [{ type: "text", text: `MCP:${text}` }] }));
  const transports = new Map<string, InstanceType<typeof StreamableHTTPServerTransport>>();
  const server = createServer(async (req, res) => {
    if (req.url !== "/mcp") { res.writeHead(404).end(); return; }
    let body: unknown = undefined;
    if (req.method === "POST") {
      let raw = ""; for await (const chunk of req) raw += chunk;
      body = raw ? JSON.parse(raw) : undefined;
    }
    const session = String(req.headers["mcp-session-id"] || "");
    let transport = transports.get(session);
    if (!transport && isInitializeRequest(body)) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: id => { transports.set(id, transport!); }
      });
      await mcp.connect(transport);
    }
    if (!transport) { res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "no session" }, id: null })); return; }
    await transport.handleRequest(req, res, body);
  });
  const port = await listenSafe(server);
  const store = new Store(directory());
  try {
    store.put("mcp_servers", {
      id: "mcp-echo", name: "echo", url: `http://127.0.0.1:${port}/mcp`, enabled: true,
      tools: [{ name: "echo", description: "回显文本", allowed: false, inputSchema: { type: "object", properties: { text: { type: "string", description: "要回显的文本" } }, required: ["text"], additionalProperties: false } }]
    });
    const binding = mcpBindings(store)[0];
    await assert.rejects(executeTool(store, store.dataDir, binding.tool.name, { text: "hi" }), /尚未获得执行授权/);
    store.put("mcp_servers", { ...store.require("mcp_servers", "mcp-echo"), tools: [{ name: "echo", description: "回显文本", allowed: true, inputSchema: { type: "object", properties: { text: { type: "string", description: "要回显的文本" } }, required: ["text"], additionalProperties: false } }] });
    const result = await executeTool(store, store.dataDir, binding.tool.name, { text: "hi" }) as Record<string, any>;
    assert.equal(result.server, "echo");
    assert.equal(result.tool, "echo");
    assert.equal(result.content[0].text, "MCP:hi");
  } finally {
    store.close();
    for (const transport of transports.values()) await transport.close();
    await new Promise<void>(finish => server.close(() => finish()));
  }
});

test("局域网二维码地址：排除虚拟网卡，优先手机热点所在的物理 Wi‑Fi", () => {
  const selected = selectLanAddresses({
    "VMware Network Adapter VMnet8": [{ address: "192.168.152.1", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:01", internal: false, cidr: "192.168.152.1/24" }],
    "以太网": [{ address: "192.168.1.20", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:02", internal: false, cidr: "192.168.1.20/24" }],
    WLAN: [{ address: "10.250.126.91", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:03", internal: false, cidr: "10.250.126.91/24" }]
  } as Parameters<typeof selectLanAddresses>[0]);
  assert.deepEqual(selected, ["10.250.126.91", "192.168.1.20"], "VMnet 不能抢在真实 Wi‑Fi 前面生成二维码");
});

test("手机 Noise 指纹不依赖 crypto.subtle，普通局域网 HTTP 也能完成握手", () => {
  const key = Buffer.from("nexcore-mobile-noise", "utf8");
  const expected = createHash("sha256").update(key).digest().subarray(0, 16).toString("base64url");
  assert.equal(fingerprintPublicKey(key), expected);
});

test("手机局域网控制：Noise 加密配对、加密 API、权限收窄与即时撤销", async () => {
  const fx = await fixture();
  const previousHost = process.env.NEXCORE_PAIR_HOST;
  const previousPublicOrigin = process.env.NEXCORE_PUBLIC_ORIGIN;
  process.env.NEXCORE_PAIR_HOST = "127.0.0.1";
  delete process.env.NEXCORE_PUBLIC_ORIGIN;
  let ws: WebSocket | null = null;
  try {
    const enabled = (await fx.request("/mobile/enable", "POST", { enabled: true })).data;
    assert.equal(enabled.enabled, true);
    assert.ok(enabled.port > 0);
    const install = (await fx.request("/mobile/install")).data;
    assert.equal(install.url, `https://yan-stone-computer.github.io/nexcorework-site/downloads/NexcoreWork-Mobile-${MOBILE_APP_VERSION}-debug.apk`);
    assert.ok(install.qr.startsWith("data:image/png;base64,"));
    process.env.NEXCORE_PUBLIC_ORIGIN = "https://phone.example.test";
    const pairedInfo = (await fx.request("/mobile/pairing", "POST", {})).data;
    assert.match(pairedInfo.code, /^\d{6}$/);
    assert.ok(pairedInfo.qr.startsWith("data:image/png;base64,"));
    assert.match(pairedInfo.pairPayload, /^NEXCORE-PAIR:1:/, "连接二维码必须是安装包专用载荷，不能再让浏览器加载明文 HTTP 启动脚本");
    const decodedPair = JSON.parse(Buffer.from(pairedInfo.pairPayload.slice("NEXCORE-PAIR:1:".length), "base64url").toString("utf8")) as Record<string, string>;
    assert.equal(new URL(decodedPair.base).origin, "https://phone.example.test");
    assert.equal(decodedPair.code, pairedInfo.code);
    assert.ok(decodedPair.spk);
    const psk = Buffer.from(decodedPair.psk, "base64url");
    assert.equal(psk.length, 32);
    assert.equal(JSON.stringify(fx.app.store.trace("audit")).includes(pairedInfo.code), false, "配对码不能写进审计日志");
    assert.equal(JSON.stringify(fx.app.store.trace("audit")).includes(decodedPair.psk), false, "配对 PSK 不能写进审计日志");
    const pairSocketUrl = `ws://127.0.0.1:${enabled.port}/secure?mode=pair&pair=${pairedInfo.code}`;
    const direct = await fetch(`http://127.0.0.1:${enabled.port}/api/status`);
    assert.equal(direct.status, 426, "局域网明文 API 必须被拒绝");

    ws = new WebSocket(pairSocketUrl);
    await once(ws, "open");
    const inbox: Buffer[] = [];
    const waiting: { resolve: (value: Buffer) => void; reject: (error: Error) => void }[] = [];
    ws.on("message", data => {
      const value = Buffer.from(data as Buffer);
      const waiter = waiting.shift();
      if (waiter) waiter.resolve(value); else inbox.push(value);
    });
    ws.on("close", (code, reason) => {
      while (waiting.length) waiting.shift()!.reject(new Error(`ws closed ${code} ${reason.toString()}`));
    });
    const next = () => inbox.length
      ? Promise.resolve(inbox.shift()!)
      : new Promise<Buffer>((resolve, reject) => waiting.push({ resolve, reject }));
    const noise = new Noise("XXpsk0", true, undefined, { psk });
    noise.initialise(Buffer.alloc(0));
    let reply = next();
    ws.send(noise.send());
    noise.recv(await reply);
    ws.send(noise.send());
    assert.equal(noise.complete, true);
    const expectedFingerprint = decodedPair.spk;
    const actualFingerprint = createHash("sha256").update(Buffer.from(noise.rs!)).digest().subarray(0, 16).toString("base64url");
    assert.equal(actualFingerprint, expectedFingerprint, "手机必须核对二维码里的电脑身份指纹");
    const send = new NoiseCipher(noise.tx);
    const receive = new NoiseCipher(noise.rx);
    const sendJson = (value: unknown) => ws!.send(send.encrypt(Buffer.from(JSON.stringify(value))));
    sendJson({ type: "pair", name: "测试手机" });
    const paired = JSON.parse(receive.decrypt(await next()).toString()) as Record<string, any>;
    assert.equal(paired.type, "paired");
    const deviceToken = paired.token as string;
    assert.ok(deviceToken.length >= 40);
    assert.equal(JSON.stringify(fx.app.store.list("mobile_devices")).includes(deviceToken), false, "SQLite 只能存令牌摘要");
    sendJson({ type: "ping", at: Date.now() });
    const pong = JSON.parse(receive.decrypt(await next()).toString()) as Record<string, unknown>;
    assert.equal(pong.type, "pong", "手机加密通道要能回应心跳，长任务思考期间不能被空闲连接误杀");

    let sequence = 0;
    const request = async (method: string, path: string, body?: unknown) => {
      const id = `test-${++sequence}`;
      const raw = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
      sendJson({ type: "request", id, method, path, headers: { "content-type": "application/json" }, length: raw.length });
      if (raw.length) sendJson({ type: "request.chunk", id, data: raw.toString("base64") });
      sendJson({ type: "request.end", id });
      let status = 0;
      const chunks: Buffer[] = [];
      for (;;) {
        const frame = JSON.parse(receive.decrypt(await next()).toString()) as Record<string, any>;
        if (frame.id !== id) continue;
        if (frame.type === "response") status = Number(frame.status);
        else if (frame.type === "response.chunk") chunks.push(Buffer.from(frame.data, "base64"));
        else if (frame.type === "response.end") return { status, body: Buffer.concat(chunks).toString() };
        else if (frame.type === "response.error") throw new Error(frame.message);
      }
    };
    const status = await request("GET", "/api/status");
    assert.equal(status.status, 200, "加密通道内可访问会话控制 API");
    const denied = await request("PUT", "/api/settings", { shell: false });
    assert.equal(denied.status, 403, "手机端不能修改密钥、供应商和系统设置");
    const forged = await request("POST", "/api/chat", { message: "伪造桌面完全权限", accessMode: "full" });
    assert.equal(forged.status, 202);
    const forgedRun = JSON.parse(forged.body).data as Run;
    assert.equal(fx.app.store.require<Run>("runs", forgedRun.id).accessMode, "root", "手机端伪造 full 必须在服务端钳制为 root");
    const pushKey = (await fx.request("/push/public-key")).data.publicKey;
    assert.ok(pushKey.length > 40, "服务端必须提供 VAPID 公钥用于 Web Push 订阅");
    const insecurePush = await fx.request("/push/subscribe", "POST", {
      subscription: { endpoint: "http://push.example.invalid/subscription", keys: { p256dh: "test-public-key", auth: "test-auth-secret" } }
    });
    assert.equal(insecurePush.status, 400, "Web Push 只接受 HTTPS endpoint");
    const subscription = { endpoint: "https://push.example.invalid/subscription", keys: { p256dh: "test-public-key", auth: "test-auth-secret" } };
    const subscribed = JSON.parse((await request("POST", "/api/push/subscribe", { subscription })).body).data;
    assert.equal(subscribed.deviceId, paired.device.id, "推送订阅要绑定到当前配对设备");
    const storedPush = fx.app.store.require<any>("push_subscriptions", subscribed.id);
    assert.deepEqual(storedPush.keys, subscription.keys);
    const revocablePush = { endpoint: "https://push.example.invalid/revoke-live", keys: { p256dh: "revoke-public-key", auth: "revoke-auth-secret" } };
    const revocable = JSON.parse((await request("POST", "/api/push/subscribe", { subscription: revocablePush })).body).data;
    await request("DELETE", "/api/push/unsubscribe", { endpoint: subscription.endpoint });
    assert.equal(fx.app.store.get("push_subscriptions", subscribed.id), undefined);
    const deviceId = paired.device.id;
    const closed = once(ws, "close");
    await fx.request(`/mobile/devices/${deviceId}`, "DELETE");
    await closed;
    assert.equal(ws.readyState, WebSocket.CLOSED, "撤销后当前加密连接立即断开");
    assert.equal(fx.app.store.get("push_subscriptions", revocable.id), undefined, "撤销设备时同步删除它的推送订阅");
    const replay = new WebSocket(pairSocketUrl);
    const replayClosed = await once(replay, "close");
    assert.equal(replayClosed[0], 4401, "配对码只能用一次");

    /**
     * 短配对码模式：手机端只输入电脑上显示的 6 位码，不需要二维码/完整载荷。
     * 双方用 pairingPskFromCode 派生 XXpsk0 的 PSK —— 这条断言同时锁住网页端和服务端的派生算法。
     */
    const codePairing = (await fx.request("/mobile/pairing", "POST", {})).data;
    const codePsk = createHash("sha256").update(`nexcore-pair:${codePairing.code}`).digest();
    const codeSocket = new WebSocket(`ws://127.0.0.1:${enabled.port}/secure?mode=pair&pair=${codePairing.code}&psk=code`);
    await once(codeSocket, "open");
    const codeInbox: Buffer[] = [];
    const codeWaiting: { resolve: (value: Buffer) => void; reject: (error: Error) => void }[] = [];
    codeSocket.on("message", data => {
      const value = Buffer.from(data as Buffer);
      const waiter = codeWaiting.shift();
      if (waiter) waiter.resolve(value); else codeInbox.push(value);
    });
    codeSocket.on("close", (code, reason) => { while (codeWaiting.length) codeWaiting.shift()!.reject(new Error(`ws closed ${code} ${reason.toString()}`)); });
    const nextCode = () => codeInbox.length ? Promise.resolve(codeInbox.shift()!) : new Promise<Buffer>((resolve, reject) => codeWaiting.push({ resolve, reject }));
    const codeNoise = new Noise("XXpsk0", true, undefined, { psk: codePsk });
    codeNoise.initialise(Buffer.alloc(0));
    let codeReply = nextCode();
    codeSocket.send(codeNoise.send());
    codeNoise.recv(await codeReply);
    codeSocket.send(codeNoise.send());
    assert.equal(codeNoise.complete, true, "短配对码必须能完成 XXpsk0 握手");
    codeSocket.send(new NoiseCipher(codeNoise.tx).encrypt(Buffer.from(JSON.stringify({ type: "pair", name: "短码手机" }))));
    const codePaired = JSON.parse(new NoiseCipher(codeNoise.rx).decrypt(await nextCode()).toString()) as Record<string, any>;
    assert.equal(codePaired.type, "paired", "短配对码也要走同一条加密配对通道");
    assert.ok(String(codePaired.token).length >= 40);
    codeSocket.close();
  } finally {
    ws?.close();
    if (previousHost === undefined) delete process.env.NEXCORE_PAIR_HOST;
    else process.env.NEXCORE_PAIR_HOST = previousHost;
    if (previousPublicOrigin === undefined) delete process.env.NEXCORE_PUBLIC_ORIGIN;
    else process.env.NEXCORE_PUBLIC_ORIGIN = previousPublicOrigin;
    await fx.close();
  }
});

test("锁屏推送：审批高优先级、主任务结果、子任务静默、失效设备与订阅清理", async () => {
  const fx = await fixture();
  const originalSend = webpush.sendNotification;
  const deliveries: { endpoint: string; payload: Record<string, any>; options: Record<string, any> }[] = [];
  (webpush as any).sendNotification = async (subscription: { endpoint: string }, payload: string, options: Record<string, any>) => {
    if (subscription.endpoint.endsWith("/gone")) {
      const error = new Error("subscription gone") as Error & { statusCode: number };
      error.statusCode = 410;
      throw error;
    }
    deliveries.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload), options });
    return { statusCode: 201 };
  };
  const now = Date.now();
  const device = (id: string, overrides: Record<string, unknown> = {}) => fx.app.store.put("mobile_devices", {
    id, name: id, tokenHash: "0".repeat(64), createdAt: now, lastSeenAt: now, expiresAt: now + 86_400_000, ...overrides
  });
  const subscription = (id: string, deviceId: string, endpoint: string) => fx.app.store.put("push_subscriptions", {
    id, deviceId, endpoint, keys: { p256dh: "test-public-key", auth: "test-auth-secret" }, createdAt: now
  });
  const run = (id: string, kind: Run["kind"]) => fx.app.store.put("runs", {
    id, sessionId: "push-session", agentId: "assistant", providerId: "test", model: "test-model", kind,
    status: "running", input: "推送测试输入", output: "", error: "", steps: 0, tokens: 0, cost: 0,
    startedAt: now, endedAt: 0, checkpoint: [], pending: [], agent: {}, provider: {}, settings: {},
    nodeIndex: 0, nodeResults: {}, citations: []
  });
  const waitFor = async (predicate: () => boolean, timeout = 2000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error("push delivery timeout");
  };
  try {
    device("active-phone");
    device("expired-phone", { expiresAt: now - 1 });
    device("revoked-phone", { revokedAt: now });
    subscription("live", "active-phone", "https://push.example.invalid/live");
    subscription("gone", "active-phone", "https://push.example.invalid/gone");
    subscription("expired", "expired-phone", "https://push.example.invalid/expired");
    subscription("revoked", "revoked-phone", "https://push.example.invalid/revoked");
    run("push-main", "chat");
    run("push-subtask", "subtask");

    fx.app.store.event("push-main", "approval.request", { tool: "builtin_write_file" });
    await waitFor(() => deliveries.length === 1);
    assert.equal(deliveries[0].endpoint, "https://push.example.invalid/live");
    assert.equal(deliveries[0].options.urgency, "high");
    assert.match(deliveries[0].payload.title, /等待审批/);
    assert.equal(deliveries[0].payload.data.kind, "approval");
    assert.equal(deliveries[0].payload.data.sessionId, "push-session");
    assert.equal(fx.app.store.get("push_subscriptions", "gone"), undefined, "404/410 的失效订阅要清理");
    assert.equal(fx.app.store.get("push_subscriptions", "expired"), undefined, "过期设备不能继续收到任务内容");
    assert.equal(fx.app.store.get("push_subscriptions", "revoked"), undefined, "撤销设备不能继续收到任务内容");

    const main = fx.app.store.require<Run>("runs", "push-main");
    main.status = "completed";
    main.output = "任务已经完成";
    fx.app.store.put("runs", main);
    fx.app.store.event("push-main", "run.end", { status: "completed" });
    await waitFor(() => deliveries.length === 2);
    assert.match(deliveries[1].payload.title, /任务完成/);
    assert.equal(deliveries[1].payload.body, "任务已经完成");
    assert.equal(deliveries[1].options.urgency, "normal");

    fx.app.store.event("push-subtask", "run.end", { status: "completed" });
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(deliveries.length, 2, "子智能体结束不应打扰手机");
  } finally {
    webpush.sendNotification = originalSend;
    await fx.close();
  }
});

test("目录健康度：从回执聚合调用次数、失败率与平均耗时，失败的调用也算数", async () => {
  const fx = await fixture("tool"); try {
    const run = (await fx.request("/chat", "POST", { message: "写文件" })).data;
    await fx.wait(run.id);
    const approval = fx.app.store.list("approvals")[0];
    await fx.request(`/runs/${run.id}/approve`, "POST", { approvalId: approval.id, decision: "approved" });
    await fx.wait(run.id);
    const catalog = (await fx.request("/capabilities")).data;
    const write = catalog.tools.find((tool: any) => tool.id === "builtin.write_file");
    assert.equal(write.health.calls, 1); assert.equal(write.health.failures, 0);
    assert.equal(write.health.failureRate, 0); assert.ok(write.health.avgMs >= 0);
    assert.ok(write.health.lastUsedAt > 0, "用过就要有最后使用时间");
    assert.equal(catalog.sources.find((item: any) => item.source === "builtin").lastUsedAt, write.health.lastUsedAt, "来源的最近使用取该来源里最新的一次");
    // 读一个不存在的文件必然失败，失败也要进健康度而不是被悄悄丢掉。
    fx.setTool("builtin_read_file", { path: "not-there.txt" });
    const failed = (await fx.request("/chat", "POST", { message: "读文件" })).data;
    await fx.wait(failed.id);
    const after = (await fx.request("/capabilities")).data.tools.find((tool: any) => tool.id === "builtin.read_file");
    assert.equal(after.health.calls, 1); assert.equal(after.health.failures, 1);
    assert.equal(after.health.failureRate, 1);
  } finally { await fx.close(); }
});

test("按来源批量停用：既不下发给模型也不能再执行，且随时可逆", async () => {
  const fx = await fixture("tool"); try {
    // 缺记录时默认启用，所以这里是一次显式关闭。
    assert.equal((await fx.request("/tools/sources/builtin", "POST", { enabled: false })).data.enabled, false);
    assert.equal((await fx.request("/tools/sources/nope", "POST", { enabled: false })).status, 400);
    assert.equal((await fx.request("/tools/sources/builtin", "POST", { enabled: "no" })).status, 400, "enabled 只接受布尔值，字符串不算");
    const catalog = (await fx.request("/capabilities")).data;
    assert.ok(catalog.tools.filter((tool: any) => tool.source === "builtin").every((tool: any) => tool.enabled === false));
    assert.equal(catalog.sources.find((item: any) => item.source === "builtin").enabled, false);
    // 停用后工具定义不再下发，模型拿不到工具，连工具调用与审批都不会发生。
    const off = (await fx.request("/chat", "POST", { message: "写文件" })).data;
    assert.equal((await fx.wait(off.id)).status, "completed");
    assert.equal(fx.app.store.list("receipts").length, 0);
    assert.equal(fx.app.store.list("approvals").length, 0);
    assert.deepEqual(fx.app.runtime.toolNames({ agent: { tools: ["builtin_write_file", "builtin_read_file"] } } as any), []);
    // 恢复来源后立刻可用。
    assert.equal((await fx.request("/tools/sources/builtin", "POST", { enabled: true })).data.enabled, true);
    assert.deepEqual(fx.app.runtime.toolNames({ agent: { tools: ["builtin_write_file"] } } as any), ["builtin_write_file", "builtin_computer_request"]);
    // 已经发出工具调用、还没审批的运行，也不能靠"停用之前就排上队了"继续执行。
    const pending = (await fx.request("/chat", "POST", { message: "写文件" })).data;
    assert.equal((await fx.wait(pending.id)).status, "waiting_approval");
    await fx.request("/tools/sources/builtin", "POST", { enabled: false });
    const approval = fx.app.store.list("approvals")[0];
    await fx.request(`/runs/${pending.id}/approve`, "POST", { approvalId: approval.id, decision: "approved" });
    const refused = await fx.wait(pending.id, ["completed", "failed", "cancelled"]);
    assert.equal(refused.status, "failed");
    assert.match(refused.error, /已在能力目录里停用/);
    assert.equal(fx.app.store.list("receipts").length, 0, "被停用的来源不得留下任何回执");
  } finally { await fx.close(); }
});

test("越权工具被拒后作为 Observation 回喂模型，整轮仍明确失败", async () => {
  const fx = await fixture("tool"); try {
    const agent = (await fx.request("/agents", "POST", {
      name: "只读助手", role: "测试", instructions: "只按授权调用工具。", tools: ["builtin_read_file"], knowledge: false
    })).data;
    fx.setTool("builtin_write_file", { path: "forbidden.txt", content: "不应写入" });
    const created = (await fx.request("/chat", "POST", { message: "写一个文件", agentId: agent.id })).data;
    const run = await fx.wait(created.id, ["completed", "failed"]);
    assert.equal(run.status, "failed");
    assert.match(run.error, /工具授权失败.*未获授此工具权限/);
    const observation = run.checkpoint.find(message => message.role === "tool");
    assert.ok(observation, "拒绝原因必须作为 tool Observation 回到下一轮");
    assert.match(String(observation.content), /未获授此工具权限/);
    assert.equal(existsSync(join(String(run.workspace), "forbidden.txt")), false, "被拒工具绝不能产生副作用");
  } finally { await fx.close(); }
});

test("工具护栏：单轮超上限的调用不执行但逐个回执，同一工具连续失败三次即熔断", async () => {
  const fx = await fixture(); try {
    const created = (await fx.request("/chat", "POST", { message: "护栏测试" })).data;
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);
    const call = (id: string, path: string) => ({ id, type: "function" as const, function: { name: "builtin_read_file", arguments: JSON.stringify({ path }) } });
    const signal = new AbortController().signal;

    // 上限设成 2，一次塞 3 个：第 3 个不执行，但必须回一条 tool 消息——
    // 少回一条，下一轮请求会因为「有 tool_call 没有对应结果」被供应商直接拒掉。
    run.settings = { ...run.settings, maxToolCalls: 2 };
    run.checkpoint = [];
    run.pending = [call("c1", "a.txt"), call("c2", "b.txt"), call("c3", "c.txt")];
    assert.equal(await fx.app.runtime.tools(run, signal), true);
    assert.equal(run.pending.length, 0);
    assert.equal(run.checkpoint.length, 3, "执行的与跳过的都要留下 tool 消息");
    // 跳过的回执在截断时就补上了（排在执行的回执之前），所以按 id 找而不是按下标找：
    // 顺序不影响契约，缺一条才影响——少一条，下一轮请求会被供应商直接拒掉。
    const skipped = run.checkpoint.find(message => message.tool_call_id === "c3")!;
    assert.deepEqual(new Set(run.checkpoint.map(message => message.tool_call_id)), new Set(["c1", "c2", "c3"]));
    assert.equal(JSON.parse(String(skipped.content)).skipped, true);
    assert.equal(fx.app.store.list("intents").length, 2, "跳过的调用不该落调用意图");
    const limit = fx.app.store.trace(run.id).find(event => event.type === "tool.limit");
    assert.deepEqual({ requested: limit?.data.requested, limit: limit?.data.limit, skipped: limit?.data.skipped }, { requested: 3, limit: 2, skipped: 1 });

    // 读不存在的文件必然失败。连续失败到阈值之前照常执行，到阈值之后拒绝执行也不再落意图。
    run.settings = { ...run.settings, maxToolCalls: 8 };
    run.pending = [call("c4", "d.txt")];
    await fx.app.runtime.tools(run, signal);
    assert.equal(run.toolFailures!.builtin_read_file, 3, "两次 + 这一次 = 连续三次失败");
    const before = fx.app.store.list("intents").length;
    run.pending = [call("c5", "e.txt")];
    await fx.app.runtime.tools(run, signal);
    assert.match(String(run.checkpoint.at(-1)!.content), /已连续失败 3 次，本次未执行/);
    assert.equal(fx.app.store.list("intents").length, before, "熔断后不得再落调用意图");
    assert.equal(fx.app.store.trace(run.id).filter(event => event.type === "tool.breaker").length, 1);
    // 连续而不是累计：中间成功一次就清零，偶发失败不会把工具永久拉黑。
    run.toolFailures = { builtin_read_file: 2 };
    run.pending = [call("c6", "result.txt")];
    fx.app.store.put("receipts", { id: run.id + ":" + digest("builtin_read_file", { path: "result.txt" }), runId: run.id, tool: "builtin_read_file", result: { path: "result.txt", content: "ok" }, duration: 1 });
    await fx.app.runtime.tools(run, signal);
    assert.equal(run.toolFailures.builtin_read_file, 0, "成功一次就要把连续失败清零");
  } finally { await fx.close(); }
});

test("工具超时：真的放弃等待，超时不落回执，放宽不得超过工具声明的上限", async () => {
  const fx = await fixture(); try {
    // 先单独验原语：超时判定对不对，不该依赖「这台机器有多快」。
    await assert.rejects(withTimeout("builtin_slow", 5, new Promise(() => {})), (error: unknown) => (error as { code?: string }).code === "TOOL_TIMEOUT");
    assert.equal(await withTimeout("builtin_fast", 50, Promise.resolve("ok")), "ok", "没超时的调用必须照常拿到结果");
    const declared = { timeout: { ms: 5000, max: 15000 } };
    assert.equal(timeoutOf(declared, 0), 5000, "0 表示用工具自己声明的超时");
    assert.equal(timeoutOf(declared, 2000), 2000, "可以整体收紧");
    assert.equal(timeoutOf(declared, 600000), 15000, "放宽也不许超过声明上限");

    const created = (await fx.request("/chat", "POST", { message: "超时测试" })).data;
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);
    const signal = new AbortController().signal;
    // 放一个接近读取上限的大文件：读它实测 5 毫秒上下，1 毫秒的预算等不到结果。
    writeFileSync(join(fx.app.workspace, "big.txt"), "中文字节".repeat(80000));
    const read = (id: string) => ({ id, type: "function" as const, function: { name: "builtin_read_file", arguments: JSON.stringify({ path: "big.txt" }) } });
    run.settings = { ...run.settings, toolTimeoutMs: 1 };
    run.pending = [read("t1")];
    assert.equal(await fx.app.runtime.tools(run, signal), true);
    assert.match(String(run.checkpoint.at(-1)!.content), /执行超过 1 毫秒仍未返回/);
    assert.equal(run.toolFailures!.builtin_read_file, 1, "超时算一次失败，能一起喂给熔断");
    assert.equal(fx.app.store.trace(run.id).filter(event => event.type === "tool.timeout").length, 1);
    assert.equal(fx.app.store.trace(run.id).filter(event => event.type === "tool.result").length, 0, "超时不落回执");
    // 不落回执的后果才是关键：同参数再调一次要真的再执行一次，而不是复用一条「永久超时」。
    run.pending = [read("t2")];
    await fx.app.runtime.tools(run, signal);
    assert.equal(fx.app.store.trace(run.id).filter(event => event.type === "tool.timeout").length, 2, "第二次仍然真的执行了");
    // 目录里显示的是实际生效的超时，不是声明值：全局放宽到 600 秒，读文件也只到它声明的 15000。
    assert.equal((await fx.request("/settings", "PUT", { toolTimeoutMs: 600000 })).status, 200);
    assert.equal((await fx.request("/settings", "PUT", { toolTimeoutMs: 600001 })).status, 400);
    const listed = (await fx.request("/capabilities")).data.tools.find((tool: { name: string }) => tool.name === "builtin_read_file");
    assert.equal(listed.effectiveTimeout, 15000);
  } finally { await fx.close(); }
});

test("工具定义指纹：运行开始时钉一次、写进调用意图，并随定义变化", async () => {
  const fx = await fixture("tool"); try {
    // 用只读工具：默认的写文件会停在审批，根本走不到「落调用意图」那一步。
    // 这一条专门验「被开关挡掉的工具不能算进实际下发集合」，所以先显式关掉命令执行。
    await fx.request("/settings", "PUT", { shell: false });
    fx.setTool("builtin_read_file", { path: "result.txt" });
    const created = (await fx.request("/chat", "POST", { message: "读文件" })).data;
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);
    const pin = fx.app.store.trace(run.id).find(event => event.type === "tools.pin");
    assert.ok(pin, "运行开始要钉一次工具定义指纹");
    assert.equal(pin.data.version, run.toolVersion);
    assert.equal(String(run.toolVersion).length, 16);
    /**
     * 钉的是**当时实际可下发的工具集合**，不是授权表原文。
     * 两者现在会差一条：`builtin_run_command` 已授权，但命令执行被关掉时它不下发——
     * 把授权表原文当成「实际可用」写在这里，就等于声称那条工具当时能用。
     */
    assert.deepEqual(pin.data.tools, fx.app.runtime.toolNames(run), "钉的是当时实际可用的工具集合");
    assert.ok(!pin.data.tools.includes("builtin_run_command"), "命令执行没开时不该出现在下发表里");
    // 调用意图里记的必须是这次运行真用的那一版，而不是一个写死的字符串。
    const intent = fx.app.store.list<{ version: string }>("intents")[0];
    assert.equal(intent.version, run.toolVersion);
    // 指纹要真的跟着定义走：少给一个工具就必须变，否则「版本记录」只是装饰。
    const fewer = fx.app.runtime.toolVersion({ ...run, toolVersion: undefined, agent: { ...run.agent, tools: run.agent.tools.slice(0, 2) } } as Run);
    assert.notEqual(fewer, run.toolVersion);
  } finally { await fx.close(); }
});

test("工具按需加载：首轮只给索引与加载器，加载后下一轮才有该分组的工具", async () => {
  const fx = await fixture(); try {
    const created = (await fx.request("/chat", "POST", { message: "按需加载" })).data;
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);
    const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } });
    const signal = new AbortController().signal;
    const names = () => fx.app.runtime.offeredSchemas(run).map(item => item.function.name);

    // 默认是「按需下发」：22 个工具的全量定义实测 7234 tokens/轮，按需只要一个加载器 + 分组索引（1685）。
    assert.equal(DEFAULT_SETTINGS.toolLoading, "lazy", "默认应当是按需下发，这是每轮省几千 token 的那根管子");
    assert.ok(names().length > 1, "显式选了「全部下发」就该按全部下发走");

    run.settings = { ...run.settings, toolLoading: "lazy" };
    const first = fx.app.runtime.offeredSchemas(run);
    assert.equal(first.length, 1, "按需模式下首轮只有加载器一个工具");
    assert.equal(first[0].function.name, "builtin_tool_load");
    // 索引写进加载器的描述：模型决定「要不要加载」时正看着工具列表，不必另发一条系统消息。
    const enumOf = ((first[0].function.parameters as { properties: { group: { enum?: string[] } } }).properties.group.enum) || [];
    // 只列这个智能体（种子里的通用助手）被授予的分组；
    // 就不该出现在索引里——索引是能力预告，把没授权的工具摆出来等于给了一条「先加载再调用」的绕过路径。
    // 分组顺序跟着注册表走；技能资源是后加的，排在文件那一族后面。
    // 联网检索分组里有「内置官方 API 文档目录」——它离线可用、不需要搜索 Key，所以分组始终在；
    // 组内的 web_search / web_fetch 仍然只在「联网 + 填了搜索 Key」时才真正下发。
    // 命令执行现在默认开启，所以「命令执行」分组也在；联网检索排在子智能体之后（按注册表顺序）。
    assert.deepEqual(enumOf, ["知识检索", "工作区文件", "技能资源", "上传文件", "图像", "代码检查", "命令执行", "电脑控制", "子智能体", "联网检索", "长期记忆", "上下文", "文本与编码"]);
    assert.ok(!enumOf.includes("工具目录"), "不能让模型去加载加载器自己");

    // 加载之前不能调用分组内的工具：模型会收到可纠正的 Observation。
    run.pending = [call("t1", "builtin_read_file", { path: "result.txt" })];
    assert.equal(await fx.app.runtime.tools(run, signal), true);
    assert.match(String(run.checkpoint.at(-1)!.content), /这一组的工具定义还没加载/);
    assert.equal(run.toolAuthorizationError, undefined, "未加载分组是可恢复错误，不判死整轮");

    // 加载不存在的分组要明确报错，而不是静默成功——静默成功会让模型以为自己拿到了工具。
    run.pending = [call("t2", "builtin_tool_load", { group: "不存在的分组" })];
    await fx.app.runtime.tools(run, signal);
    assert.match(String(run.checkpoint.at(-1)!.content), /没有「不存在的分组」/);

    run.pending = [call("t3", "builtin_tool_load", { group: "工作区文件" })];
    await fx.app.runtime.tools(run, signal);
    assert.match(String(run.checkpoint.at(-1)!.content), /builtin_read_file/);
    const after = names();
    assert.ok(after.includes("builtin_read_file") && after.includes("builtin_write_file"), "加载后下一轮才出现该分组的工具");
    assert.ok(!after.includes("builtin_memory_search"), "没加载的分组不该出现在下发里");
    assert.match(first[0].function.description, /工作区文件/, "索引里要标出已加载");
    assert.match(fx.app.runtime.offeredSchemas(run)[0].function.description, /工作区文件（4 个）· 已加载/);
    assert.equal(fx.app.store.trace(run.id).filter(event => event.type === "tools.load").length, 1);

    // 加载之后就能真的调用，且照常落调用意图。
    run.pending = [call("t4", "builtin_read_file", { path: "result.txt" })];
    await fx.app.runtime.tools(run, signal);
    assert.equal(run.pending.length, 0);
    assert.ok(fx.app.store.list<{ tool: string }>("intents").some(item => item.tool === "builtin_read_file"));
  } finally { await fx.close(); }
});

/**
 * 任务路由的第一层：**先看这一轮是什么活**，再看能力，最后才比速度。
 *
 * 真机上的反例：问「今天发生什么事了」，旧版按窗口挑中一个小模型，而工具还在按需加载里，
 * 它没去加载，1.3 秒后回了一句「我无法提供实时新闻」。这条用例把分类与取舍固定下来。
 */
test("Auto 任务路由：先看任务与能力，速度只做次要项", () => {
  const research = classifyTask("今天发生什么事了");
  assert.equal(research.kind, "research");
  assert.equal(research.needsFreshInfo, true);
  assert.equal(research.needsTools, true, "查最新信息必须给工具");
  assert.equal(classifyTask("帮我写一个贪吃蛇网页").kind, "code");
  assert.equal(classifyTask("这张图里写了什么", { images: 1 }).kind, "vision");
  assert.equal(classifyTask("你好").kind, "chat");
  assert.equal(classifyTask("帮我画一张赛博朋克风格的海报").needsImage, true);
  const docs = classifyTask("DeepSeek 的官方 API 文档和价格页在哪");
  assert.equal(docs.needsDocs, true, "文档/价目问题要命中内置目录");
  assert.equal(docs.needsTools, true, "要先加载目录工具");

  const base = { createdAt: 1, updatedAt: 1, keyEnv: "", inputPrice: 0, outputPrice: 0, enabled: true, builtin: true };
  const providers = [
    { ...base, id: "small", name: "小模型", baseUrl: "https://a.example", model: "glm-4-9b", capabilities: ["chat"], contextWindow: 131072 },
    { ...base, id: "multimodal", name: "多模态", baseUrl: "https://b.example", model: "agnes-3.0-flash", capabilities: ["chat", "vision"], contextWindow: 512000 }
  ] as Provider[];
  // 小模型实测更快，但查最新信息时：会调工具、窗口大、能看图的端点仍然该排第一。
  const ranked = rankProviders(providers, research, { small: { id: "small", latencyMs: 400, samples: 9, failures: 0, lastAt: 1 } });
  assert.equal(ranked[0].provider.id, "multimodal");
  // 带图不再强制主模型会看图：原始图由独立 OCR/视觉链路读成文字，主模型只需要足够大的文字窗口。
  const vision = rankProviders(providers, classifyTask("看看这张截图", { images: 1 }), {});
  assert.deepEqual(vision.map(item => item.provider.id), ["multimodal", "small"]);
});

/**
 * 任务路由的第二层：工具**提前**摆到模型面前。
 *
 * 用户报的现象是「auto 模型太傻了，不会用工具」；实测五个端点在被直接授予工具时都会调用，
 * 所以问题出在按需加载只给了加载器。这条用例盯的是第一轮请求里到底有没有 builtin_web_search。
 */
test("Auto 把工具提前摆到模型面前：查最新信息时第一轮就能看到联网搜索", async () => {
  const fx = await fixture();
  const previous = process.env.NEXCORE_SEARCH_KEY;
  process.env.NEXCORE_SEARCH_KEY = "search-key-for-routing-test";
  try {
    // 联网授权默认是关的（隐私闸门）；这条用例要验的是「授权之后工具有没有提前摆出来」。
    fx.app.store.put("settings", { ...fx.app.store.settings(), toolLoading: "lazy", network: true });
    const free = (await fx.request("/providers", "POST", {
      name: "Agnes 免费", baseUrl: `http://127.0.0.1:${fx.port}/v1`, model: "agnes-3.0-flash",
      inputPrice: 0, outputPrice: 0, capabilities: ["chat", "vision"], contextWindow: 512000
    })).data;
    const run = (await fx.request("/chat", "POST", { message: "今天发生什么事了", providerId: FREE_AUTO })).data;
    assert.equal(run.providerId, free.id, "查最新信息要挑会调工具、窗口大的免费模型");
    assert.equal(run.route.kind, "research");
    assert.ok(run.toolGroups.includes("联网检索"), "联网分组要提前加载，不能等弱模型自己去点加载器");
    const event = fx.app.store.trace(run.id).find(item => item.type === "route.auto");
    assert.equal(event?.data.kind, "research");
    assert.ok(Array.isArray(event?.data.ranking) && event!.data.ranking.length, "为什么选它要能查到");
    await fx.wait(run.id);
    assert.ok(fx.toolsSeen().some(names => names.includes("builtin_web_search")), "第一轮请求就要带上网搜索工具");
  } finally {
    if (previous === undefined) delete process.env.NEXCORE_SEARCH_KEY;
    else process.env.NEXCORE_SEARCH_KEY = previous;
    await fx.close();
  }
});

test("纯计算工具：实现表与注册表一一对应，全部只读零风险且分组不超十个", async () => {
  const fx = await fixture(); try {
    const all = (await fx.request("/capabilities")).data.tools;
    // 能被工具箱直调的就是注册表里标了 toolbox 的那些。按标记筛而不是按分组名筛：
    // 分组名是给人看的标签，以后有人把带副作用的工具挪进同一分组，按分组筛会漏掉。
    const tools = all.filter((tool: any) => tool.toolbox);
    assert.equal(tools.length, 8, "纯计算工具共 8 个");
    assert.deepEqual([...new Set(tools.map((tool: any) => tool.group))], ["文本与编码"]);
    for (const tool of tools) {
      // 注册表里声明了、实现表里却没有的工具会静默走到文件工具分支，所以这里逐个点名核对。
      assert.equal(typeof computeOf(tool.name), "function", `${tool.name} 缺少纯计算实现`);
      assert.equal(tool.scope, "只读"); assert.equal(tool.risk, 0); assert.equal(tool.approval, false);
      assert.ok(tool.returns.length > 0 && tool.costHint.length > 0, "返回契约与成本提示都要声明");
      assert.equal(tool.parameters.additionalProperties, false);
    }
    const random = tools.find((tool: any) => tool.id === "builtin.random");
    assert.equal(random.sensitive, true, "生成令牌的工具必须标明结果不落盘");
    assert.equal(random.idempotent, false, "同一参数再调一次要重新生成，不能标成幂等");
    assert.equal(random.scriptable, false, "一次性秘密不进脚本调用面");
    // 口令生成已拆成独立工具：随机工具只留令牌与 UUID，参数表不再被 kind 牵着走。
    assert.deepEqual(random.parameters.properties.kind.enum, ["token", "uuid"]);
    const password = tools.find((tool: any) => tool.id === "builtin.password");
    assert.equal(password.sensitive, true); assert.equal(password.idempotent, false); assert.equal(password.scriptable, false);
    assert.deepEqual(password.parameters.required, [], "全部参数都有默认值，不强制调用方先填一遍");
    assert.deepEqual(password.parameters.properties.charset.enum, ["默认", "纯字母数字", "扩展符号"]);
    assert.equal(tools.find((tool: any) => tool.id === "builtin.text_stats").sensitive, false);
    assert.equal(tools.find((tool: any) => tool.id === "builtin.jwt").sensitive, true, "JWT 本身就是凭据，入参与结果都不能落盘");
    // 19.2：分组优先，每个分组不超过 10 个工具（R-15 工具面膨胀的缓解措施）。
    const groups = new Map<string, number>();
    for (const tool of all) groups.set(tool.group, (groups.get(tool.group) || 0) + 1);
    for (const [group, count] of groups) assert.ok(count <= 10, `分组 ${group} 有 ${count} 个工具，超过 19.2 的十个上限`);
  } finally { await fx.close(); }
});

test("强密码生成器：每类字符至少一个、排除易混字符，短口令如实标弱", async () => {
  const fx = await fixture(); try {
    const call = (args: Record<string, unknown>) => fx.request("/toolbox/builtin_password", "POST", args);
    const one = (await call({ length: 8, count: 20 })).data.result;
    assert.equal(one.count, 20); assert.equal(one.length, 8);
    assert.equal(one.charset, "默认"); assert.equal(one.alphabet, 69);
    assert.equal(one.classes, "小写 + 大写 + 数字 + 符号");
    // 类别保证就是这个工具存在的理由：均匀随机采样下 20 位里约 8.6% 一个数字都不出，
    // 那种口令会被站点的复杂度校验拒掉，用户拿到的是「生成成功但用不了」。
    const all = one.items.concat((await call({ length: 8, count: 20 })).data.result.items);
    for (const item of all) {
      assert.equal(item.length, 8);
      assert.match(item, /[a-z]/); assert.match(item, /[A-Z]/); assert.match(item, /[0-9]/); assert.match(item, /[!@#$%^&*\-_=+]/);
      // l/1/I/O/0 抄错一个字符比少两个字符位更麻烦，一个都不该出现。
      assert.doesNotMatch(item, /[l1IO0]/);
    }
    assert.equal(new Set(all).size, all.length, "同参数连续生成不能出现重复");
    // 熵按字符集大小与长度算，强度分档要跟着走，不能不管多长都说「强」。
    assert.equal(one.entropy, Math.round(8 * Math.log2(69)));
    assert.equal(one.strength, "偏弱");
    assert.equal((await call({ length: 12 })).data.result.strength, "中等");
    assert.equal((await call({ length: 20 })).data.result.strength, "很强");
    // 爆破时间必须随长度变，短口令要给出难看的数字——把 8 位说成「很安全」才是真的危险。
    assert.match(one.crackTime, /分钟/);
    assert.match((await call({ length: 20 })).data.result.crackTime, /远超宇宙年龄/);
    assert.match(one.caveat, /复用/, "强度再高也要说清复用与钓鱼才是现实风险");
    // 字符集可选：老系统不认符号，就得给得出纯字母数字。
    const plain = (await call({ length: 20, charset: "纯字母数字" })).data.result;
    assert.equal(plain.alphabet, 57); assert.doesNotMatch(plain.items[0], /[^A-Za-z0-9]/);
    assert.equal((await call({ length: 20, charset: "扩展符号" })).data.result.alphabet, 85);
    // 参数按注册表校验：越界与未声明的字符集都直接报错，不静默取默认值。
    assert.equal((await call({ length: 7 })).status, 400);
    assert.equal((await call({ length: 129 })).status, 400);
    assert.equal((await call({ length: 20.5 })).status, 400);
    assert.equal((await call({ length: 20, charset: "乱写" })).status, 400);
    // 声明成 number 的参数不接受字符串，哪怕它是可选参数——校验只看「给没给值」，不看「必不必填」。
    const typed = await call({ length: "20" });
    assert.equal(typed.status, 400); assert.match(typed.error.message, /length 须为数值/);
    // 界面上没填的可选字段送的是空字符串，那必须等于「没提供」而不是「类型不对」——
    // 这条就是浏览器里踩到的那个 400：只放宽了校验、没处理空串，表单直接跑不动。
    const form = (await call({ length: 16, count: "", charset: "纯字母数字" })).data.result;
    assert.equal(form.count, 1); assert.equal(form.length, 16); assert.equal(form.charset, "纯字母数字");
    // 不传参数就走默认：20 位、1 个、默认字符集。
    const bare = (await call({})).data.result;
    assert.equal(bare.length, 20); assert.equal(bare.count, 1); assert.equal(bare.charset, "默认");
  } finally { await fx.close(); }
});

test("JWT 查看器：只解码不验签，过期与算法都如实标出", async () => {
  const fx = await fixture(); try {
    const call = (token: string) => fx.request("/toolbox/builtin_jwt", "POST", { token });
    const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    // 手工拼一个令牌：签名段是假的，因为工具本来就不验签——测试也要证明它没有假装验过。
    const token = `${base64({ alg: "HS256", typ: "JWT" })}.${base64({ sub: "u-1", iat: 1700000000, exp: 1700003600, nbf: 1700000000 })}.${base64({ 假: "签名" })}`;
    const result = (await call(token)).data.result;
    assert.equal(result.algorithm, "HS256");
    assert.deepEqual(result.payload, { sub: "u-1", iat: 1700000000, exp: 1700003600, nbf: 1700000000 });
    assert.equal(result.issuedAt, "2023-11-14T22:13:20.000Z");
    assert.equal(result.expiresAt, "2023-11-14T23:13:20.000Z");
    assert.equal(result.expired, true, "过期时间早于现在就要标成已过期");
    assert.match(result.caveat, /未验证签名/, "必须说清解码成功不等于令牌有效");
    assert.equal((await call("不是令牌")).status, 400);
    assert.equal((await call("aaa.bbb")).status, 400, "两段的不是 JWT");
    assert.equal((await call("!!!.@@@.###")).status, 400);
    // JWT 是凭据：工具箱调用照样落回执（能力目录的健康度要看得见），但成功结果必须脱敏。
    // 失败的调用也会各落一条回执，所以这里按集合断言，不假设只存在一条。
    const receipts = fx.app.store.list("receipts").filter((row: any) => row.tool === "builtin_jwt");
    assert.ok(receipts.length >= 1, "工具箱调用也要落回执，否则能力目录看不到使用情况");
    assert.equal(JSON.stringify(receipts).includes("u-1"), false, "载荷不能留在可导出的回执里");
    assert.ok(receipts.some((row: any) => String(row.result?.note || "").includes("未写入回执与运行轨迹")), "成功结果必须脱敏");
  } finally { await fx.close(); }
});

test("工具箱直调：不建运行、参数按注册表校验，来源停用后一并关闭", async () => {
  const fx = await fixture(); try {
    const runs = fx.app.store.list("runs").length;
    const stats = (await fx.request("/toolbox/builtin_text_stats", "POST", { text: "第一行 hello world\n第二行，中文测试。\n\n第三段。" })).data;
    assert.equal(stats.tool, "builtin_text_stats");
    assert.equal(stats.result.characters, 31); assert.equal(stats.result.han, 13);
    assert.equal(stats.result.words, 2); assert.equal(stats.result.lines, 4); assert.equal(stats.result.paragraphs, 2);
    assert.ok(stats.duration >= 0);
    assert.equal(fx.app.store.list("runs").length, runs, "工具箱不建运行记录");
    // 参数按注册表校验：枚举值没声明就报错，不按默认值猜。
    assert.equal((await fx.request("/toolbox/builtin_text_convert", "POST", { text: "abc", operation: "乱写" })).status, 400);
    assert.equal((await fx.request("/toolbox/builtin_text_stats", "POST", { text: "x", 未声明: 1 })).status, 400);
    // 必填参数单独判：上面那轮校验只在「给了值」时生效，不给值就什么都不做。
    assert.equal((await fx.request("/toolbox/builtin_hash", "POST", { text: "x" })).status, 400, "缺必填参数要报错");
    assert.equal((await fx.request("/toolbox/builtin_text_stats", "POST", {})).status, 400);
    // 文件写入类工具不能从这条路径进来，否则工具箱就是一条绕过审批的写文件通道。
    assert.equal((await fx.request("/toolbox/builtin_write_file", "POST", { path: "a.txt", content: "x" })).status, 403);
    assert.equal((await fx.request("/toolbox/builtin_nope", "POST", {})).status, 403);
    // 校验失败是用户填错，不该记进工具自己的失败率。
    const health = (await fx.request("/capabilities")).data.tools.find((tool: any) => tool.id === "builtin.text_stats");
    assert.equal(health.health.calls, 1); assert.equal(health.health.failures, 0);
    // 停用内置来源后工具箱一并关闭——否则那个开关只是把工具从模型面前藏起来，而不是真的关掉。
    await fx.request("/tools/sources/builtin", "POST", { enabled: false });
    assert.equal((await fx.request("/toolbox/builtin_text_stats", "POST", { text: "abc" })).status, 403);
    await fx.request("/tools/sources/builtin", "POST", { enabled: true });
    assert.equal((await fx.request("/toolbox/builtin_text_stats", "POST", { text: "abc" })).status, 200);
  } finally { await fx.close(); }
});

test("纯计算工具的返回：哈希编码、JSON 与时间戳按声明返回，坏输入明确报错", async () => {
  const fx = await fixture(); try {
    const call = (name: string, args: Record<string, unknown>) => fx.request(`/toolbox/${name}`, "POST", args);
    const sha = await call("builtin_hash", { text: "hello", operation: "sha256" });
    assert.equal(sha.data.result.result, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
    assert.equal(sha.data.result.note, "");
    // md5/sha1 照常可用，但必须说明它不可用于签名，不能默默给出一个"安全"的印象。
    assert.match((await call("builtin_hash", { text: "hello", operation: "md5" })).data.result.note, /不可用于口令存储或签名/);
    assert.equal((await call("builtin_hash", { text: "aGVsbG8=", operation: "base64Decode" })).data.result.result, "hello");
    assert.equal((await call("builtin_hash", { text: "%E4%B8%AD%E6%96%87", operation: "urlDecode" })).data.result.result, "中文");
    assert.equal((await call("builtin_hash", { text: "中文 空格", operation: "url" })).data.result.result, "%E4%B8%AD%E6%96%87%20%E7%A9%BA%E6%A0%BC");
    assert.equal((await call("builtin_hash", { text: "!!!", operation: "base64Decode" })).status, 400);
    assert.equal((await call("builtin_hash", { text: "a", operation: "base64Decode" })).status, 400, "长度 1 mod 4 的 Base64 不能静默解成空串");
    assert.equal((await call("builtin_hash", { text: "YWJj+_==", operation: "base64Decode" })).status, 400, "标准 Base64 与 URL-safe 字符不能混用");
    assert.equal((await call("builtin_hash", { text: "%zz", operation: "urlDecode" })).status, 400);
    const pretty = await call("builtin_json", { text: '{"a":[1,2]}', mode: "pretty" });
    assert.equal(pretty.data.result.result, '{\n  "a": [\n    1,\n    2\n  ]\n}');
    assert.equal(pretty.data.result.shape, "对象 · 1 个键");
    assert.equal((await call("builtin_json", { text: "[1,2,3]", mode: "minify" })).data.result.result, "[1,2,3]");
    // 解析失败要定位到行列，只说"JSON 无效"对排查没有帮助。
    const broken = await call("builtin_json", { text: '{\n  "a": 1,\n}', mode: "pretty" });
    assert.equal(broken.status, 400);
    assert.match(broken.error.message, /JSON 解析失败：第 \d+ 行第 \d+ 列附近/);
    const stamp = await call("builtin_timestamp", { value: "1700000000", timezone: "Asia/Shanghai" });
    assert.equal(stamp.data.result.seconds, 1700000000);
    assert.equal(stamp.data.result.milliseconds, 1700000000000);
    assert.equal(stamp.data.result.iso, "2023-11-14T22:13:20.000Z");
    assert.match(stamp.data.result.zoned, /2023\/11\/15 06:13:20/);
    assert.equal(stamp.data.result.weekday, "星期三");
    // 13 位按毫秒、10 位按秒，不区分的话 1700000000 会被读成 1970 年。
    assert.equal((await call("builtin_timestamp", { value: "1700000000000" })).data.result.seconds, 1700000000);
    assert.equal((await call("builtin_timestamp", { value: "2024-02-29" })).status, 200, "闰日必须有效");
    assert.equal((await call("builtin_timestamp", { value: "2026-02-31" })).status, 400, "不存在的日期不能被 Date 静默滚到 3 月");
    assert.equal((await call("builtin_timestamp", { value: "不是时间" })).status, 400);
    assert.equal((await call("builtin_timestamp", { value: "1700000000", timezone: "Mars/Olympus" })).status, 400);
    assert.equal((await call("builtin_text_convert", { text: "b\na\nb", operation: "sortDedupe" })).data.result.result, "a\nb");
    assert.equal((await call("builtin_text_convert", { text: "ＡＢＣ　全角", operation: "halfwidth" })).data.result.result, "ABC 全角");
    assert.equal((await call("builtin_text_convert", { text: "a\n\n\n\nb", operation: "collapse" })).data.result.result, "a\n\nb");
    assert.equal((await call("builtin_text_convert", { text: "a\r\n\r\n\r\n\r\nb", operation: "collapse" })).data.result.result, "a\n\nb", "Windows 换行也要先归一化，不能留下反斜杠 r");
  } finally { await fx.close(); }
});

test("非幂等工具不复用回执，幂等工具仍然复用", async () => {
  const fx = await fixture(); try {
    const created = (await fx.request("/chat", "POST", { message: "先跑一轮" })).data;
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);
    run.agent = { ...run.agent, tools: ["builtin_random", "builtin_kb_search"] };
    // 同一轮里两次完全相同的调用。生成口令是非幂等的，必须各自执行；
    // 若沿用「按参数摘要无条件复用回执」，第二次会直接返回上一次那个口令。
    const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } });
    run.pending = [call("c1", "builtin_random", { kind: "token", length: 24 }), call("c2", "builtin_random", { kind: "token", length: 24 })];
    await fx.app.runtime.tools(run, new AbortController().signal);
    const items = run.checkpoint.filter(message => message.role === "tool").map(message => JSON.parse(String(message.content)).result.items[0]);
    assert.equal(items.length, 2);
    assert.notEqual(items[0], items[1], "两次调用必须真的各自生成，不能把上一次的结果当成缓存复用");
    assert.equal(fx.app.store.trace(run.id).filter(event => event.type === "tool.reused").length, 0);
    assert.equal(fx.app.store.list("receipts").filter((row: any) => row.tool === "builtin_random").length, 1, "同一参数摘要只留一条回执");
    // 幂等工具反过来：同样的检索不该跑两遍。
    run.pending = [call("c3", "builtin_kb_search", { query: "测试" }), call("c4", "builtin_kb_search", { query: "测试" })];
    await fx.app.runtime.tools(run, new AbortController().signal);
    assert.equal(fx.app.store.trace(run.id).filter(event => event.type === "tool.reused").length, 1, "幂等工具的相同调用仍然复用回执");
  } finally { await fx.close(); }
});

test("生成的口令不落回执也不落轨迹，但本次调用者拿到真值", async () => {
  const fx = await fixture("tool"); try {
    const agent = (await fx.request("/agents", "POST", { name: "口令助手", role: "测试", instructions: "按用户要求调用工具。", tools: ["builtin_password"], knowledge: false })).data;
    fx.setTool("builtin_password", { length: 24 });
    const created = (await fx.request("/chat", "POST", { message: "生成一个口令", agentId: agent.id })).data;
    await fx.wait(created.id);
    const receipt = fx.app.store.list<any>("receipts").find(row => row.tool === "builtin_password");
    assert.equal(receipt.result.redacted, true, "回执里不能留口令原文");
    assert.equal(receipt.result.items, undefined);
    const traced = fx.app.store.trace(created.id).filter(event => event.type === "tool.result");
    assert.equal(traced.length, 1);
    assert.ok(!JSON.stringify(traced[0].data).includes("items"), "运行轨迹里不得出现生成结果");
    // 脱敏只作用于要落盘的那一份：本轮模型必须拿到真值，否则这个工具对它就没有意义。
    const delivered = fx.toolResultMessages().map(content => {
      try { return JSON.parse(content) as { tool?: string; result?: { items?: string[] } }; } catch { return {}; }
    }).find(payload => payload.tool === "builtin_password");
    assert.equal(delivered?.result?.items?.length, 1);
    assert.equal(delivered?.result?.items?.[0]?.length, 24);
    const persisted = fx.app.store.require<Run>("runs", created.id).checkpoint.find(message => message.role === "tool");
    const persistedPayload = JSON.parse(String(persisted!.content));
    assert.equal(persistedPayload.result.redacted, true, "SQLite 里的 checkpoint 不能保存口令原文");
    const persistedCall = fx.app.store.require<Run>("runs", created.id).checkpoint.find(message => message.role === "assistant" && message.tool_calls?.some(call => call.function.name === "builtin_password"));
    assert.match(String(persistedCall?.tool_calls?.[0].function.arguments), /redacted/, "敏感工具参数同样不能持久化");
    const pendingRun = fx.app.store.require<Run>("runs", created.id);
    pendingRun.pending = [{ id: "pending-secret", type: "function", function: { name: "builtin_password", arguments: JSON.stringify({ length: 24 }) } }];
    fx.app.runtime.save(pendingRun);
    assert.match(pendingRun.pending[0].function.arguments, /length/, "内存里的待执行调用必须保留，模型仍能继续执行");
    assert.match(fx.app.store.require<Run>("runs", created.id).pending[0].function.arguments, /redacted/, "待执行队列也不能把敏感参数写进数据库");
    // 回执仍然计入健康度，不会因为脱敏就变成"没调用过"。
    const health = (await fx.request("/capabilities")).data.tools.find((tool: any) => tool.id === "builtin.password").health;
    assert.equal(health.calls, 1); assert.equal(health.failures, 0);
  } finally { await fx.close(); }
});

test("哈希工具的待处理秘密不落库，导出备份递归脱敏", async () => {
  const fx = await fixture("tool"); try {
    const secret = ["sk", "testOnlyCredential1234567890abcdef"].join("-");
    const agent = (await fx.request("/agents", "POST", {
      name: "哈希助手", role: "测试", instructions: "按用户要求调用工具。", tools: ["builtin_hash"], knowledge: false
    })).data;
    fx.setTool("builtin_hash", { text: secret, operation: "sha256" });
    const created = (await fx.request("/chat", "POST", { message: `计算这个凭据 ${secret}`, agentId: agent.id })).data;
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);
    assert.match(JSON.stringify(run.checkpoint), /redacted/, "待处理秘密的参数不能写进检查点");
    assert.equal(JSON.stringify(fx.app.store.list("intents")).includes(secret), false, "调用意图不能保留明文");
    const exported = await (await fetch(fx.base + "/api/export", {
      headers: { Authorization: "Bearer " + fx.app.sessionToken }
    })).text();
    assert.equal(exported.includes(secret), false, "消息、运行与工具过程里的秘密必须在导出边界统一脱敏");
    assert.match(exported, /<redacted>/);
  } finally { await fx.close(); }
});

test("内置预设与模型目录：预设不带密钥也不带单价，本机端口探测不受隐私模式限制，模型列表可实时拉取", async () => {
  const fx = await fixture();
  try {
    const presets = (await fx.request("/providers/presets")).data;
    assert.ok(presets.length >= 8, "预设目录要有内容");
    assert.ok(presets.some((item: any) => item.local), "要有本机推理预设");
    assert.ok(presets.some((item: any) => !item.local), "要有云端供应商预设");
    for (const item of presets) {
      const json = JSON.stringify(item);
      // 全产品唯一预置密钥的地方是内置 Agnes 入口（builtin.ts），这条边界不能被「方便」磨掉。
      assert.ok(!json.includes("sk-"), `${item.id} 的预设里不该出现密钥`);
      assert.ok(!/"apiKey"|"key"|"secret"/.test(json), `${item.id} 的预设不该有密钥字段`);
      // 单价不预填：预设里写 0 会被当成「这个模型免费」，预算护栏少算而用户看不出来。
      assert.equal(item.inputPrice, undefined, `${item.id} 不该预填输入单价`);
      assert.equal(item.outputPrice, undefined, `${item.id} 不该预填输出单价`);
      assert.ok(item.baseUrl && item.name && item.docs, `${item.id} 要有地址、名称与官网链接`);
    }

    // 隐私模式默认关闭（settings.network=false），本机端口探测必须照常可用：
    // 它探的是 127.0.0.1，正是隐私模式要保护的那台机器自己。
    assert.equal(fx.app.store.settings().network, false, "这条断言的前提是默认不开外部网络");
    const probe = await fx.request("/providers/probe", "POST", {});
    assert.equal(probe.status, 200);
    assert.equal(probe.data.length, 7, "七个常见本机端口都要探到");
    for (const item of probe.data) {
      assert.equal(typeof item.reachable, "boolean");
      assert.ok(Array.isArray(item.models), "可达时要能给出模型名数组");
      assert.ok(item.name && item.baseUrl);
    }

    // 实时拉取模型列表（8.2 的第二优先级）：借 fixture 的上游当供应商，应当回它声明的模型名。
    const models = await fx.request("/providers/models", "POST", { baseUrl: `http://127.0.0.1:${fx.port}/v1` });
    assert.equal(models.status, 200);
    assert.deepEqual(models.data, ["test-model"], "应当回上游 /models 声明的模型名");

    // 边界与既有口径一致：远程 http 仍然被拒（必须 https），本地 127.0.0.1 才允许 http。
    assert.notEqual((await fx.request("/providers/models", "POST", { baseUrl: "http://example.com/v1" })).status, 200);
    assert.notEqual((await fx.request("/providers/models", "POST", { baseUrl: "不是地址" })).status, 200);
  } finally { await fx.close(); }
});

test("切换模型时同步供应商窗口，并在运行预算里使用新窗口", async () => {
  const fx = await fixture();
  try {
    fx.setModelContextWindow(131_072);
    const synced = await fx.request(`/providers/${fx.provider.id}/context`, "POST", {});
    assert.equal(synced.status, 200);
    assert.equal(synced.data.provider.contextWindow, 131_072);
    assert.equal(synced.data.provider.contextWindowSource, "metadata");
    assert.match(synced.data.provider.contextWindowSourceLabel, /供应商/);

    const run = (await fx.request("/chat", "POST", { message: "检查窗口同步", providerId: fx.provider.id })).data;
    assert.equal((await fx.wait(run.id)).status, "completed");
    assert.equal(fx.app.runtime.contextDetail(run.id).window, 131_072);
  } finally { await fx.close(); }
});

test("模型窗口解析只认明确窗口字段，并保留手动覆盖优先级", () => {
  const parsed = parseModelContext({
    data: [{
      id: "window-model",
      max_output_tokens: 32_768,
      top_provider: { context_length: "1M" }
    }]
  }, "window-model");
  assert.equal(parsed?.contextWindow, 1_000_000);
  assert.equal(parseModelContext({ data: [{ id: "window-model", max_output_tokens: 32_768 }] }, "window-model"), null, "输出上限不是上下文窗口");
  assert.equal(snapshotModelContext("deepseek-chat")?.contextWindow, 1_048_576);
  const manual = resolveModelContext({
    id: "manual", name: "Manual", baseUrl: "https://example.com/v1", model: "deepseek-chat", keyEnv: "",
    inputPrice: 0, outputPrice: 0, enabled: true, contextWindow: 32_768,
    contextWindowSource: "user", createdAt: 0, updatedAt: 0
  }, 65_536);
  assert.equal(manual.contextWindow, 32_768);
  assert.equal(manual.source, "user");
});

test("图像生成：按 image 能力挑模型、参数形状照官方文档、产物落本机附件表并跟着助手消息走", async () => {
  const fx = await fixture();
  try {
    // 声明 image 能力的供应商指向同一个模拟上游。
    const created = await fx.request("/providers", "POST", { name: "图像模型", baseUrl: `http://127.0.0.1:${fx.port}/v1`, model: "agnes-image-2.5-flash", inputPrice: 0, outputPrice: 0, capabilities: ["image"] });
    assert.equal(created.status, 200);
    assert.deepEqual(created.data.capabilities, ["image"]);
    // 能力是隔离的：图像模型不会被挑去跑对话（按能力挑，不是按名字像不像）。
    assert.equal(fx.app.runtime.provider(undefined, "chat").model, "test-model", "对话仍然挑对话模型");
    assert.equal(fx.app.runtime.provider(undefined, "image").model, "agnes-image-2.5-flash", "图像生成挑图像模型");

    const run = (await fx.request("/chat", "POST", { message: "画一只猫" })).data;
    await fx.wait(run.id);
    const live = fx.app.store.require<Run>("runs", run.id);
    const signal = new AbortController().signal;

    // 走真实工具通道：模型发起调用 → 运行时按 image 能力挑供应商 → 落附件表。
    live.pending = [{ id: "img1", type: "function", function: { name: "builtin_image_generate", arguments: JSON.stringify({ prompt: "一只坐在窗台上的猫，晨光，写实", size: "2K", ratio: "16:9" }) } }];
    assert.equal(await fx.app.runtime.tools(live, signal), true);

    // 参数形状：response_format 必须嵌在 extra_body 里——官方文档专门用 Warning 标了这个坑。
    const sent = fx.imageRequest() as Record<string, any>;
    assert.equal(sent.model, "agnes-image-2.5-flash");
    assert.equal(sent.size, "2K"); assert.equal(sent.ratio, "16:9");
    assert.equal(sent.extra_body.response_format, "b64_json");
    assert.equal(sent.response_format, undefined, "顶层不许出现 response_format");
    assert.equal(sent.extra_body.image, undefined, "没有参考图时不该带 image");

    const result = JSON.parse(String(live.checkpoint.at(-1)!.content)).result;
    assert.ok(result.attachmentId, "要把产物 id 回报给模型，它才知道图在哪");
    const attachment = fx.app.store.require<Record<string, any>>("attachments", result.attachmentId);
    assert.equal(attachment.mime, "image/png", "mime 按字节认出来，不信上游给的 content-type");
    assert.ok(String(attachment.dataUrl).startsWith("data:image/png;base64,"), "图落在本机附件表里，不存上游链接");
    assert.deepEqual(live.artifacts, [result.attachmentId], "产物要记在运行上，否则翻历史就找不到了");
    assert.equal(fx.app.store.trace(live.id).filter(event => event.type === "image.generated").length, 1, "出图要留在轨迹里，费用与时间才有据可查");

    // 图生图：参考图走 extra_body.image，换行与空格分隔都认。
    live.pending = [{ id: "img2", type: "function", function: { name: "builtin_image_generate", arguments: JSON.stringify({ prompt: "改成夜景", reference: "https://example.com/a.png\nhttps://example.com/b.png" }) } }];
    await fx.app.runtime.tools(live, signal);
    assert.deepEqual((fx.imageRequest() as Record<string, any>).extra_body.image, ["https://example.com/a.png", "https://example.com/b.png"]);
    assert.equal((fx.imageRequest() as Record<string, any>).size, "1K", "没指定档位时用 1K");

    // 超过参考图上限明确报错，而不是悄悄丢掉几张让用户以为都用上了。
    live.pending = [{ id: "img3", type: "function", function: { name: "builtin_image_generate", arguments: JSON.stringify({ prompt: "合成", reference: "https://e.com/1.png https://e.com/2.png https://e.com/3.png https://e.com/4.png https://e.com/5.png" }) } }];
    await fx.app.runtime.tools(live, signal);
    assert.match(String(live.checkpoint.at(-1)!.content), /参考图最多 4 张/);
    assert.equal(live.artifacts!.length, 2, "被拒绝的那次不该留下产物");

    // 收尾：产物跟着助手消息一起落库，界面上按 message.attachments 渲染。
    live.output = "画好了。";
    fx.app.runtime.finish(live);
    const messages = fx.app.store.list<Record<string, any>>("messages").filter(item => item.runId === live.id && item.role === "assistant");
    assert.deepEqual(messages.at(-1)!.attachments, live.artifacts, "重新翻这段对话时图还在");
  } finally { await fx.close(); }
});

test("默认模型路由：识图与出图可以各用各的模型，设错能力在写入时就被拒绝", async () => {
  const fx = await fixture();
  const upstream = `http://127.0.0.1:${fx.port}/v1`;
  const add = async (name: string, model: string, capabilities: string[]) =>
    (await fx.request("/providers", "POST", { name, baseUrl: upstream, model, inputPrice: 0, outputPrice: 0, capabilities })).data;
  try {
    // 一个「只会识图」的模型（不声明 chat）：这正是用户想要的拆分——对话用便宜的，识图用强的。
    const recognizer = await add("专用识图", "vision-model", ["vision"]);
    const drawA = await add("出图 A", "image-a", ["image"]);
    const drawB = await add("出图 B", "image-b", ["image"]);
    const chatOnly = await add("只会聊天", "chat-only", ["chat"]);

    // 识图端点：它只声明了 vision，用来「读图」，不参与对话——这正是用户要的分工。
    assert.equal((await fx.request("/settings", "PUT", { visionProvider: recognizer.id })).status, 200);
    /**
     * 带图时**主模型不变**（旧行为会把整轮路由到识图端点，用户选的对话模型直接不参与，
     * 而挑中的端点没配 Key 就是 401）。图片交给识图端点在背后读成文字，注进这一轮的上下文。
     */
    const callsBefore = fx.calls();
    const withImage = (await fx.request("/chat", "POST", { message: "这张图里是什么", attachments: [{ name: "a.png", dataUrl: "data:image/png;base64," + PNG_1X1 }] })).data;
    const imageRun = await fx.wait(withImage.id);
    assert.notEqual(imageRun.providerId, recognizer.id, "主模型不该被换成识图端点");
    assert.ok(fx.calls() > callsBefore + 1, "带图且主模型看不懂图时，要真的额外调一次识图端点");
    assert.match((imageRun.injection || []).join("\n"), /图片证据/, "OCR 与视觉证据要作为文字进上下文");
    assert.ok((imageRun.visionNote || "").length > 0, "描述也要留在运行记录里，便于回看");
    // 纯文本不会触发识图那条路。
    const plainCalls = fx.calls();
    const plain = (await fx.request("/chat", "POST", { message: "纯文本你好" })).data;
    await fx.wait(plain.id);
    assert.notEqual(plain.providerId, recognizer.id, "纯文本当然不走近识图端点");
    assert.equal(fx.calls(), plainCalls + 1, "纯文本只有一次模型调用，不该多一次识图");

    // 出图同理：设了就按设置走，改设置立刻换模型，不必重启。
    assert.equal((await fx.request("/settings", "PUT", { imageProvider: drawA.id })).status, 200);
    assert.equal(fx.app.runtime.provider(fx.app.store.settings().imageProvider, "image").id, drawA.id);
    assert.equal((await fx.request("/settings", "PUT", { imageProvider: drawB.id })).status, 200);
    assert.equal(fx.app.runtime.provider(fx.app.store.settings().imageProvider, "image").id, drawB.id, "改了设置就换模型");

    // 设错能力必须在写入时被挡住：等带图提问那一刻才发现，用户已经贴好图、按了发送。
    const badVision = await fx.request("/settings", "PUT", { visionProvider: chatOnly.id });
    assert.equal(badVision.status, 400);
    assert.match(badVision.error.message, /没有声明「图像理解」能力/);
    const badImage = await fx.request("/settings", "PUT", { imageProvider: chatOnly.id });
    assert.equal(badImage.status, 400);
    assert.match(badImage.error.message, /没有声明「图像生成」能力/);
    // 反过来也要挡：图像生成模型不能当识图默认（vision 与 image 是两件相反的事）。
    assert.equal((await fx.request("/settings", "PUT", { visionProvider: drawA.id })).status, 400);

    // 留空是合法值，表示回到「按能力自动挑」。
    assert.equal((await fx.request("/settings", "PUT", { imageProvider: "" })).status, 200);
    assert.equal(fx.app.store.settings().imageProvider, "");
    assert.equal((fx.app.runtime.provider(undefined, "image").capabilities || []).includes("image"), true, "留空时按能力自动挑");
  } finally { await fx.close(); }
});

test("模型实际返回的推理文本会流式展示并留在历史过程", async () => {
  const fx = await fixture("reasoning");
  try {
    const created = (await fx.request("/chat", "POST", { message: "检查一下" })).data;
    const run = await fx.wait(created.id);
    assert.equal(run.status, "completed");
    assert.equal(run.process?.[0].reasoning, "先检查输入，再回答。");
    const trace = fx.app.store.trace(created.id);
    assert.equal(trace.find(event => event.type === "reasoning.delta")?.data.text, "先检查输入，再回答。");
    const message = fx.app.store.list<Record<string, any>>("messages").find(item => item.runId === created.id && item.role === "assistant");
    assert.equal(message?.process[0].reasoning, "先检查输入，再回答。");
  } finally { await fx.close(); }
});

test("对话过程可见：记下每步的思考时长与工具调用，文件产出带行数与完整路径", async () => {
  const fx = await fixture("tool");
  try {
    // 写文件是 risk 2，要过审批闸门才真的执行——过程记录得覆盖真实链路，不能绕过审批。
    const created = (await fx.request("/chat", "POST", { message: "把结果写到文件里" })).data;
    await fx.wait(created.id, ["waiting_approval"]);
    const approval = fx.app.store.list<Record<string, any>>("approvals").find(item => item.runId === created.id && item.decision === "pending");
    await fx.request(`/runs/${created.id}/approve`, "POST", { approvalId: approval!.id, decision: "approved" });
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);

    // 每一步都留下过程：思考时长（首字延迟）、用时、以及它在调工具前说的那段「计划」。
    assert.ok(run.process?.length, "要留下逐步过程");
    const step = run.process![0];
    assert.equal(step.seq, 1); assert.equal(step.model, "test-model");
    assert.ok(step.duration >= 0 && step.thinking >= 0, "用时与思考时长都要有数");
    // 这一轮模型只发了工具调用、一个字都没说，所以计划是空的——过程面板会如实写「直接发起了工具调用」，
    // 而不是编一句话填进去。真实运行里模型通常会先说一句（「我先看看工作区」），那时它就该出现在这里。
    assert.equal(step.plan, "", "没说话就记空，不编");
    assert.match(run.process!.at(-1)!.plan, /测试回答/, "最后一步的文字（也就是结论）同样要留在过程里");

    const tool = step.tools.find(item => item.tool === "builtin_write_file");
    assert.ok(tool, "写文件要记进过程");
    assert.equal(tool!.ok, true); assert.ok(tool!.duration >= 0);
    assert.match(tool!.summary, /result\.txt/);
    assert.match(tool!.args, /result\.txt/, "入参摘要要能看出写了哪个文件");

    // 文件产出：行数按真实内容算，完整路径给出来用户才能打开。
    const file = tool!.files![0];
    assert.equal(file.path, "result.txt");
    assert.equal(file.added, 1, "「持久化测试产物」是一行");
    assert.equal(file.removed, 0, "写文件工具只允许新建，不假装它删过行");
    assert.equal(file.absolute, join(fx.app.workspace, "result.txt"));
    assert.ok(existsSync(file.absolute), "记下来的完整路径要真的存在");

    // 回答里必须给出路径（用户明确要求）——模型没说就由运行时客观补上。
    const message = fx.app.store.list<Record<string, any>>("messages").filter(item => item.runId === created.id && item.role === "assistant").at(-1);
    assert.match(message!.content, /产出文件：/, "缺路径时要补「产出文件」这一段");
    assert.match(message!.content, /result\.txt/, "补的内容里要有相对路径");
    assert.match(message!.content, /持久化测试产物|完整路径/, "完整路径也要给");
    assert.equal(message!.process.length, run.process!.length, "过程跟着助手消息一起落库，翻历史时看得到");

    // 凭据类工具的入参不进过程记录：它会跟着消息落库、会经 API 返回给界面。
    const live = fx.app.store.require<Run>("runs", created.id);
    live.agent = { ...live.agent, tools: [...live.agent.tools, "builtin_jwt"] };
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl";
    live.pending = [{ id: "t9", type: "function", function: { name: "builtin_jwt", arguments: JSON.stringify({ token: jwt }) } }];
    await fx.app.runtime.tools(live, new AbortController().signal);
    const recorded = live.process!.at(-1)!.tools.find(item => item.tool === "builtin_jwt")!;
    assert.ok(!recorded.args.includes(jwt), "凭据原文不能进过程记录");
    assert.match(recorded.args, /入参未记录/);
  } finally { await fx.close(); }
});

test("失败或中断的任务仍保留助手消息与已写出的文件产物", async () => {
  const fx = await fixture("tool");
  try {
    fx.failAfterCalls(1);
    const created = (await fx.request("/chat", "POST", { message: "先写文件，后续步骤允许失败" })).data;
    await fx.wait(created.id, ["waiting_approval"]);
    const approval = fx.app.store.list<Record<string, any>>("approvals").find(item => item.runId === created.id && item.decision === "pending");
    await fx.request(`/runs/${created.id}/approve`, "POST", { approvalId: approval!.id, decision: "approved" });
    const failed = await fx.wait(created.id, ["failed"]);
    const files = failed.process!.flatMap(step => step.tools.flatMap(tool => tool.files || []));
    assert.equal(files[0]?.path, "result.txt");
    const messages = (await fx.request(`/sessions/${created.sessionId}/messages`)).data;
    const assistant = messages.find((item: any) => item.runId === created.id && item.role === "assistant");
    assert.ok(assistant, "失败任务也要留下助手消息，否则刷新后产物卡消失");
    assert.equal(assistant.process[0].tools[0].files[0].path, "result.txt");
  } finally { await fx.close(); }
});

test("产出路径保证：缺路径就补、已有就不重复；说了没做要点明并留证", async () => {
  const write = { path: "snake.html", absolute: "D:\\workspace\\snake.html", added: 42, removed: 0, bytes: 900 };
  assert.match(withDeliverables("游戏写好了。", [write]), /产出文件：/, "有产出而回答没提路径 → 补一段");
  assert.match(withDeliverables("游戏写好了。", [write]), /snake\.html（完整路径：D:\\workspace\\snake\.html）/);
  assert.equal(withDeliverables("文件在 snake.html，可以打开看看。", [write]), "文件在 snake.html，可以打开看看。", "已经提到路径就不重复");
  // 「说了没做」是真实发生过的：模型回「我直接创建一个贪吃蛇网页游戏」，却一次写文件工具都没调。
  assert.match(withDeliverables("我已经创建了贪吃蛇网页游戏。", []), /本轮没有产生任何文件/);
  assert.match(withDeliverables("文件已写入完成。", []), /那句話不成立|那句话不成立/);
  assert.equal(withDeliverables("今天天气不错。", []), "今天天气不错。", "没声称做事就不要画蛇添足");

  // 运行层面的留证：回答声称写了文件、而本轮一条文件产出都没有 → 轨迹里必须留下证据。
  const fx = await fixture();
  try {
    const created = (await fx.request("/chat", "POST", { message: "随便聊聊" })).data;
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);
    run.output = "我已经创建好了 snake.html。";
    fx.app.runtime.finish(run);
    assert.match(run.output, /本轮没有产生任何文件/);
    assert.ok(fx.app.store.trace(run.id).some(event => event.type === "output.unverified"), "要在轨迹里留下「说了没做」的证据");
  } finally { await fx.close(); }
});

test("工作区：新建对话时选文件夹，文件读写与项目记忆都落在那里", async () => {
  // 必须用 tool 模式：默认模式下的模拟上游不会产生工具调用，测不到「文件写进哪个目录」。
  const fx = await fixture("tool");
  try {
    const project = mkdtempSync(join(tempRoot, "project-"));
    // 目录选择器：不带参数给出「从哪儿开始」，带参数列出子目录。
    const roots = (await fx.request("/fs/browse")).data;
    assert.ok(roots.drives && roots.entries.length > 0, "不带参数时应给出可选的起始位置");
    const listed = (await fx.request("/fs/browse?path=" + encodeURIComponent(tempRoot))).data;
    assert.ok(listed.entries.some((entry: any) => entry.path === project), "应当能列出子目录");
    assert.equal(listed.parent, resolve(tempRoot, ".."));

    // 建会话时就指定工作区；不存在的目录与盘符根目录都要当场拒绝。
    const session = (await fx.request("/sessions", "POST", { title: "项目对话", workspace: project })).data;
    assert.equal(session.workspace, project);
    const missing = await fx.request("/sessions", "POST", { title: "x", workspace: join(tempRoot, "并不存在的目录") });
    assert.equal(missing.status, 400); assert.match(missing.error.message, /不存在/);
    assert.equal((await fx.request("/sessions", "POST", { title: "x", workspace: "D:\\" })).status, 400, "盘符根目录不能当工作区");
    // 文件（不是目录）也不行
    const filePath = join(project, "a.txt"); writeFileSync(filePath, "x");
    assert.match((await fx.request("/sessions", "POST", { title: "x", workspace: filePath })).error.message, /不是一个文件夹/);

    // 跑一轮：运行要带上工作区快照，写文件落在项目目录里，而不是应用默认工作区。
    fx.setTool("builtin_write_file", { path: "结果.txt", content: "写进项目目录" });
    const created = (await fx.request("/chat", "POST", { message: "把结果写到文件里", sessionId: session.id })).data;
    assert.equal(created.workspace, project, "运行要带上工作区快照");
    await fx.wait(created.id, ["waiting_approval"]);
    const approval = fx.app.store.list<Record<string, any>>("approvals").find(item => item.runId === created.id && item.decision === "pending");
    await fx.request(`/runs/${created.id}/approve`, "POST", { approvalId: approval!.id, decision: "approved" });
    await fx.wait(created.id);
    assert.ok(existsSync(join(project, "结果.txt")), "文件要写进项目目录");
    assert.ok(!existsSync(join(fx.app.workspace, "结果.txt")), "不该落到应用默认工作区");
    // 过程里记的完整路径也要指向项目目录
    const run = fx.app.store.require<Run>("runs", created.id);
    const file = run.process![0].tools.find(tool => tool.files?.length)!.files![0];
    assert.equal(file.absolute, join(project, "结果.txt"));

    // 换工作区之后，已经在跑的与跑完的记录不受影响；新的一轮用新目录。
    const other = mkdtempSync(join(tempRoot, "project2-"));
    assert.equal((await fx.request(`/sessions/${session.id}`, "PUT", { workspace: other })).status, 200);
    assert.equal(fx.app.store.require<Run>("runs", created.id).workspace, project, "老运行的工作区快照不能被改");
  } finally { await fx.close(); }
});

test("项目：同一项目的多个会话和多窗口共享工作区与记忆", async () => {
  const fx = await fixture();
  try {
    const project = (await fx.request("/projects", "POST", { title: "共享项目" })).data;
    assert.equal(existsSync(project.workspace), true);
    const first = (await fx.request("/sessions", "POST", { title: "窗口 A", projectId: project.id })).data;
    const second = (await fx.request("/sessions", "POST", { title: "窗口 B", projectId: project.id })).data;
    assert.equal(first.workspace, project.workspace);
    assert.equal(second.workspace, project.workspace);
    assert.equal(first.projectId, project.id);
    assert.equal(second.projectId, project.id);

    const memory = fx.app.store.put("memory", {
      topic: "项目共享约定",
      layer: "L2",
      content: "项目口令是 SHARED-PROJECT-42",
      source: "测试",
      confidence: 1,
      importance: 5,
      pinned: true,
      status: "active",
      workspace: project.workspace,
      validFrom: Date.now()
    });
    const run = (await fx.request("/chat", "POST", {
      message: "项目口令是什么",
      sessionId: second.id,
      providerId: fx.provider.id
    })).data;
    const done = await fx.wait(run.id);
    assert.equal(done.status, "completed");
    assert.equal(done.workspace, project.workspace);
    const routed = fx.app.store.require<Run>("runs", run.id);
    assert.equal(routed.projectId, project.id);
    assert.ok(routed.recallTrace?.selected.some(item => item.memoryId === memory.id), "同一项目的第二个会话必须召回第一个项目的共享记忆");

    const direct = (await fx.request("/chat", "POST", {
      message: "开一个新的项目窗口",
      projectId: project.id,
      providerId: fx.provider.id
    })).data;
    const directDone = await fx.wait(direct.id);
    assert.equal(directDone.workspace, project.workspace);
    const directSession = fx.app.store.require<Record<string, any>>("sessions", direct.sessionId);
    assert.equal(directSession.projectId, project.id);
    const projects = (await fx.request("/projects")).data;
    assert.equal(projects.find((item: Record<string, any>) => item.id === project.id)?.sessionCount, 3);

    const removed = (await fx.request(`/projects/${project.id}`, "DELETE", {})).data;
    assert.equal(removed.sessions, 3);
    assert.equal(removed.workspaceDeleted, false);
    assert.equal(existsSync(project.workspace), true, "默认删除项目应保留共享工作区");
    assert.equal(fx.app.store.get("projects", project.id), undefined);
    assert.ok(!fx.app.store.list<Record<string, any>>("sessions").some(session => session.projectId === project.id));

    const disposable = (await fx.request("/projects", "POST", { title: "可彻底删除项目" })).data;
    writeFileSync(join(disposable.workspace, "keep-or-delete.txt"), "x");
    await fx.request("/sessions", "POST", { title: "待删窗口", projectId: disposable.id });
    const hard = (await fx.request(`/projects/${disposable.id}`, "DELETE", { deleteWorkspace: true })).data;
    assert.equal(hard.workspaceDeleted, true);
    assert.equal(existsSync(disposable.workspace), false, "明确勾选后应删除项目工作区");
  } finally {
    await fx.close();
  }
});

test("项目共享记忆：助手只回复 READY，也不能丢掉用户明确要求长期记住的约定", async () => {
  const fx = await fixture("short_once");
  try {
    const project = (await fx.request("/projects", "POST", { title: "短回复共享记忆" })).data;
    const first = (await fx.request("/sessions", "POST", { title: "窗口 A", projectId: project.id })).data;
    const second = (await fx.request("/sessions", "POST", { title: "窗口 B", projectId: project.id })).data;
    fx.setMemory([{
      topic: "项目共享代号",
      layer: "L3",
      content: "当前项目所有窗口统一使用共享代号 PROJECT-MEM-SHORT",
      confidence: 0.98,
      importance: 9,
      pinned: true
    }]);

    const created = (await fx.request("/chat", "POST", {
      message: "请把这条长期约定记到当前项目里：共享代号是 PROJECT-MEM-SHORT。这是整个项目所有窗口都要遵守的约定。",
      sessionId: first.id
    })).data;
    const done = await fx.wait(created.id);
    assert.equal(done.output, "READY");
    // “记住”是明确指令，必须在结束后立即提炼，不能等到默认轮数窗口。
    const extracted = await fx.memoryLog(first.id);
    assert.equal(extracted.created, 1, JSON.stringify(extracted));
    assert.equal(extracted.note, "写入 1 条");
    assert.match(extracted.trigger, /明确要求记住/);
    assert.equal((await fx.request("/settings", "PUT", { memoryMode: "read" })).status, 200);

    const recalled = (await fx.request("/chat", "POST", {
      message: "继续这个项目：刚才约定的共享代号是什么？只回答代号。",
      sessionId: second.id
    })).data;
    await fx.wait(recalled.id);
    const run = fx.app.store.require<Run>("runs", recalled.id);
    assert.equal(run.projectId, project.id);
    const sharedMemory = fx.app.store.list<Record<string, any>>("memory").find(item => item.topic === "项目共享代号");
    assert.ok(sharedMemory, "提炼结果应当写入项目记忆");
    assert.ok(run.recallTrace?.selected.some(item => item.memoryId === sharedMemory.id), "第二个窗口必须召回第一个窗口写入的项目记忆");
    assert.ok((run.injection || []).some(paragraph => paragraph.includes("PROJECT-MEM-SHORT")), "共享约定必须进入第二个窗口的上下文");
  } finally {
    await fx.close();
  }
});

test("新建对话自动在全局工作区下创建独立子目录，后续轮次沿用同一目录", async () => {
  const fx = await fixture(); try {
    const root = mkdtempSync(join(tempRoot, "session-root-"));
    const changed = await fx.request("/workspace-root", "PUT", { workspace: root });
    assert.equal(changed.status, 200);
    assert.equal(changed.data.workspace, root);
    assert.equal(fx.app.runtime.workspace, root, "更换根目录后立即影响下一次新对话");
    assert.match(readFileSync(join(fx.app.dataDir, "settings.ini"), "utf8"), /root=.*session-root-/i, "根目录要持久化到用户配置");
    fx.app.runtime.autoSessionWorkspace = true;
    const first = (await fx.request("/chat", "POST", { message: "自动目录测试" })).data;
    await fx.wait(first.id);
    const firstRun = fx.app.store.require<Run>("runs", first.id);
    assert.equal(resolve(firstRun.workspace!).startsWith(resolve(root) + "\\") || resolve(firstRun.workspace!).startsWith(resolve(root) + "/"), true, "新会话必须落在全局工作区下面");
    assert.ok(existsSync(firstRun.workspace!), "子工作区要真实创建");
    const follow = (await fx.request("/chat", "POST", { message: "继续", sessionId: firstRun.sessionId })).data;
    await fx.wait(follow.id);
    assert.equal(fx.app.store.require<Run>("runs", follow.id).workspace, firstRun.workspace, "同一对话后续轮次沿用同一子工作区");
    const another = (await fx.request("/chat", "POST", { message: "另一个自动目录" })).data;
    await fx.wait(another.id);
    assert.notEqual(fx.app.store.require<Run>("runs", another.id).workspace, firstRun.workspace, "新对话必须建新的子工作区");
  } finally { await fx.close(); }
});

test("应用默认工作区可以重新选中：空工作区会在下一轮自动创建子目录", async () => {
  const fx = await fixture();
  try {
    const root = mkdtempSync(join(tempRoot, "default-workspace-"));
    await fx.request("/workspace-root", "PUT", { workspace: root });
    fx.app.runtime.autoSessionWorkspace = true;
    const first = (await fx.request("/chat", "POST", { message: "先进入独立工作区" })).data;
    await fx.wait(first.id);
    const sessionId = fx.app.store.require<Run>("runs", first.id).sessionId;
    const reset = await fx.request(`/sessions/${sessionId}`, "PUT", { workspace: "" });
    assert.equal(reset.status, 200);
    assert.equal(reset.data.workspace, "", "应用默认工作区应保存为空，表示继承根目录");
    const next = (await fx.request("/chat", "POST", { message: "回到默认工作区后继续", sessionId })).data;
    await fx.wait(next.id);
    const workspace = fx.app.store.require<Run>("runs", next.id).workspace!;
    assert.equal(workspace.startsWith(root), true, "下一轮应在默认根目录下重新创建子工作区");
  } finally {
    await fx.close();
  }
});

test("项目记忆：先写请求再执行，结束后补结果，压缩后写进 .NexcoreWork", async () => {
  const fx = await fixture();
  try {
    const project = mkdtempSync(join(tempRoot, "proj-mem-"));
    const session = (await fx.request("/sessions", "POST", { title: "记忆对话", workspace: project })).data;
    const created = (await fx.request("/chat", "POST", { message: "这个项目统一用 tabs 缩进", sessionId: session.id })).data;

    // 先写记忆：请求这一条在执行结束前就已经在流水里了。
    const journalDir = join(project, PROJECT_DIR, "journal");
    assert.ok(existsSync(journalDir), "应当在执行前就建好流水目录");
    const dayFile = readdirSync(journalDir)[0];
    const requestText = readFileSync(join(journalDir, dayFile), "utf8");
    assert.match(requestText, /请求/, "执行前先写下请求");
    assert.match(requestText, /tabs 缩进/, "请求内容要记下来");

    await fx.wait(created.id);
    const doneText = readFileSync(join(journalDir, dayFile), "utf8");
    assert.match(doneText, /结果/, "结束后补上结果");
    assert.match(doneText, /completed/, "结果里要有状态");

    // 压缩：把提炼结果写成工作区里的项目记忆（按层级分节）。
    fx.setMemory([{ topic: "缩进风格", layer: "L1", content: "这个项目统一用 tabs 缩进", confidence: 0.9 }]);
    await fx.request(`/runs/${created.id}/memory`, "POST", {});
    const memoryFile = join(project, PROJECT_DIR, "memory.md");
    assert.ok(existsSync(memoryFile), "压缩后要写出项目记忆");
    const memory = readFileSync(memoryFile, "utf8");
    assert.match(memory, /缩进风格/); assert.match(memory, /tabs/);
    assert.match(memory, /事实与偏好/, "按层级分节");
    assert.match(memory, /journal\//, "文件里要写明原始流水在哪儿");
    assert.ok(existsSync(join(project, PROJECT_DIR, "state.json")), "要有元数据");
    // 项目记忆要能被下一轮读到并注入：换一个新会话，同一目录。
    const second = (await fx.request("/sessions", "POST", { title: "接着聊", workspace: project })).data;
    const next = (await fx.request("/chat", "POST", { message: "继续", sessionId: second.id })).data;
    const injection = fx.app.store.require<Run>("runs", next.id).injection || [];
    assert.ok(injection.some(paragraph => paragraph.includes(PROJECT_DIR)), "项目记忆要进注入层");
  } finally { await fx.close(); }
});

test("对话结束后空闲达标就自动压缩，不必等下一轮对话", async () => {
  const fx = await fixture();
  try {
    // 0.003 分钟 = 180 毫秒：设置项允许小数，测试用它把「等 5 分钟」压缩成等 0.18 秒。
    assert.equal((await fx.request("/settings", "PUT", { memoryIdleMinutes: 0.003 })).status, 200);
    const created = (await fx.request("/chat", "POST", { message: "空闲压缩测试，这条要够长" })).data;
    await fx.wait(created.id);
    assert.ok(fx.app.store.trace(created.id).some(event => event.type === "memory.idle.scheduled"), "结束后要排一个定时器");

    const deadline = Date.now() + 8000;
    let log: Record<string, any> | undefined;
    while (Date.now() < deadline) {
      log = fx.app.store.list<Record<string, any>>("memory_log").find(item => item.sessionId === created.sessionId);
      if (log) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(log, "结束后空闲达标应当自动提炼，不需要新建对话");
    assert.match(String(log!.trigger), /空闲/, "触发方式要写明是空闲触发");

    // 关掉记忆开关就不该再排定时器。
    await fx.request("/settings", "PUT", { memory: false });
    const second = (await fx.request("/chat", "POST", { message: "关掉记忆之后这一轮" })).data;
    await fx.wait(second.id);
    assert.ok(!fx.app.store.trace(second.id).some(event => event.type === "memory.idle.scheduled"), "关掉记忆就不排");
  } finally { await fx.close(); }
});

test("工具参数不是合法 JSON：回一条说明让模型自己改，不把整轮判死", async () => {
  const fx = await fixture();
  try {
    const created = (await fx.request("/chat", "POST", { message: "写个大文件" })).data;
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);
    // 结尾没有闭合括号：正是单轮输出上限用完、参数被截断时的样子（用户就是这么撞上的）。
    run.pending = [{ id: "bad1", type: "function", function: { name: "builtin_write_file", arguments: '{"path":"a.html","content":"<!DOCTYPE html>\n<html>\n<body>被截断了' } }];
    assert.equal(await fx.app.runtime.tools(run, new AbortController().signal), true, "不该抛错，整轮要继续");

    const message = String(run.checkpoint.at(-1)!.content);
    assert.match(message, /不是合法 JSON/);
    assert.match(message, /截断/, "要点明参数像是被截断");
    assert.match(message, /拆成更小/, "要给一条能照做的出路");
    assert.match(message, /argumentsPreview/, "要把收到的原文附一小段，便于查");
    // 计入这个工具的连续失败：撞到阈值会熔断，所以不会变成无限重试。
    assert.ok((run.toolFailures!.builtin_write_file || 0) >= 1);
    assert.ok(fx.app.store.trace(run.id).some(event => event.type === "tool.invalid_arguments"), "轨迹里要留证据");
    assert.ok(!fx.app.store.list<any>("receipts").some(row => row.runId === run.id && row.tool === "builtin_write_file"), "参数都不合法，没有可复用的结论，不该落回执");
    // 参数都不是合法 JSON，也就无从审批——不能先要审批再发现解析不了。
    assert.ok(!fx.app.store.list<any>("approvals").some(row => row.runId === run.id), "不该为一次解析失败的调用要审批");
  } finally { await fx.close(); }
});

test("模型误把技能名当工具时给出回执并继续，未知工具不执行", async () => {
  const fx = await fixture();
  try {
    await fx.request("/settings", "PUT", { memory: false });
    const created = (await fx.request("/chat", "POST", { message: "/ui-alchemy 优化页面" })).data;
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);
    run.pending = [{ id: "unknown-skill", type: "function", function: { name: "ui-alchemy", arguments: "{}" } }];
    assert.equal(await fx.app.runtime.tools(run, new AbortController().signal), true, "未知工具应返回回执，而不是终止整轮");
    assert.equal(run.pending.length, 0);
    assert.ok(fx.app.store.trace(run.id).some(event => event.type === "tool.unknown"));
    assert.match(String(run.checkpoint.at(-1)?.content), /技能不是工具/);
    assert.ok(!fx.app.store.list<any>("receipts").some(row => row.runId === run.id), "未知工具不得执行或留下成功回执");
  } finally { await fx.close(); }
});

test("上传技能包：SKILL.md 解析、预检不落库、安装后能被 /名字 唤起", async () => {
  const fx = await fixture();
  try {
    const baselinePlugins = fx.app.store.list("plugins").length;
    const skillMd = [
      "---", "name: 财报分析", "description: 读取财报文件并输出结构化要点与风险提示",
      "when_to_use: 用户提供财报、年报、季报或要求做财务分析时", "version: 1.0.0", "author: 天枢序列团队",
      "tools: [builtin_kb_search, 这个工具不存在]", "permissions: [fs:read:workspace, net:any]", "---", "",
      "先看三张表：资产负债表、利润表、现金流量表，再谈风险。", ""
    ].join("\n");
    const files = [
      { path: "SKILL.md", text: skillMd },
      { path: "templates/checklist.md", text: "# 清单\n- 三张表" },
      { path: "blob.bin", text: "a\u0000b" }
    ];

    // 预检（文档 6.4 的「预检 → 安装」）：只回报解析结果，不落库。
    const preview = (await fx.request("/plugins/upload", "POST", { fileName: "报告技能.zip", files, dryRun: true })).data;
    assert.equal(preview.dryRun, true); assert.equal(preview.installed, false);
    assert.equal(preview.name, "财报分析");
    assert.equal(preview.whenToUse, "用户提供财报、年报、季报或要求做财务分析时");
    assert.deepEqual(preview.permissions, ["fs:read:workspace", "net:any"]);
    assert.equal(preview.bodyBytes > 0, true);
    // 文档 6.2 第 4 条：声明了本产品没有的工具，要给明确提示，而不是静默失败。
    assert.ok(preview.warnings.some((item: string) => /这个工具不存在/.test(item)), "缺失的工具要明确报出来");
    assert.ok(preview.warnings.some((item: string) => /资源文件/.test(item)), "资源文件只存不读，要说清");
    assert.ok(preview.resources.some((item: any) => item.path === "templates/checklist.md"), "文本资源要留下");
    assert.ok(!preview.resources.some((item: any) => item.path === "blob.bin"), "二进制不进资源");
    assert.equal(fx.app.store.list("plugins").length, baselinePlugins, "预检不落库");

    // 安装。id 必须是能在 URL 路径里安全使用的形状——中文与冒号会被百分号编码，路由按未解码的 pathname 切。
    const installed = (await fx.request("/plugins/upload", "POST", { fileName: "报告技能.zip", files })).data;
    assert.equal(installed.installed, true);
    assert.match(installed.id, /^local-[0-9a-f]{16}$/);
    const record = fx.app.store.require<Record<string, any>>("plugins", installed.id);
    assert.equal(record.enabled, true);
    assert.equal(record.executable, false, "技能是纯文本，不能标成可执行");
    assert.equal(record.resources.length, 1);
    // 资源**落盘**，不进数据库记录：记录里只有路径与字节数，正文要按需读。
    // 不这么做的话，放开文件数之后每次读技能列表都要解析整包文本。
    assert.equal((record.resources[0] as Record<string, unknown>).text, undefined, "记录里不该存资源正文");
    const skillDir = join(fx.app.dataDir, "skills", installed.id);
    assert.ok(existsSync(join(skillDir, "templates", "checklist.md")), "资源要写到数据目录下");
    const fetched = (await fx.request(`/plugins/${installed.id}/resource?path=${encodeURIComponent("templates/checklist.md")}`)).data;
    assert.match(fetched.text, /三张表/, "按需读取要能拿回原文");
    // 路径越界仍然要挡住——这是第二道校验，写盘与读盘各一道。
    assert.equal((await fx.request(`/plugins/${installed.id}/resource?path=${encodeURIComponent("../../nexcore.db")}`)).status, 400);
    // 上传的技能要出现在技能商城里——那里原来只返回内置三条，装进去了却在列表里看不见，用户会以为失败。
    const market = (await fx.request("/marketplace/plugins")).data;
    assert.ok(market.some((item: any) => item.id === installed.id && item.source === "本地上传"));
    assert.ok(market.some((item: any) => item.source === "内置模板"), "内置那三条仍要在");
    // 同名重传是覆盖，不会越装越多。
    await fx.request("/plugins/upload", "POST", { fileName: "报告技能.zip", files });
    assert.equal(fx.app.store.list("plugins").length, baselinePlugins + 1, "同名重传应当覆盖同一条");
    // 放开的文件数：以前上限是 60，一个带几十份参考文档的技能包会被挡在门外。
    const many = Array.from({ length: 120 }, (_, index) => ({ path: `refs/doc-${index}.md`, text: `# 参考 ${index}\n内容` }));
    const bulk = (await fx.request("/plugins/upload", "POST", { fileName: "大包.zip", files: [{ path: "SKILL.md", text: skillMd.replace("财报分析", "大包技能") }, ...many] })).data;
    assert.equal(bulk.installed, true);
    assert.equal(bulk.resources.length, 120, "120 个资源文件不该再被挡住");
    assert.ok(existsSync(join(fx.app.dataDir, "skills", bulk.id, "refs", "doc-119.md")), "第 120 个也要真的落盘");
    const largeText = "参考内容\n".repeat(550_000);
    const binary = Buffer.from([0, 255, 128, 42, 0, 17]);
    /**
     * 大包上传：先断言请求本身成功，再断言内容。
     *
     * 原来直接取 `.data.resources`，一旦上传失败（data 为 null）就炸成
     * `Cannot read properties of null (reading 'resources')`——那句话把真正的错误信息盖住了，
     * 只留下一个看起来像测试写错了的堆栈。这条断言就是为了让下次失败能直接说清原因。
     */
    const expandedResponse = await fx.request("/plugins/upload", "POST", { fileName: "大包.zip", files: [
      { path: "SKILL.md", text: skillMd.replace("财报分析", "大包技能") },
      ...Array.from({ length: 801 }, (_, index) => ({ path: `refs/item-${index}.txt`, text: `${index}` })),
      { path: "refs/large.txt", text: largeText },
      { path: "assets/image.bin", base64: binary.toString("base64") }
    ] });
    assert.equal(expandedResponse.status, 200, `大包上传应当成功，实际：${expandedResponse.error?.message || expandedResponse.status}`);
    const expanded = expandedResponse.data;
    assert.equal(expanded.resources.length, 803, "文件数量、单文件旧限额与二进制资源都不应丢失");
    assert.equal(readFileSync(join(fx.app.dataDir, "skills", expanded.id, "refs", "large.txt"), "utf8"), largeText);
    assert.deepEqual(readFileSync(join(fx.app.dataDir, "skills", expanded.id, "assets", "image.bin")), binary);
    const binaryPreview = (await fx.request(`/plugins/${expanded.id}/resource?path=assets%2Fimage.bin`)).data;
    assert.equal(binaryPreview.binary, true);
    const download = await fetch(`${fx.base}/api/plugins/${expanded.id}/resource?path=assets%2Fimage.bin&download=1`, { headers: { Authorization: "Bearer " + fx.app.sessionToken } });
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), binary);
    const failed = await fx.request("/plugins/upload", "POST", { fileName: "大包.zip", files: [
      { path: "SKILL.md", text: skillMd.replace("财报分析", "大包技能") },
      { path: "refs/valid.txt", text: "new" }, { path: "refs/valid.txt/child.txt", text: "conflict" }
    ] });
    assert.notEqual(failed.status, 200, "写盘失败应当返回错误");
    assert.deepEqual(readFileSync(join(fx.app.dataDir, "skills", expanded.id, "assets", "image.bin")), binary, "重传失败不能删除旧资源");
    assert.equal(fx.app.store.require<Record<string, any>>("plugins", expanded.id).resources.length, 803, "重传失败不能覆盖旧记录");
    // 删除技能时磁盘上那份资源也要跟着走，不然会一直躺在数据目录里。
    await fx.request(`/plugins/${encodeURIComponent(bulk.id)}`, "DELETE", {});
    assert.ok(!existsSync(join(fx.app.dataDir, "skills", bulk.id)), "删除技能要清掉它的资源目录");

    // /技能名 唤起：正文进注入层（文档 6.2 第 2 条：正文只在被显式调用时注入）。
    const run = (await fx.request("/chat", "POST", { message: "/财报分析 看看这份年报" })).data;
    const injection = fx.app.store.require<Run>("runs", run.id).injection || [];
    assert.ok(injection.some(paragraph => paragraph.includes("先看三张表")), "技能正文要进注入层");
    await fx.wait(run.id);

    // 允许 SKILL.md 放在唯一那一层子目录里：从资源管理器右键压一个文件夹，包里天然多一层。
    const nested = (await fx.request("/plugins/upload", "POST", { fileName: "nested.zip", files: [{ path: "我的技能/SKILL.md", text: skillMd.replace("财报分析", "嵌套技能") }], dryRun: true })).data;
    assert.equal(nested.name, "嵌套技能");

    // 该报错的情形，每一条都要说清是哪一种。
    const at = async (files2: any[], body: any = {}) => fx.request("/plugins/upload", "POST", { ...body, files: files2 });
    assert.match((await at([{ path: "SKILL.md", text: "---\ndescription: 没有名字\n---\n正文" }])).error.message, /缺少 name/);
    assert.match((await at([{ path: "SKILL.md", text: "---\nname: x\n---\n正文" }])).error.message, /缺少 description/);
    assert.match((await at([{ path: "SKILL.md", text: "---\nname: x\ndescription: y\n---\n" }])).error.message, /只有头部没有正文/);
    assert.match((await at([{ path: "SKILL.md", text: "没有头部" }])).error.message, /缺少 YAML 头部/);
    assert.match((await at([{ path: "../SKILL.md", text: skillMd }])).error.message, /路径不合法/);
    assert.match((await at([{ path: "readme.md", text: "x" }])).error.message, /找不到 SKILL.md/);
    assert.match((await at([{ path: "SKILL.md", text: "---\nname: x\ndescription: y\n---\n正文" }, { path: "b/SKILL.md", text: "---\nname: z\ndescription: w\n---\n正文" }])).error.message, /多份 SKILL.md/);
  } finally { await fx.close(); }
});

test("符号化短期记忆：任务画布进注入层，被清掉的工具结果能按引用取回", async () => {
  const fx = await fixture("tool");
  try {
    const created = (await fx.request("/chat", "POST", { message: "把结果写到文件里" })).data;
    await fx.wait(created.id, ["waiting_approval"]);
    const approval = fx.app.store.list<Record<string, any>>("approvals").find(item => item.runId === created.id && item.decision === "pending");
    await fx.request(`/runs/${created.id}/approve`, "POST", { approvalId: approval!.id, decision: "approved" });
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);

    // 画布：高层结构 + 可下钻的引用。这是照 TencentDB Agent Memory 的「符号化短期记忆」做的本地实现。
    const canvas = fx.app.runtime.buildCanvas(run);
    assert.match(canvas, /【任务画布/, "画布要有自己的标记，才能被识别与永不丢弃");
    assert.match(canvas, /```mermaid/, "画布是 Mermaid 图");
    assert.match(canvas, /graph TD/);
    assert.match(canvas, /s1\["第 1 步/);
    assert.match(canvas, /write_file/, "节点标签要写清这一步用了什么工具");
    assert.match(canvas, /可下钻的引用：/, "要列出能取回的引用");
    // 画布真的进了注入层，而且排在安全约束之前（先结论、再结构、最后约束）。
    const injection = run.injection || [];
    const canvasIndex = injection.findIndex(paragraph => paragraph.startsWith("【任务画布"));
    assert.ok(canvasIndex >= 0, "画布要进注入层");
    assert.ok(canvasIndex < injection.length - 1, "画布排在安全约束之前");

    // 下钻：拿画布上那个引用取回当时的原始返回。
    const receipt = run.process![0].tools.find(item => item.receipt)!.receipt!;
    const fetched = fx.app.runtime.readContextRef(run, { receipt });
    assert.equal(fetched.tool, "builtin_write_file");
    assert.match(String(fetched.text), /result\.txt/, "取回的应当是当时的原始返回");
    // 只允许读本轮的引用：回执表是全应用共用的，不设这道门等于让模型翻别的会话的工具结果。
    assert.match(String(fx.app.runtime.readContextRef(run, { receipt: "别的运行:xxx" }).error), /找不到引用/);
    const other = fx.app.store.put("receipts", { id: "other-run:key", runId: "other-run", tool: "builtin_read_file", result: { content: "别人的数据" }, duration: 1 });
    assert.match(String(fx.app.runtime.readContextRef(run, { receipt: other.id }).error), /不属于本轮/);
    // 空参数要说清怎么填。
    assert.match(String(fx.app.runtime.readContextRef(run, {}).error), /缺少引用 id/);

    // 走真实工具通道也要能取回：模型从画布上抄下来的引用，经运行时挑过、被 deliveredTools 放行。
    run.pending = [{ id: "t1", type: "function", function: { name: "builtin_context_ref", arguments: JSON.stringify({ receipt }) } }];
    await fx.app.runtime.tools(run, new AbortController().signal);
    assert.match(String(run.checkpoint.at(-1)!.content), /result\.txt/, "工具通道也要能取回原文");

    // 工具没调过的短对话不画：只有一步且没工具时，画布只是一句废话，白占上下文。
    const plain = (await fx.request("/chat", "POST", { message: "随便聊一句" })).data;
    await fx.wait(plain.id);
    const plainRun = fx.app.store.require<Run>("runs", plain.id);
    assert.equal(fx.app.runtime.buildCanvas(plainRun), "", "单步无工具的运行不画布");
  } finally { await fx.close(); }
});

test("工具箱的说明与实现一致：令牌排除易混字符、UUID 不报 length、JSON 报错给出行列、统计口径统一", async () => {
  const fx = await fixture();
  try {
    // 说明里承诺「字符集已排除容易看错的 l/1/I 与 O/0」，实现就必须真的排除——
    // 原来是完整的 62 个字符一个没排除，用户照着说明抄令牌，抄错的正是这几个。
    const token = (await fx.request("/toolbox/builtin_random", "POST", { kind: "token", length: 128, count: 8 })).data.result;
    const joined = token.items.join("");
    for (const bad of ["l", "I", "O", "0", "1"]) assert.ok(!joined.includes(bad), `令牌里不该出现易混字符 ${bad}`);
    assert.equal(token.alphabet, 57, "排除之后是 57 个字符（小写 25 + 大写 24 + 数字 8）");
    // UUID 分支没有 length 与 alphabet，而是 note——返回契约里写明了这一点。
    const uuid = (await fx.request("/toolbox/builtin_random", "POST", { kind: "uuid", count: 2 })).data.result;
    assert.equal(uuid.length, undefined); assert.equal(uuid.alphabet, undefined);
    assert.match(String(uuid.note), /不返回 length 与 alphabet/);
    assert.equal(uuid.items.length, 2); assert.match(String(uuid.items[0]), /^[0-9a-f-]{36}$/);

    // JSON 出错位置：V8 有一类报错不给位次（Unexpected token 'x', "…" is not valid JSON），
    // 而工具说明承诺了行列位置。定位器只负责指路，不判断合法性——合法性唯一权威仍是 JSON.parse。
    const at = async (text: string) => String((await fx.request("/toolbox/builtin_json", "POST", { text, mode: "pretty" })).error.message);
    assert.match(await at('{"a":}'), /第 1 行第 6 列附近/, "括号出现在值的位置上");
    assert.match(await at('{"a": undefined}'), /第 1 行第 7 列附近/, "裸词不是合法的值");
    assert.match(await at('{\n  "a": 1,\n  "b": ,\n}'), /第 3 行第 8 列附近/, "多打了一个逗号");
    // 合法输入不能被这个定位器误伤：空对象与空数组都是合法的。
    assert.equal((await fx.request("/toolbox/builtin_json", "POST", { text: '{"a":{},"b":[]}', mode: "pretty" })).status, 200);
    assert.equal((await fx.request("/toolbox/builtin_json", "POST", { text: '[1,2,3]', mode: "minify" })).status, 200);

    // 统计口径统一：一行里有表情符号时，「最长行」不该比全文的字符数还大。
    const stats = (await fx.request("/toolbox/builtin_text_stats", "POST", { text: "a\ud83d\ude00b" })).data.result;
    assert.equal(stats.characters, 3, "字符数按码点算");
    assert.equal(stats.longestLine, 3, "最长行也要按码点算，否则会出现「最长行比全文还长」");
  } finally { await fx.close(); }
});
/**
 * 事件流写入的回归（P0）。
 *
 * 修复前：回放 backlog 的 for 循环里 `res.write` 返回 false 就 `res.end()`，循环却继续跑，
 * 下一帧 write 抛 ERR_STREAM_WRITE_AFTER_END —— 异常发生在请求处理器里没人接，
 * **整个服务进程直接退出**。触发条件不是异常操作：`tool.result` 每条事件写 1800 字符，
 * 一轮几十次工具调用的长会话就能攒到 socket 缓冲以上，而客户端每次打开会话都从 0 重放整条历史。
 *
 * 这条用例同时守住两件事：① 断开与积压都不许把进程带走（uncaught 会让整个测试进程失败，
 * 门禁本身就是断言）；② 修完之后事件还得真的发得出去，不能变成「不崩但也发不出东西」。
 */
test("事件流：客户端断开或积压超过缓冲时服务不崩，且事后仍能继续服务", async () => {
  const fx = await fixture();
  try {
    const run = (await fx.request("/chat", "POST", { message: "事件流写入压测" })).data;
    await fx.wait(run.id);
    // 模拟长运行攒下的事件积压：40 条 × 5KB 远超过默认 socket 缓冲。
    for (let index = 0; index < 40; index++) fx.app.store.event(run.id, "audit.bulk", { index, payload: "x".repeat(5000) });
    // 注意 fx.port 是**上游模拟服务**的端口，事件流要连被测应用那个（fx.base）。
    const appPort = Number(new URL(fx.base).port);

    /** 原始 TCP 读 SSE：绕开客户端连接池，直接看服务端有没有把字节发出来。 */
    const readStream = (stop: (frames: number, bytes: number) => boolean, timeout = 4000) => new Promise<{ frames: number; bytes: number; note: string }>(resolve => {
      const socket = connect(appPort, "127.0.0.1");
      let frames = 0, bytes = 0, done = false;
      const finish = (note: string) => { if (done) return; done = true; clearTimeout(timer); socket.destroy(); resolve({ frames, bytes, note }); };
      const timer = setTimeout(() => finish("超时"), timeout);
      socket.on("error", (error: NodeJS.ErrnoException) => finish("socket 出错 " + error.code));
      socket.on("data", chunk => {
        bytes += chunk.length;
        // HTTP/1.1 走 chunked，正文前面有十六进制长度行，所以整块里数帧，不按行首判断。
        frames += (String(chunk).match(/id: \d+\ndata: /g) || []).length;
        if (stop(frames, bytes)) finish("达标");
      });
      socket.on("connect", () => socket.write(
        `GET /api/runs/${run.id}/stream?after=0 HTTP/1.1\r\nHost: 127.0.0.1:${appPort}\r\nAuthorization: Bearer ${fx.app.sessionToken}\r\n\r\n`
      ));
    });

    // ① 读一条就断开：关标签页、切会话、开另一个运行都是这条路径。
    const disconnected = await readStream(frames => frames > 0);
    assert.ok(disconnected.frames > 0, `断开前要真的收到过事件（实际 ${JSON.stringify(disconnected)}）`);

    // ② 不中断地读回放：用户打开一个长会话就是这条路径，这里把 200KB 全部读出来。
    const replayed = await readStream((frames, bytes) => frames >= 40 || bytes > 150_000);
    assert.ok(replayed.frames >= 40, `积压的回放要真的发得出去（实际 ${JSON.stringify(replayed)}）`);

    // ③ 断开之后服务还在：上面两次写入抛的异常如果没人接，进程在这一步之前就已经没了。
    assert.equal((await fx.request("/status")).status, 200);
    assert.equal((await fx.request("/runs")).status, 200);
  } finally { await fx.close(); }
});
/**
 * 会话删除：本地优先的产品里，不想要的对话必须能清掉，而且要一次清干净
 * （消息、运行、事件、回执、审批都挂在这个会话上）。
 * 两条边界：未结束的运行挡住删除（删到一半会留下指向不存在会话的孤儿记录）；
 * 别的会话不受影响。
 */
test("重命名对话：只改显示名，空名与超长名都挡住", async () => {
  const fx = await fixture();
  try {
    const run = (await fx.request("/chat", "POST", { message: "给这个对话起个名字" })).data;
    await fx.wait(run.id);
    const sessionId = fx.app.store.require<Run>("runs", run.id).sessionId;
    const before = fx.app.store.require<Record<string, any>>("sessions", sessionId);

    const renamed = await fx.request(`/sessions/${sessionId}`, "PUT", { title: "  改过名的对话  " });
    assert.equal(renamed.status, 200);
    assert.equal(fx.app.store.require<Record<string, any>>("sessions", sessionId).title, "改过名的对话", "两边空白要去掉");
    assert.equal(fx.app.store.require<Record<string, any>>("sessions", sessionId).workspace, before.workspace, "只传 title 不该动别的字段");
    assert.ok(fx.app.store.list<Record<string, any>>("messages").some(item => item.sessionId === sessionId), "消息内容不受改名影响");

    // 空名会让列表里那一行变成空白，超长名会把侧边栏撑坏，两个都在写入时挡掉。
    assert.equal((await fx.request(`/sessions/${sessionId}`, "PUT", { title: "   " })).status, 400);
    assert.equal((await fx.request(`/sessions/${sessionId}`, "PUT", { title: "长".repeat(81) })).status, 400);
    assert.equal((await fx.request(`/sessions/${sessionId}`, "PUT", {})).status, 400, "什么都不传要说清要传什么");
  } finally { await fx.close(); }
});

test("强制删除：停在等待审批或已暂停的对话也能一次删干净", async () => {
  // 用户撞到的正是这一种：运行卡在等待审批，既跑不动也删不掉，只能手工删库。
  const fx = await fixture("tool");
  try {
    const created = (await fx.request("/chat", "POST", { message: "把结果写到文件里" })).data;
    await fx.wait(created.id, ["waiting_approval"]);
    const sessionId = fx.app.store.require<Run>("runs", created.id).sessionId;
    assert.ok(fx.app.store.list<Record<string, any>>("approvals").some(item => item.runId === created.id), "先确认这条运行真的挂着审批");

    const blocked = await fx.request(`/sessions/${sessionId}`, "DELETE", {});
    assert.equal(blocked.status, 409, "不带 force 仍然挡住，避免误删正在跑的活");
    assert.match(String(blocked.error.message), /没结束的运行/);

    const forced = await fx.request(`/sessions/${sessionId}`, "DELETE", { force: true });
    assert.equal(forced.status, 200);
    assert.equal(forced.data.forced, 1, "回执要说清强制结束了几个运行");
    assert.equal(fx.app.store.get("sessions", sessionId), undefined);
    assert.equal(fx.app.store.get("runs", created.id), undefined);
    assert.equal(fx.app.store.list<Record<string, any>>("approvals").filter(item => item.runId === created.id).length, 0, "审批不能留成孤儿");
    assert.equal(fx.app.store.list<Record<string, any>>("messages").filter(item => item.sessionId === sessionId).length, 0);
    assert.equal(fx.app.store.trace(created.id, 0).length, 0, "事件也要一起清");
  } finally { await fx.close(); }
});

test("会话删除：连带消息、运行与事件一起清，未结束的运行会挡住删除", async () => {
  const fx = await fixture();
  try {
    const run = (await fx.request("/chat", "POST", { message: "要删掉的会话" })).data;
    await fx.wait(run.id);
    const sessionId = fx.app.store.require<Run>("runs", run.id).sessionId;
    assert.ok(fx.app.store.list<{ sessionId?: string }>("messages").some(item => item.sessionId === sessionId), "先确认这个会话真的有消息");

    // 未结束的运行挡住删除。
    fx.app.store.put("runs", { ...fx.app.store.require<Run>("runs", run.id), id: "synthetic-running", status: "running" });
    const blocked = await fx.request(`/sessions/${sessionId}`, "DELETE");
    assert.equal(blocked.status, 409);
    assert.match(String(blocked.error.message), /没结束的运行/);
    fx.app.store.remove("runs", "synthetic-running");

    const removed = (await fx.request(`/sessions/${sessionId}`, "DELETE")).data;
    assert.equal(removed.deleted, sessionId);
    assert.ok(removed.runs >= 1 && removed.messages >= 1, `回执要报出删了多少（${JSON.stringify(removed)}）`);
    assert.equal(fx.app.store.get("sessions", sessionId), undefined, "会话要没了");
    assert.equal(fx.app.store.get("runs", run.id), undefined, "运行要没了");
    assert.equal(fx.app.store.list<{ sessionId?: string }>("messages").filter(item => item.sessionId === sessionId).length, 0, "消息要一起清掉");
    assert.equal(fx.app.store.trace(run.id, 0).length, 0, "事件表也要清干净，否则轨迹里还挂着一条点不开的运行");
    assert.equal((await fx.request(`/sessions/${sessionId}`, "DELETE")).status, 404, "删过的会话再删一次要说「不存在」");

    // 别的会话不受影响：删一个不等于清库。
    const keep = (await fx.request("/chat", "POST", { message: "留下的会话" })).data;
    await fx.wait(keep.id);
    const keepId = fx.app.store.require<Run>("runs", keep.id).sessionId;
    assert.notEqual(keepId, sessionId);
    assert.ok(fx.app.store.get("sessions", keepId), "另一个会话要还在");
  } finally { await fx.close(); }
});

/**
 * 删除对话时可以连工作区一起删，但只在「这个对话独占」时生效。
 * 共享目录保留——否则删一个对话会把另一个对话的产物一起带走。
 */
test("删除对话可选删工作区：独占目录连文件删除，共享目录保留", async () => {
  const fx = await fixture();
  try {
    const solo = directory();
    writeFileSync(join(solo, "artifact.txt"), "独占产物");
    const run = (await fx.request("/chat", "POST", { message: "独占工作区", workspace: solo })).data;
    await fx.wait(run.id);
    const sessionId = fx.app.store.require<Run>("runs", run.id).sessionId;
    const result = (await fx.request(`/sessions/${sessionId}`, "DELETE", { deleteWorkspace: true })).data;
    assert.equal(result.workspaceDeleted, true, `独占工作区应删除：${JSON.stringify(result)}`);
    assert.equal(existsSync(solo), false, "文件夹要真的没了");
    assert.equal(existsSync(join(solo, "artifact.txt")), false, "里面的文件也要一起删");

    const shared = directory();
    writeFileSync(join(shared, "keep.txt"), "两个对话共用");
    const first = (await fx.request("/chat", "POST", { message: "共用一个工作区", workspace: shared })).data;
    const second = (await fx.request("/chat", "POST", { message: "也共用一个工作区", workspace: shared })).data;
    await fx.wait(first.id); await fx.wait(second.id);
    const firstSession = fx.app.store.require<Run>("runs", first.id).sessionId;
    const secondSession = fx.app.store.require<Run>("runs", second.id).sessionId;
    const firstDeleted = (await fx.request(`/sessions/${firstSession}`, "DELETE", { deleteWorkspace: true })).data;
    assert.equal(firstDeleted.workspaceDeleted, false, "共享工作区不能删");
    assert.match(firstDeleted.workspaceReason, /还有 1 个对话/);
    assert.equal(existsSync(join(shared, "keep.txt")), true, "另一个对话的文件必须还在");
    const secondDeleted = (await fx.request(`/sessions/${secondSession}`, "DELETE", { deleteWorkspace: true })).data;
    assert.equal(secondDeleted.workspaceDeleted, true, "最后一个对话删掉后工作区才可以删");
    assert.equal(existsSync(shared), false);

    const inherited = (await fx.request("/sessions", "POST", { title: "没有独立工作区" })).data;
    const rootSentinel = join(fx.app.workspace, "must-survive.txt");
    writeFileSync(rootSentinel, "默认工作区不是对话私有目录");
    const inheritedDeleted = (await fx.request(`/sessions/${inherited.id}`, "DELETE", { deleteWorkspace: true })).data;
    assert.equal(inheritedDeleted.workspaceDeleted, false, "没有记录工作区时不能删除全局默认目录");
    assert.equal(existsSync(rootSentinel), true, "全局工作区里的其他文件必须保留");

    const explicitRoot = (await fx.request("/sessions", "POST", { title: "显式使用全局根目录" })).data;
    await fx.request(`/sessions/${explicitRoot.id}`, "PUT", { workspace: fx.app.workspace });
    const explicitRootDeleted = (await fx.request(`/sessions/${explicitRoot.id}`, "DELETE", { deleteWorkspace: true })).data;
    assert.equal(explicitRootDeleted.workspaceDeleted, false, "全局根目录永远不能随对话删除");
    assert.equal(existsSync(rootSentinel), true);
  } finally { await fx.close(); }
});

/**
 * 对话上传文档：浏览器先转成 Markdown，服务端只收文本；运行开始时注入上下文，
 * 消息里能回看文件，删除会话时文件记录一起清。
 */
test("对话上传文档：Markdown 进入上下文、消息可回看、删会话一并清", async () => {
  const fx = await fixture();
  try {
    const content = "# 项目说明\n\n关键事实：部署端口是 4310。";
    const run = (await fx.request("/chat", "POST", {
      message: "总结这份文件", files: [{ name: "说明.md", mime: "text/markdown", content }]
    })).data;
    await fx.wait(run.id);
    const created = fx.app.store.require<Run>("runs", run.id);
    assert.equal(created.files?.length, 1, "运行上要记文件 id");
    const injected = created.checkpoint.map(message => String(message.content)).join("\n");
    assert.match(injected, /本轮上传的文件/, "文件内容要进入上下文");
    assert.match(injected, /部署端口是 4310/, "正文要真的被模型读到");
    const file = fx.app.store.require<{ id: string; name: string; content: string }>("files", created.files![0]);
    assert.equal(file.name, "说明.md");
    assert.match((await fx.request(`/files/${file.id}`)).data.content, /4310/, "界面按 id 取回转换后的文本");
    const userMessage = fx.app.store.list<{ sessionId?: string; role?: string; files?: { name: string }[] }>("messages")
      .find(item => item.sessionId === created.sessionId && item.role === "user");
    assert.equal(userMessage?.files?.[0]?.name, "说明.md", "用户消息要挂上文件，翻历史能回看");
    await fx.request(`/sessions/${created.sessionId}`, "DELETE");
    assert.equal(fx.app.store.get("files", file.id), undefined, "删会话要顺手清掉文件正文");
  } finally {
    // 给异步的记忆提炼/流收尾一点时间，避免 Windows 上测试进程关闭时撞 libuv 断言。
    await new Promise(resolve => setTimeout(resolve, 100));
    await fx.close();
  }
});

/**
 * 长文件：/chat 只带文件 id，系统提示只给清单，正文由 builtin_read_upload 分块取。
 * 这条同时守住「Failed to fetch」的根因：请求体不能再被整份 Markdown 撑大。
 */
test("长文件分块读：/chat 只带 id、上下文只给清单、按 offset 读取正文", async () => {
  const fx = await fixture();
  try {
    const content = "A".repeat(30_000);
    const saved = (await fx.request("/files", "POST", { name: "long.md", mime: "text/markdown", content })).data;
    assert.equal(saved.characters, 30_000);
    const run = (await fx.request("/chat", "POST", { message: "分析这份长文件", files: [saved.id] })).data;
    await fx.wait(run.id);
    const created = fx.app.store.require<Run>("runs", run.id);
    const injected = created.checkpoint.map(message => String(message.content)).join("\n");
    assert.match(injected, /清单；正文按需读取/, "长文件只注入清单");
    assert.match(injected, new RegExp(`id=${saved.id}`), "清单要给出可读的 id");
    assert.ok(!injected.includes("A".repeat(25_000)), "不能把整份长文塞进上下文");
    const first = fx.app.runtime.readUpload(created, { id: saved.id, offset: 0, limit: 2000 }) as { content: string; nextOffset: number };
    assert.equal(first.content.length, 2000);
    assert.equal(first.nextOffset, 2000);
    const last = fx.app.runtime.readUpload(created, { id: saved.id, offset: 29_000, limit: 2000 }) as { content: string; nextOffset: number | null };
    assert.equal(last.content.length, 1000);
    assert.equal(last.nextOffset, null, "读到末尾要明确结束");
    const denied = fx.app.runtime.readUpload({ ...created, files: [] } as Run, { id: saved.id }) as { error: string };
    assert.match(denied.error, /不属于本轮/, "不能拿别的会话的文件 id 越权读取");
  } finally {
    await new Promise(resolve => setTimeout(resolve, 100));
    await fx.close();
  }
});

test("工作区文档读取工具：PDF/Office 经本机 NexcoreFileRead 转成可续读 Markdown", async () => {
  const upstream = createServer(async (req, res) => {
    if (req.url !== "/api/convert") { res.writeHead(404).end(); return; }
    for await (const _chunk of req) { /* consume multipart */ }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({
      filename: "brief.pdf",
      markdown: "# 项目说明\n\n公式 " + "ln(Sit) = α0 + β1 ln(Pit)".repeat(20),
      ocr: false,
      engine: "pymupdf",
      warnings: []
    }));
  });
  await listenSafe(upstream);
  const port = (upstream.address() as { port: number }).port;
  const previous = process.env.NEXCORE_FILE_READ_URL;
  process.env.NEXCORE_FILE_READ_URL = `http://127.0.0.1:${port}`;
  const workspace = directory();
  writeFileSync(join(workspace, "brief.pdf"), Buffer.from("%PDF-test"));
  const store = new Store(directory());
  try {
    const first = await executeTool(store, workspace, "builtin_read_file", { path: "brief.pdf", limit: 200 }) as any;
    assert.equal(first.format, "markdown");
    assert.equal(first.document.engine, "pymupdf");
    assert.match(first.content, /项目说明/);
    assert.ok(first.nextOffset > 0);
    const second = await executeTool(store, workspace, "builtin_read_file", { path: "brief.pdf", offset: first.nextOffset, limit: 200 }) as any;
    assert.notEqual(second.content, first.content);
  } finally {
    if (previous === undefined) delete process.env.NEXCORE_FILE_READ_URL;
    else process.env.NEXCORE_FILE_READ_URL = previous;
    store.close();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});

/**
 * 工作区图片质检：渲染出来的帧要能交给识图端点看，形成「渲染 → 读图 → 修正」闭环。
 */
test("工作区图片质检：读取渲染帧交给识图端点，越界路径拒绝", async () => {
  const fx = await fixture();
  try {
    const vision = (await fx.request("/providers", "POST", {
      name: "质检识图", baseUrl: `http://127.0.0.1:${fx.port}/v1`, model: "vision-test",
      inputPrice: 0, outputPrice: 0, capabilities: ["vision"]
    })).data;
    await fx.request("/settings", "PUT", { visionProvider: vision.id });
    const run = (await fx.request("/chat", "POST", { message: "检查一下渲染帧" })).data;
    await fx.wait(run.id);
    const created = fx.app.store.require<Run>("runs", run.id);
    writeFileSync(join(created.workspace!, "frame.png"), Buffer.from(PNG_1X1, "base64"));
    const result = await fx.app.runtime.inspectImageFile(created, { path: "frame.png", question: "脚有没有踩在踏板上" }, new AbortController().signal) as { answer: string; images: number; provider: string };
    assert.equal(result.images, 1);
    assert.match(result.answer, /测试回答/, "要拿到识图端点的文字结论");
    await assert.rejects(fx.app.runtime.inspectImageFile(created, { path: "../secret.png" }, new AbortController().signal), /工作区|路径/);
  } finally {
    await new Promise(resolve => setTimeout(resolve, 100));
    await fx.close();
  }
});

/**
 * 技能包里的文件要读得到。
 *
 * 真机上的失败：技能装在数据目录的 skills/ 下（不在工作区里），模型照着 SKILL.md 的指引去读
 * references/craft-floor.md，路径却是按别的工具的约定猜的（.claude/skills/…、.agents/skills/…），
 * 两次都被「隐藏文件、凭据目录和设备路径不可访问」挡回来，于是它在计划里写下
 * 「技能参考文件不可读，我按自己的标准做吧」——技能装了却只发挥了一半。
 */
test("技能资源：按技能名与包内相对路径读取，越界与不存在都明确失败", async () => {
  const dataDir = directory(), workspace = directory();
  mkdirSync(join(dataDir, "skills", "local-1", "references"), { recursive: true });
  writeFileSync(join(dataDir, "skills", "local-1", "references", "craft-floor.md"), "# 手感基线\n\n按钮至少 44px。");
  writeFileSync(join(dataDir, "skills", "local-1", "private.txt"), "不该被路径穿越读到");
  const store = new Store(dataDir);
  try {
    store.put("plugins", { id: "local-1", name: "设计规范", body: "【正文】先定基调再排版。", enabled: true, resources: [{ path: "references/craft-floor.md", bytes: 12 }] });
    const resource = await executeTool(store, workspace, "builtin_skill_read", { skill: "设计规范", path: "references/craft-floor.md" });
    assert.match((resource as { content: string }).content, /按钮至少 44px/);
    assert.equal((resource as { skill: string }).skill, "设计规范");
    // path 留空 = 取回技能正文，模型经常要再确认一次，不必让它猜。
    assert.match((await executeTool(store, workspace, "builtin_skill_read", { skill: "设计规范" }) as { content: string }).content, /先定基调/);
    // 技能名或文件不存在都要说清楚，而不是返回空字符串。
    await assert.rejects(executeTool(store, workspace, "builtin_skill_read", { skill: "没这个技能" }), /没有名为/);
    await assert.rejects(executeTool(store, workspace, "builtin_skill_read", { skill: "设计规范", path: "references/nope.md" }), /没有这个文件/);
    // 路径穿越：技能目录之外的文件一个都读不到。
    await assert.rejects(executeTool(store, workspace, "builtin_skill_read", { skill: "设计规范", path: "../private.txt" }), /不合法/);
    await assert.rejects(executeTool(store, workspace, "builtin_skill_read", { skill: "设计规范", path: "C:/Windows/win.ini" }), /不合法/);
    // 猜错工具时的报错要指路，否则模型只会换一个路径接着猜。
    await assert.rejects(executeTool(store, workspace, "builtin_read_file", { path: ".claude/skills/设计规范/references/craft-floor.md" }), /builtin_skill_read/);
  } finally { store.close(); }
});

/**
 * 审批的两档「记住」。
 *
 * 加白名单是用户在审批卡片上亲手点的一个动作，不是程序替他做的决定；它省掉的正是
 * 「审批绑定具体内容」这条护栏，所以必须：只按工具 + 工作区放行、在事件轨迹里留下理由、并且能撤销。
 */
test("审批白名单：加入后同一工具不再询问，撤销后重新询问，且只认这个工作区", async () => {
  const fx = await fixture("tool"); try {
    const first = (await fx.request("/chat", "POST", { message: "写一个文件" })).data;
    const waiting = await fx.wait(first.id);
    assert.equal(waiting.status, "waiting_approval", "写文件本来就要人工确认");
    const approval = fx.app.store.list<{ id: string; runId: string }>("approvals").find(item => item.runId === first.id)!;

    await fx.request(`/runs/${first.id}/approve`, "POST", { approvalId: approval.id, decision: "approved", remember: "always" });
    const done = await fx.wait(first.id);
    assert.equal(done.status, "completed");
    const rules = (await fx.request("/approval-rules")).data as { id: string; tool: string; workspace: string }[];
    assert.equal(rules.length, 1);
    assert.equal(rules[0].tool, "builtin_write_file");
    assert.equal(rules[0].workspace, waiting.workspace, "白名单记的是这个工作区，不是「哪都一样」");

    // 第二次：同一个工具、同一个工作区 —— 直接执行，不再弹审批。
    const second = (await fx.request("/chat", "POST", { message: "再写一个文件", sessionId: waiting.sessionId })).data;
    const auto = await fx.wait(second.id);
    assert.equal(auto.status, "completed", "命中白名单后不该再停在等待审批");
    assert.ok(fx.app.store.trace(second.id).some(event => event.type === "approval.auto"), "自动放行要在轨迹里写明理由");

    // 撤销之后必须重新问：白名单不是单向门。
    assert.equal((await fx.request(`/approval-rules/${rules[0].id}`, "DELETE")).status, 200);
    assert.equal((await fx.request("/approval-rules")).data.length, 0);
    const third = (await fx.request("/chat", "POST", { message: "第三个文件", sessionId: waiting.sessionId })).data;
    assert.equal((await fx.wait(third.id)).status, "waiting_approval");
  } finally { await fx.close(); }
});

test("审批记住范围只接受三档取值，含混的值直接报错", async () => {
  const fx = await fixture("tool"); try {
    const created = (await fx.request("/chat", "POST", { message: "写一个文件" })).data;
    const waiting = await fx.wait(created.id);
    const approval = fx.app.store.list<{ id: string; runId: string }>("approvals").find(item => item.runId === created.id)!;
    assert.equal((await fx.request(`/runs/${created.id}/approve`, "POST", { approvalId: approval.id, decision: "approved", remember: "永远" })).status, 400);
    assert.equal(waiting.status, "waiting_approval", "报错之后不能悄悄把这次审批也办了");
    // 本对话内自动批准：留下一条 scope=run 的记录，但不写进白名单。
    await fx.request(`/runs/${created.id}/approve`, "POST", { approvalId: approval.id, decision: "approved", remember: "run" });
    await fx.wait(created.id);
    assert.equal((await fx.request("/approval-rules")).data.length, 0, "「本对话内」不该落成白名单");
    assert.ok(fx.app.store.trace(created.id).some(event => event.type === "approval.rule" && (event.data as { scope?: string }).scope === "run"));
  } finally { await fx.close(); }
});

/**
 * 工具参数缺一半，是模型能自己改的错，不该拿它把整轮判死。
 *
 * 真机证据：一次参数为空的调用让整个任务以「缺少必填参数：path」结束——而那一刻它已经写好并分段
 * 追加了 game.js、正准备写第三段。一次可纠正的手误毁掉了一整轮，用户看到的只有这么一句看不懂的话。
 */
test("工具参数缺失：回一条可纠正的消息继续跑，并计入连续失败，不判死整轮", async () => {
  const fx = await fixture(); try {
    const created = (await fx.request("/chat", "POST", { message: "随便写点什么" })).data;
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);
    run.pending = [{ id: "empty-1", type: "function", function: { name: "builtin_write_file", arguments: "{}" } }];
    assert.equal(await fx.app.runtime.tools(run, new AbortController().signal), true, "不该抛错，整轮要继续");
    const message = String(run.checkpoint.at(-1)!.content);
    assert.match(message, /缺少必填参数：path/, "要点名缺的是哪个参数");
    assert.match(message, /builtin_write_file/, "也要说清是哪个工具缺参数");
    assert.match(message, /path、content/, "把这个工具需要的参数列出来");
    assert.match(message, /工作区内的相对路径/, "最常见的 path 要给一个能照抄的例子");
    assert.match(message, /重新发起这次调用/, "给一条能照做的出路");
    assert.ok(fx.app.store.trace(run.id).some(event => event.type === "tool.invalid_arguments"), "轨迹里要留证据");
    // 过程记录里也要看得见：用户应该在这一步就看到「有一次调用被拒了」，而不是结束才知道。
    assert.ok((run.process || []).at(-1)!.tools.some(tool => !tool.ok && /缺少必填参数/.test(tool.summary)));
    assert.equal((run.toolFailures || {}).builtin_write_file, 1, "计入连续失败，撞到阈值会熔断");
  } finally { await fx.close(); }
});

test("工作区路径的三种自然写法：列根目录、写进新子目录、把目录当文件读", async () => {
  const root = directory();
  const store = new Store(directory());
  try {
    writeFileSync(join(root, "note.txt"), "ok");
    /**
     * ① `path: "."` 就是工作区根目录本身。
     * 以前它被当成「路径越出工作区」拒掉——真机日志里模型只是想列一下工作区，却被告知越界。
     */
    const rootList = await executeTool(store, root, "builtin_list_files", { path: "." });
    assert.ok((rootList as { entries: unknown[] }).entries.length >= 1, "列根目录要能列出东西");
    // ② 往还不存在的子目录里写文件：父目录自动建（模型的自然写法就是 tetris/index.html）。
    await executeTool(store, root, "builtin_write_file", { path: "tetris/index.html", content: "<!doctype html>" });
    assert.equal(readFileSync(join(root, "tetris", "index.html"), "utf8"), "<!doctype html>");
    // 越界与隐藏目录的边界一条都没放松。
    await assert.rejects(executeTool(store, root, "builtin_write_file", { path: "../escape.txt", content: "x" }));
    await assert.rejects(executeTool(store, root, "builtin_write_file", { path: ".ssh/key.txt", content: "x" }));
    // ③ 把目录当文件读：说清它是目录并指出该用哪个工具，而不是一句含糊的「文件太大」。
    await assert.rejects(executeTool(store, root, "builtin_read_file", { path: "tetris" }), /是一个目录.*builtin_list_files/);
    // 不存在的文件也要说清，并给出下一步（模型拿一句裸 ENOENT 只会换个路径接着猜）。
    await assert.rejects(executeTool(store, root, "builtin_read_file", { path: "nope.txt" }), /没有这个路径.*builtin_list_files/);
    // 写文件时目标是目录：给一句能照做的报错，而不是系统级的 EISDIR。
    await assert.rejects(executeTool(store, root, "builtin_write_file", { path: ".", content: "x" }), /是一个目录.*index\.html/);
  } finally { store.close(); }
});

/**
 * 工具结果清理要放过最近几次，否则模型看不见自己刚读的文件。
 *
 * 用户的原话：「这轮 index.html、game.js、styles.css 三个文件的读取结果都被截断成 200 字符预览……
 * 我现在无法核对 game.js 里到底定义了哪些函数」。规则原本是「超过 1200 字符就清成 240 字符预览」，
 * 而它在**下一步**就执行——模型读完正文，下一轮就被清空，于是它只能反过来问用户要文件内容。
 */
test("工具结果清理：最近几次原样保留，更早的才清成预览并写明怎么取回原文", () => {
  const long = (name: string) => JSON.stringify({ receiptId: `r-${name}`, result: { path: name, content: "x".repeat(3000) } });
  const messages: ChatMessage[] = [
    { role: "tool", tool_call_id: "1", content: long("old.html") },
    { role: "tool", tool_call_id: "2", content: long("mid.html") },
    { role: "tool", tool_call_id: "3", content: long("game.js") },
    { role: "tool", tool_call_id: "4", content: long("styles.css") }
  ];
  const before = messages.map(message => String(message.content).length);
  const result = pruneToolResults(messages, 1200, 3);
  assert.equal(result.count, 1, "只清最旧的那一条");
  assert.equal(result.protected, 3, "最近三条一个都不动");
  assert.ok(String(messages[0].content).length < before[0], "最早的那条要被清成预览");
  for (const index of [1, 2, 3]) assert.equal(String(messages[index].content).length, before[index], `第 ${index + 1} 条是最新读取，必须原样保留`);
  // 清理掉的要有回执 id，并且说清两条取回原文的路——只给 id，模型常常不知道该用哪个工具换回来。
  const cleared = JSON.parse(String(messages[0].content)) as { receiptId?: string; cleared?: boolean; note: string };
  assert.equal(cleared.cleared, true); assert.equal(cleared.receiptId, "r-old.html");
  assert.match(cleared.note, /builtin_context_ref/); assert.match(cleared.note, /builtin_read_file/);
  // 兜底那一档（protect=0）仍然能把所有结果清掉：能力变好不等于失控。
  const fallback = pruneToolResults(messages, 1200, 0);
  assert.equal(fallback.count, 3, "预算实在不够时，最近几次也要让路");
});

/**
 * 清理的不只是工具**返回**，还有调用**参数**。
 *
 * 真机数据：那次失败的「本轮工具与输出 11083 tokens」里，绝大多数不是工具返回的内容，
 * 而是模型写文件时放进 tool_calls 的整份文件内容——一个几百行的 HTML 就是几千 token，
 * 每一轮都跟着请求重发。结果清了、参数没清，等于只打扫了半个房间。
 */
test("工具结果清理：连调用的参数一起清，结构与取回路径都还在", () => {
  const bigFile = "<!doctype html>\n" + "x".repeat(9000);
  const messages: ChatMessage[] = [
    { role: "system", content: "前缀" },
    { role: "system", content: "注入层" },
    { role: "user", content: "写个页面" },
    { role: "assistant", content: "先建文件。", tool_calls: [{ id: "call-1", type: "function", function: { name: "builtin_write_file", arguments: JSON.stringify({ path: "game.html", content: bigFile }) } }] },
    { role: "tool", tool_call_id: "call-1", content: JSON.stringify({ receiptId: "r-1", result: { path: "game.html", bytes: 9014, sha256: "abc" } }) },
    { role: "user", content: "继续" }
  ];
  const before = messages.reduce((sum, message) => sum + messageTokens(message), 0);
  const result = pruneToolResults(messages, 1200, 0);
  assert.equal(result.calls, 1, "被清掉结果的那次调用，参数也要清");
  // 参数变成一段**合法 JSON**：上游对 tool_calls 的格式是有要求的，清成空字符串会让请求直接 400。
  const call = messages[3].tool_calls![0];
  const args = JSON.parse(String(call.function.arguments)) as { cleared?: boolean; tool?: string };
  assert.equal(args.cleared, true);
  assert.equal(args.tool, "builtin_write_file");
  // 成对结构不能破：tool_call 还在，对应的 tool 结果也还在（只是内容都被清成了说明）。
  assert.equal(messages[4].role, "tool");
  assert.equal(messages[4].tool_call_id, "call-1");
  assert.equal(messages.filter(message => message.role === "tool").length, 1);
  const after = messages.reduce((sum, message) => sum + messageTokens(message), 0);
  assert.ok(after < before / 3, `参数清掉之后应该省下大头，实测 ${before} → ${after}`);
});

/**
 * 代码检查工具：不执行、不联网，只解析。
 *
 * 真机上模型写了一个 game.js、页面引用它，而它自己看不出「引用的文件根本不在工作区」——
 * 本机没有终端，它没有别的手段确认「我写的东西至少不是坏的」，最后只能反过来问用户要内容。
 */
test("代码检查：报出语法问题的行号，并指出 HTML 引用了不存在的文件", async () => {
  const root = directory();
  const store = new Store(directory());
  try {
    writeFileSync(join(root, "index.html"), "<!doctype html>\n<html>\n<body>\n<div id=\"board\"></div>\n<script src=\"game.js\"></script>\n</body>\n</html>");
    const html = await executeTool(store, root, "builtin_code_check", { path: "index.html" }) as { ok: boolean; issues: unknown[]; missingReferences: string[]; summary: string };
    assert.equal(html.ok, false, "引用的 game.js 不在工作区，就不能说「没问题」");
    assert.deepEqual(html.missingReferences, ["game.js"], "要说清是哪一个引用不存在");
    assert.equal(html.issues.length, 0, "标签本身是闭合的");
    assert.match(html.summary, /game.js/);
    // 补上文件之后就该通过——否则模型永远拿不到一个「好了」的信号。
    writeFileSync(join(root, "game.js"), "const board = 1;\nfunction tick() { return board + 1; }\n");
    assert.equal((await executeTool(store, root, "builtin_code_check", { path: "index.html" }) as { ok: boolean }).ok, true);
    // JS 语法错误要给出原因（模型才知道去哪儿改）。
    writeFileSync(join(root, "broken.js"), "const a = 1;\nfunction tick( {\n");
    const js = await executeTool(store, root, "builtin_code_check", { path: "broken.js" }) as { ok: boolean; issues: { message: string }[] };
    assert.equal(js.ok, false);
    assert.ok(js.issues[0].message.length > 0, "要给出具体原因，不能只说「失败」");
    // 模块语法（import/export）不该被误报：先把这两类行抹平再解析。
    writeFileSync(join(root, "mod.mjs"), "import { readFile } from \"node:fs\";\nexport const value = 1;\n");
    assert.equal((await executeTool(store, root, "builtin_code_check", { path: "mod.mjs" }) as { ok: boolean }).ok, true, "模块写法是合法的");
    // 没闭合的标签要指出行号。
    const badHtml = await executeTool(store, root, "builtin_code_check", { text: "<div>\n<span>hi</span>\n", language: "html" }) as { ok: boolean; issues: { line: number; message: string }[] };
    assert.equal(badHtml.ok, false);
    assert.equal(badHtml.issues[0].line, 1, "说清是第 1 行的 <div> 没关");
    // JSON 与 CSS 各来一条。
    assert.equal((await executeTool(store, root, "builtin_code_check", { text: "{\"a\":1}", language: "json" }) as { ok: boolean }).ok, true);
    assert.equal((await executeTool(store, root, "builtin_code_check", { text: "{\n  \"a\": 1,\n}", language: "json" }) as { ok: boolean }).ok, false);
    assert.equal((await executeTool(store, root, "builtin_code_check", { text: "a{color:red", language: "css" }) as { ok: boolean }).ok, false, "少一个 } 要报出来");
    assert.equal((await executeTool(store, root, "builtin_code_check", { text: "a{color:red}", language: "css" }) as { ok: boolean }).ok, true, "配对的不该误报");
    // 它不执行任何代码：给一段会写文件的 JS，语法通过，但绝不能真的产生副作用。
    const dangerous = await executeTool(store, root, "builtin_code_check", { text: "require('node:fs').writeFileSync('不该出现的文件.txt','x')", language: "js" }) as { ok: boolean };
    assert.equal(dangerous.ok, true, "语法是合法的");
    assert.equal(existsSync(join(root, "不该出现的文件.txt")), false, "检查工具绝不能执行代码");
  } finally { store.close(); }
});

/**
 * 命令执行：现在默认开启（用户明确要求），但每条命令仍逐条审批，白名单对它不生效。
 *
 * 用户的诉求是「让它像主流智能体一样自己跑起来验证」，同时要求默认打开。代价要说清：
 * 本机没有系统级沙箱，一条命令就是以用户身份在整机执行。所以另外两条不能省——
 * 逐条批、不给一劳永逸的放行。
 */
test("命令执行默认开启：工具会下发；关掉后才不下发并说清怎么开", async () => {
  const fx = await fixture(); try {
    assert.equal(DEFAULT_SETTINGS.shell, true, "用户要求默认打开命令执行");
    const run = (await fx.request("/chat", "POST", { message: "随便" })).data;
    await fx.wait(run.id);
    const created = fx.app.store.require<Run>("runs", run.id);
    assert.ok(fx.app.runtime.toolNames(created).includes("builtin_run_command"), "默认开启时应该下发给模型");
    // 关掉之后：工具不再下发，直接调用也被拒并说清去哪儿开。
    await fx.request("/settings", "PUT", { shell: false });
    const closed = (await fx.request("/chat", "POST", { message: "再随便一次" })).data;
    await fx.wait(closed.id);
    const closedRun = fx.app.store.require<Run>("runs", closed.id);
    assert.ok(!fx.app.runtime.toolNames(closedRun).includes("builtin_run_command"), "关掉后不该下发给模型");
    await assert.rejects(executeTool(fx.app.store, closedRun.workspace!, "builtin_run_command", { command: "node --version" }), /设置/);
    assert.equal((await fx.request("/status")).data.features.shell, false, "状态要如实报「命令执行关闭」");
  } finally { await fx.close(); }
});

test("打开命令执行：能在工作区里跑命令、拿到退出码与输出，工作目录固定在工作区内", async () => {
  const fx = await fixture(); try {
    await fx.request("/settings", "PUT", { shell: true });
    assert.equal((await fx.request("/status")).data.features.shell, true);
    const session = (await fx.request("/sessions", "POST", { title: "命令验收" })).data;
    const run = (await fx.request("/chat", "POST", { message: "跑一下", sessionId: session.id })).data;
    await fx.wait(run.id);
    const created = fx.app.store.require<Run>("runs", run.id);
    assert.ok(fx.app.runtime.toolNames(created).includes("builtin_run_command"), "开了就要下发");

    // 命令确实在**工作区**里跑：写出来的文件落在工作区，而不是别处。
    const workspace = created.workspace!;
    const wrote = await executeTool(fx.app.store, workspace, "builtin_run_command", { command: "node -e \"require('fs').writeFileSync('run-command.txt','ok')\"" }) as { exitCode: number; cwd: string; changedFiles: { path: string; absolute: string; bytes: number }[] };
    assert.equal(wrote.exitCode, 0, "退出码要如实返回");
    assert.equal(wrote.cwd, ".", "工作目录默认就是工作区根目录");
    assert.equal(readFileSync(join(workspace, "run-command.txt"), "utf8"), "ok");
    assert.ok(wrote.changedFiles.some(file => file.path === "run-command.txt" && file.bytes === 2), "命令创建的文件要回传给界面");

    // 输出原样带回，失败要用退出码说话而不是猜。
    const ok = await executeTool(fx.app.store, workspace, "builtin_run_command", { command: "node -e \"console.log(6*7)\"" }) as { stdout: string; note: string };
    assert.match(ok.stdout, /42/);
    assert.match(ok.note, /成功/);
    const bad = await executeTool(fx.app.store, workspace, "builtin_run_command", { command: "node -e \"process.exit(3)\"" }) as { exitCode: number; note: string };
    assert.equal(bad.exitCode, 3);
    assert.match(bad.note, /非零退出码/);

    // 超时要真的收手，而不是一直挂着。
    const slow = await executeTool(fx.app.store, workspace, "builtin_run_command", { command: "node -e \"setTimeout(()=>{},5000)\"", timeoutMs: 1000 }) as { timedOut: boolean; note: string };
    assert.equal(slow.timedOut, true);
    assert.match(slow.note, /已终止/);

    // 工作目录不能越界：cwd 只能在工作区里。
    await assert.rejects(executeTool(fx.app.store, workspace, "builtin_run_command", { command: "node --version", cwd: "../" }), /工作区/);
    // 子目录可以用，但必须已存在：不存在时由路径校验拦下，报的是「没有这个路径」（并给出下一步）。
    await assert.rejects(executeTool(fx.app.store, workspace, "builtin_run_command", { command: "node --version", cwd: "没有这个目录" }), /没有这个路径|已存在/);
  } finally { await fx.close(); }
});

test("命令生成的报告、HTML 与二进制产物进入运行过程，供任务产物卡展示", async () => {
  const fx = await fixture("tool");
  try {
    await fx.request("/settings", "PUT", { shell: true });
    fx.setTool("builtin_run_command", {
      command: "node -e \"const fs=require('fs'); fs.writeFileSync('agent-report.md','# 报告\\n内容'); fs.writeFileSync('agent-page.html','<h1>页面</h1>'); fs.writeFileSync('agent-deck.pptx','binary-ish')\""
    });
    const run = (await fx.request("/chat", "POST", { message: "生成交付文件", accessMode: "full" })).data;
    await fx.wait(run.id);
    const finished = fx.app.store.require<Run>("runs", run.id);
    const files = finished.process?.flatMap(step => step.tools).flatMap(tool => tool.files || []) || [];
    assert.deepEqual(files.map(file => file.path).sort(), ["agent-deck.pptx", "agent-page.html", "agent-report.md"]);
    assert.ok(files.every(file => file.bytes > 0), "二进制和文本都要带回文件大小");
  } finally { await fx.close(); }
});

test("命令执行逐条审批：白名单与「本对话内自动批准」都对它不生效", async () => {
  const fx = await fixture(); try {
    await fx.request("/settings", "PUT", { shell: true });
    const session = (await fx.request("/sessions", "POST", { title: "命令审批" })).data;
    const run = (await fx.request("/chat", "POST", { message: "跑一下", sessionId: session.id })).data;
    await fx.wait(run.id);
    const created = fx.app.store.require<Run>("runs", run.id);
    const key = digest("builtin_run_command", { command: "node --version" });
    const signal = new AbortController().signal;
    // 第一次调用：必须停下来等人批。
    created.pending = [{ id: "cmd-1", type: "function", function: { name: "builtin_run_command", arguments: JSON.stringify({ command: "node --version" }) } }];
    assert.equal(await fx.app.runtime.tools(created, signal), false, "要停下来等审批");
    const approval = fx.app.store.list<{ id: string; tool: string; runId: string }>("approvals").find(item => item.runId === created.id)!;
    assert.equal(approval.tool, "builtin_run_command");
    // 即使批准时要求「记住」，也不该落成白名单——那等于把审批绑定内容这条护栏整根拆掉。
    await fx.request(`/runs/${created.id}/approve`, "POST", { approvalId: approval.id, decision: "approved", remember: "always" });
    await fx.wait(created.id);
    assert.equal((await fx.request("/approval-rules")).data.length, 0, "命令执行不许进白名单");
    assert.ok(fx.app.store.trace(created.id).some(event => event.type === "approval.decided"), "审批照常记录");
    assert.ok(key.length > 0);
  } finally { await fx.close(); }
});

/**
 * 内置技能目录里有「极简编码（ponytail）」，而且是**真的能解析出正文**。
 *
 * 用户要求把 ponytail 的开发范式固定给智能体用：前缀负责「每一轮都在」，
 * 这份技能负责「完整阶梯随取随用」。文件读不出来时前缀里那句「要完整阶梯时读技能…」
 * 就会指向一个不存在的东西——所以这条既验存在，也验解析。
 */
test("内置技能目录含极简编码（ponytail），正文与归属信息都在", () => {
  const file = join(ROOT, "packages", "catalog", "skills", "code-ponytail.md");
  assert.ok(existsSync(file), "内置目录里要有这个技能文件");
  const { meta, body } = parseSkillMd(readFileSync(file, "utf8"));
  assert.match(meta.name, /极简编码/);
  assert.equal(meta.category, "开发");
  assert.match(meta.whenToUse, /重构|依赖|简单点/);
  // 归属要写清：这是 MIT 的第三方方法论文本改写，不是团队原创。
  assert.match(meta.author, /Dietrich Gebert/);
  assert.match(meta.author, /MIT/);
  // 正文要真的有阶梯、注释约定与「什么时候不许偷懒」三块，缺一块这份技能就只是口号。
  assert.match(body, /七级阶梯/);
  assert.match(body, /ponytail:/);
  assert.match(body, /什么时候不许偷懒/);
  assert.match(body, /输入校验/);
});

test("演示编排：完整技能资源随应用内置，演示设计师能按绝对 root 读取流程与模板", async () => {
  const app = createApplication({ dataDir: directory(), builtins: false, autoSessionWorkspace: false });
  try {
    const skill = app.store.get<any>("plugins", "builtin.presentation-master");
    assert.ok(skill, "技能目录要有 Nexcore 演示编排");
    assert.equal(skill.enabled, true, "随产品自动安装并启用，不要求用户再去找技能包");
    assert.match(skill.resourceRoot, /presentation-master$/);

    const agent = app.store.agents().find(item => item.id === "builtin-agent-presentation");
    assert.ok(agent, "要预置演示设计师智能体");
    assert.match(agent!.instructions, /NEXCORE_PLAYBOOK/);
    for (const tool of ["builtin_skill_read", "builtin_run_command", "builtin_render_preview", "builtin_inspect_image"]) {
      assert.ok(agent!.tools.includes(tool), `演示设计师缺少工具 ${tool}`);
    }
    const playbook = await executeTool(app.store, app.workspace, "builtin_skill_read", {
      skill: "演示编排", path: "NEXCORE_PLAYBOOK.md"
    }) as { root: string; content: string };
    assert.match(playbook.root, /packages[\\/]catalog[\\/]skill-packages[\\/]presentation-master$/);
    assert.match(playbook.content, /Nexcore 演示编排执行手册/);
    assert.match(playbook.content, /templates\/decks\/nexcore-instrument/);
    const routing = await executeTool(app.store, app.workspace, "builtin_skill_read", {
      skill: "演示编排", path: "workflows/routing.md"
    }) as { content: string };
    assert.match(routing.content, /Route selection authority/);
    assert.ok(existsSync(join(playbook.root, "templates", "decks", "nexcore-instrument", "exports", "nexcore-instrument_template_preview.pptx")));
    assert.ok(existsSync(join(playbook.root, "THIRD_PARTY_NOTICES.md")), "MIT 归属必须随包保留");
  } finally { await app.close(); }
});

/**
 * 联网搜索：把「网络搜索」那套 Exa 用法封成原生工具。
 *
 * 三道门都要挡住并且说清怎么开：没联网、没 Key、Key 被拒。
 * 结果只回摘录——用户刚抱怨过 token 消耗，整页正文一次就是几万 token。
 */
test("联网搜索：没联网、没 Key 都明确拒绝；配好后按 Exa 契约发请求且只回摘录", async () => {
  const store = new Store(directory());
  const workspace = directory();
  let sawKey = ""; let sawBody: Record<string, unknown> = {};
  const exa = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(chunk as Buffer);
    sawKey = String(req.headers["x-api-key"] || "");
    sawBody = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ results: [
      { title: "俄罗斯方块旋转系统", url: "https://example.com/srs", publishedDate: "2026-08-01T00:00:00.000Z", author: "某人", highlights: ["第一段摘录。", "第二段摘录。", "第三段不该出现。"] },
      { title: "七袋随机", url: "https://example.com/bag", highlights: ["又一段摘录。"] }
    ] }));
  });
  await listenSafe(exa);
  const base = `http://127.0.0.1:${(exa.address() as { port: number }).port}`;
  try {
    // ① 没联网：拒绝，并说清去哪儿开。
    await assert.rejects(executeTool(store, workspace, "builtin_web_search", { query: "x" }), /允许外部网络/);
    // ② 联网但没 Key：拒绝，并说清去哪儿填。
    store.put("settings", { ...store.settings(), network: true });
    await assert.rejects(executeTool(store, workspace, "builtin_web_search", { query: "x" }), /还没有配置联网搜索的 API Key/);
    // ③ 配上自建地址与 Key：真的发出去，参数按 Exa 的契约来。
    store.put("search", { id: "search", baseUrl: base });
    secrets.set("search", "exa-test-key");
    const result = await executeTool(store, workspace, "builtin_web_search", { query: "俄罗斯方块 SRS", count: 2, freshness: "week" }) as { results: { url: string; publishedDate?: string; highlights: string[] }[]; note: string };
    assert.equal(sawKey, "exa-test-key", "Key 要按 Exa 的 x-api-key 头发出去");
    assert.equal(sawBody.numResults, 2);
    assert.equal(sawBody.maxAgeHours, 168, "week 要换算成 168 小时");
    assert.deepEqual(sawBody.contents, { highlights: true }, "只要摘录，不要整页正文");
    assert.equal(result.results.length, 2);
    assert.equal(result.results[0].url, "https://example.com/srs");
    assert.equal(result.results[0].publishedDate, "2026-08-01");
    assert.equal(result.results[0].highlights.length, 2, "每条最多两段摘录：省 token");
    assert.match(result.note, /完整链接/);
  } finally { store.close(); exa.close(); }
});

/** 抓网页正文：去标签、压空白、限长；不是爬虫，只服务「进去看这一条的细节」。 */
test("抓网页正文：去标签取纯文本并限长，非 http 地址直接拒", async () => {
  const store = new Store(directory());
  store.put("settings", { ...store.settings(), network: true });
  const page = createServer((_req, res) => { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end("<html><head><style>a{color:red}</style></head><body><script>var x=1</script><h1>标题</h1><p>正文第一段。</p></body></html>"); });
  await listenSafe(page);
  const url = `http://127.0.0.1:${(page.address() as { port: number }).port}/doc`;
  try {
    await assert.rejects(executeTool(store, directory(), "builtin_web_fetch", { url }), /不允许访问本机、内网或保留地址/);
    const result = await executeTool(store, directory(), "builtin_web_fetch", { url }, { allowPrivateNetwork: true }) as { text: string };
    assert.match(result.text, /标题/);
    assert.match(result.text, /正文第一段/);
    assert.ok(!/<h1>/.test(result.text), "标签要去掉");
    assert.ok(!/color:red/.test(result.text), "样式要去掉");
    assert.ok(!/var x=1/.test(result.text), "脚本要去掉");
    await assert.rejects(executeTool(store, directory(), "builtin_web_fetch", { url: "file:///C:/secret.txt" }), /只支持 http/);
  } finally { store.close(); page.close(); }
});

/**
 * 官方 API 文档目录：模型回答「怎么接 / 多少钱 / 有哪些模型 / 去哪申请 Key」之前先查它。
 * 目录离线可用、只返回官方链接；工具本身不联网。
 */
test("官方 API 文档目录：离线可查、只返回官方链接，模型工具拿得到", async () => {
  const deep = searchApiDocs("deepseek");
  assert.equal(deep[0].id, "deepseek");
  assert.match(deep[0].docs, /^https:\/\/api-docs\.deepseek\.com/);
  assert.match(deep[0].pricing || "", /pricing/);
  const silicon = searchApiDocs("硅基流动 价格");
  assert.equal(silicon[0].id, "siliconflow");
  assert.match(silicon[0].pricing || "", /siliconflow/);
  const fx = await fixture();
  try {
    const result = await executeTool(fx.app.store, directory(), "builtin_api_docs", { query: "gemini models" }) as { count: number; results: { id: string; models?: string }[] };
    assert.ok(result.count > 0);
    assert.equal(result.results[0].id, "gemini");
    assert.match(result.results[0].models || "", /ai\.google\.dev/);
    assert.ok(fx.app.store.require<{ tools: string[] }>("agents", "assistant").tools.includes("builtin_api_docs"), "通用助手要拿到这条工具");
  } finally { await fx.close(); }
});

/**
 * 派发子智能体（builtin_delegate）：同一个模型、同一个工作区，并行跑，只能读。
 *
 * 三条断言对应三个刻意的设计：① 结果交得回来；② 子智能体手上没有写工具（否则三个并发写会互相覆盖，
 * 而且每个都会停下来等审批，父任务就卡死了）；③ 它们住在隐藏子会话里，不往主会话灌回复、也不进侧边栏。
 */
test("派发子智能体：并行完成并把结果交回来，子智能体只能读、不进主会话", async () => {
  const fx = await fixture(); try {
    const created = (await fx.request("/chat", "POST", { message: "派几个小智能体" })).data;
    const parent = await fx.wait(created.id);
    const delegated = await fx.app.runtime.delegate(parent, { tasks: "第一件事：查 A\n第二件事：查 B", contextMode: "snapshot" }) as { tasks: { task: string; status: string; output: string; runId: string }[]; note: string };
    assert.equal(delegated.tasks.length, 2);
    for (const task of delegated.tasks) {
      assert.equal(task.status, "completed", `子任务应当跑完，实为 ${task.status}`);
      assert.ok(task.output.length > 0, "要带回结论");
    }
    assert.match(delegated.note, /只能读不能写/);
    const children = delegated.tasks.map(task => fx.app.store.require<Run>("runs", task.runId));
    for (const child of children) {
      assert.equal(child.kind, "subtask");
      assert.equal(child.model, parent.model, "要的就是同一个模型并发");
      const tools = fx.app.runtime.toolNames(child);
      assert.ok(!tools.includes("builtin_write_file") && !tools.includes("builtin_edit_file"), "子智能体不能写文件");
      assert.ok(!tools.includes("builtin_run_command") && !tools.includes("builtin_delegate"), "也不能跑命令或再派发");
      assert.ok(tools.includes("builtin_read_file"), "但读文件、查知识库这些要有");
      assert.match(child.input, /<context_snapshot>[\s\S]*派几个小智能体/);
    }
    const sessions = (await fx.request("/sessions")).data as { title: string }[];
    assert.ok(!sessions.some(session => /子智能体/.test(session.title)), "子会话不该出现在会话列表里");
    const messages = (await fx.request(`/sessions/${parent.sessionId}/messages`)).data as { role: string }[];
    assert.equal(messages.filter(message => message.role === "assistant").length, 1, "主会话里只该有本轮那一条回复");
    const trace = fx.app.store.trace(parent.id).map(event => event.type);
    assert.ok(trace.includes("delegate.start") && trace.includes("delegate.done"), "轨迹里要留下派发记录");
    /**
     * 轻量摘要（界面每 2.5 秒拉一次用它刷新用量与花费）：
     * ① 子智能体带着 parentRunId，界面才能把它们挂到父运行下面；
     * ② 它必须真的轻——不带 process / checkpoint，否则每两秒搬一遍几百 KB 的过程记录。
     */
    const summary = (await fx.request("/runs/summary")).data as Record<string, unknown>[];
    const own = summary.find(row => row.id === parent.id)!;
    assert.equal(own.steps, parent.steps);
    assert.equal(typeof own.cost, "number", "花费要在摘要里，界面才刷得到");
    assert.ok(!("process" in own) && !("checkpoint" in own), "摘要不能带过程记录");
    for (const task of delegated.tasks) {
      const row = summary.find(item => item.id === task.runId)!;
      assert.equal(row.parentRunId, parent.id, "子智能体要记着是谁派的");
      assert.equal(row.kind, "subtask");
    }
  } finally { await fx.close(); }
});

test("派发子智能体：1000 字符上限按每个子任务计算，不按整段批次计算", () => {
  const task = (name: string, detail: string) => `@结构审计员 ${name}：${detail.repeat(20)}`;
  const source = [
    task("检查项目结构", "核对包边界、入口、依赖方向并给出证据路径。"),
    task("检查测试覆盖", "列出高风险失败路径和缺失测试，不对文件做任何修改。"),
    task("检查 UI 可访问性", "核对移动端响应式、键盘操作、焦点和对比度。")
  ].join("\n");

  assert.ok(source.length > 1000, "三个完整子任务合在一起应超过旧的整段上限");
  assert.equal(validateTool("builtin_delegate", { tasks: source }).name, "builtin_delegate");
  assert.throws(
    () => validateTool("builtin_delegate", { tasks: "查".repeat(1001) }),
    /第 1 个子任务有 1001 个字符/
  );
  assert.throws(
    () => validateTool("builtin_delegate", { tasks: Array.from({ length: 9 }, (_, index) => `任务 ${index + 1}`).join("\n") }),
    /最多 8 行/
  );
});

test("run_command accepts long multi-line commands instead of applying the short identifier limit", () => {
  const command = `node -e "${"console.log('ok');".repeat(120)}"`;
  assert.ok(command.length > 1000);
  assert.equal(validateTool("builtin_run_command", { command }).name, "builtin_run_command");
});

test("computer payload accepts long pasted task text instead of applying the short identifier limit", () => {
  const payload = JSON.stringify({
    action: "paste",
    target: { frameId: "frame", cell: "D3" },
    text: "校园团队任务看板需求。".repeat(200)
  });
  assert.ok(payload.length > 1000);
  assert.equal(validateTool("builtin_computer", { mode: "act", payload }).name, "builtin_computer");
});

test("内置 Open Code Review 子智能体能读取真实 Git 变更", async () => {
  const fx = await fixture(); try {
    const workspace = mkdtempSync(join(tempRoot, "open-review-"));
    execFileSync("git", ["init", "-q"], { cwd: workspace, windowsHide: true });
    execFileSync("git", ["config", "user.email", "review@example.invalid"], { cwd: workspace });
    execFileSync("git", ["config", "user.name", "Review Test"], { cwd: workspace });
    writeFileSync(join(workspace, "sample.ts"), "export const value = 1;\n");
    execFileSync("git", ["add", "sample.ts"], { cwd: workspace });
    execFileSync("git", ["commit", "-qm", "initial"], { cwd: workspace });
    writeFileSync(join(workspace, "sample.ts"), "export const value = 2;\n");

    const diff = await executeTool(fx.app.store, workspace, "builtin_git_diff", { scope: "workspace" }) as {
      files: string[]; diff: string; untracked: string[];
    };
    assert.deepEqual(diff.files, ["sample.ts"]);
    assert.match(diff.diff, /value = 2/);

    const reviewer = fx.app.store.require<{ instructions: string; tools: string[] }>("agents", "builtin-agent-open-code-review");
    assert.match(reviewer.instructions, /行级/);
    assert.ok(reviewer.tools.includes("builtin_git_diff") && reviewer.tools.includes("builtin_review_rules"));
    assert.match(fx.app.store.require<{ instructions: string }>("agents", "assistant").instructions, /DeerFlow 2\.0/);
  } finally { await fx.close(); }
});

/**
 * 单价自动获取：从官方价目页读当前报价，读不到就明确说读不到。
 *
 * 用户的原话是「单价你自己爬虫获取啊」。这里守住三条：解析要对、默认取**最贵那一档**（免得护栏失效）、
 * 没实现的模型必须返回「没读到」——编一个像真的数字，比不填危险得多。
 */
test("单价参考：官方价目页解析、内置快照取最贵档、未实现的模型如实说读不到", () => {
  const page = "MODEL|deepseek-flash|(1)|deepseek-v4-pro|BASE URL (OpenAI Format)|https://api.deepseek.com|BASE URL (Anthropic Format)|https://api.deepseek.com/anthropic|MODEL VERSION|DeepSeek-V4.1-Flash|DeepSeek-V4-Pro-0813|CONTEXT LENGTH|1M|FEATURES|Json Output|✓|✓|PRICING|(2)|"
  + "1M INPUT TOKENS|(CACHE HIT)|OFF-PEAK|$0.003|$0.022|PEAK|$0.006|$0.044|"
  + "1M INPUT TOKENS|(CACHE MISS)|OFF-PEAK|$0.15|$0.66|PEAK|$0.3|$1.32|"
  + "1M OUTPUT TOKENS|OFF-PEAK|$0.6|$1.98|PEAK|$1.2|$3.96|Concurrency Limit|(3)|2500|500|";
  const parsed = parseDeepSeekPricing(page);
  assert.deepEqual(Object.keys(parsed).sort(), ["deepseek-flash", "deepseek-v4-pro"]);
  const flash = parsed["deepseek-flash"];
  assert.equal(flash.length, 4, "四档：高峰/非高峰 × 缓存命中/未命中");
  assert.equal(flash.find(tier => tier.label === "高峰 · 缓存未命中")!.input, 0.3);
  assert.equal(flash.find(tier => tier.label === "非高峰 · 缓存命中")!.output, 0.6);
  const pro = parsed["deepseek-v4-pro"];
  assert.equal(pro.find(tier => tier.label === "高峰 · 缓存未命中")!.input, 1.32);
  // 页面结构不对时不能硬凑出数字。
  assert.deepEqual(parseDeepSeekPricing("完全不是价目页的一段文字"), {});
  // 内置快照：默认取最贵那一档（高峰 · 缓存未命中），并写明来源与抄录日期。
  const snapshot = snapshotPrice("deepseek-flash")!;
  assert.equal(snapshot.currency, "CNY");
  assert.equal(snapshot.input, 2.13);
  assert.equal(snapshot.output, 8.52);
  assert.match(snapshot.sourceLabel, /DeepSeek 官方价目页/);
  assert.match(snapshot.asOf, /^\d{4}-\d{2}-\d{2}$/, "快照必须带日期：报价会变");
  assert.match(snapshot.note, /换算/, "换算口径要写在结果里");
  assert.equal(snapshot.tiers.length, 4);
  // 内置人民币快照：硅基流动免费档、Agnes 推广价与原价并存、付费型号照实标。
  const glm = snapshotPrice("THUDM/GLM-4-9B-0414")!;
  assert.equal(glm.input, 0); assert.equal(glm.output, 0);
  assert.match(glm.sourceLabel, /硅基流动/);
  assert.equal(glm.tiers[0].label, "免费档");
  const agnes = snapshotPrice("agnes-3.0-flash")!;
  assert.equal(agnes.input, 0, "默认采用推广现价");
  assert.equal(agnes.tiers.find(tier => tier.label === "原价")!.input, 0.35, "原价要保留，推广结束能照着改");
  const agnesPro = snapshotPrice("agnes-2.5-pro")!;
  assert.equal(agnesPro.input, 3); assert.equal(agnesPro.output, 6);
  // 没实现的模型：没有就是没有。
  assert.equal(snapshotPrice("gpt-4o"), null);
  assert.equal(snapshotPrice("完全不认识的模型"), null);
});

/** 服务端那条路：隐私模式下不联网，但内置快照照样给得出价；不认识的模型要回一句能照做的话。 */
test("单价提示接口：离线用快照、未实现解析的模型回可照做的说明", async () => {
  const fx = await fixture(); try {
    const known = (await fx.request("/price-hint", "POST", { model: "deepseek-flash" })).data;
    assert.equal(known.found, true);
    assert.equal(known.live, false, "隐私模式下不去读官方页面");
    assert.equal(known.input, 2.13);
    const unknown = (await fx.request("/price-hint", "POST", { model: "gpt-4o" })).data;
    assert.equal(unknown.found, false);
    assert.match(unknown.reason, /只对 DeepSeek|手动填写/);
    assert.equal((await fx.request("/price-hint", "POST", {})).status, 400, "模型标识不能空着");
  } finally { await fx.close(); }
});

/**
 * 单价校正：内置端点按官网快照标好；用户自己接入的端点也能一键校正。
 * 但「官网价」只对校正结果成立——用户手动改价后，服务端必须把来源标记清掉。
 */
test("单价校正：内置端点按官网价标记，用户端点可校正，手动改价会清掉官网价标记", async () => {
  const fx = await fixture();
  const upstream = `http://127.0.0.1:${fx.port}/v1`;
  try {
    const glm = (await fx.request("/providers", "POST", { name: "内置 GLM", baseUrl: upstream, model: "THUDM/GLM-4-9B-0414", inputPrice: 9, outputPrice: 9, capabilities: ["chat"] })).data;
    const corrected = (await fx.request(`/providers/${glm.id}/correct-price`, "POST", {})).data;
    assert.equal(corrected.hint.input, 0);
    assert.equal(corrected.provider.priceOfficial, true);
    assert.match(corrected.provider.priceSource, /硅基流动/);
    assert.match(corrected.provider.priceAsOf, /^\d{4}-\d{2}-\d{2}$/);

    // 用户自己的 DeepSeek 填成 0/0：校正成官网快照价，来源写清楚。
    const deep = (await fx.request("/providers", "POST", { name: "我的 DeepSeek", baseUrl: upstream, model: "deepseek-flash", inputPrice: 0, outputPrice: 0, capabilities: ["chat"] })).data;
    const fixed = (await fx.request(`/providers/${deep.id}/correct-price`, "POST", {})).data;
    assert.equal(fixed.provider.inputPrice, 2.13);
    assert.equal(fixed.provider.outputPrice, 8.52);
    assert.equal(fixed.provider.priceOfficial, true);

    // 手动改价：原来的「官网价」标记必须消失，不能让用户以为自己那组数字来自官网。
    await fx.request(`/providers/${deep.id}`, "POST", { ...fixed.provider, inputPrice: 1, outputPrice: 2, apiKey: "" });
    const manual = fx.app.store.get<Provider>("providers", deep.id)!;
    assert.equal(manual.priceOfficial, false);
    assert.equal(manual.priceSource, "");

    // 没有可验证报价的模型：明确报错，不猜。
    const unknown = (await fx.request("/providers", "POST", { name: "未知模型", baseUrl: upstream, model: "totally-unknown", inputPrice: 0, outputPrice: 0, capabilities: ["chat"] })).data;
    const failed = await fx.request(`/providers/${unknown.id}/correct-price`, "POST", {});
    assert.equal(failed.status, 400);
    assert.match(String(failed.error.message), /没有找到/);

    // 批量校正：能校正的照做，跳过的逐个列出来。
    const batch = (await fx.request("/providers/correct-prices", "POST", {})).data;
    assert.ok(batch.corrected.length >= 2);
    assert.ok(batch.skipped.some((name: string) => name.includes("totally-unknown")));
  } finally { await fx.close(); }
});

/**
 * 图片交给小模型读，主模型不变（用户要的正是这个分工）。
 *
 * 规则（这一轮定稿，之前那条「自己看得懂就一律不调识图」被用户的实际用法推翻了）：
 * - 主模型看不懂 → 必须先由识图端点描述成文字注进上下文，主模型照旧；
 * - 主模型看得懂、且**显式指定了另一个识图端点** → 也先读一遍（用户原话「我的 AI 问他图片内容，
 *   他解析后告诉 AI」；配了识图端点却被跳过，用户的感觉就是「我配的它根本没用」）；
 * - 主模型看得懂、自动挑到的识图端点就是它自己 → 原生发图，不做多余的一次调用（同一个端点读一遍
 *   再写给自己纯属浪费）；
 * - 主模型看不懂、又没有可用的识图端点 → **当场报错说清怎么配**，不静默把图发给看不见它的模型；
 * - 想看更细的细节 → builtin_view_image 追问，答案以文字回来。
 */
test("识图交给小模型：看不懂就先描述；显式指定了识图端点时看得懂的模型也先读一遍", async () => {
  const fx = await fixture();
  const upstream = `http://127.0.0.1:${fx.port}/v1`;
  const add = async (name: string, model: string, capabilities: string[]) =>
    (await fx.request("/providers", "POST", { name, baseUrl: upstream, model, inputPrice: 0, outputPrice: 0, capabilities })).data;
  try {
    const sees = await add("看得懂", "vision-chat", ["chat", "vision"]);
    const blind = await add("只会聊天", "chat-only", ["chat"]);
    const reader = await add("读图的", "vision-only", ["vision"]);
    await fx.request("/settings", "PUT", { visionProvider: reader.id });
    const image = [{ name: "a.png", dataUrl: "data:image/png;base64," + PNG_1X1 }];

    // ① 主模型会看图，而且显式指定了**另一个**识图端点：照用户的配置先读一遍，图照旧原生发。
    const before = fx.calls();
    const seen = (await fx.request("/chat", "POST", { message: "这是什么", providerId: sees.id, attachments: image })).data;
    const seenRun = await fx.wait(seen.id);
    assert.equal(fx.calls(), before + 2, "一次识图 + 一次对话");
    assert.match(seenRun.visionNote || "", /图片证据/, "独立识别链路要给出结构化证据");
    assert.equal(fx.imageCounts().slice(-2)[0], 1, "识图请求带一张图");
    assert.equal(fx.imageCounts().at(-1), 0, "主模型只收文字证据，不再重复收原图");
    // ② 没指定识图端点时也先走独立链路；主模型不会因为自己会看图就把原图再塞一遍。
    await fx.request("/settings", "PUT", { visionProvider: "" });
    const solo = fx.calls();
    const single = (await fx.request("/chat", "POST", { message: "这是什么", providerId: sees.id, attachments: image })).data;
    const singleRun = await fx.wait(single.id);
    assert.equal(fx.calls(), solo + 2, "独立识图一次 + 主模型一次");
    assert.match(singleRun.visionNote || "", /图片证据/, "独立链路始终产出文字证据");
    assert.equal(fx.imageCounts().at(-1), 0, "主模型只收文字");
    await fx.request("/settings", "PUT", { visionProvider: reader.id });

    // ③ 主模型看不懂：先由识图端点描述，再交给主模型；描述进上下文也留在运行上。
    const blindBefore = fx.calls();
    const described = (await fx.request("/chat", "POST", { message: "这是什么", providerId: blind.id, attachments: image })).data;
    const describedRun = await fx.wait(described.id);
    assert.equal(describedRun.providerId, blind.id, "主模型不变");
    assert.ok(fx.calls() >= blindBefore + 2, "要真的多一次识图调用");
    assert.match(describedRun.visionNote || "", /图片证据/, "描述要留下");
    assert.match((describedRun.injection || []).join("\n"), /图片证据/, "描述要进上下文");
    // 安全约束仍然排在注入层最后：识图描述插在它前面。
    const injection = describedRun.injection || [];
    assert.match(injection.at(-1)!, /【安全约束】/, "安全约束永远在最后");
  } finally { await fx.close(); }
});

/**
 * 带图的一轮不能被误判成「超出窗口」。
 *
 * 这是真实缺陷的回归测试：调用前的窗口校验曾用 `JSON.stringify(messages)` 估输入规模，
 * 于是把 data URL 里的 base64 原样算成 token——一张 200 KB 截图 base64 后 27 万字符，
 * 按「两字节一 token」估出十三万，**任何一次带图的对话都会当场报「本轮上下文超过 X 的窗口」**，
 * 图根本发不出去。图片必须按固定值算（provider.ts 的 IMAGE_TOKENS），这条测试钉住这一点。
 */
test("带图对话不被误判超窗口：独立识图后主模型只收文字，估算不按 base64 长度算", async () => {
  const fx = await fixture();
  const upstream = `http://127.0.0.1:${fx.port}/v1`;
  try {
    // 窗口 32768：按 base64 估必然超（约 13 万），按「一张图 1600」估则绰绰有余。
    const small = (await fx.request("/providers", "POST", { name: "小窗口", baseUrl: upstream, model: "small-window", contextWindow: 32768, inputPrice: 0, outputPrice: 0, capabilities: ["chat", "vision"] })).data;
    const big = "A".repeat(200 * 1024);
    const before = fx.calls();
    const run = (await fx.request("/chat", "POST", { message: "这张图里是什么", providerId: small.id, attachments: [{ name: "big.png", dataUrl: "data:image/png;base64," + big }] })).data;
    const done = await fx.wait(run.id);
    assert.equal(done.status, "completed", "带图的一轮要能正常跑完，而不是被判超窗口");
    assert.equal(done.error, "");
    assert.equal(fx.calls(), before + 2, "一次独立识图 + 一次文字推理");
    // 图确实交给识图链路了，但主模型不再重复收原图。
    assert.equal(fx.imageCounts().slice(-2)[0], 1, "图片要真的交给识图链路");
    assert.equal(fx.imageCounts().at(-1), 0, "主模型只收文字证据");
    // 四区块报告里当前输入那一段同样按固定值算（不是按 base64）。
    const context = (await fx.request(`/runs/${run.id}/context`)).data;
    const inputBlock = context.report?.blocks?.find((block: any) => block.name === "input");
    if (inputBlock) assert.ok(inputBlock.tokens < 5000, `图片不该把输入区块撑到 ${inputBlock.tokens} tokens`);
  } finally { await fx.close(); }
});

/**
 * 多张图：**一张一次调用、并行**，答案按图号分列。
 *
 * 用户的原话是「同时上传多张就并行同一个识图模型」。塞进一个请求的做法在真实网关上常常只回来
 * 一段笼统的话（有些网关只看第一张），而且分不清哪句说的是哪张图。
 */
test("识图：多张图各调一次并并行，答案按图号分列", async () => {
  const fx = await fixture();
  const upstream = `http://127.0.0.1:${fx.port}/v1`;
  const add = async (name: string, model: string, capabilities: string[]) =>
    (await fx.request("/providers", "POST", { name, baseUrl: upstream, model, inputPrice: 0, outputPrice: 0, capabilities })).data;
  try {
    const blind = await add("只会聊天", "chat-only", ["chat"]);
    const reader = await add("读图的", "vision-only", ["vision"]);
    await fx.request("/settings", "PUT", { visionProvider: reader.id });
    const images = [1, 2, 3].map(index => ({ name: `shot-${index}.png`, dataUrl: "data:image/png;base64," + PNG_1X1 }));
    const before = fx.calls();
    const run = (await fx.request("/chat", "POST", { message: "这三张图分别是什么", providerId: blind.id, attachments: images })).data;
    const done = await fx.wait(run.id);
    assert.equal(done.status, "completed");
    // 三张图 = 三次识图 + 一次主模型，别把三张塞进一个请求。
    assert.equal(fx.calls() - before, 4, "每张图各一次识图调用");
    const counts = fx.imageCounts().slice(before);
    assert.deepEqual(counts.slice(0, 3), [1, 1, 1], "每次识图请求只带一张图");
    assert.equal(counts.at(-1), 0, "主模型看不懂图时只收文字（描述已在注入层里），不再把几百 KB 的图塞给它");
    // 描述按图号分列，并如实写出调用次数。
    assert.match(done.visionNote || "", /图 1/);
    assert.match(done.visionNote || "", /图 3/);
    assert.match(done.visionNote || "", /3 次调用/);
    assert.match((done.injection || []).join("\n"), /图片证据/);
  } finally { await fx.close(); }
});

test("图片证据交叉核对：OCR 原文与视觉模型判断分开保留，冲突不被抹平", () => {
  const evidence = visionEvidence(0, {
    ok: true,
    text: "错误代码：ETIMEDOUT",
    engine: "Windows OCR · zh-Hans-CN",
    lines: []
  }, "这是一个设置页面，右上角有一个蓝色按钮。");
  assert.match(evidence, /本地 OCR（Windows OCR/);
  assert.match(evidence, /ETIMEDOUT/);
  assert.match(evidence, /视觉模型独立观察/);
  assert.match(evidence, /蓝色按钮/);
  assert.match(evidence, /冲突时不要自行抹平/);
});

test("Windows OCR 乱码必须标成低可信，改由视觉模型负责逐字转录", () => {
  const evidence = visionEvidence(0, {
    ok: true,
    text: "pSeek �� 0 �� \\���ϴ�@��& I䲡���@���� 0 G i t H b GIaude",
    engine: "Windows OCR · zh-Hans-CN",
    lines: []
  }, "可见文字：DeepSeek、GitHub、Claude、OpenCode、Agent。");
  assert.match(evidence, /本地 OCR.*低可信度/);
  assert.match(evidence, /视觉模型的独立文字转录为主/);
  assert.match(evidence, /DeepSeek、GitHub、Claude/);
  assert.doesNotMatch(evidence, /图中实际文字以 OCR 原文为准/);
});

test("识图端点失败时自动换到窗口更大的视觉端点，主模型不被图片撑爆", async () => {
  const fx = await fixture();
  const upstream = `http://127.0.0.1:${fx.port}/v1`;
  const add = async (name: string, model: string, capabilities: string[], contextWindow: number) =>
    (await fx.request("/providers", "POST", { name, baseUrl: upstream, model, inputPrice: 0, outputPrice: 0, capabilities, contextWindow })).data;
  try {
    const blind = await add("主对话", "chat-only", ["chat"], 65536);
    const first = await add("小窗口识图", "vision-small", ["vision"], 8000);
    const backup = await add("大窗口识图", "vision-large", ["vision"], 128000);
    await fx.request("/settings", "PUT", { visionProvider: first.id });
    fx.failModel("vision-small");
    const run = (await fx.request("/chat", "POST", {
      message: "这张图里是什么", providerId: blind.id,
      attachments: [{ name: "a.png", dataUrl: "data:image/png;base64," + PNG_1X1 }]
    })).data;
    const done = await fx.wait(run.id);
    assert.equal(done.status, "completed");
    assert.match(String(done.visionNote || ""), /大窗口识图|vision-large/, "首选识图失败后要落到下一个可用视觉端点");
    assert.equal(fx.imageCounts().at(-1), 0, "主模型收到的是文字证据，不再重复收图");
  } finally { await fx.close(); }
});


/**
 * 弱模型的两种坏输出，不许把一次对话拖成几十轮。
 *
 * 实测起因：内置的免费小模型 GLM-4-9B 把整段回答塞进一个**没有名字**的 tool_call 里，
 * 我们反复回「参数不是 JSON」，它就反复重发——一句「你好」跑了 34 轮、6 万 token，
 * 最后回答还是一片空白。两条防线：① 无名的调用当正文收下；② 参数错误累计 6 次就停用工具。
 */
test("弱模型的坏工具调用：无名的当正文收下，反复出错则运行级熔断", async () => {
  const nameless = await fixture("nameless");
  try {
    const run = (await nameless.request("/chat", "POST", { message: "你好" })).data;
    const done = await nameless.wait(run.id);
    assert.equal(done.status, "completed");
    assert.match(String(done.output), /我是一个能帮助用户完成各种任务的助手/, "无名的调用要当正文收下");
    assert.equal(nameless.calls(), 1, "一次调用就该结束，不能反复重试");
    assert.ok(nameless.app.store.trace(run.id).some(event => event.type === "tool.malformed"), "要留一条「丢掉了畸形调用」的事件");
  } finally { await nameless.close(); }

  const bad = await fixture("bad_tools");
  try {
    const run = (await bad.request("/chat", "POST", { message: "做点事" })).data;
    const done = await bad.wait(run.id);
    assert.equal(done.status, "completed");
    assert.match(String(done.output), /测试回答/, "熔断之后要能正常用文字回答");
    const events = bad.app.store.trace(run.id);
    assert.ok(events.some(event => event.type === "tools.disabled"), "要留一条熔断事件");
    // 6 次参数错误 + 1 次文字回答 = 7 次调用；没有熔断的话会一路跑到步骤上限。
    assert.equal(bad.calls(), 7, `熔断前后的调用次数不对：${bad.calls()}`);
  } finally { await bad.close(); }
});

/**
 * 「免费模型Auto」：在你**自己配好的免费端点**里挑一个，挑完落成具体端点。
 *
 * 用户的原话是「内置模型删掉，改成免费模型Auto，做一个智能路由调用免费模型」。
 * 这里的几条断言分别钉住：免费可用时先选免费；同免费里挑窗口大的；
 * 选中的是谁要能查（运行记录与事件）；用户模型只排在免费池之后；
 * 免费池为空时能落到用户模型，一个能用的都没有时才说清怎么配。
 */
test("免费模型Auto：只在免费端点里挑、挑窗口大的、坏了换下一个免费端点", async () => {
  const fx = await fixture();
  const upstream = `http://127.0.0.1:${fx.port}/v1`;
  const add = async (name: string, model: string, inputPrice: number, outputPrice: number, contextWindow?: number) =>
    (await fx.request("/providers", "POST", { name, baseUrl: upstream, model, inputPrice, outputPrice, ...(contextWindow ? { contextWindow } : {}), capabilities: ["chat"] })).data;
  try {
    // ① 先来一个付费端点：它绝不能被 Auto 选中。
    const paid = await add("付费端点", "paid-model", 3, 6, 200000);
    const small = await add("免费小窗口", "free-small", 0, 0, 8000);
    const big = await add("免费大窗口", "free-big", 0, 0, 128000);
    const first = (await fx.request("/chat", "POST", { message: "你好", providerId: FREE_AUTO })).data;
    const done = await fx.wait(first.id);
    assert.equal(done.model, "free-big", "同是免费时，窗口大的优先");
    assert.equal(fx.app.store.require<Run>("runs", first.id).providerId, big.id, "选完要落成具体端点，历史才查得清");
    // ② 这次选谁、还考虑过谁：轨迹里要写得出来。
    const event = fx.app.store.trace(first.id).find(item => item.type === "route.auto");
    assert.ok(event, "要留一条 route.auto 事件");
    assert.equal(event!.data.picked, big.id);
    assert.deepEqual((event!.data as any).considered.slice(0, 2), [big.id, small.id], "免费可用时，用户模型不能抢在免费端点前面");
    // ③ 其余免费端点先接进降级链；用户模型只排在免费池后面兜底。
    const settings = fx.app.store.require<Run>("runs", first.id).settings;
    assert.ok(settings.fallback.includes(small.id), "备用免费端点要在降级链里");
    assert.ok(settings.fallback.indexOf(paid.id) > settings.fallback.indexOf(small.id), "用户模型只能排在免费池之后");
    // ④ 免费池为空、但用户模型还在：Auto 要继续完成工作，并明确记账为用户模型。
    for (const provider of [paid, small, big]) await fx.request(`/providers/${provider.id}`, "POST", { ...provider, enabled: false });
    const fallback = (await fx.request("/chat", "POST", { message: "再来", providerId: FREE_AUTO })).data;
    const fallbackRun = await fx.wait(fallback.id);
    const paidRoute = fx.app.store.trace(fallback.id).find(item => item.type === "route.auto");
    assert.equal(fallbackRun.status, "completed");
    assert.equal((paidRoute!.data as any).paidFallback, true, "免费池为空时必须如实标记改用用户模型");
    assert.equal((paidRoute!.data as any).billing, "user-model");
    // ⑤ 连用户模型也没有时，才报错并说清去哪里配置。
    await fx.request(`/providers/${fx.provider.id}`, "POST", { ...fx.provider, enabled: false });
    const empty = await fx.request("/chat", "POST", { message: "最后再来", providerId: FREE_AUTO });
    assert.equal(empty.status, 400);
    assert.match(String(empty.error.message), /用户模型|免费/);
    assert.match(String(empty.error.message), /模型供应商/, "要给出可照做的配置方法");
  } finally { await fx.close(); }
});

test("免费模型Auto：Agnes 3.0 优先，失败后先降级 Agnes 2.5，再轮到其他免费端点", async () => {
  const fx = await fixture();
  const upstream = `http://127.0.0.1:${fx.port}/v1`;
  const add = async (name: string, model: string, contextWindow: number) =>
    (await fx.request("/providers", "POST", {
      name, baseUrl: upstream, model, inputPrice: 0, outputPrice: 0, contextWindow, capabilities: ["chat"]
    })).data;
  try {
    const smart = await add("Agnes 3", "agnes-3.0-flash", 512000);
    const smaller = await add("Agnes 2.5", "agnes-2.5-flash", 16000);
    const other = await add("其他免费模型", "free-other", 131072);
    fx.failModel("agnes-3.0-flash");

    const run = (await fx.request("/chat", "POST", { message: "你好", providerId: FREE_AUTO })).data;
    const done = await fx.wait(run.id);
    const routed = fx.app.store.require<Run>("runs", run.id);
    const auto = fx.app.store.trace(run.id).find(event => event.type === "route.auto");

    assert.deepEqual((auto!.data as any).considered.slice(0, 3), [smart.id, smaller.id, other.id], "免费端点必须按 Agnes 3.0 → Agnes 2.5 → 其他排序");
    assert.equal(done.model, "agnes-2.5-flash", "Agnes 3.0 失败后要吃运行快照里的降级链，而不是全局旧设置");
    assert.equal(routed.providerId, smaller.id);
    assert.equal(done.status, "completed");
    assert.ok(fx.app.store.trace(run.id).some(event => event.type === "run.fallback" && event.data.from === "agnes-3.0-flash"));
  } finally { await fx.close(); }
});

test("工具错误结果保留 code、retry 与 details", () => {
  const error = Object.assign(new Error("目标不存在"), {
    code: "TARGET_NOT_FOUND",
    retry: "safe",
    details: { app: "CalculatorApp.exe" }
  });
  assert.deepEqual(toolErrorResult(error), {
    error: "目标不存在",
    code: "TARGET_NOT_FOUND",
    retry: "safe",
    details: { app: "CalculatorApp.exe" }
  });
});

test("免费模型Auto：降级链跳过装不下当前上下文的模型并继续尝试", async () => {
  const providers: Record<string, Provider> = {
    "large": {
      id: "large", name: "Large", baseUrl: "https://large.example/v1", model: "agnes-3.0-flash",
      keyEnv: "LARGE_KEY", enabled: true, inputPrice: 0, outputPrice: 0, contextWindow: 512000, capabilities: ["chat"],
      createdAt: 0, updatedAt: 0
    },
    "small": {
      id: "small", name: "Small", baseUrl: "https://small.example/v1", model: "agnes-2.5-flash",
      keyEnv: "SMALL_KEY", enabled: true, inputPrice: 0, outputPrice: 0, contextWindow: 16000, capabilities: ["chat"],
      createdAt: 0, updatedAt: 0
    },
    "other": {
      id: "other", name: "Other", baseUrl: "https://other.example/v1", model: "free-other",
      keyEnv: "OTHER_KEY", enabled: true, inputPrice: 0, outputPrice: 0, contextWindow: 131072, capabilities: ["chat"],
      createdAt: 0, updatedAt: 0
    }
  };
  const events: { type: string; data: Record<string, unknown> }[] = [];
  const calls: string[] = [];
  const runtime = Object.create(Runtime.prototype) as any;
  runtime.store = {
    get: (collection: string, id: string) => collection === "providers" ? providers[id] : undefined,
    event: (_runId: string, type: string, data: Record<string, unknown>) => events.push({ type, data })
  };
  runtime.callModel = async (_run: Run, provider: Provider) => {
    calls.push(provider.id);
    if (provider.id === "large") throw new AppError("PROVIDER_HTTP", "HTTP 429");
    return { message: { role: "assistant", content: `ok:${provider.model}` } };
  };
  runtime.noteRouteResult = () => {};
  runtime.flushDeltas = () => {};
  const run = {
    id: "fallback-context", provider: providers.large,
    settings: { contextWindow: 65536, fallback: ["small", "other"] }
  } as unknown as Run;

  const result = await runtime.modelOnce(
    run,
    [{ role: "user", content: "x".repeat(70000) }],
    [] as ReturnType<typeof schemas>,
    new AbortController().signal
  );

  assert.equal(result.message.content, "ok:free-other");
  assert.deepEqual(calls, ["large", "other"], "16K 窗口的降级目标应被跳过，继续尝试 131K 端点");
  const skipped = events.find(event => event.type === "run.fallback.skipped");
  assert.equal(skipped?.data.model, "agnes-2.5-flash");
  assert.equal(skipped?.data.contextWindow, 16000);
  assert.equal(skipped?.data.next, "free-other");
});

test("免费模型Auto：FreeLLMAPI 首次优先，失败后回退 Agnes，下一次自动降权", async () => {
  const fx = await fixture();
  const upstream = `http://127.0.0.1:${fx.port}/v1`;
  const add = async (name: string, model: string, contextWindow: number) =>
    (await fx.request("/providers", "POST", {
      name, baseUrl: upstream, model, inputPrice: 0, outputPrice: 0, contextWindow, capabilities: ["chat"]
    })).data;
  try {
    const gateway = await add("FreeLLMAPI · 免费模型路由", "auto", 65536);
    const agnes = await add("Agnes 3", "agnes-3.0-flash", 512000);
    fx.failModel("auto");

    const run = (await fx.request("/chat", "POST", { message: "你好", providerId: FREE_AUTO })).data;
    const done = await fx.wait(run.id);
    const auto = fx.app.store.trace(run.id).find(event => event.type === "route.auto");

    assert.deepEqual((auto!.data as any).considered.slice(0, 2), [gateway.id, agnes.id], "FreeLLMAPI 首次必须在 Agnes 之前");
    assert.equal(done.model, "agnes-3.0-flash", "FreeLLMAPI 失败后要回退现有免费模型");
    assert.ok(fx.app.store.trace(run.id).some(event => event.type === "run.fallback" && event.data.from === "auto"));

    const next = (await fx.request("/chat", "POST", { message: "再来", providerId: FREE_AUTO })).data;
    const nextDone = await fx.wait(next.id);
    const nextAuto = fx.app.store.trace(next.id).find(event => event.type === "route.auto");
    assert.equal(nextDone.model, "agnes-3.0-flash");
    assert.deepEqual((nextAuto!.data as any).considered.slice(0, 2), [agnes.id, gateway.id], "上一轮失败的 FreeLLMAPI 应排到 Agnes 之后");
  } finally { await fx.close(); }
});

test("免费模型思考中断：清掉半截气泡后换下一个免费模型，重复计费风险只留给付费端点", async () => {
  const fx = await fixture("stream_break_once");
  const upstream = `http://127.0.0.1:${fx.port}/v1`;
  const add = async (name: string, model: string) =>
    (await fx.request("/providers", "POST", {
      name, baseUrl: upstream, model, inputPrice: 0, outputPrice: 0, contextWindow: 131072, capabilities: ["chat"]
    })).data;
  try {
    await add("Agnes 3", "agnes-3.0-flash");
    const backup = await add("Agnes 2.5", "agnes-2.5-flash");
    const run = (await fx.request("/chat", "POST", { message: "你好", providerId: FREE_AUTO })).data;
    const done = await fx.wait(run.id);
    const events = fx.app.store.trace(run.id);
    assert.equal(done.status, "completed");
    assert.equal(done.model, "agnes-2.5-flash");
    assert.equal(fx.app.store.require<Run>("runs", run.id).providerId, backup.id);
    assert.ok(events.some(event => event.type === "message.reset" && /流中断/.test(String(event.data.reason || ""))), "换模型前要清掉上一家流到一半的正文");
  } finally { await fx.close(); }
});

test("弱模型只说不做：需要真实操作时只纠正一次，第二次仍不调用工具就明确失败", async () => {
  const lazy = await fixture("lazy_once");
  try {
    const run = (await lazy.request("/chat", "POST", {
      message: "在工作区创建一个文件 result.txt，写入测试内容", accessMode: "full"
    })).data;
    const done = await lazy.wait(run.id);
    const routed = lazy.app.store.require<Run>("runs", run.id);
    assert.equal(done.status, "completed");
    assert.equal(routed.actionNudges, 1);
    assert.ok(existsSync(join(String(routed.workspace), "result.txt")), "纠正后必须真的落盘");
    assert.ok(lazy.app.store.trace(run.id).some(event => event.type === "model.no-action"));
  } finally { await lazy.close(); }

  const stubborn = await fixture("lazy_always");
  try {
    const run = (await stubborn.request("/chat", "POST", {
      message: "在工作区创建一个文件 result.txt，写入测试内容", accessMode: "full"
    })).data;
    const done = await stubborn.wait(run.id);
    assert.equal(done.status, "failed");
    assert.match(String(done.error), /只回复文字却没有执行工具/);
    assert.equal(stubborn.app.store.require<Run>("runs", run.id).actionNudges, 1);
  } finally { await stubborn.close(); }

  const empty = await fixture("empty_once");
  try {
    const run = (await empty.request("/chat", "POST", { message: "你好" })).data;
    const done = await empty.wait(run.id);
    assert.equal(done.status, "completed");
    assert.match(String(done.output), /测试回答/);
    assert.equal(empty.app.store.require<Run>("runs", run.id).actionNudges, 1, "空回复也要给一次改正机会");
  } finally { await empty.close(); }
});

/**
 * 文件预览：只读**这一轮工作区里**的文件。
 *
 * 回答里的路径点开后走的就是这条接口。路径来自模型输出（不可信），所以校验必须在服务端：
 * 相对路径按工作区解析、绝对路径必须落在工作区内、软链接绕出去的也要被第二次 realpath 拦住。
 */
test("文件预览：工作区内的能读，越界的一律拒绝，找不到的明确 404", async () => {
  const fx = await fixture("tool"); try {
    // 让模型在工作区里写一个文件（工具模式写的是 result.txt）。
    const run = (await fx.request("/chat", "POST", { message: "写一个文件" })).data;
    await fx.wait(run.id, ["waiting_approval"]);
    const approval = fx.app.store.list<Record<string, any>>("approvals")[0];
    await fx.request(`/runs/${run.id}/approve`, "POST", { approvalId: approval.id, decision: "approved" });
    await fx.wait(run.id);
    const workspace = String(fx.app.store.require<Run>("runs", run.id).workspace);
    assert.ok(existsSync(join(workspace, "result.txt")), "先确认文件真的写进去了");
    // 相对路径与完整路径都要能读。
    const relative = (await fx.request(`/runs/${run.id}/file?path=${encodeURIComponent("result.txt")}`)).data;
    assert.match(relative.text, /持久化测试产物/, "相对路径要读到内容");
    assert.equal(relative.binary, false);
    const absolute = (await fx.request(`/runs/${run.id}/file?path=${encodeURIComponent(join(workspace, "result.txt"))}`)).data;
    assert.match(absolute.text, /持久化测试产物/, "回答里给的是完整路径，它也要能读");
    // 越界：工作区之外的文件一个都不许读，报错要说人话。
    const outside = await fx.request(`/runs/${run.id}/file?path=${encodeURIComponent(join(ROOT, "package.json"))}`);
    assert.equal(outside.status, 403, "工作区外的文件必须拒绝");
    assert.match(String(outside.error.message), /不在这一轮的工作区里/);
    // 不存在的：明确 404，而不是回一段空内容让用户以为文件是空的。
    assert.equal((await fx.request(`/runs/${run.id}/file?path=nope.txt`)).status, 404);
    // 目录：说清是目录，不是文件。
    assert.equal((await fx.request(`/runs/${run.id}/file?path=.`)).status, 400);
    // path 空着：明确要求给路径。
    assert.equal((await fx.request(`/runs/${run.id}/file`)).status, 400);
  } finally { await fx.close(); }
});

/**
 * 带图但主模型看不懂、又没有识图端点：**当场说清怎么配**，不能默默把图发出去。
 *
 * 用户报的是「上传图片不去识别，答非所问」。以前这条路是静默的：describeImages 什么都不做、
 * 图照旧当附件发出去，网关默默忽略图片，模型对着一个它看不见的图回答，
 * 用户完全不知道问题出在哪——这条测试就是把「静默」换成「明说」。
 */
/**
 * 附件要能取回**真的图片字节**：这是「上传图片发送出去后就不显示了」的根因。
 *
 * 界面上把附件当图片显示，而那天只有一条返回记录的接口（JSON，data URL 在里面）。
 * 拿 JSON 去当图片用，一张都显示不出来——输入框里的预览是内存里的 data URL，所以发出去之前一直正常，
 * 发出去之后图就「不见了」。这条测试钉住 /raw 返回的是真字节、类型正确、找不到时明确 404。
 */
test("附件原始字节：/raw 回真的图片字节与正确类型，找不到时明确 404", async () => {
  const fx = await fixture(); try {
    const run = (await fx.request("/chat", "POST", { message: "看图", attachments: [{ name: "a.png", dataUrl: "data:image/png;base64," + PNG_1X1 }] })).data;
    const id = fx.app.store.require<Run>("runs", run.id).attachments![0];
    const raw = await fetch(`${fx.base}/api/attachments/${id}/raw`, { headers: { Authorization: "Bearer " + fx.app.sessionToken } });
    assert.equal(raw.status, 200);
    assert.equal(raw.headers.get("content-type"), "image/png", "类型要按附件自己的来，否则浏览器不认");
    const bytes = Buffer.from(await raw.arrayBuffer());
    assert.deepEqual(bytes, Buffer.from(PNG_1X1, "base64"), "回的就是当初那张图的字节，不是记录 JSON");
    // 记录本身照旧可读（运行详情、导出都靠它）。
    assert.match(String((await fx.request(`/attachments/${id}`)).data.dataUrl), /^data:image\/png;base64,/);
    // 不存在的附件：明确 404，而不是回一段空字节让界面显示成坏图。
    const missing = await fetch(`${fx.base}/api/attachments/nope/raw`, { headers: { Authorization: "Bearer " + fx.app.sessionToken } });
    assert.equal(missing.status, 404);
    // 响应体必须读掉：留着不读，退出时会撞上 Windows 上的 libuv 断言（实测踩过）。
    await missing.text();
  } finally { await fx.close(); }
});

test("带图但模型看不懂、又没有识图端点：明确说清怎么配，而不是答非所问", async () => {
  const fx = await fixture(); try {
    const run = (await fx.request("/chat", "POST", { message: "这张图里是什么", attachments: [{ name: "a.png", dataUrl: "data:image/png;base64," + PNG_1X1 }] })).data;
    const done = await fx.wait(run.id, ["completed", "failed"]);
    assert.equal(done.status, "failed", "说不清就别装作看过了");
    assert.match(done.error, /不支持图像理解/);
    assert.match(done.error, /test-model/, "要点名是哪个对话模型看不懂");
    assert.match(done.error, /图片识别/, "要给出可照做的第二条路");
    assert.equal(fx.calls(), 0, "既然没识别，就一次模型都别调——省下的是用户的钱");
    // 纯文本不受影响：没有图就没有这回事。
    const plain = await fx.wait((await fx.request("/chat", "POST", { message: "纯文本你好" })).data.id);
    assert.equal(plain.status, "completed");
  } finally { await fx.close(); }
});

/**
 * 显式指定了识图端点时，**看得懂图的主模型也先让识图端点读一遍**。
 *
 * 用户原话：「我的 AI 问他图片内容，他解析后告诉 AI」。配了识图端点却被跳过，
 * 用户的感觉就是「我配的识图端点根本没用」。所以这一条钉住：设置里指定了就走识别，
 * 同时图照旧原生发给会看图的模型（两条都要，不是二选一）。
 */
test("显式指定识图端点时，会看图的主模型也先读一遍再回答", async () => {
  const fx = await fixture();
  const upstream = `http://127.0.0.1:${fx.port}/v1`;
  const add = async (name: string, model: string, capabilities: string[]) =>
    (await fx.request("/providers", "POST", { name, baseUrl: upstream, model, inputPrice: 0, outputPrice: 0, capabilities })).data;
  try {
    const sees = await add("看得懂", "vision-chat", ["chat", "vision"]);
    const reader = await add("读图的", "vision-only", ["vision"]);
    await fx.request("/settings", "PUT", { visionProvider: reader.id });
    const before = fx.calls();
    const run = (await fx.request("/chat", "POST", { message: "这张图里是什么", providerId: sees.id, attachments: [{ name: "a.png", dataUrl: "data:image/png;base64," + PNG_1X1 }] })).data;
    const done = await fx.wait(run.id);
    assert.equal(done.status, "completed");
    assert.equal(fx.calls() - before, 2, "一次识图 + 一次对话：指定了识图端点就照用户的配置走");
    assert.match(String(done.visionNote || ""), /图片证据/, "识别结果要留在运行上并进上下文");
    assert.equal(fx.imageCounts().slice(-2)[0], 1, "识图请求带一张图");
  } finally { await fx.close(); }
});

/** 追问图片：没有识图端点时不下发这条工具，免得模型撞墙。 */
test("builtin_view_image：配了识图端点才下发；没图可看时明确报错", async () => {
  const fx = await fixture();
  const upstream = `http://127.0.0.1:${fx.port}/v1`;
  try {
    const created = (await fx.request("/chat", "POST", { message: "随便" })).data;
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);
    // 夹具里没有声明 vision 的端点：这条工具不该下发。
    assert.ok(!fx.app.runtime.toolNames(run).includes("builtin_view_image"), "没有识图端点时不下发");
    // 配上之后就下发。
    const reader = (await fx.request("/providers", "POST", { name: "读图的", baseUrl: upstream, model: "vision-only", inputPrice: 0, outputPrice: 0, capabilities: ["vision"] })).data;
    await fx.request("/settings", "PUT", { visionProvider: reader.id });
    assert.ok(fx.app.runtime.toolNames(run).includes("builtin_view_image"), "配了识图端点就该下发");
    // 这一轮没有图：报错要说清「让用户把图附在消息上」。
    await assert.rejects(fx.app.runtime.viewImage(run, { question: "图里有什么" }, new AbortController().signal), /没有图片可看/);
    await assert.rejects(fx.app.runtime.viewImage(run, {}, new AbortController().signal), /question 不能为空/);
  } finally { await fx.close(); }
});

/**
 * 专家智能体：种子带齐工具面与模型绑定，而且**只增不减**（用户改过的不能被塞回来）。
 *
 * 用户的要求是「你自己先构建一些厉害的智能体…然后主智能体工作可以调用他们」。
 */
test("专家智能体：种子带齐工具面与小模型绑定，重启不覆盖用户改过的", async () => {
  const fx = await fixture(); try {
    const agents = fx.app.store.agents();
    const byId = new Map(agents.map(agent => [agent.id, agent]));
    assert.ok(byId.has("builtin-agent-reviewer"), "要有代码审核员");
    assert.ok(byId.has("builtin-agent-researcher"), "要有联网研究员");
    assert.ok(byId.has("builtin-agent-tester"), "要有复现与验证");
    assert.ok(byId.has("builtin-agent-runner"), "要有小任务跑腿");
    // 工具面按职责给：审核员只读、不能写文件。
    const reviewer = byId.get("builtin-agent-reviewer")!;
    assert.ok(reviewer.tools.includes("builtin_code_check"));
    assert.ok(!reviewer.tools.some(name => name === "builtin_write_file" || name === "builtin_edit_file"), "审核员不该拿写工具");
    // 联网研究员要真的有搜索工具，否则「研究员」只是个名字。
    assert.ok(byId.get("builtin-agent-researcher")!.tools.includes("builtin_web_search"));
    // 跑腿那个绑的是便宜端点（夹具里没有内置 Agnes，所以 providerId 为空是正常的——这里只验字段存在）。
    assert.equal(typeof byId.get("builtin-agent-runner")!.providerId, "string");
    // 用户改过的指令不会被下次启动覆盖。
    fx.app.store.put("agents", { ...reviewer, instructions: "用户自己写的审核要求" });
    fx.app.store.remove("meta", "agent-presets-v1");
  } finally { await fx.close(); }
});

/**
 * 按名字派活：任务行写「@代码审核员 检查 X」时，子运行要用那个智能体（工具面与绑定模型都跟着它）。
 * 名字认不出来就退回默认智能体，并如实说明——静默降级会让主智能体以为派给了专家。
 */
test("派发子智能体：@名字 用那个智能体的工具面；名字认不出来就如实回报", async () => {
  const fx = await fixture(); try {
    const created = (await fx.request("/chat", "POST", { message: "派活" })).data;
    const parent = await fx.wait(created.id);
    const reviewer = fx.app.store.agents().find(agent => agent.id === "builtin-agent-reviewer")!;
    const delegated = await fx.app.runtime.delegate(parent, { tasks: `@${reviewer.name} 检查并发安全\n@根本不存在 做点别的` }) as {
      tasks: { task: string; runId: string; status: string }[]; unassigned?: string[]; warning?: string;
    };
    assert.equal(delegated.tasks.length, 2);
    const named = fx.app.store.require<Run>("runs", delegated.tasks[0].runId);
    assert.equal(named.agentId, reviewer.id, "指名派活要用那个智能体");
    assert.match(named.input, /检查并发安全/, "任务正文不该把 @名字 一起带进去");
    assert.ok(!fx.app.runtime.toolNames(named).includes("builtin_write_file"), "审核员的工具面是只读的");
    // 子智能体的工具面要过 SUBTASK_TOOLS 那道闸（只读白名单），审核规则清单得在名单里，
    // 否则「审核员先取清单」这条指令在派活场景下是一条永远调不到的工具。
    assert.ok(fx.app.runtime.toolNames(named).includes("builtin_review_rules"), "派出去的审核员也要能取到审核清单");
    // 认不出的名字：退回默认智能体，并且**要说出来**。
    const fallback = fx.app.store.require<Run>("runs", delegated.tasks[1].runId);
    assert.equal(fallback.agentId, parent.agentId, "认不出就退回默认智能体");
    assert.deepEqual(delegated.unassigned, ["根本不存在"]);
    assert.match(String(delegated.warning), /没找到对应的智能体/);
    // 名册要进上下文，模型才知道有谁可派（否则它只会自己干）。
    // 名册要进上下文，模型才知道有谁可派（否则它只会自己干）。
    const roster = (parent.injection || []).join("\n");
    assert.match(roster, /可派发的子智能体/, "要有一段名册");
    assert.match(roster, /@代码审核员/, "种子的专家要在名册里");
    assert.match(roster, /@名字 /, "还要给出派活的写法，否则模型不知道怎么写");
  } finally { await fx.close(); }
});

/**
 * 审核规则清单：这条工具必须**离线**站得住。
 *
 * 方法照 alibaba/open-code-review（Apache-2.0，Go）——确定性检查先行 + LLM 行级评审、精度优先。
 * 本项目没有内嵌它的 Go 二进制（工作区未必是 git 仓库，命令执行默认关闭），所以内置的这份清单
 * 是「审之前知道该看什么」的唯一保证，它不能依赖任何外部程序或网络。
 */
test("审核规则清单：给出检查项与逐语言规则，不给文件也能用", async () => {
  const store = new Store(directory());
  const root = directory();
  try {
    const rules = await executeTool(store, root, "builtin_review_rules", { files: "src/a.ts, src/b.py" }) as {
      files: string[]; languages: string[]; checks: { id: string; how: string }[];
      rules: { id: string; title: string; why: string; how: string }[]; note: string;
    };
    assert.deepEqual(rules.files, ["src/a.ts", "src/b.py"]);
    assert.deepEqual(rules.languages, ["ts", "py"], "按扩展名归出语言");
    assert.ok(rules.checks.length >= 3, "要有确定性检查项");
    assert.ok(rules.rules.some(rule => rule.id === "npe"), "空指针是它点名要看的类别");
    assert.ok(rules.rules.some(rule => rule.id === "injection"), "注入也是");
    assert.ok(rules.rules.every(rule => rule.title && rule.why && rule.how), "每条规则都要说清看什么、为什么看、怎么看");
    assert.match(rules.note, /待确认/, "精度优先：说不清触发条件的标待确认，不报成缺陷");
    // 不给文件也要能用：先给规则清单，不要报错——「先列出改动清单」本身就是第一步。
    const empty = await executeTool(store, root, "builtin_review_rules", {}) as { files: string[]; note: string; rules: unknown[] };
    assert.deepEqual(empty.files, []);
    assert.ok(empty.rules.length >= 9, "不给文件也要有通用规则可过");
    assert.match(empty.note, /没给文件/);
    // 注册表里的声明与实现一致：只读、离线、不计费（P-02 一个工具只定义一次）。
    const declared = TOOLS.find(tool => tool.name === "builtin_review_rules")!;
    assert.equal(declared.scope, "只读");
    assert.equal(declared.risk, 0);
    assert.equal(declared.idempotent, true);
  } finally { store.close(); }
});

/**
 * 审核员升级成 OpenCodeReview 范式：老库也要跟着变，但用户自己写的指令一个字都不动。
 *
 * 种子只在**新库**里生效，老库早就把审核员建好了——不做迁移的话，这次升级在老用户机器上等于没发生。
 */
test("审核员：拿到审核清单且仍然只读；迁移只换还是旧文案的指令", () => {
  const legacy = "逐条读改动的代码，用行号说话：每一处给出【严重度 高/中/低】【问题】【为什么是问题】【怎么改】。只看真实代码与真实报错，不臆测没读过的文件；没有问题的部分明确说「检查了，未见问题」。不要顺手改代码——你负责说清，改由别人做。";
  const dir = directory();
  let store = new Store(dir);
  const reviewer = store.require<{ instructions: string; tools: string[] }>("agents", "builtin-agent-reviewer");
  assert.ok(reviewer.tools.includes("builtin_review_rules"), "审核员要先取清单再逐项过");
  assert.match(reviewer.instructions, /先机械后判断/);
  assert.ok(!reviewer.tools.some(name => name === "builtin_write_file" || name === "builtin_edit_file"), "换成新方法也还是只读");
  // 老库：指令是旧文案、工具面还没有清单，而且这次迁移还没跑过。
  store.put("agents", { ...reviewer, instructions: legacy, tools: reviewer.tools.filter(name => name !== "builtin_review_rules") });
  store.remove("meta", "reviewer-method-v1");
  store.close();

  store = new Store(dir);
  const upgraded = store.require<{ instructions: string; tools: string[] }>("agents", "builtin-agent-reviewer");
  assert.match(upgraded.instructions, /先机械后判断/, "旧文案要被换成新方法");
  assert.ok(upgraded.tools.includes("builtin_review_rules"), "老库也要补上这条工具");
  // 用户自己改过的：一个字都不动。
  store.put("agents", { ...upgraded, instructions: "用户自己写的审核要求" });
  store.remove("meta", "reviewer-method-v1");
  store.close();
  store = new Store(dir);
  assert.equal(store.require<{ instructions: string }>("agents", "builtin-agent-reviewer").instructions, "用户自己写的审核要求");
  store.close();
});

