/**
 * 规划模式在运行时里的接线：从工具入口走到逐行确认，再走到执行。
 *
 * 内核与模型都是假的——假的内核记录每一次 act，假的模型服务按脚本流式回命令行——
 * 所以这里验证的是接线本身：模式只听设置的、确认走审批表、输入的文字不进轨迹、
 * 排练模式一行都不执行。
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApplication } from "../packages/core/server.ts";
import { useComputerForTests } from "../packages/core/computer.ts";
import { digest, redactComputerArgs } from "../packages/core/tools.ts";
import { CONTROL_MODES, DEFAULT_SETTINGS } from "../packages/core/types.ts";
import type { Run } from "../packages/core/types.ts";
import { Computer } from "../packages/ctrlcomputer/src/index.js";
import { listenSafe } from "./listen.ts";

// 一张 2x1 的灰度 PNG：规划会把它读成像素交给变化门控。
function png(shade: number) {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
    let crc = ~0;
    for (const byte of typed) {
      let c = (crc ^ byte) & 0xff;
      for (let bit = 0; bit < 8; bit += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crc = (crc >>> 8) ^ c;
    }
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(~crc >>> 0);
    return Buffer.concat([length, typed, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.from([0, shade, shade]))), chunk("IEND", Buffer.alloc(0))
  ]);
}

async function setup(controlMode: string) {
  const dataDir = mkdtempSync(join(tmpdir(), "computer-plan-"));
  const framePath = join(dataDir, "frame.png");
  writeFileSync(framePath, png(100));
  const acts: Record<string, unknown>[] = [];
  const frames = { count: 0 };
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused", allowCoordinates: true, allowHeaded: true }) as Computer & {
    observe(input?: Record<string, unknown>): Promise<Record<string, unknown>>;
    act(input?: Record<string, unknown>): Promise<Record<string, unknown>>;
    doctor(): Promise<Record<string, unknown>>;
  };
  // 真的 doctor() 会去探测本机适配器、按需安装 Windows-MCP：测试不碰真实桌面，也不动这台电脑的环境。
  computer.doctor = async () => ({ ok: true, simulated: true });
  computer.observe = async (input = {}) => input.view === "visual"
    ? {
        view: "visual", frameId: `frame-${++frames.count}`, imagePath: framePath, sourcePath: framePath, mimeType: "image/png",
        imageWidth: 1280, imageHeight: 800, display: { bounds: { x: 0, y: 0, width: 1280, height: 800 } },
        activeWindow: { id: "w1", title: "Untitled - Notepad" }
      }
    : input.view === "windows" ? { items: [{ id: "w1", is_focused: true }] } : {
        refs: [{ ref: "@e1", role: "textfield", name: "Name" }, { ref: "@e2", role: "button", name: "Send" }],
        revision: "rev-1", app: "Notepad", text: "desktop"
      };
  computer.act = async (input = {}) => {
    acts.push(input);
    return { delivery: "delivered_unverified" };
  };
  useComputerForTests(computer, dataDir);

  // 规划模型的回复按脚本给；别的请求（对话模型）回一句正文。
  const replies: string[] = [];
  const plannerRequests: { text: string; images: number }[] = [];
  const upstream = createServer(async (req, res) => {
    if (req.url === "/v1/models") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ data: [{ id: "test-model" }] })); return; }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as { messages: Array<{ content: unknown }> };
    const first = body.messages[0]?.content;
    const system = typeof first === "string" ? first : "";
    const packet = (value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (system.startsWith("You operate the computer")) {
      const user = body.messages[1]?.content as Array<{ type: string; text?: string }>;
      plannerRequests.push({ text: user.filter(part => part.type === "text").map(part => part.text || "").join("\n"), images: user.filter(part => part.type === "image_url").length });
      const reply = replies.shift() ?? 'done ""\n';
      for (let at = 0; at < reply.length; at += 9) packet({ choices: [{ delta: { content: reply.slice(at, at + 9) } }] });
      packet({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 400, completion_tokens: 30 } });
    } else {
      packet({ choices: [{ delta: { content: "我来替你在屏幕上完成这一步。" } }] });
      packet({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } });
    }
    res.end("data: [DONE]\n\n");
  });
  await listenSafe(upstream);
  const port = (upstream.address() as { port: number }).port;

  const app = createApplication({ dataDir, builtins: false, autoSessionWorkspace: false });
  await listenSafe(app.server);
  app.store.put("settings", { ...app.store.settings(), toolLoading: "all", network: false, controlMode });
  const now = Date.now();
  app.store.put("providers", { id: "plan-model", createdAt: now, updatedAt: now, name: "Plan model", baseUrl: `http://127.0.0.1:${port}/v1`, model: "test-model", keyEnv: "", inputPrice: 1, outputPrice: 2, enabled: true, capabilities: ["chat", "vision"], builtin: false });
  app.store.put("providers", { id: "text-only", createdAt: now, updatedAt: now, name: "Text only", baseUrl: `http://127.0.0.1:${port}/v1`, model: "test-model", keyEnv: "", inputPrice: 1, outputPrice: 2, enabled: true, capabilities: ["chat"], builtin: false });
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const request = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(base + "/api" + path, { method, headers: { Authorization: "Bearer " + app.sessionToken, "Content-Type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, ...(await response.json() as { ok: boolean; data: unknown; error: { message?: string } | null }) };
  };
  const waitFor = async <T>(probe: () => T | undefined | false, timeout = 8000): Promise<T> => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const found = probe();
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    throw new Error("timed out waiting");
  };
  const wait = (id: string, states = ["completed", "failed"], timeout = 8000) => waitFor(() => {
    const run = app.store.get<Run>("runs", id);
    return run && states.includes(run.status) ? run : undefined;
  }, timeout);
  return {
    app, request, wait, waitFor, acts, frames, plannerRequests, computer,
    setReplies: (...values: string[]) => { replies.splice(0, replies.length, ...values); },
    /** 外层工具调用的审批预先批准：这里测的是规划里面的逐行确认，不是它外面那一层。 */
    preapprove: (run: Run, args: Record<string, unknown>) => {
      const key = digest("builtin_computer", args);
      const createdAt = Date.now();
      app.store.put("approvals", { id: `${run.id}:${key}`, runId: run.id, digest: key, tool: "builtin_computer", args, decision: "approved", createdAt, expiresAt: 0 });
    },
    pendingInline: () => app.store.list<Record<string, unknown>>("approvals").find(item => item.inline === true && item.decision === "pending"),
    close: async () => {
      useComputerForTests(null);
      await app.close();
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  };
}

const planArgs = (payload: Record<string, unknown>) => ({ mode: "plan", payload: JSON.stringify(payload) });
const planCall = (id: string, args: Record<string, unknown>) => ({ id, type: "function" as const, function: { name: "builtin_computer", arguments: JSON.stringify(args) } });
const resultOf = (run: Run, id: string) => (JSON.parse(String(run.checkpoint.find(message => message.tool_call_id === id)?.content)) as { result: Record<string, unknown> }).result;

test("重启使旧进程的逐行确认失效，保留可恢复的普通审批", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "computer-restart-"));
  const start = () => createApplication({ dataDir, builtins: false, autoSessionWorkspace: false });
  const first = start();
  try {
    for (const id of ["inline", "ordinary"]) {
      first.store.put("approvals", { id, runId: id, inline: id === "inline", decision: "pending", expiresAt: 0 });
    }
  } finally { await first.close(); }
  const second = start();
  try {
    assert.equal(second.store.require("approvals", "inline").decision, "expired");
    assert.equal(second.store.require("approvals", "ordinary").decision, "pending");
  } finally { await second.close(); }
});

test("排练模式：每一行都有判定，一行都不执行，输入的文字不进轨迹", async () => {
  const fx = await setup("dry-run");
  const controller = new AbortController();
  try {
    fx.setReplies('click 640 400\ntype "hunter2 secret"\npress alt+f4\ndone "已排练，未执行"\n');
    const created = (await fx.request("/chat", "POST", { message: "在记事本里输入一句话", providerId: "plan-model", computerMode: true })).data as Run;
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);
    const args = planArgs({ task: "在记事本里输入一句话", mode: "drive" });
    fx.preapprove(run, args);
    run.checkpoint = [];
    run.pending = [planCall("plan-1", args)];
    assert.equal(await fx.app.runtime.tools(run, controller.signal), true);

    const result = resultOf(run, "plan-1");
    assert.equal(result.status, "done");
    assert.equal(result.summary, "已排练，未执行");
    assert.equal(result.mode, "dry-run", "模型在参数里写 drive 也改不了模式");
    assert.deepEqual(result.ran, []);
    assert.deepEqual(fx.acts, [], "排练不碰任何输入");
    assert.equal(fx.app.store.list("approvals").filter(item => item.inline === true).length, 0, "排练不发确认");
    const events = fx.app.store.trace(run.id);
    assert.deepEqual(events.filter(event => event.type === "plan.verdict").map(event => event.data.action), ["allow", "allow", "confirm"]);
    for (const type of ["plan.start", "plan.look", "plan.line", "plan.verdict", "plan.confirm", "plan.done"]) assert.ok(events.some(event => event.type === type), type);
    assert.equal(JSON.stringify(events).includes("hunter2"), false, "轨迹里没有输入的文字");
    assert.equal(JSON.stringify(run.checkpoint).includes("hunter2"), false, "交给对话模型的结果里也没有");
    assert.equal(fx.plannerRequests.length, 1);
    assert.equal(fx.plannerRequests[0].images, 1, "规划模型看到了截图");
    assert.match(fx.plannerRequests[0].text, /Task: 在记事本里输入一句话/);
    // 规划读到 done 就停了，但这一次模型调用的用量要等上游的流收尾才入账。
    const usage = await fx.waitFor(() => {
      const rows = fx.app.store.list<{ label?: string; inputTokens: number; outputTokens: number }>("usage").filter(item => item.label === "planner");
      return rows.length ? rows : undefined;
    });
    assert.deepEqual(usage.map(row => [row.inputTokens, row.outputTokens]), [[400, 30]], "规划模型的用量照记");
  } finally { controller.abort(); await fx.close(); }
});

test("驱动模式：要确认的行进入审批表，批准后才执行，然后规划接着看屏幕", async () => {
  const fx = await setup("drive");
  const controller = new AbortController();
  try {
    fx.setReplies('press #2\n', 'done "已按下"\n');
    const created = (await fx.request("/chat", "POST", { message: "完成这一步", providerId: "plan-model", computerMode: true })).data as Run;
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);
    const args = planArgs({ task: "完成这一步" });
    fx.preapprove(run, args);
    run.checkpoint = [];
    run.pending = [planCall("plan-2", args)];
    const executing = fx.app.runtime.tools(run, controller.signal);

    const approval = await fx.waitFor(() => fx.pendingInline());
    assert.equal(approval.runId, run.id);
    assert.deepEqual((approval.args as Record<string, unknown>).line, 'press #2 (button "Send")');
    assert.match(String((approval.args as Record<string, unknown>).reason), /button "Send"|risk 1\.00/, "按钮名字里有「发送」：离线判定给高分，或者名称下限兜住，两种都要问");
    assert.deepEqual(fx.acts, [], "批准之前什么都没执行");
    const listed = (await fx.request("/approvals")).data as Record<string, unknown>[];
    assert.equal(listed.some(item => item.id === approval.id), true, "运行没有挂起，审批卡片照样列出来");

    const decided = await fx.request(`/runs/${run.id}/approve`, "POST", { approvalId: approval.id, decision: "approved", remember: "always" });
    assert.equal(decided.status, 200);
    assert.equal(await executing, true);

    assert.deepEqual(fx.acts, [{ action: "click", target: { ref: "@e2" }, surface: "desktop", headed: true }]);
    const result = resultOf(run, "plan-2");
    assert.equal(result.status, "done");
    assert.equal(result.summary, "已按下");
    assert.deepEqual(result.ran, ['press #2 (button "Send")']);
    assert.equal(fx.app.store.list("approval_rules").length, 0, "逐行确认不接受「记住」");
    assert.equal(fx.app.store.get<Record<string, unknown>>("approvals", String(approval.id))?.decision, "approved");
    assert.equal(fx.plannerRequests.length, 2);
    assert.match(fx.plannerRequests[1].text, /ran: press #2 \(button "Send"\)/);
    assert.equal(fx.plannerRequests[1].images, 1);
    const types = fx.app.store.trace(run.id).map(event => event.type);
    assert.ok(types.includes("approval.request") && types.includes("approval.decided") && types.includes("plan.act") && types.includes("plan.turn"));
    assert.equal(run.pending.length, 0);
    // 同一条审批不能批第二次。
    assert.equal((await fx.request(`/runs/${run.id}/approve`, "POST", { approvalId: approval.id, decision: "approved" })).status, 409);
  } finally { controller.abort(); await fx.close(); }
});

test("无识图端点时即时滚动和快捷键仍过闸，超长命令不能截断执行", async () => {
  const fx = await setup("dry-run");
  const controller = new AbortController();
  try {
    const created = (await fx.request("/chat", "POST", { message: "滚动", providerId: "text-only", computerMode: true })).data as Run;
    const run = await fx.wait(created.id);
    fx.app.store.put("providers", { ...fx.app.store.require("providers", "plan-model"), enabled: false });
    const invoke = async (id: string, payload: Record<string, unknown>) => {
      const args = planArgs(payload);
      fx.preapprove(run, args);
      run.checkpoint = [];
      run.pending = [planCall(id, args)];
      await fx.app.runtime.tools(run, controller.signal);
      return resultOf(run, id);
    };
    assert.equal((await invoke("scroll", { task: "翻一页" })).status, "done");
    assert.equal((await invoke("shortcut", { task: "press alt+f4" })).status, "done");
    const trace = fx.app.store.trace(run.id);
    assert.ok(trace.some(event => event.type === "plan.line" && event.data.line === "scroll 640 400 0 680"));
    assert.ok(trace.some(event => event.type === "plan.confirm" && event.data.rehearsal === true));
    assert.match(JSON.stringify(await invoke("overflow", { lines: ["press #1\n".repeat(13)] })), /最多执行 12 行/);
    assert.equal(fx.frames.count, 2);
    assert.deepEqual(fx.plannerRequests, []);
    assert.deepEqual(fx.acts, []);
  } finally { controller.abort(); await fx.close(); }
});

test("排练也要先确认远程接收方，拒绝后没有截图或模型请求", async () => {
  const fx = await setup("dry-run");
  const controller = new AbortController();
  try {
    const created = (await fx.request("/chat", "POST", { message: "确认屏幕", providerId: "plan-model", computerMode: true })).data as Run;
    const run = await fx.wait(created.id);
    fx.app.store.put("settings", { ...fx.app.store.settings(), network: true, deciderProviderId: "text-only" });
    for (const id of ["plan-model", "text-only"]) {
      fx.app.store.put("providers", { ...fx.app.store.require("providers", id), baseUrl: `https://${id}.invalid/v1` });
    }
    for (const payload of [{ task: "确认屏幕" }, { lines: ["press #2"] }]) {
      const args = planArgs(payload);
      fx.preapprove(run, args);
      run.checkpoint = [];
      run.pending = [planCall("share", args)];
      const executing = fx.app.runtime.tools(run, controller.signal);
      const approval = await fx.waitFor(() => fx.pendingInline());
      const detail = approval.args as Record<string, unknown>;
      assert.equal(detail.screenShare, true);
      assert.equal(String(detail.line).includes("https://plan-model.invalid"), !payload.lines);
      assert.match(String(detail.line), /https:\/\/text-only.invalid 将收到操作目标与任务上下文/);
      assert.equal(fx.frames.count, 0);
      await fx.request(`/runs/${run.id}/approve`, "POST", { approvalId: approval.id, decision: "denied" });
      await executing;
      assert.equal(resultOf(run, "share").status, "stopped");
      assert.equal(fx.frames.count, 0);
      assert.deepEqual(fx.plannerRequests, []);
    }
  } finally { controller.abort(); await fx.close(); }
});

test("驱动模式：前台一致时可输入，等待审批期间切回排练则停止原规划", async () => {
  const fx = await setup("drive");
  const controller = new AbortController();
  try {
    const created = (await fx.request("/chat", "POST", { message: "输入并发送", providerId: "plan-model", computerMode: true })).data as Run;
    const run = await fx.wait(created.id);
    const args = planArgs({ lines: 'type "private-line"\npress #2' });
    fx.preapprove(run, args);
    run.checkpoint = [];
    run.pending = [planCall("mode-change", args)];
    const executing = fx.app.runtime.tools(run, controller.signal);
    const approval = await fx.waitFor(() => fx.pendingInline());
    assert.equal((await fx.request("/settings", "PUT", { controlMode: "dry-run" })).status, 200);
    assert.equal((await fx.request(`/runs/${run.id}/approve`, "POST", { approvalId: approval.id, decision: "approved" })).status, 200);
    await executing;
    assert.deepEqual(fx.acts, [{ action: "type", text: "private-line", surface: "desktop", headed: true }]);
    const result = resultOf(run, "mode-change");
    assert.equal(result.status, "stopped");
    assert.equal(result.ok, false);
    assert.match(String(result.error), /控制模式已变更/);
    assert.doesNotMatch(JSON.stringify(fx.app.store.trace(run.id)), /private-line|Untitled - Notepad/);
  } finally { controller.abort(); await fx.close(); }
});

test("驱动模式：同名窗口切到前台后阻止输入，且不记录输入文本", async () => {
  const fx = await setup("drive");
  const controller = new AbortController();
  const observe = fx.computer.observe;
  fx.computer.observe = async (input = {}) => input.view === "windows"
    ? { items: [{ id: "w2", title: "Untitled - Notepad", is_focused: true }] }
    : observe(input);
  try {
    const text = "foreground-test-private";
    fx.setReplies(`type "${text}"\n`, 'done "已停止"\n');
    const created = (await fx.request("/chat", "POST", { message: "填入测试内容", providerId: "plan-model", computerMode: true })).data as Run;
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);
    const args = planArgs({ task: "填入测试内容" });
    fx.preapprove(run, args);
    run.checkpoint = [];
    run.pending = [planCall("foreground-check", args)];
    assert.equal(await fx.app.runtime.tools(run, controller.signal), true);
    assert.deepEqual(fx.acts, []);
    assert.match(fx.plannerRequests[1].text, /前台换了窗口/);
    const events = fx.app.store.trace(run.id).filter(event => event.type === "plan.act");
    assert.equal(events.length, 1);
    assert.match(JSON.stringify(events), /"ok":false/);
    assert.equal(JSON.stringify(events).includes(text), false);
  } finally { controller.abort(); await fx.close(); }
});

test("驱动模式：拒绝这一行，规划听得到并换路；被硬拒绝的行让整份规划停下", async () => {
  const fx = await setup("drive");
  const controller = new AbortController();
  try {
    fx.setReplies('press #2\n', 'focus #1\ndone "改为只填好"\n');
    const created = (await fx.request("/chat", "POST", { message: "完成这一步", providerId: "plan-model", computerMode: true })).data as Run;
    await fx.wait(created.id);
    const run = fx.app.store.require<Run>("runs", created.id);
    const args = planArgs({ task: "完成这一步" });
    fx.preapprove(run, args);
    run.checkpoint = [];
    run.pending = [planCall("plan-3", args)];
    const executing = fx.app.runtime.tools(run, controller.signal);
    const approval = await fx.waitFor(() => fx.pendingInline());
    assert.equal((await fx.request(`/runs/${run.id}/approve`, "POST", { approvalId: approval.id, decision: "denied" })).status, 200);
    assert.equal(await executing, true);
    assert.deepEqual(fx.acts, [{ action: "focus", target: { ref: "@e1" }, surface: "desktop", headed: true }], "被拒的那一行没执行，换路的那一行执行了");
    assert.match(fx.plannerRequests[1].text, /the user declined: press #2 \(button "Send"\)/);
    assert.equal(resultOf(run, "plan-3").status, "done");
  } finally { controller.abort(); await fx.close(); }

  const denied = await setup("drive");
  const deniedController = new AbortController();
  try {
    denied.setReplies('type "rm -rf ~"\n');
    const created = (await denied.request("/chat", "POST", { message: "清理一下", providerId: "plan-model", computerMode: true })).data as Run;
    await denied.wait(created.id);
    const run = denied.app.store.require<Run>("runs", created.id);
    const args = planArgs({ task: "清理一下" });
    denied.preapprove(run, args);
    run.checkpoint = [];
    run.pending = [planCall("plan-4", args)];
    assert.equal(await denied.app.runtime.tools(run, deniedController.signal), true);
    assert.equal(resultOf(run, "plan-4").status, "denied");
    assert.equal(resultOf(run, "plan-4").ok, false);
    assert.deepEqual(denied.acts, []);
    assert.equal(denied.app.store.list("approvals").filter(item => item.inline === true).length, 0, "硬拒绝不需要问人");
  } finally { deniedController.abort(); await denied.close(); }
});

test("设置：控制模式只认四个值，切换留审计记录；决策模型要有对话能力", async () => {
  const fx = await setup("dry-run");
  try {
    assert.equal(DEFAULT_SETTINGS.controlMode, "dry-run");
    assert.deepEqual([...CONTROL_MODES], ["dry-run", "background", "drive", "guide"]);
    assert.equal((await fx.request("/settings", "PUT", { controlMode: "yolo" })).status, 400);
    assert.equal((await fx.request("/settings", "PUT", { deciderProviderId: "text-only" })).status, 200);
    assert.equal((await fx.request("/settings", "PUT", { deciderProviderId: "missing" })).status, 404);
    assert.equal((await fx.request("/settings", "PUT", { controlMode: ["drive"], confirmDrive: true })).status, 400);
    assert.equal((await fx.request("/settings", "PUT", { controlMode: "drive" })).status, 400);
    const switched = await fx.request("/settings", "PUT", { controlMode: "drive", confirmDrive: true });
    assert.equal(switched.status, 200);
    assert.equal((switched.data as { controlMode: string }).controlMode, "drive");
    const audit = fx.app.store.trace("audit").find(event => event.type === "settings.control-mode.changed");
    assert.equal(audit?.data.mode, "drive", "什么时候切到真实操作必须查得到");
    // 手改过的库把模式写坏了：读出来回落到排练，而不是变成真实操作。
    fx.app.store.put("settings", { ...fx.app.store.settings(), controlMode: ["drive"] });
    assert.equal(fx.app.store.settings().controlMode, "dry-run");
    // 设置页看到的「能不能用」与真正发起规划时同一口径。
    const status = (await fx.request("/computer/status")).data as { plan: { mode: string; planner: string | null; decider: string; problems: { key: string; message: string }[] } };
    assert.equal(status.plan.mode, "dry-run");
    assert.equal(status.plan.planner, "Plan model");
    assert.equal(status.plan.decider, "Text only");
    assert.deepEqual(status.plan.problems, []);
    fx.app.store.put("settings", { ...fx.app.store.settings(), deciderProviderId: "" });
    const offline = ((await fx.request("/computer/status")).data as { plan: { decider: string; problems: unknown[] } }).plan;
    assert.equal(offline.decider, "离线启发式");
    assert.deepEqual(offline.problems, []);
    fx.app.store.put("settings", { ...fx.app.store.settings(), deciderProviderId: "text-only" });
    fx.app.store.put("providers", { ...fx.app.store.require<Record<string, unknown>>("providers", "text-only"), enabled: false });
    const broken = ((await fx.request("/computer/status")).data as { plan: { problems: { key: string }[] } }).plan;
    assert.deepEqual(broken.problems.map(problem => problem.key), ["decider"]);
  } finally { await fx.close(); }
});

test("看屏幕读的是前台窗口；没有前台窗口（锁屏、系统弹窗）时明确说出来", async () => {
  const fx = await setup("dry-run");
  const controller = new AbortController();
  try {
    // 假内核不看 surface：真机上写成别的，内核就不会去找前台窗口属于哪个应用（真机排练时才发现）。
    const semanticCalls: Record<string, unknown>[] = [];
    let locked = false;
    const observe = fx.computer.observe.bind(fx.computer);
    fx.computer.observe = async (input: Record<string, unknown> = {}) => {
      if (input.view !== "visual") {
        semanticCalls.push(input);
        if (locked) throw Object.assign(new Error("No window matched the semantic observer."), { code: "WINDOW_NOT_FOUND" });
      }
      return observe(input);
    };
    const runPlan = async (id: string) => {
      const created = (await fx.request("/chat", "POST", { message: "在记事本里输入一句话", providerId: "plan-model", computerMode: true })).data as Run;
      await fx.wait(created.id);
      const run = fx.app.store.require<Run>("runs", created.id);
      const args = planArgs({ task: "在记事本里输入一句话" });
      fx.preapprove(run, args);
      run.checkpoint = [];
      run.pending = [planCall(id, args)];
      assert.equal(await fx.app.runtime.tools(run, controller.signal), true);
      return resultOf(run, id);
    };
    assert.equal((await runPlan("plan-look-1")).status, "done");
    assert.equal(semanticCalls.length, 1);
    assert.deepEqual(
      (({ surface, view, includeBounds, delta }) => ({ surface, view, includeBounds, delta }))(semanticCalls[0]),
      { surface: "focused", view: "semantic", includeBounds: true, delta: false },
      "语义观察要让内核先找出前台窗口的应用，并带上坐标"
    );
    locked = true;
    const failed = await runPlan("plan-look-2");
    assert.equal(failed.status, "failed");
    assert.equal(failed.ok, false);
    assert.match(String(failed.error), /没有前台窗口.*锁定/, "说清楚可能的原因，而不是「没有窗口匹配观察器」");
    assert.deepEqual(fx.acts, []);
  } finally { controller.abort(); await fx.close(); }
});

test("规划直接给的命令行里，输入的文字只留占位", () => {
  const args = redactComputerArgs("builtin_computer", {
    mode: "plan",
    payload: JSON.stringify({ lines: ['type "my secret"', "scroll 640 400 0 240", '2. type #1 "4242 4242 4242 4242"'] })
  });
  const payload = JSON.parse(String(args.payload)) as { lines: string[] };
  assert.deepEqual(payload.lines, ["type [redacted]", "scroll 640 400 0 240", "2. type [redacted]"]);
  for (const lines of ['press #1\n> - `write "secret"`', ['press #1\ntype "secret"']]) {
    assert.doesNotMatch(JSON.stringify(redactComputerArgs("builtin_computer", planArgs({ lines }))), /secret/);
  }
  assert.equal(redactComputerArgs("builtin_computer", { mode: "act", payload: '{"action":"type","text":"keep"}' }).payload, '{"action":"type","text":"keep"}', "老的路径不变");
});
