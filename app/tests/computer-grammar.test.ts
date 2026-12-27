import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import test from "node:test";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { kernelKeys, normalizeKey, parseCombo } from "../packages/ctrlcomputer/src/keys.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { describeTyped, forgetAllTyped, rememberTyped, typedKind, typedText } from "../packages/ctrlcomputer/src/typed-text.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { describeCommand, instantLink, kernelInput, LineParser, linkError, parseAll, parseLine } from "../packages/ctrlcomputer/src/grammar.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import * as instant from "../packages/ctrlcomputer/src/instant.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { ChangeGate } from "../packages/ctrlcomputer/src/frames.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { decodePngGray } from "../packages/ctrlcomputer/src/png.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { addTiming, blankTiming, CLOCKS, createTiming } from "../packages/ctrlcomputer/src/timing.js";

const SIZE = { width: 1280, height: 800 };
const one = (line: string, extra: Record<string, unknown> = {}) => parseAll(line, { ...SIZE, ...extra })[0] as any;
const table = () => {
  const elements = new Map<number, Record<string, unknown>>([
    [1, { ref: "@e1", role: "textfield", title: "Name" }],
    [2, { ref: "@e2", role: "button", title: "Send", enabled: true }],
    [3, { ref: "@e3", role: "button", title: "Save", enabled: false }]
  ]);
  return Object.assign(elements, { table: "rev-1" });
};

test("line commands accept what models actually write", () => {
  const parser = new LineParser(SIZE);
  const parsed = [
    ...parser.feed("```\n- click(100, 200)\n2. press ctrl+t\n> `double 5 5`\n"),
    ...parser.feed("3) `say \"ok\"`\n```text\nscroll(10, 20, 0, 300)\n```\n")
  ] as any[];
  assert.deepEqual(parsed.map(item => item.kind), ["command", "command", "command", "command", "command"]);
  assert.deepEqual(parsed.map(item => item.verb), ["click", "press", "double", "say", "scroll"]);
  assert.deepEqual(parser.prose, []);
  assert.deepEqual([parsed[0].args.x, parsed[0].args.y], [100, 200]);
  assert.equal(parsed[1].args.keys.join("+"), "control+t");
  assert.equal(one("say “all set”").args.text, "all set", "智能引号按普通引号处理");
  assert.equal(parseLine("“click 1, 2”", SIZE), null, "整行被引号包住的不是命令");
});

test("click options, aliases and prose", () => {
  const click = one("click 10 20 right x2");
  assert.deepEqual([click.args.button, click.args.count], ["right", 2]);
  assert.equal(one("right_click 10 20").args.button, "right");
  assert.equal(one("hover 10 20").verb, "move");
  assert.equal(one("keypress enter").verb, "press");
  assert.equal(one("Move the mouse to the top left corner"), undefined, "大写开头的散文不是命令");
  assert.equal(one("Type the query into the search box"), undefined);
  const parser = new LineParser(SIZE);
  parser.feed("click 1 1\nthis is a note for the user\n");
  assert.deepEqual(parser.prose, ["this is a note for the user"]);
});

test("a thinking block never runs and an unclosed one is reported", () => {
  const parser = new LineParser(SIZE);
  assert.deepEqual(parser.feed("<think>\nclick 1 1\ndone\n</think>\nclick 5 5\n").map((item: any) => item.raw), ["click 5 5"]);
  const cut = new LineParser(SIZE);
  assert.deepEqual(cut.feed("<think>\nclick 1 1\n"), []);
  const tail = cut.flush() as any[];
  assert.equal(tail.length, 1);
  assert.equal(tail[0].kind, "rejected");
  assert.match(tail[0].reason, /ended inside this thinking block/);
});

test("coordinates are validated on the frame and converted from a 0-1000 grid", () => {
  const outside = one("click 2000 10");
  assert.equal(outside.kind, "rejected");
  assert.match(outside.reason, /outside screenshot/);
  const grid = one("click 500 1000", { space: "norm1000" }) as any;
  assert.deepEqual([grid.args.x, grid.args.y], [640, 799]);
  assert.equal(grid.raw, "click 640 799");
  assert.equal(grid.source, "click 500 1000", "模型原样写的那行留给模型自己看");
  const region = one("inspect 0 0 500 1000", { space: "norm1000" }) as any;
  assert.deepEqual([region.args.x, region.args.y, region.args.w, region.args.h], [0, 0, 640, 800]);
  assert.throws(() => new LineParser({ space: "norm1000" }), /needs the frame width and height/);
  assert.throws(() => new LineParser({ space: "miles" }), /unknown coordinate space/);
});

test("element lines need the table the model was shown", () => {
  const elements = table();
  const press = one("press #2", { elements }) as any;
  assert.equal(press.verb, "el_press");
  assert.equal(press.args.el, 2);
  assert.equal(press.args.table, "rev-1");
  assert.equal(one("focus #1", { elements }).verb, "el_focus");
  assert.equal(one("scroll #1 down 5", { elements }).verb, "el_scroll");
  assert.deepEqual(one("scroll #1 left", { elements }).args, { el: 1, element: (elements as any).get(1), table: "rev-1", direction: "left", amount: 3 });
  assert.equal(one("point #2 \"here\"", { elements }).verb, "el_point");
  assert.match(one("press #9", { elements }).reason, /no element #9/);
  assert.match(one("press #3", { elements }).reason, /disabled/);
  assert.match(one("type #1 \"x\"").reason, /no element table this turn/);
  assert.match(one("type #1 \"x\"", { elements: {} }).reason, /no element table this turn/, "不是元素表的东西不抛异常");
  assert.match(one("scroll #1 sideways", { elements }).reason, /needs a direction/);
  assert.match(one("scroll #1 up 100", { elements }).reason, /one amount of 1-99/);
  assert.equal(describeCommand(press), 'press #2 (button "Send")');
});

test("typed characters never appear in a command, a rejection or a description", () => {
  forgetAllTyped();
  const typed = one("type \"hunter2 secret\"") as any;
  assert.equal(typed.raw, "type [typed 14 chars: text]");
  assert.equal(JSON.stringify(typed).includes("hunter2"), false);
  assert.equal(typedText(typed.args.typed), "hunter2 secret");
  assert.equal(describeTyped(typed.args.typed), "[typed 14 chars: text]");
  const refused = one("type \"unterminated hunter2") as any;
  assert.equal(refused.kind, "rejected");
  assert.equal(JSON.stringify(refused).includes("hunter2"), false, "被拒绝的输入行同样不带字符");
  const intoField = one("type #1 \"hunter2\"", { elements: table() }) as any;
  assert.equal(intoField.raw, "type #1 [typed 7 chars: text]");
  const password = one("type #1 \"hunter2\"", { elements: Object.assign(new Map([[1, { ref: "@p", role: "textfield", title: "Password" }]]), { table: "t" }) }) as any;
  assert.equal(password.args.typed.kind, "password");
  assert.equal(typedKind("4242 4242 4242 4242"), "card");
  assert.equal(rememberTyped("x").chars, 1);
});

test("rejected lines name the rule they broke", () => {
  const reasons: Record<string, any> = {};
  for (const line of ["wait 99999", "press ctrl+banana", "click 10 20 sideways", "type \"unterminated", "task rewind 1", "scroll 1 2 3", "open \"javascript:alert(1)\"", "open \"\\\\\\\\server\\\\share\"", "open \"~/setup.exe\""]) {
    const parsed = one(line);
    reasons[line] = parsed?.kind === "rejected" ? parsed.reason : `accepted as ${JSON.stringify(parsed)}`;
  }
  assert.match(reasons["wait 99999"], /0-10000 ms/);
  assert.match(reasons["press ctrl+banana"], /unknown key/);
  assert.match(reasons["click 10 20 sideways"], /unknown click option/);
  assert.match(reasons["type \"unterminated"], /unterminated quoted string/);
  assert.match(reasons["task rewind 1"], /add\|activate\|done/);
  assert.match(reasons["scroll 1 2 3"], /X Y DX DY/);
  assert.match(reasons["open \"javascript:alert(1)\""], /scheme_refused/);
  assert.match(reasons["open \"\\\\\\\\server\\\\share\""], /network share/);
  assert.match(reasons["open \"~/setup.exe\""], /not a program/);
});

test("open takes apps, folders and web links, never programs, shares or other schemes", () => {
  assert.equal(linkError("Notes"), null);
  assert.equal(linkError("https://example.com/a%20b"), null);
  assert.equal(linkError("mailto:a@b.c?subject=Hi&body=Yo"), null);
  assert.match(linkError("https://a.b/x y") || "", /invalid/);
  assert.match(linkError("https://a.b:0/") || "", /invalid/);
  assert.match(linkError("https://user:pw@a.b/") || "", /invalid/);
  assert.match(linkError("mailto:a@b.c?cc=x@y.z") || "", /invalid/);
  assert.match(linkError("file:///c:/x") || "", /scheme_refused/);
  assert.match(linkError("ms-settings:privacy") || "", /scheme_refused/);
  assert.equal(linkError("%zz"), null, "没有协议头的按应用或文件夹名处理");
  assert.match(linkError("https://a.b/%zz") || "", /invalid/);
  assert.match(linkError("https://a.b/%C3") || "", /invalid/, "截断的 UTF-8 序列");
  assert.match(linkError("https://a.b/%FF") || "", /invalid/, "单个大于 127 的字节不是 UTF-8");
  assert.equal(linkError("https://a.b/%C3%BF"), null);
  assert.equal(instantLink("example.com/trending"), "https://example.com/trending");
  assert.equal(instantLink("budget.csv"), null, "文件名不当成网址");
  assert.equal(instantLink("com.apple.Notes"), null);
  assert.equal(instantLink("https://x.y"), "https://x.y");
});

test("commands map onto what the control kernel can do, or say why they cannot", () => {
  const ctx = { frameId: "frame-1", ...SIZE };
  const input = (line: string) => kernelInput(one(line), ctx);
  const pointer = (line: string) => (input(line) as any).input;
  assert.deepEqual(pointer("move 640 400"), { action: "hover", target: { frameId: "frame-1", normalized: { x: 0.5, y: 0.5 } }, pointerDurationMs: 0 });
  assert.equal(pointer("click 640 400").action, "click");
  assert.equal(pointer("double 1 1").action, "double_click");
  assert.equal(pointer("click 1 1 right").action, "right_click");
  assert.equal(pointer("click 1 1 x2").action, "double_click");
  assert.equal((input("click 1 1 middle") as any).supported, false);
  assert.deepEqual(pointer("scroll 640 400 0 240"), { action: "coordinate_scroll", target: { frameId: "frame-1", normalized: { x: 0.5, y: 0.5 } }, dx: 0, dy: 240 });
  assert.deepEqual(pointer("press cmd+shift+t"), { action: "press", keys: "win+shift+t" });
  assert.equal((input("drag 1 1 2 2") as any).supported, false);
  assert.match((input("hold ctrl") as any).reason, /not available/);
  assert.match((input("copy 0 0 10 10") as any).reason, /not available/);
  const noFrame = (line: string) => kernelInput(one(line), SIZE) as any;
  assert.equal(noFrame("move 1 1").supported, false, "没有视觉帧就没有像素目标");
  assert.match(noFrame("move 1 1").reason, /no visual frame/);
  assert.equal(noFrame("scroll 640 400 0 240").supported, false);
  assert.equal(kernelInput(one("move 1 1"), {}).supported, false);
  assert.deepEqual(input("open \"https://example.com\""), { supported: true, action: "open_url", input: { action: "open_url", url: "https://example.com" } });
  assert.equal((input("open \"mailto:a@b.c\"") as any).supported, false);
  assert.deepEqual(input("open \"Notepad\""), { supported: true, action: "open", input: { action: "open", app: "Notepad" } });
  assert.deepEqual(input("wait 250"), { supported: true, control: "wait", ms: 250 });
  assert.equal((input("done \"finished\"") as any).control, "done");
  assert.equal((input("say \"all set\"") as any).control, "say");
  assert.deepEqual(input("point 5 5 \"here\""), { supported: true, show: { kind: "point", x: 5, y: 5, label: "here" } });
  assert.equal((input("inspect 0 0 640 400") as any).observe.view, "visual_zoom");
  const elements = table();
  const el = (line: string) => kernelInput(one(line, { elements }), ctx) as any;
  assert.deepEqual(el("press #2").input, { action: "click", target: { ref: "@e2" } });
  assert.equal(el("focus #1").input.action, "focus");
  assert.deepEqual(el("scroll #1 down 5").input, { action: "scroll", direction: "down", amount: 5, target: { ref: "@e1" } });
  assert.equal(el("type #1 \"hello\"").input.text, "hello");
});

test("key names normalize and translate for the kernel", () => {
  assert.deepEqual(parseCombo("cmd+shift+t"), ["cmd", "shift", "t"]);
  assert.deepEqual(parseCombo("ctrl++"), ["control", "+"]);
  assert.deepEqual(parseCombo("ENTER"), ["return"]);
  assert.equal(parseCombo("ctrl+banana"), null);
  assert.equal(parseCombo("+"), null);
  assert.equal(normalizeKey("delete", "win32"), "forwarddelete");
  assert.equal(normalizeKey("backspace", "win32"), "delete");
  assert.equal(kernelKeys(["cmd", "a"]), "win+a");
  assert.equal(kernelKeys(["control", "shift", "tab"]), "ctrl+shift+tab");
  assert.equal(kernelKeys(["option", "f4"]), "alt+f4");
  assert.equal(kernelKeys(["delete"]), "backspace");
  assert.equal(kernelKeys(["forwarddelete"]), "delete");
  assert.equal(kernelKeys(["return"]), "enter");
});

test("instant commands answer without a model, in English and Chinese", () => {
  const m = (text: string, options: Record<string, unknown> = {}) => instant.match(text, { platform: "win32", ...options });
  assert.deepEqual(m("scroll down"), { kind: "scroll", dx: 0, dy: 360 });
  assert.deepEqual(m("scroll up 2"), { kind: "scroll", dx: 0, dy: -240 });
  assert.deepEqual(m("scroll down a lot"), { kind: "scroll", dx: 0, dy: 960 });
  assert.deepEqual(m("page down"), { kind: "scroll", pages: 1 });
  assert.deepEqual(m("go down half a page"), { kind: "scroll", pages: 0.5 });
  assert.deepEqual(m("next tab"), { kind: "press", keys: ["control", "tab"] });
  assert.deepEqual(m("previous tab"), { kind: "press", keys: ["control", "shift", "tab"] });
  assert.deepEqual(m("zoom in", { platform: "darwin" }), { kind: "press", keys: ["cmd", "="] });
  assert.deepEqual(m("zoom out"), { kind: "press", keys: ["control", "-"] });
  assert.deepEqual(m("press cmd+t"), { kind: "press", keys: ["cmd", "t"] });
  assert.deepEqual(m("double click"), { kind: "click", count: 2 });
  assert.deepEqual(m("type hello"), { kind: "type", text: "hello" });
  assert.deepEqual(m("type \"see you at 5, ok\""), { kind: "type", text: "see you at 5, ok" });
  assert.deepEqual(m("open Safari"), { kind: "open", text: "Safari" });
  assert.deepEqual(m("open github.com/trending"), { kind: "open", text: "https://github.com/trending" });
  assert.deepEqual(m("Open Amazon.com."), { kind: "open", text: "https://Amazon.com" });
  assert.equal(m("find"), null, "不在浏览器里：这些键另有含义");
  assert.deepEqual(m("find", { app: "msedge.exe" }), { kind: "press", keys: ["control", "f"] });
  assert.deepEqual(m("back", { app: "chrome" }), { kind: "press", keys: ["alt", "left"] });
  assert.deepEqual(m("undo"), { kind: "press", keys: ["control", "z"] });
  const last = [100, 0, 240];
  assert.deepEqual(m("again", { lastScroll: last, now: 110 }), { kind: "repeat", dx: 0, dy: 240, scale: 1 });
  assert.deepEqual(m("a little more", { lastScroll: last, now: 110 }), { kind: "repeat", dx: 0, dy: 240, scale: 0.5 });
  assert.equal(m("again", { lastScroll: last, now: 116 }), null, "15 秒之外不再重复");
  assert.equal(m("another"), null);
  assert.deepEqual(m("another page"), { kind: "scroll", pages: 1 });
  // 中文
  assert.deepEqual(m("往下翻。"), { kind: "scroll", dx: 0, dy: 360 });
  assert.deepEqual(m("请往下翻一点"), { kind: "scroll", dx: 0, dy: 120 });
  assert.deepEqual(m("向上滚很多"), { kind: "scroll", dx: 0, dy: -960 });
  assert.deepEqual(m("往下翻 4 次"), { kind: "scroll", dx: 0, dy: 480 });
  assert.deepEqual(m("翻一页"), { kind: "scroll", pages: 1 });
  assert.deepEqual(m("往上翻半页"), { kind: "scroll", pages: -0.5 });
  assert.deepEqual(m("翻3页"), { kind: "scroll", pages: 3 });
  assert.deepEqual(m("下一页"), { kind: "scroll", pages: 1 });
  assert.deepEqual(m("下一个标签页"), { kind: "press", keys: ["control", "tab"] });
  assert.deepEqual(m("切到上个标签"), { kind: "press", keys: ["control", "shift", "tab"] });
  assert.deepEqual(m("放大"), { kind: "press", keys: ["control", "="] });
  assert.deepEqual(m("缩小"), { kind: "press", keys: ["control", "-"] });
  assert.equal(m("查找"), null);
  assert.deepEqual(m("查找", { app: "msedge" }), { kind: "press", keys: ["control", "f"] });
  assert.deepEqual(m("后退", { app: "msedge" }), { kind: "press", keys: ["alt", "left"] });
  assert.deepEqual(m("刷新", { app: "chrome" }), { kind: "press", keys: ["control", "r"] });
  assert.deepEqual(m("撤销"), { kind: "press", keys: ["control", "z"] });
  assert.deepEqual(m("按 ctrl+t"), { kind: "press", keys: ["control", "t"] });
  assert.deepEqual(m("双击"), { kind: "click", count: 2 });
  assert.deepEqual(m("右键"), { kind: "click", button: "right" });
  assert.deepEqual(m("输入 hello"), { kind: "type", text: "hello" });
  assert.deepEqual(m("打开记事本"), { kind: "open", text: "记事本" });
  assert.deepEqual(m("打开 github.com"), { kind: "open", text: "https://github.com" });
  assert.deepEqual(m("再来一次", { lastScroll: last, now: 105 }), { kind: "repeat", dx: 0, dy: 240, scale: 1 });
  assert.deepEqual(m("再来一点", { lastScroll: last, now: 105 }), { kind: "repeat", dx: 0, dy: 240, scale: 0.5 });
  assert.deepEqual(m("再翻一页"), { kind: "scroll", pages: 1 });
});

test("phrases that read like a task go to the model instead", () => {
  const m = (text: string) => instant.match(text, { platform: "win32" });
  for (const phrase of ["open the settings and turn on dark mode", "type a reply to Anna", "find Jev on this page", "type \"see you at 5, ok\" and send", "open the find bar", "search 'undo'", "scroll down 400"]) {
    assert.equal(m(phrase), null, phrase);
  }
  for (const phrase of ["打开设置并开启深色模式", "输入一封给张三的邮件", "往下翻然后点击", "输入你好并回车", "打开它", "打开这个"]) {
    assert.equal(m(phrase), null, phrase);
  }
  assert.equal(instant.isBrowser("Microsoft Edge"), true);
  assert.equal(instant.isBrowser("Google Chrome Canary"), true);
  assert.equal(instant.isBrowser("Calculator"), false);
});

test("instant intents become ordinary command lines on the current frame", () => {
  const intent = instant.match("scroll down a page", { platform: "win32" })!;
  assert.deepEqual(instant.plan(intent, 1280, 800, [300, 200]), ["scroll 300 200 0 680"]);
  assert.deepEqual(instant.plan(instant.match("page up", { platform: "win32" })!, 1280, 800), ["scroll 640 400 0 -680"]);
  assert.deepEqual(instant.plan(instant.match("next tab", { platform: "win32" })!, 1280, 800), ["press control+tab"]);
  assert.deepEqual(instant.plan(instant.match("click", { platform: "win32" })!, 1280, 800, [5, 6]), ["click 5 6"]);
  assert.throws(() => instant.plan(instant.match("click", { platform: "win32" })!, 1280, 800), /Point at what to click/);
  assert.throws(() => instant.plan(instant.match("click", { platform: "win32" })!, 1280, 800, [5000, 6]), /Point at what to click/);
  assert.throws(() => instant.plan(instant.match("scroll down", { platform: "win32" })!, 0, 0), /no screen frame/);
});

// A tiny PNG encoder, so the decoder is tested against the real format.
function crc32(buffer: Buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    let c = (crc ^ byte) & 0xff;
    for (let bit = 0; bit < 8; bit += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return ~crc >>> 0;
}
function png(width: number, height: number, colorType: number, pixels: number[], interlace = 0) {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typed));
    return Buffer.concat([length, typed, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = colorType;
  header[12] = interlace;
  const channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[colorType];
  const raw = Buffer.alloc((width * channels + 1) * height);
  pixels.forEach((value, index) => { raw[Math.floor(index / (width * channels)) * (width * channels + 1) + 1 + index % (width * channels)] = value; });
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

test("a PNG screenshot decodes to gray pixels; anything else is left alone", () => {
  const rgb = png(2, 1, 2, [255, 0, 0, 0, 0, 255]);
  assert.deepEqual(decodePngGray(rgb), { width: 2, height: 1, gray: Uint8Array.from([76, 28]) });
  const gray = png(2, 2, 0, [0, 64, 128, 255]);
  assert.deepEqual(decodePngGray(gray), { width: 2, height: 2, gray: Uint8Array.from([0, 64, 128, 255]) });
  assert.equal(decodePngGray(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), null, "JPEG 不猜");
  assert.equal(decodePngGray(png(2, 1, 2, [1, 2, 3, 4, 5, 6], 1)), null, "隔行扫描不猜");
  assert.equal(decodePngGray(Buffer.alloc(10)), null);
  const corrupt = Buffer.from(rgb);
  corrupt[corrupt.length - 1] ^= 0xff;
  assert.equal(decodePngGray(corrupt)?.gray.length, 2, "只按字节解压，不校验 CRC");
});

test("the change gate keeps only frames that changed, with a heartbeat", () => {
  const [width, height] = [200, 120];
  const flat = (value: number) => new Uint8Array(width * height).fill(value);
  const gate = new ChangeGate();
  const first = gate.check(flat(100), width, height, 0);
  assert.deepEqual([first.keep, first.changed, first.rect], [true, true, [0, 0, width, height]]);
  assert.deepEqual(gate.check(flat(100), width, height, 0.5), { keep: false, changed: false, score: 0, rect: [] }, "一模一样的帧不再保留");
  assert.deepEqual(gate.check(flat(100), width, height, 2.5), { keep: true, changed: false, score: 0, rect: [] }, "两秒心跳让模型不盯着旧画面");
  const typed = flat(100);
  for (let y = 50; y < 60; y += 1) for (let x = 10; x < 40; x += 1) typed[y * width + x] = 200;
  const cell = gate.check(typed, width, height, 2.6);
  assert.deepEqual([cell.keep, cell.changed, cell.rect], [true, true, [10, 50, 30, 10]], "缩略图均值看不出的局部变化");
  const blink = new ChangeGate();
  blink.check(flat(100), width, height, 0);
  const caret = flat(100);
  caret[5 * width + 5] = 0;
  const blinkResult = blink.check(caret, width, height, 0.1);
  assert.deepEqual([blinkResult.keep, blinkResult.changed, blinkResult.rect], [false, false, []], "光标闪烁不算变化");
  const dialog = flat(100);
  dialog.fill(180);
  const broad = gate.check(dialog, width, height, 2.7);
  assert.deepEqual([broad.keep, broad.changed, broad.rect], [true, true, [0, 0, width, height]]);
  const resized = gate.check(new Uint8Array(10 * 10), 10, 10, 2.8);
  assert.deepEqual([resized.keep, resized.changed, resized.rect], [true, true, [0, 0, 10, 10]], "尺寸变了就是变了");
  gate.reset();
  assert.equal(gate.check(flat(180), 10, 10, 3).keep, true);
  assert.throws(() => gate.check(new Uint8Array(3), 2, 2, 0), /pixels/);
});

test("the six clocks add up and always report every clock", () => {
  let tick = 0;
  const timing = createTiming(() => { tick += 5; return tick; });
  timing.lap("observe");
  timing.lap("inference");
  timing.lap("inference");
  timing.lap("not-a-clock");
  // The clock runs six times: once to start, four laps, once for the snapshot.
  assert.deepEqual(timing.snapshot(), { ...blankTiming(), observe: 5, inference: 10, total: 25 });
  assert.deepEqual(Object.keys(blankTiming()), [...CLOCKS, "total"]);
  assert.equal(Object.values(blankTiming()).every(value => value === 0), true);
  assert.deepEqual(addTiming({ observe: 1.04, total: 3 }, { observe: 2.21, dispatch: 1, total: 5 }), { ...blankTiming(), observe: 3.3, dispatch: 1, total: 8 });
  assert.deepEqual(addTiming(null, null), blankTiming());
});
