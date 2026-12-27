// 电脑规划模式的真机验证。
//
// 本地服务用临时数据目录，模型端点是假的，窗口是临时的 WinForms 窗口；控制内核是真的——
// 真的截屏、真的读无障碍树。规划模型换成一段脚本：它按元素编号写命令行，每一行照常过安全闸，
// 走的正是界面发起规划时那条路径（工具入口 → 规划循环 → 逐行判定 → 事件流）。
//
// 排练模式下内核的动作入口一次都不会被调用。驱动模式下脚本只在临时窗口上点按钮、聚焦、输入；
// 「关闭窗口」那一行会被安全闸拦下，脚本一律替用户拒绝——这个脚本从不关任何窗口。
// 两种模式下，输入的那句话都不会出现在任何事件和回执里。
//
//   npm run test:computer:plan                 排练：跑一遍并断言（不操作任何窗口）
//   npm run test:computer:plan -- --drive      驱动：同一扇临时窗口上真的执行被允许的三行
//   npm run test:computer:plan -- --serve      环境起好后停住，打印界面地址，供在浏览器里亲手试
//   --serve 再加 --drive                       界面里被允许的行会真的执行（关闭窗口那一行由你来决定）

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createComputer } from "../packages/ctrlcomputer/src/index.js";
import { useComputerForTests } from "../packages/core/computer.ts";
import { createApplication } from "../packages/core/server.ts";
import { listenSafe } from "../tests/listen.ts";

const flags = new Set(process.argv.slice(2));
const serve = flags.has("--serve");
const mode = flags.has("--drive") ? "drive" : "dry-run";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = join(root, "tests", "fixtures", "windows-control-window.ps1");
const title = `Nexcore Ctrl Plan Rehearsal ${Date.now()}`;
const task = "在测试窗口里点一下 Run visual click，再在输入框里输入一句话";
// 这句话只会经过内存：断言它不出现在轨迹和交给对话模型的结果里。
const sentence = mode === "drive" ? `驱动演示 ${Date.now()}：这句话会输入到测试窗口里` : `排练演示 ${Date.now()}：这句话不会被真正输入`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

if (process.platform !== "win32") {
  process.stderr.write("电脑规划真机验证需要 Windows（临时 WinForms 窗口）。\n");
  process.exit(1);
}
// 锁屏时窗口清单里没有前台窗口，规划第一步就会停。先说清楚，不去弹窗口。
if (!serve && /logonui\.exe/i.test(await new Promise(resolve => execFile("tasklist", ["/FI", "IMAGENAME eq logonui.exe", "/NH"], (error, stdout) => resolve(String(stdout || "")))))) {
  process.stderr.write("屏幕已锁定：真机验证需要一扇能来到前台的窗口。解锁后再跑。\n");
  process.exit(2);
}

const dataDir = mkdtempSync(join(tmpdir(), "nexcore-plan-rehearsal-"));
const statePath = join(dataDir, "window-state.json");
const plannerRequests = [];

/** 脚本化的规划模型：从它看到的元素列表里找输入框和按钮，按编号写命令行。 */
function plannerReply(text, turn) {
  if (turn > 1) return 'done "用户没有允许关闭窗口，这一步到此为止"\n';
  const idOf = label => Number(new RegExp(`^#(\\d+) [^\\n]*"${label}"`, "m").exec(text)?.[1]);
  // 无障碍树登记的是控件的 AccessibleName，不是它显示出来的文字（按钮上写的是 Run visual click）。
  const input = idOf("NexcoreTestInput");
  const button = idOf("NexcoreVisualButton");
  if (!input || !button) return 'done "测试窗口不在屏幕上，找不到输入框和按钮"\n';
  // 先点按钮再输入：按钮会把输入框改成一句固定的话，输入之后那句话还在不在，说明输入是不是真的落进去了。
  return [
    `press #${button}`,
    `focus #${input}`,
    `type #${input} "${sentence}"`,
    "press alt+f4",
    'done "会点一下按钮、聚焦输入框、输入一句话；关闭窗口的那一行要先问你"'
  ].join("\n") + "\n";
}

// 假的模型端点（OpenAI 兼容的流式格式）：规划请求回脚本里的命令行，对话请求回一次工具调用。
const upstream = createServer(async (req, res) => {
  if (req.url === "/v1/models") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "scripted-model" }] }));
    return;
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  const system = typeof body.messages?.[0]?.content === "string" ? body.messages[0].content : "";
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const packet = value => res.write(`data: ${JSON.stringify(value)}\n\n`);
  const finish = (reason, promptTokens, completionTokens) => {
    packet({ choices: [{ delta: {}, finish_reason: reason }], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens } });
    res.end("data: [DONE]\n\n");
  };
  const stream = async text => {
    for (let at = 0; at < text.length; at += 6) {
      packet({ choices: [{ delta: { content: text.slice(at, at + 6) } }] });
      await sleep(4);
    }
  };
  if (system.startsWith("You operate the computer")) {
    const user = body.messages[1]?.content;
    const parts = Array.isArray(user) ? user : [];
    plannerRequests.push({
      text: parts.filter(part => part.type === "text").map(part => part.text || "").join("\n"),
      images: parts.filter(part => part.type === "image_url").length
    });
    await stream(plannerReply(plannerRequests.at(-1).text, plannerRequests.length));
    return finish("stop", 900, 60);
  }
  const offersComputer = Array.isArray(body.tools) && body.tools.some(tool => tool.function?.name === "builtin_computer");
  if (offersComputer && !body.messages.some(message => message.role === "tool")) {
    const call = JSON.stringify({ mode: "plan", payload: JSON.stringify({ task }) });
    packet({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call-plan-1", type: "function", function: { name: "builtin_computer", arguments: call.slice(0, 24) } }] } }] });
    packet({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: call.slice(24) } }] } }] });
    return finish("tool_calls", 300, 40);
  }
  await stream("这一步的每一行命令都已经检查过了。");
  return finish("stop", 300, 20);
});
const upstreamPort = await listenSafe(upstream);

const computer = await createComputer({ session: `plan-rehearsal-${process.pid}`, allowHeaded: true, allowCoordinates: true });
// 规划只能通过这一个入口动作：记下每一次调用。排练模式下它必须是空的。
const planActs = [];
let fixtureId;
async function checkFixture() {
  const view = await computer.observe({ view: "windows", delta: false });
  const focused = view.items.find(item => item.is_focused === true);
  assert.ok(fixtureId && focused?.id === fixtureId && focused.title === title, "临时测试窗口不在前台，已停止测试");
}
const guarded = new Proxy(computer, {
  get(target, property) {
    if (property === "act") return async input => {
      await checkFixture();
      assert.ok(["click", "focus", "type"].includes(input.action) && input.target?.ref, "只允许在测试控件上操作");
      planActs.push(input);
      return target.act(input);
    };
    const value = target[property];
    return typeof value === "function" ? value.bind(target) : value;
  }
});
useComputerForTests(guarded, dataDir);

const child = spawn("pwsh.exe", [
  "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", fixture,
  "-Title", title, "-TimeoutSeconds", serve ? "900" : "180", "-StatePath", statePath
], { cwd: root, windowsHide: false, stdio: ["ignore", "pipe", "pipe"] });

async function waitForWindow(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = await computer.observe({ view: "windows", delta: false });
    const window = view.items.find(item => item.title === title);
    if (window) return window;
    await sleep(200);
  }
  return undefined;
}

const app = createApplication({ dataDir, builtins: false, autoSessionWorkspace: false });
const port = await listenSafe(app.server);
const base = `http://127.0.0.1:${port}`;
const request = async (path, method = "GET", body) => {
  const response = await fetch(base + "/api" + path, {
    method, headers: { Authorization: "Bearer " + app.sessionToken, "Content-Type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  return { status: response.status, ...(await response.json()) };
};
const waitFor = async (probe, timeout = 15000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const found = probe();
    if (found) return found;
    await sleep(50);
  }
  throw new Error("等待超时");
};
const runOf = id => app.store.get("runs", id);
const pendingApproval = id => app.store.list("approvals").find(item => item.runId === id && item.decision === "pending");

app.store.put("settings", { ...app.store.settings(), toolLoading: "all", network: false, controlMode: mode });
const now = Date.now();
app.store.put("providers", {
  id: "scripted", createdAt: now, updatedAt: now, name: "Scripted planner", baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
  model: "scripted-model", keyEnv: "", inputPrice: 1, outputPrice: 2, enabled: true, capabilities: ["chat", "vision"], builtin: false
});

function trail(events) {
  const rows = [];
  const say = (turn, text) => rows.push(`  第 ${turn} 轮  ${text}`);
  for (const { type, data } of events) {
    if (type === "plan.start") rows.push(`开始（${data.scripted ? "直接命令" : "规划"}，模式 ${data.mode}）：${data.task}`);
    else if (type === "plan.look") say(data.turn, `看屏幕：app "${data.app}"，${data.width}x${data.height}，元素 ${data.elements} 个`);
    else if (type === "plan.line") rows.push(`    ${data.line}`);
    else if (type === "plan.verdict") rows.push(`      判定 ${data.action}${data.reason ? `：${data.reason}` : ""}  [${data.backend || "规则"}${data.decisionMs === null ? "" : `，${data.decisionMs} ms`}]`);
    else if (type === "plan.confirm") rows.push(`      需要用户确认${data.rehearsal ? "（排练：只记下，不执行）" : ""}：${data.reason}`);
    else if (type === "plan.decided") rows.push(`      用户${data.decision === "approve" ? "允许" : "拒绝"}了这一行`);
    else if (type === "plan.act") rows.push(`      已执行${data.ok ? "" : "（失败）"}${data.error ? `：${data.error}` : ""}，${data.elapsedMs} ms`);
    else if (type === "plan.refused") rows.push(`    ${data.line}  ✗ ${data.reason}`);
    else if (type === "plan.done") rows.push(`结束：${data.status} —— ${data.summary}`);
    else if (type === "plan.turn") say(data.turn, `计时 ${JSON.stringify(data.timing)}`);
  }
  return rows.join("\n");
}

const resultOf = (run, id) => {
  const content = run.checkpoint.find(message => message.tool_call_id === id)?.content;
  return content ? JSON.parse(String(content)).result : undefined;
};

let exitCode = 0;
try {
  const window = await waitForWindow();
  if (!window) throw new Error(`测试窗口没有出现：${title}`);
  fixtureId = window.id;
  await sleep(600);
  // 规划只看前台窗口：先把临时窗口放到前面。后台进程常被 Windows 的前台锁拦下，
  // 这不一定是失败——窗口自己也会抢一次前台。到底看到的是哪扇窗口，下面按规划模型
  // 实际看到的窗口标题来断言。
  const focus = await computer.act({ action: "window_focus", windowId: window.id }).then(
    value => String(value?.delivery || ""),
    error => `没能聚焦（${error.message}）`
  );
  await sleep(800);

  if (serve) {
    process.stdout.write([
      "",
      `界面地址：${base}/#token=${app.launchToken}`,
      `控制模式：${mode}    测试窗口："${title}"`,
      "",
      "在界面里新建对话，发一句话（例如「在测试窗口里输入一句话」），并打开 Computer Ctrl。",
      "对话模型会发起规划；规划模型是脚本，会写：点按钮 → 聚焦输入框 → 输入一句话 → 关闭窗口（这一行要你确认）。",
      mode === "drive" ? "驱动模式下，被允许的行会真的在这扇临时窗口上执行；关闭窗口那一行由你决定。" : "排练模式下什么都不会执行。",
      "看完按 Ctrl+C 结束。",
      ""
    ].join("\n"));
    await new Promise(resolve => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
      child.once("exit", resolve);
    });
  } else {
    await checkFixture();
    const created = (await request("/chat", "POST", { message: task, providerId: "scripted", computerMode: true })).data;
    let run = runOf(created.id);
    assert.ok(run, "运行没有建起来");
    // 工具入口那一层审批，和规划里逐行的确认，走的是界面里「批准 / 拒绝」同一个接口。
    // 逐行确认一律拒绝：这个脚本从不替用户关窗口。逐行确认期间运行状态仍是「运行中」，
    // 所以这里轮询审批表，而不是等状态变成「等待确认」。
    const deadline = Date.now() + 90000;
    for (;;) {
      assert.ok(Date.now() < deadline, "运行迟迟没有结束");
      const waiting = pendingApproval(run.id);
      if (waiting) {
        const decision = waiting.inline === true ? "denied" : "approved";
        assert.equal((await request(`/runs/${run.id}/approve`, "POST", { approvalId: waiting.id, decision })).status, 200);
        await sleep(200);
        continue;
      }
      run = runOf(run.id);
      if (["completed", "failed"].includes(run.status)) break;
      await sleep(100);
    }
    const events = app.store.trace(run.id);
    process.stdout.write(trail(events) + "\n\n");

    assert.equal(run.status, "completed", `运行没有正常结束：${run.error || ""}`);
    const result = resultOf(run, "call-plan-1");
    assert.ok(result, "规划结果没有回到对话模型手里");
    assert.equal(result.mode, mode);
    assert.equal(result.status, "done", result.summary || result.error);
    assert.deepEqual(events.filter(event => event.type === "plan.verdict").map(event => event.data.action), ["allow", "allow", "allow", "confirm"]);
    assert.match(events.find(event => event.type === "plan.confirm").data.reason, /quits or closes: option\+f4/);
    assert.equal(JSON.stringify(events).includes(sentence), false, "轨迹里没有输入的那句话");
    assert.equal(JSON.stringify(run.checkpoint).includes(sentence), false, "交给对话模型的结果里也没有");
    // 看到的确实是那扇真实的临时窗口。
    assert.equal(plannerRequests[0].images, 1, "规划模型拿到了一张截图");
    const expectedTitle = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(plannerRequests[0].text, new RegExp(`window "${expectedTitle}"`), `前台不是测试窗口（聚焦结果：${focus}）`);
    assert.match(plannerRequests[0].text, /#\d+ [^\n]*"NexcoreTestInput"/);
    assert.match(plannerRequests[0].text, /#\d+ [^\n]*"NexcoreVisualButton"/);

    if (mode === "dry-run") {
      // 排练只走一轮：看完、判完就结束，没有下一轮的 plan.turn。
      for (const type of ["plan.start", "plan.look", "plan.line", "plan.verdict", "plan.confirm", "plan.done"]) {
        assert.ok(events.some(event => event.type === type), `缺少事件 ${type}`);
      }
      assert.equal(plannerRequests.length, 1, "排练只有一轮");
      assert.deepEqual(result.ran, [], "排练一行都不执行");
      assert.deepEqual(planActs, [], "内核的动作入口一次都没有被调用");
      assert.equal(app.store.list("approvals").filter(item => item.inline === true).length, 0, "排练不发逐行确认");
    } else {
      for (const type of ["plan.decided", "plan.act", "plan.turn"]) {
        assert.ok(events.some(event => event.type === type), `缺少事件 ${type}`);
      }
      assert.equal(plannerRequests.length, 2, "被拒绝之后规划再看一次屏幕");
      assert.match(plannerRequests[1].text, /the user declined: press alt\+f4/);
      assert.deepEqual(result.ran.map(line => line.split(" ")[0]), ["press", "focus", "type"], "被允许的三行执行了，关闭窗口那一行没有");
      assert.equal(result.declines, 1);
      assert.deepEqual(planActs.map(input => input.action), ["click", "focus", "type"]);
      assert.ok(planActs.every(input => input.surface === "desktop" && String(input.target?.ref || "").startsWith("@")), "按元素编号、走桌面通道");
      // 真的落到窗口上了：按钮被点过（标签变了），输入的那句话还在输入框里。
      await checkFixture();
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      assert.equal(state.clickResult, "Visual click passed", "按钮没有触发点击事件");
      assert.ok(state.input.includes(sentence), "未在测试窗口读回完整测试文本");
      process.stdout.write("已从测试窗口核验点击结果和完整输入文本。\n");
    }
    const timing = events.filter(event => event.type === "plan.turn").at(-1)?.data.timing || result.timing;
    process.stdout.write(`${JSON.stringify({
      ok: true, mode: result.mode, status: result.status, turns: result.turns,
      verdicts: events.filter(event => event.type === "plan.verdict").map(event => ({ action: event.data.action, reason: event.data.reason, backend: event.data.backend, ms: event.data.decisionMs })),
      timing, kernelActs: planActs.map(input => input.action)
    }, null, 2)}\n`);
  }
} catch (error) {
  exitCode = 1;
  process.stderr.write(`真机验证失败：${error?.stack || error}\n`);
} finally {
  useComputerForTests(null);
  await app.close().catch(() => {});
  if (!child.killed) child.kill();
  await computer.close().catch(() => {});
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(() => resolve()));
  rmSync(dataDir, { recursive: true, force: true });
  process.exit(exitCode);
}
