import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import test from "node:test";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { SafetyGate } from "../packages/ctrlcomputer/src/gate.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { compactDesktopSnapshot } from "../packages/ctrlcomputer/src/index.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { buildElements, createPlan, focusedElements, PLAN_STATUSES, underPoint } from "../packages/ctrlcomputer/src/plan.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { elementList, plannerSystem, plannerText } from "../packages/ctrlcomputer/src/planner-prompt.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { CLOCKS } from "../packages/ctrlcomputer/src/timing.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { typedText } from "../packages/ctrlcomputer/src/typed-text.js";

const SIZE = { width: 1280, height: 800 };
const DISPLAY = { x: 0, y: 0, width: 1280, height: 800 };
const ref = (name: string, role = "button", extra: Record<string, unknown> = {}) => ({ ref: `@${name || "window"}`, role, name, ...extra });
const TABLE = { refs: [ref("Save"), ref("Send")], revision: "r1" };

// A 2x1 gray PNG of one shade, so the change gate has something real to read.
function crc32(buffer: Buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    let c = (crc ^ byte) & 0xff;
    for (let bit = 0; bit < 8; bit += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return ~crc >>> 0;
}
function png(shade: number) {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typed));
    return Buffer.concat([length, typed, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.from([0, shade, shade]))),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

function answering(value: number) {
  return {
    name: "fixed",
    textOnly: false,
    async decide(questions: any[]) {
      return questions.map(question => ({ name: question.name, kind: question.kind, score: question.kind === "score" ? value : 0.1, backend: "fixed", latencyMs: 1 }));
    }
  };
}

function fakeKernel(options: { semantic?: any[]; frames?: Buffer[]; act?: (input: any) => any } = {}) {
  const calls = { semantic: 0, visual: 0, acts: [] as any[], zooms: [] as any[] };
  const semantics = options.semantic?.length ? options.semantic : [{ refs: [], revision: "r1" }];
  const frames = options.frames?.length ? options.frames : [png(100)];
  return {
    calls,
    async semantic() {
      const index = Math.min(calls.semantic, semantics.length - 1);
      calls.semantic += 1;
      return semantics[index];
    },
    async visual() {
      const index = Math.min(calls.visual, frames.length - 1);
      calls.visual += 1;
      return {
        frameId: `frame-${calls.visual}`, ...SIZE, display: DISPLAY, png: frames[index],
        image: `data:image/jpeg;base64,${Buffer.from(`frame-${calls.visual}`).toString("base64")}`, app: "Notepad", title: "Untitled - Notepad"
      };
    },
    async act(input: any) {
      calls.acts.push(input);
      return options.act ? options.act(input) : { delivery: "delivered_unverified" };
    },
    async zoom(args: any) {
      calls.zooms.push(args);
      return { image: "data:image/jpeg;base64,BBB", crop: [0, 0, 400, 300] };
    }
  };
}

// A planner whose replies are scripted; each arrives in small streamed pieces.
function fakePlanner(replies: string[], chunkSize = 7) {
  const requests: any[] = [];
  let turn = 0;
  return {
    requests,
    async *stream(request: any) {
      requests.push(request);
      const reply = replies[Math.min(turn, replies.length - 1)];
      turn += 1;
      for (let at = 0; at < reply.length; at += chunkSize) yield reply.slice(at, at + chunkSize);
    }
  };
}

type Options = { task?: string; lines?: string[]; answers?: string[]; confirm?: (request: any) => Promise<string>; signal?: AbortSignal; limits?: Record<string, number>; onEvent?: (event: any) => void };
async function rehearsal(mode: string, replies: string[], kernelOptions: Parameters<typeof fakeKernel>[0] = {}, extra: Options = {}) {
  const kernel = fakeKernel(kernelOptions);
  const planner = fakePlanner(replies);
  const gate = new SafetyGate({ platform: "win32", decider: answering(0), mode } as any);
  const events: any[] = [];
  const confirmations: any[] = [];
  const answers = [...(extra.answers || [])];
  const plan = createPlan({
    kernel, planner, gate, mode, platform: "win32", signal: extra.signal,
    limits: { responseWaitMs: 0, ...(extra.limits || {}) },
    onEvent: (event: any) => { events.push(event); extra.onEvent?.(event); },
    confirm: extra.confirm || (async (request: any) => { confirmations.push(request); return answers.shift() ?? "approve"; })
  } as any);
  const result = await plan.run(extra.task ?? "Write a note", { lines: extra.lines ?? null });
  return { kernel, planner, gate, events, result, confirmations };
}
const types = (events: any[]) => events.map(event => event.type);

test("dry-run checks every line and touches nothing", async () => {
  const { kernel, events, result, confirmations } = await rehearsal("dry-run", ['click 640 400\ntype "hello there"\npress alt+f4\ndone "all set"\n']);
  assert.equal(kernel.calls.acts.length, 0);
  assert.equal(confirmations.length, 0, "排练不向用户发确认");
  assert.deepEqual(events.filter(event => event.type === "plan.verdict").map(event => event.action), ["allow", "allow", "confirm"]);
  const asks = events.filter(event => event.type === "plan.confirm");
  assert.equal(asks.length, 1);
  assert.equal(asks[0].rehearsal, true);
  assert.match(asks[0].reason, /quits or closes/);
  assert.equal(result.status, "done");
  assert.equal(result.summary, "all set");
  assert.equal(result.turns, 1);
  assert.deepEqual(result.ran, []);
  assert.equal(kernel.calls.semantic, 1, "排练只看一次");
  assert.equal(JSON.stringify(events).includes("hello there"), false);
  assert.equal(JSON.stringify(result).includes("hello there"), false);
  assert.deepEqual(types(events), ["plan.start", "plan.look", "plan.line", "plan.verdict", "plan.line", "plan.verdict", "plan.line", "plan.verdict", "plan.confirm", "plan.line", "plan.done"]);
});

test("in drive mode a line runs after the user allows it, in order, then the planner looks again", async () => {
  const { kernel, events, result, confirmations, planner } = await rehearsal("drive", ['press #2\n', 'done "sent"\n'], { semantic: [TABLE] });
  assert.deepEqual(confirmations.map(request => request.line), ['press #2 (button "Send")']);
  assert.match(confirmations[0].verdict.reason, /target is button "Send"/);
  assert.equal(confirmations[0].turn, 1);
  assert.deepEqual(kernel.calls.acts, [{ action: "click", target: { ref: "@Send" } }]);
  assert.equal(result.status, "done");
  assert.equal(result.summary, "sent");
  assert.equal(result.turns, 2);
  assert.deepEqual(result.ran, ['press #2 (button "Send")']);
  assert.equal(kernel.calls.semantic, 2, "第二个表来自行动之后的回读，不再多拍一次");
  assert.match(planner.requests[1].text, /ran: press #2 \(button "Send"\)/);
  assert.match(planner.requests[1].text, /did not change since your last line/);
  assert.deepEqual(types(events), ["plan.start", "plan.look", "plan.line", "plan.verdict", "plan.confirm", "plan.decided", "plan.act", "plan.turn", "plan.look", "plan.line", "plan.done"]);
  const decided = events.find(event => event.type === "plan.decided");
  assert.deepEqual([decided.turn, decided.line, decided.decision], [1, 'press #2 (button "Send")', "approve"], "过程面板据此把「等你确认」改成「已允许」");
  assert.equal(events.find(event => event.type === "plan.turn").changed, false);
});

test("a declined line never runs; the planner hears it, and gives up after three", async () => {
  const semantic = [TABLE];
  const gaveUp = await rehearsal("drive", ['press #2\n'], { semantic }, { answers: ["reject", "reject", "reject"] });
  assert.equal(gaveUp.kernel.calls.acts.length, 0);
  assert.equal(gaveUp.confirmations.length, 3);
  assert.equal(gaveUp.result.status, "stopped");
  assert.equal(gaveUp.result.declines, 3);
  assert.deepEqual(gaveUp.events.filter(event => event.type === "plan.decided").map(event => [event.line, event.decision]), Array.from({ length: 3 }, () => ['press #2 (button "Send")', "reject"]), "被拒绝的行在过程面板里不再读作「等你确认」");
  assert.match(gaveUp.planner.requests[1].text, /the user declined: press #2 \(button "Send"\)/);
  assert.match(gaveUp.result.summary, /did not allow/);
  // One decline, then another route.
  const rerouted = await rehearsal("drive", ['press #2\n', 'press #1\n', 'done "saved instead"\n'], { semantic }, { answers: ["reject"] });
  assert.deepEqual(rerouted.kernel.calls.acts, [{ action: "click", target: { ref: "@Save" } }]);
  assert.equal(rerouted.result.status, "done");
  assert.equal(rerouted.result.declines, 1);
});

test("a denied line stops the whole plan", async () => {
  const { kernel, events, result } = await rehearsal("drive", ['click 640 400\ntype "rm -rf ~"\nclick 1 1\n']);
  assert.deepEqual(kernel.calls.acts.map(input => input.action), ["click"]);
  assert.equal(result.status, "denied");
  assert.match(result.summary, /dangerous shell text/);
  assert.equal(events.filter(event => event.type === "plan.line").length, 2, "第三行没有被读");
});

test("a line the parser refuses ends the turn and comes back as a reason", async () => {
  const { kernel, events, result, planner } = await rehearsal("drive", ['click 2000 10\nclick 640 400\n', 'done "ok"\n']);
  assert.equal(kernel.calls.acts.length, 0, "被拒绝的行之后的行不执行");
  assert.equal(result.status, "done");
  assert.deepEqual(events.filter(event => event.type === "plan.refused").map(event => [event.line, event.reason]), [["click 2000 10", "point 2000,10 outside screenshot"]]);
  assert.match(planner.requests[1].text, /not possible: click 2000 10 \(point 2000,10 outside screenshot\)/);
});

test("typed characters reach the kernel and nothing else", async () => {
  const { kernel, events, result, planner, confirmations } = await rehearsal("drive", ['type "hunter2 secret"\n', 'done "ok"\n']);
  assert.deepEqual(kernel.calls.acts.map(input => input.text), ["hunter2 secret"]);
  for (const text of [JSON.stringify(events), JSON.stringify(result), JSON.stringify(confirmations), ...planner.requests.map(request => request.text)]) {
    assert.equal(text.includes("hunter2"), false);
  }
  assert.match(planner.requests[1].text, /ran: type \[typed 14 chars: text\]/);
});

test("the planner is told when the screen did not change, and where it changed", async () => {
  const changed = await rehearsal("drive", ['click 640 400\n', 'done ""\n'], { frames: [png(100), png(180)] });
  assert.match(changed.planner.requests[1].text, /The screen changed around x=0 y=0 w=2 h=1 since your last line/);
  const same = await rehearsal("drive", ['click 640 400\n', 'done ""\n']);
  assert.match(same.planner.requests[1].text, /The screen did not change since your last line/);
});

test("Guide mode shows and explains, and never acts", async () => {
  const { kernel, events, result } = await rehearsal("guide", ['point 640 400 "the Save button"\nsay "Click Save"\nclick 640 400\n']);
  assert.equal(kernel.calls.acts.length, 0);
  assert.deepEqual(events.filter(event => event.type === "plan.refused").map(event => event.reason), ["Guide mode never acts"]);
  assert.deepEqual(result.shown, [{ kind: "point", x: 640, y: 400, label: "the Save button" }]);
  assert.deepEqual(result.said, ["Click Save"]);
  assert.equal(result.status, "failed");
  assert.match(result.summary, /Guide mode never acts/);
});

test("Background mode acts through element numbers only", async () => {
  const { kernel, events, result } = await rehearsal("background", ['click 640 400\n', 'press #1\n', 'done "ok"\n'], { semantic: [TABLE] });
  assert.match(events.find(event => event.type === "plan.refused")?.reason, /accessibility tree/);
  assert.deepEqual(kernel.calls.acts, [{ action: "click", target: { ref: "@Save" } }]);
  assert.equal(result.status, "done");
});

test("an action that fails is reported to the planner instead of being retried blindly", async () => {
  let attempts = 0;
  const { events, result, planner } = await rehearsal("drive", ['click 640 400\n', 'done "gave up"\n'], {
    act: async () => { attempts += 1; throw new Error("Visual frame expired; capture a fresh screenshot."); }
  });
  assert.equal(attempts, 1);
  assert.equal(result.status, "done");
  assert.match(planner.requests[1].text, /the last action failed: Visual frame expired/);
  assert.equal(events.find(event => event.type === "plan.act")?.ok, false);
  const typedFailure = await rehearsal("drive", ['type "card 4242"\n', 'done ""\n'], { act: async () => { throw new Error("echoes card 4242 upstream"); } });
  assert.equal(typedFailure.events.find(event => event.type === "plan.act")?.error, "the text could not be typed");
  assert.equal(JSON.stringify(typedFailure.events).includes("4242"), false);
});

test("stopping the plan aborts before the next action", async () => {
  const controller = new AbortController();
  const { kernel, result } = await rehearsal("drive", ['click 640 400\nclick 10 20\n'], {}, {
    signal: controller.signal,
    onEvent: event => { if (event.type === "plan.line") controller.abort(); }
  });
  assert.equal(kernel.calls.acts.length, 0);
  assert.equal(result.status, "stopped");
  assert.deepEqual([...PLAN_STATUSES], ["done", "denied", "stopped", "limit", "no-command", "failed"]);
});

test("limits: turns, and lines per turn", async () => {
  const loop = await rehearsal("drive", ['click 640 400\n'], {}, { limits: { maxTurns: 3 } });
  assert.equal(loop.result.status, "limit");
  assert.equal(loop.result.turns, 3);
  const many = `${Array.from({ length: 20 }, (_, index) => `click ${index + 1} ${index + 1}`).join("\n")}\n`;
  const capped = await rehearsal("drive", [many, 'done "ok"\n']);
  assert.equal(capped.kernel.calls.acts.length, 12);
  assert.equal(capped.events.filter(event => event.type === "plan.line" && event.verb !== "done").length, 12, "第 12 行之后不再读");
});

test("inspect ends the turn and the next reply sees the region", async () => {
  const { kernel, events, result, planner } = await rehearsal("drive", ['inspect 100 200 400 300\n', 'done "ok"\n']);
  assert.deepEqual(kernel.calls.zooms, [{ frameId: "frame-1", region: { normalized: { x: 100 / 1280, y: 200 / 800, width: 400 / 1280, height: 300 / 800 } } }]);
  assert.equal(planner.requests.length, 2);
  assert.equal(planner.requests[0].images.length, 1);
  assert.equal(planner.requests[1].images.length, 2, "第二回合带上放大图");
  assert.match(planner.requests[1].text, /A closer look at x=0 y=0 w=400 h=300/);
  assert.ok(events.some(event => event.type === "plan.inspect"));
  assert.equal(result.status, "done");
});

test("direct lines go through the same gate without a planner", async () => {
  const dry = await rehearsal("dry-run", ["never asked"], {}, { lines: ["scroll 640 400 0 240", "press alt+f4"] });
  assert.equal(dry.planner.requests.length, 0);
  assert.equal(dry.kernel.calls.acts.length, 0);
  assert.equal(dry.events.find(event => event.type === "plan.start")?.scripted, true);
  assert.match(dry.result.summary, /nothing was run/);
  assert.match(dry.events.find(event => event.type === "plan.confirm")?.reason, /quits or closes/);
  const drive = await rehearsal("drive", [], {}, { lines: ["scroll 640 400 0 240", "press ctrl+t"], task: "" });
  assert.deepEqual(drive.kernel.calls.acts.map(input => input.action), ["coordinate_scroll", "press"]);
  assert.equal(drive.result.status, "done");
  assert.equal(drive.result.summary, "ran every line");
  assert.deepEqual(drive.kernel.calls.acts[0], { action: "coordinate_scroll", target: { frameId: "frame-1", normalized: { x: 0.5, y: 0.5 } }, dx: 0, dy: 240 });
});

test("direct commands never report refusal, rejection or dispatch failure as completion", async () => {
  const refused = await rehearsal("background", [], {}, { lines: ["press ctrl+t"] });
  assert.equal(refused.result.status, "failed");
  assert.equal(refused.kernel.calls.acts.length, 0);
  const fallback = await rehearsal("background", [], { semantic: [{ refs: [ref("Save", "button", { ref: "@wmcp:0" })] }] }, { lines: ["press #1"] });
  assert.equal(fallback.result.status, "failed");
  assert.equal(fallback.kernel.calls.acts.length, 0);
  const undelivered = await rehearsal("drive", [], { act: () => ({ delivery: "not_delivered" }) }, { lines: ["press ctrl+t"] });
  assert.equal(undelivered.result.status, "failed");
  assert.deepEqual(undelivered.result.ran, []);
  const declined = await rehearsal("drive", [], {}, { lines: ["press alt+f4"], answers: ["reject"] });
  assert.equal(declined.result.status, "stopped");
  const failure = await rehearsal("drive", [], { act: () => ({ ok: false, code: "FOREGROUND_CHANGED", error: "private" }) }, { lines: ['type "private"'] });
  assert.equal(failure.result.status, "failed");
  assert.match(failure.result.summary, /前台换了窗口/);
  assert.doesNotMatch(JSON.stringify(failure.events), /private|Untitled - Notepad/);
  const malformed = await rehearsal("dry-run", [], {}, { lines: ['write #bad "private"'] });
  assert.doesNotMatch(JSON.stringify(malformed.events), /private/);
});

test("concurrent plans isolate typed text and forget it even after rejection", async () => {
  const semantic = [{ refs: [ref("Password", "textfield", { value: "existing", states: ["protected"] })] }];
  let entry: any;
  const first = await rehearsal("drive", [], { semantic }, {
    lines: ['type #1 "private"'],
    confirm: async request => {
      entry = request.command.args.typed;
      assert.doesNotMatch(JSON.stringify(request), /existing|private/);
      assert.equal(typedText(entry), "private");
      const second = await rehearsal("drive", [], { semantic }, {
        lines: ['type #1 "other"'],
        confirm: async () => typedText(entry) ? "approve" : "reject"
      });
      assert.equal(second.result.status, "stopped");
      assert.equal(typedText(entry), "private");
      return "reject";
    }
  });
  assert.equal(first.result.status, "stopped", first.result.summary);
  assert.ok(entry);
  assert.equal(typedText(entry), "");
});

test("a planner that fails, or writes no command, ends the plan with the reason", async () => {
  const kernel = fakeKernel();
  const gate = new SafetyGate({ platform: "win32", decider: answering(0), mode: "drive" } as any);
  const failing = createPlan({
    kernel, gate, mode: "drive", platform: "win32",
    planner: { async *stream() { yield "click 640 4"; throw new Error("model unreachable"); } }
  } as any);
  const result = await failing.run("task");
  assert.equal(result.status, "failed");
  assert.match(result.summary, /model unreachable/);
  assert.equal(kernel.calls.acts.length, 0);
  const prose = await rehearsal("drive", ["I will first look at the screen and think about it."]);
  assert.equal(prose.result.status, "no-command");
  assert.deepEqual(prose.result.said, []);
});

test("when the safety check itself fails, the line asks", async () => {
  const kernel = fakeKernel();
  const gate = new SafetyGate({ platform: "win32", decider: { name: "down", textOnly: false, async decide() { throw new Error("boom"); } }, mode: "drive" } as any);
  const events: any[] = [];
  const plan = createPlan({ kernel, gate, mode: "drive", platform: "win32", limits: { responseWaitMs: 0 }, onEvent: (event: any) => events.push(event), planner: fakePlanner(['click 640 400\n', 'done "ok"\n']), confirm: async () => "approve" } as any);
  const result = await plan.run("task");
  assert.match(events.find(event => event.type === "plan.verdict")?.reason, /the safety check could not run: boom/);
  assert.equal(events.find(event => event.type === "plan.verdict")?.action, "confirm");
  assert.equal(result.status, "done");
  // And when there is nobody to ask at all, the line does not run.
  const unattended = createPlan({ kernel, gate, mode: "drive", platform: "win32", limits: { responseWaitMs: 0 }, planner: fakePlanner(['click 640 400\n']) } as any);
  assert.equal((await unattended.run("task")).status, "stopped");
  assert.equal(kernel.calls.acts.length, 1, "只有有人批准的那一次真的执行了");
});

test("what a click lands on, and where the focus is, comes from the element table", async () => {
  const table = {
    revision: "r1",
    refs: [
      ref("", "window", { bounds: { x: 0, y: 0, width: 1280, height: 800 } }),
      ref("Delete selected", "button", { bounds: { x: 600, y: 380, width: 80, height: 40 } }),
      ref("Search", "searchfield", { bounds: { x: 10, y: 10, width: 300, height: 30 }, states: ["focused"] })
    ]
  };
  const { events, confirmations } = await rehearsal("drive", ['click 640 400\n', 'press enter\n', 'done "ok"\n'], { semantic: [table] });
  assert.match(events.find(event => event.type === "plan.verdict")?.reason, /target is Delete selected/, "落点文字先于元素名");
  assert.deepEqual(confirmations.map(request => request.line), ["click 640 400"], "搜索框里回车不问");
  const blind = await rehearsal("drive", ['press enter\n', 'done "ok"\n']);
  assert.match(blind.events.find(event => event.type === "plan.verdict")?.reason, /the focused element is unknown/);
});

test("the element table maps screen bounds onto the screenshot and knows a disabled or secure field", () => {
  const semantic = {
    revision: "r9",
    refs: [
      ref("OK", "button", { bounds: { x: 1200, y: 760, width: 160, height: 80 } }),
      ref("Submit", "button", { bounds: { x: 0, y: 0, width: 10, height: 10 }, states: ["disabled"] }),
      ref("PIN", "textfield", { value: "1234", states: ["protected"] }),
      { ref: "@x", role: "button", bounds: { x: "a", y: 0, width: 1, height: 1 } }
    ]
  };
  const table = buildElements(semantic, { ...SIZE, display: { x: 0, y: 0, width: 2560, height: 1600 } });
  assert.equal(table.table, "r9");
  assert.equal(table.size, 4);
  assert.deepEqual(table.get(1), { ref: "@OK", role: "button", title: "OK", value: "", states: [], actions: [], enabled: true, bounds: { x: 600, y: 380, width: 80, height: 40 }, secure: false });
  assert.equal(table.get(2).enabled, false);
  assert.equal(table.get(3).secure, true);
  assert.equal("bounds" in table.get(3), false);
  assert.equal("bounds" in table.get(4), false, "放不到截图上的坐标不猜");
  const screen = [...table.values()];
  const hits = (x: number, y: number) => underPoint(screen, x, y) as any[];
  assert.deepEqual(hits(640, 400).map(element => element.title), ["OK"]);
  assert.deepEqual(hits(2, 2).map(element => element.title), ["Submit"], "屏幕上的 10 像素是截图上的 5 像素");
  assert.deepEqual(hits(6, 2), []);
  assert.deepEqual(hits(2000, 5), []);
  assert.deepEqual(focusedElements(screen) as any[], []);
  assert.equal(buildElements({ refs: Array.from({ length: 200 }, (_, index) => ref(`${index}`)) }, { ...SIZE, display: DISPLAY }, 120).size, 120);
});

test("a semantic snapshot hands the plan the state and the bounds of each ref", () => {
  const tree = {
    role: "window", name: "Untitled", children: [
      { role: "button", name: "Send", ref_id: "@e1", available_actions: ["Invoke"] },
      { role: "textfield", name: "Search", ref_id: "@e2", states: ["focused"], bounds: { x: 10, y: 20, width: 300, height: 30 } }
    ]
  };
  assert.deepEqual(compactDesktopSnapshot({ tree }, { withBounds: true }).refs, [
    { ref: "@e1", role: "button", name: "Send", value: undefined, actions: ["Invoke"] },
    { ref: "@e2", role: "textfield", name: "Search", value: undefined, states: ["focused"], bounds: { x: 10, y: 20, width: 300, height: 30 } }
  ]);
  const plain = compactDesktopSnapshot({ tree });
  assert.deepEqual(plain.refs.map((item: any) => "bounds" in item), [false, false], "状态和动作总是带着；坐标要了才给");
  assert.deepEqual(compactDesktopSnapshot({ tree }).refs[1].states, ["focused"]);
});

test("the planner's prompt names the elements, the mode and what happened before", () => {
  const elements = buildElements({
    revision: "r9",
    refs: [ref("Send"), ref("Password", "textfield", { value: "hunter2", states: ["focused"] }), ref("Query", "searchfield", { value: "cats" })]
  }, { ...SIZE, display: DISPLAY });
  assert.equal(elementList(elements, 120), '#1 button "Send"\n#2 textfield "Password" {focused}\n#3 searchfield "Query" = "cats"', "密码框不显示值");
  assert.equal(elementList(new Map(), 120), "(no interactive elements were found)");
  assert.match(elementList(buildElements({ refs: [ref("a"), ref("b")] }, null), 1), /… 1 more/);
  assert.match(plannerSystem({ mode: "guide" }), /Guide mode: you never act/);
  assert.match(plannerSystem({ mode: "dry-run" }), /rehearsal: nothing you write will run/);
  assert.match(plannerSystem({ mode: "background" }), /Screen coordinates are refused/);
  assert.match(plannerSystem({ space: "norm1000" }), /0-1000 grid/);
  assert.match(plannerSystem(), /pixel coordinates of the screenshot/);
  const text = plannerText({
    task: "Send the draft",
    observation: { app: "Mail", title: "Inbox", changed: false, elements, maxElements: 120 },
    feedback: { ran: ["click 640 400"], declined: ['press #1 (button "Send")'], wouldAsk: [], refused: ["click 2000 10 (outside)"], error: "" },
    notes: ["The To field is filled"], tasks: [{ id: 1, status: "active", text: "fill To" }], turn: 3
  });
  const lines = text.split("\n");
  assert.equal(lines[0], "Task: Send the draft");
  assert.equal(lines[1], "Note: The To field is filled");
  assert.equal(lines[2], "Steps: #1 active fill To");
  assert.equal(lines[3], "Turn 3. Screen: app \"Mail\", window \"Inbox\".");
  assert.equal(lines[4], "The screen did not change since your last line: what you wrote had no visible effect.");
  assert.equal(lines[5], "ran: click 640 400");
  assert.equal(lines[6], 'the user declined: press #1 (button "Send")');
  assert.equal(lines[7], "not possible: click 2000 10 (outside)");
  assert.equal(lines.at(-1), "Write the command lines now.");
  assert.equal(text.includes("hunter2"), false);
  const first = plannerText({ task: "x", observation: { changed: true, elements, maxElements: 120 }, turn: 1 });
  assert.equal(first.includes("since your last line"), false, "第一回合没有上一行");
});

test("every clock is reported on each turn", async () => {
  const { events } = await rehearsal("drive", ['click 640 400\n', 'done "ok"\n']);
  const turn = events.find(event => event.type === "plan.turn");
  assert.deepEqual(Object.keys(turn.timing), [...CLOCKS, "total"]);
  for (const clock of ["observe", "transport", "inference", "dispatch", "feedback"]) assert.ok(turn.timing[clock] > 0, clock);
  assert.ok(turn.timing.response >= 0 && turn.timing.total >= 0);
});

test("the plan needs a kernel, a planner and a gate it can trust", () => {
  const kernel = fakeKernel();
  const gate = new SafetyGate({ platform: "win32", decider: answering(0) } as any);
  const planner = fakePlanner(["done \"x\"\n"]);
  assert.throws(() => createPlan({} as any), /needs a kernel/);
  assert.throws(() => createPlan({ kernel } as any), /needs a planner/);
  assert.throws(() => createPlan({ kernel, planner } as any), /needs a safety gate/);
  assert.throws(() => createPlan({ kernel, planner, gate, mode: "yolo" } as any), /unknown control mode/);
});
