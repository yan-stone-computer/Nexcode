// Line-command grammar, incremental parser and validation.
//
// One command per line; a line runs as soon as its newline arrives.
//
//   move X Y            click X Y [left|right|middle] [xN]     double X Y
//   drag X1 Y1 X2 Y2    scroll X Y DX DY                        type "text"
//   press KEY[+KEY]     hold KEY | release KEY                  wait MS
//   inspect X Y W H     say "short reply"                       done "summary"
//   task add "..." | task activate ID | task done ID | note "..."
//   point X Y ["label"] | point #N ["label"]   (Guide mode: show, never act)
//   open "Safari" | open "Downloads"           (the client resolves the name)
//   copy X Y W H                              (a part of the screenshot)
//   press #N | click #N | type #N "text" | focus #N
//   scroll #N up|down|left|right [N]          (element N of the accessibility table)
//
// Coordinates are screenshot pixels (or a 0-1000 grid for models that point on
// one). Element lines are valid only when the parser has the element table the
// model was shown; the id must be in it, and the client acts on the element
// itself. The parser is lenient with what models actually write: bullets,
// numbering, backticks, code fences, commas between numbers, `click(10, 20)`
// and smart quotes are accepted. Prose lines that do not start with a verb are
// ignored. A reasoning model's inline thinking (`<think>` to `</think>`) is
// skipped whole: the lines written inside it never run.
//
// Design ported from freefall (https://github.com/walidboulanouar/freefall),
// MIT License, Copyright (c) 2026 Freefall contributors.
// NexcoreWork additions: the `scroll #N` element form and `kernelInput`, which
// maps a command onto what this control kernel can do.

import { kernelKeys, normalizeKey, parseCombo, MODIFIERS } from "./keys.js";
import { describeTyped, maskCards, rememberTyped, typedText } from "./typed-text.js";

export const VERBS = new Set([
  "move", "click", "double", "drag", "scroll", "type", "press", "hold", "release", "wait",
  "inspect", "say", "done", "task", "note", "point", "focus", "open", "copy"
]);
export const VERB_ALIASES = Object.freeze({
  doubleclick: "double", double_click: "double", dblclick: "double",
  rightclick: "click", right_click: "click",
  mouse_move: "move", hover: "move",
  key: "press", hotkey: "press", keypress: "press",
  sleep: "wait", finish: "done", write: "type"
});
// Element commands act on an accessibility element by its id in the table.
export const ELEMENT_VERBS = new Set(["el_press", "el_type", "el_focus", "el_scroll"]);
// Commands that change the outside world (used by safety and timing).
export const MUTATING = new Set(["click", "double", "drag", "type", "press", "hold", "scroll", "open", "copy", ...ELEMENT_VERBS]);
export const POINTER = new Set(["move", "click", "double", "drag", "scroll", "inspect"]);
// Guide mode shows, it never acts.
export const SHOW_VERBS = new Set(["point_at", "el_point"]);
export const ELEMENT_REF_VERBS = new Set([...ELEMENT_VERBS, "el_point"]);
export const COORD_VERBS = new Set([...POINTER, "point_at", "copy"]);
// Everything Guide mode lets through. A verb added later is refused until it is
// listed here.
export const GUIDE_VERBS = new Set(["say", "done", "note", "task", "wait", "inspect", ...SHOW_VERBS]);
// Commands that never reach the operating system: the plan itself handles them.
export const CONTROL_VERBS = new Set(["say", "done", "note", "task", "wait"]);
const STRING_VERBS = new Set(["type", "say", "done", "note", "point", "open"]);
const RECT_VERBS = new Set(["inspect", "copy"]);

export const MAX_WAIT_MS = 10_000;
export const MAX_TYPE_CHARS = 2_000;
// How many lines one plan turn may carry; every caller reads this same number.
export const MAX_ACT_LINES = 12;
export const MAX_POINT_CHARS = 200;
export const MAX_OPEN_CHARS = 200;
export const MAX_LABEL_CHARS = 120;
export const MAX_ELEMENT_ID = 100_000;

const ELEMENT_ID = /^#(\d{1,6})\b(.*)$/s;
const NUMBER = String.raw`-?\d+(?:\.\d+)?`;
const NUMBER_LINE = new RegExp(`^${NUMBER}$`);
const NUMBER_START = new RegExp(`^${NUMBER}`);
const POINT_LINE = new RegExp(`^(${NUMBER})[\\s,]+(${NUMBER})(.*)$`, "s");
const PREFIX = /^\s*(?:[-*•>]+\s*|\d+[.)]\s+|`+)?/;
const NOT_PRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const QUOTES = new Map([["\u201c", '"'], ["\u201d", '"'], ["\u201e", '"'], ["\u2018", "'"], ["\u2019", "'"], ["\u201b", "'"]]);
const NAME_KEYS = ["title", "label", "placeholder", "help", "id"];

class ValueError extends Error {}

export const isPrintable = text => !NOT_PRINTABLE.test(text);
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

export function quote(text) {
  return `"${String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;
}

export function unquote(text) {
  const s = String(text).trim();
  if (s.length < 2 || s[0] !== s.at(-1) || !"'\"".includes(s[0])) return s;
  const inner = s.slice(1, -1);
  let out = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1];
      out += { n: "\n", t: "\t", '"': '"', "'": "'", "\\": "\\" }[next] ?? `\\${next}`;
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

/** True when `text` opens a quote that never closes (a cut-off line). */
function unterminatedQuote(text) {
  const s = String(text).trim();
  if (!s || !"'\"".includes(s[0])) return false;
  for (let i = 1; i < s.length; i += 1) {
    if (s[i] === "\\") { i += 1; continue; }
    if (s[i] === s[0]) return false;
  }
  return true;
}

function clean(line) {
  let s = "";
  for (const ch of String(line)) s += QUOTES.get(ch) ?? ch;
  s = s.trim();
  // Markdown stacks up: "> - `click 1 2`" carries a quote mark, a bullet and backticks.
  for (let previous = ""; previous !== s;) {
    previous = s;
    s = s.replace(PREFIX, "").replace(/`+$/, "").trim();
  }
  // click(10, 20) / click 10,20 -> click 10 20
  return s.replace(/^([A-Za-z_]+)\((.*)\)\s*;?$/s, "$1 $2");
}

function numbers(tokens, count) {
  if (tokens.length < count) return null;
  const out = [];
  for (const token of tokens.slice(0, count)) {
    if (!NUMBER_LINE.test(token)) return null;
    const value = Number(token);
    if (!(-(2 ** 31) <= value <= 2 ** 31 - 1)) return null;
    out.push(Math.round(value));
  }
  return out;
}

/** An optional quoted label after a point: "" when absent, null when the tail is not one. */
function label(tail) {
  let text = String(tail).trim();
  if (text.startsWith(":")) text = text.slice(1).trim();
  if (!text) return "";
  if (text.length < 2 || !"'\"".includes(text[0]) || text.at(-1) !== text[0]) return null;
  const value = unquote(text).split(/\s+/).join(" ");
  return value.length > MAX_LABEL_CHARS || !isPrintable(value) ? null : value;
}

export function elementRole(element) {
  const role = String(element?.role || "");
  return (role.startsWith("AX") ? role.slice(2) : role).toLowerCase() || "element";
}

/** The element's visible name: title, label, placeholder, help (tooltip), then id. */
export function elementName(element) {
  for (const key of NAME_KEYS) {
    const value = element?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/** `button "Send"`; an unnamed element by its nearest named ancestor. */
export function elementDescribe(element) {
  const name = elementName(element);
  if (name) return `${elementRole(element)} ${quote(name.slice(0, 80))}`;
  const ancestor = element?.ancestor;
  if (typeof ancestor === "string" && ancestor.trim()) return `${elementRole(element)} in ${quote(ancestor.trim().slice(0, 80))}`;
  return elementRole(element);
}

/** Every name the element goes by, for the safety gate's name floor. */
export function elementNames(element) {
  const out = [];
  for (const key of NAME_KEYS) {
    const value = element?.[key];
    if (typeof value === "string" && value.trim()) out.push(value.trim());
  }
  if (!out.length && typeof element?.ancestor === "string" && element.ancestor.trim()) out.push(element.ancestor.trim());
  return out;
}

/** The title and text of the dialog, sheet or alert the element sits in, or "". */
export function elementDialog(element) {
  return typeof element?.dialog === "string" ? element.dialog.trim() : "";
}

export const commandElement = command => (command && ELEMENT_REF_VERBS.has(command.verb) ? command.args.element ?? null : null);

/** What an element id stands for: `button "Send"`; "" for other commands. */
export function elementText(command) {
  const element = commandElement(command);
  return element ? elementDescribe(element) : "";
}

/** The log-safe form of a command: its line, plus what an element id stands in for. */
export function describeCommand(command) {
  const what = elementText(command);
  return what ? `${command.raw} (${what})` : command.raw;
}

/**
 * A copy of a text command that carries its characters, for the gate and the
 * kernel at the moment they run. Only this copy has `text`: commands that are
 * logged or emitted stay as the parser made them, with a length and a kind.
 */
export function withText(command) {
  if (!["type", "el_type"].includes(command?.verb) || command.text !== undefined) return command;
  return { ...command, text: typedText(command.args.typed) };
}

const command = (verb, args, raw, index, source = null) => ({ kind: "command", verb, args, raw, index, source });
const rejected = (raw, reason, index) => ({ kind: "rejected", raw, reason, index });

// ---------------------------------------------------------------- link rules
// No DNS, network call or application lookup happens here.
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
// \\server\share and //server/share (looking at one sends the user's Windows
// credentials to that server), and the device forms \\?\ and \.\.
const NETWORK_OR_DEVICE = /^[\\/]{2}/;
// Programs, scripts, installers and shortcuts: open shows a folder or starts an
// app by name; it never runs a file. Windows drops trailing dots and spaces.
const PROGRAM = /\.(?:exe|bat|cmd|ps1|lnk|msi|msp|com|scr|pif|vbs|vbe|js|jse|wsf|wsh|hta|cpl|msc|reg|url)[. ]*$/i;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const REFUSED = "open_scheme_refused: use an HTTP or HTTPS link";
const PATH_REFUSED = "open_path_refused: open a folder on this computer, not a program, a network share or a device";
const INVALID = "open_invalid_url: check the address and encode spaces as %20";
// The common top-level domains. A fuller list only turns more bare names into links.
const TLDS = new Set((
  "com org net io dev ai cn uk co jp app me info biz edu gov xyz top cc tv ru de fr in br kr us site online tech store blog "
  + "wiki cloud run so sh to link live news club vip work pro fm am cd ly gg id nz au ca ch nl se no fi pl es it pt eu asia "
  + "mobi name tel one icu art digital network agency report expert services studio media systems tools bike camp community "
  + "company cafe global group jobs design photography gallery audio build guru zone fans love pet chat house ink space hair market"
).split(" "));

/** A bare domain as an https link, an explicit scheme as written, else null. */
export function instantLink(name) {
  const host = String(name).split(/[/#?]/, 1)[0];
  const [domain, , port] = splitAt(host, ":");
  // Bundle identifiers (com.apple.Notes) stay names; on Windows "notes.app" is
  // only ever a web address.
  const lower = domain.toLowerCase();
  const local = (lower.startsWith("com.") || lower.startsWith("org.") || lower.startsWith("net.") || lower.startsWith("io.")) && domain.split(".").length >= 2;
  if (!local && TLDS.has(lower.split(".").at(-1)) && DOMAIN.test(domain) && (!port || /^\d+$/.test(port))) return `https://${name}`;
  return SCHEME.test(name) ? name : null;
}

function splitAt(text, separator) {
  const at = text.indexOf(separator);
  return at < 0 ? [text, "", ""] : [text.slice(0, at), separator, text.slice(at + separator.length)];
}

/** Why `open` may not take `name`, or null. Plain app and folder names pass. */
export function linkError(name) {
  const value = String(name).trim();
  if (NETWORK_OR_DEVICE.test(value)) return PATH_REFUSED;
  // A ~ path goes to the client, which opens it only when it is an existing folder.
  if (value === "~" || value.startsWith("~/") || value.startsWith("~\\")) return PROGRAM.test(value) ? PATH_REFUSED : null;
  if (!SCHEME.test(value)) return null;
  if (!["http", "https", "mailto"].includes(splitAt(value, ":")[0].toLowerCase())) return REFUSED;
  let decoded;
  try {
    if (/[\s\\"<>]|%(?![0-9a-fA-F]{2})/.test(value)) return INVALID;
    decoded = decodeURIComponent(value);
  } catch {
    return INVALID;
  }
  if (!isPrintable(decoded)) return INVALID;
  let url;
  try {
    url = new URL(value);
  } catch {
    return INVALID;
  }
  if (url.protocol === "mailto:") {
    // Only ordinary draft fields; never arbitrary mail-client options.
    const address = value.slice(7);
    if (address.startsWith("//") || value.includes("#") || !/^[^@/:,;?&%]+@[\w.-]+$/.test(decodeURIComponent(url.pathname))) return INVALID;
    for (const field of value.includes("?") ? value.slice(value.indexOf("?") + 1).split("&") : []) {
      const key = splitAt(field, "=")[0].toLowerCase();
      if (!["subject", "body"].includes(key) || !field.includes("=")) return INVALID;
    }
    return null;
  }
  const authority = url.host;
  if (!url.hostname || authority.includes("@") || authority.includes("%") || url.port === "0" || authority.endsWith(":")) return INVALID;
  if (url.username || url.password) return INVALID;
  return null;
}

// ------------------------------------------------------------------- parsing
function elementLine(verb, verbRaw, verbWord, rest, raw, index, elements) {
  // A refused type line names neither the field's text nor its length: there is none to type.
  const match = ELEMENT_ID.exec(rest);
  const bad = reason => rejected(verb === "type" ? `type${match ? " #" + match[1] : ""} [text]` : raw, reason, index);
  if (!match) return /^[A-Z]/.test(verbWord) ? null : bad(`${verb} needs #N (an element id from the table)`);
  const id = Number(match[1]);
  const tail = match[2].trim();
  if (!(id >= 1 && id <= MAX_ELEMENT_ID)) return bad(`no element #${id} in the table`);
  if (typeof elements?.get !== "function") return bad("no element table this turn; use coordinates");
  const element = elements.get(id);
  if (!(element instanceof Object)) return bad(`no element #${id} in the table`);
  let kind;
  let text = null;
  let caption = null;
  let direction = null;
  let amount = 3;
  if (verb === "point") {
    caption = label(tail);
    if (caption === null) return bad('point #N takes an optional quoted label: point #N "label"');
    kind = "el_point";
  } else if (verb === "scroll") {
    const [first, ...more] = tail.split(/\s+/).filter(Boolean);
    direction = String(first || "").toLowerCase();
    if (!["up", "down", "left", "right"].includes(direction)) return bad("scroll #N needs a direction: scroll #N up|down|left|right [amount]");
    if (more.length) {
      if (more.length > 1 || !/^\d{1,2}$/.test(more[0]) || !(Number(more[0]) >= 1)) return bad("scroll #N takes one amount of 1-99");
      amount = Number(more[0]);
    }
    kind = "el_scroll";
  } else if (verb === "press" || verb === "click") {
    if (["rightclick", "right_click"].includes(verbRaw) || tail) return bad("press #N takes no options; use coordinates for right or multiple clicks");
    kind = "el_press";
  } else if (verb === "focus") {
    if (tail) return bad("focus #N takes no options");
    kind = "el_focus";
  } else {
    let body = tail;
    if (body.startsWith(":")) body = body.slice(1).trim();
    if (body.length < 2 || !"'\"".includes(body[0]) || body.at(-1) !== body[0]) return bad('type #N needs quoted text: type #N "text"');
    text = unquote(body);
    if (!text) return bad("type needs text");
    if (text.length > MAX_TYPE_CHARS) return bad(`type text longer than ${MAX_TYPE_CHARS} chars`);
    kind = "el_type";
  }
  if (kind !== "el_focus" && kind !== "el_point" && element.enabled === false) return bad(`element #${id} is disabled`);
  const args = { el: id, element, table: elements.table ?? null };
  let line;
  if (kind === "el_point") {
    args.label = caption || elementName(element).slice(0, MAX_LABEL_CHARS);
    line = `point #${id}${caption ? ` ${quote(caption)}` : ""}`;
  } else if (kind === "el_scroll") {
    Object.assign(args, { direction, amount });
    line = `scroll #${id} ${direction} ${amount}`;
  } else if (text === null) {
    line = `${kind === "el_focus" ? "focus" : "press"} #${id}`;
  } else {
    // Written down only as its length and kind (typed-text.js).
    args.typed = rememberTyped(text, elementNames(element).join(" "));
    line = `type #${id} ${describeTyped(args.typed)}`;
  }
  return command(kind, args, line, index);
}

/**
 * Parse one line. Returns null for blank lines and prose.
 *
 * `elements`: the element table the model was shown this turn (anything with
 * `.get(n)` -> element). Without it, element lines are rejected so the model
 * falls back to coordinates.
 */
export function parseLine(line, { width = null, height = null, index = 0, elements = null, platform } = {}) {
  const s = clean(line);
  if (!s || s.startsWith("#") || s.startsWith("//")) return null;
  const match = /^([A-Za-z_]+)\b(.*)$/s.exec(s);
  if (!match) return null;
  const rawVerb = match[1].toLowerCase();
  const rest = match[2].trim();
  const verb = VERB_ALIASES[rawVerb] ?? rawVerb;
  if (!VERBS.has(verb)) return null;
  const raw = s;
  const bad = reason => rejected(verb === "type" ? "type [text]" : raw, reason, index);
  const inBounds = (x, y) => (width === null || height === null ? x >= 0 && y >= 0 : x >= 0 && x < width && y >= 0 && y < height);

  if (verb === "focus" || (["press", "click", "type", "point", "scroll"].includes(verb) && rest.startsWith("#"))) {
    return elementLine(verb, rawVerb, match[1], rest, raw, index, elements);
  }

  if (verb === "point" && NUMBER_START.test(rest)) {
    // Guide mode: show a place on the overlay, with a label.
    const point = POINT_LINE.exec(rest);
    const xy = point ? numbers([point[1], point[2]], 2) : null;
    if (!xy) return bad('point needs X Y: point X Y "label"');
    if (!inBounds(xy[0], xy[1])) return bad(`point ${xy[0]},${xy[1]} outside screenshot`);
    const caption = label(point[3]);
    if (caption === null) return bad('point X Y takes an optional quoted label: point X Y "label"');
    return command("point_at", { x: xy[0], y: xy[1], label: caption }, raw, index);
  }

  if (STRING_VERBS.has(verb)) {
    const quoted = rest.length >= 2 && "'\"".includes(rest[0]) && rest.at(-1) === rest[0];
    if (!quoted && /^[A-Z]/.test(match[1])) return null; // "Type the query into..." is prose, not a command
    let body = rest;
    if (body.startsWith(":")) body = body.slice(1).trim();
    if (unterminatedQuote(body)) return bad("unterminated quoted string");
    const text = unquote(body);
    if (verb === "type" && !text) return bad("type needs text");
    if (verb === "type" && text.length > MAX_TYPE_CHARS) return bad(`type text longer than ${MAX_TYPE_CHARS} chars`);
    if (verb === "point" && !(text.trim() && text.length <= MAX_POINT_CHARS && isPrintable(text))) {
      return bad(`point needs one short instruction (1-${MAX_POINT_CHARS} printable chars)`);
    }
    if (verb === "open") {
      if (!(text.trim() && text.length <= MAX_OPEN_CHARS && isPrintable(text))) return bad(`open needs an app, folder or link (1-${MAX_OPEN_CHARS} printable chars)`);
      const error = linkError(text);
      if (error) return bad(error);
    }
    if (verb === "type") {
      // The characters stay in memory; the command carries only a length and a kind.
      const typed = rememberTyped(text);
      return command("type", { typed }, `type ${describeTyped(typed)}`, index);
    }
    return command(verb, { text }, raw, index);
  }

  const tokens = rest.split(/[\s,]+/).filter(Boolean);

  if (verb === "move" || verb === "double") {
    const xy = numbers(tokens, 2);
    if (!xy) return tokens.length && NUMBER_LINE.test(tokens[0]) ? bad(`${verb} needs X Y`) : null;
    if (!inBounds(xy[0], xy[1])) return bad(`point ${xy[0]},${xy[1]} outside screenshot`);
    return command(verb, { x: xy[0], y: xy[1] }, raw, index);
  }

  if (verb === "click") {
    const xy = numbers(tokens, 2);
    if (!xy) return tokens.length && NUMBER_LINE.test(tokens[0]) ? bad("click needs X Y") : null;
    if (!inBounds(xy[0], xy[1])) return bad(`point ${xy[0]},${xy[1]} outside screenshot`);
    let button = ["rightclick", "right_click"].includes(rawVerb) ? "right" : "left";
    let count = 1;
    for (const token of tokens.slice(2)) {
      const lower = token.toLowerCase();
      if (["left", "right", "middle"].includes(lower)) button = lower;
      else if (/^x[1-3]$/.test(lower)) count = Number(lower[1]);
      else return bad(`unknown click option ${token}`);
    }
    return command("click", { x: xy[0], y: xy[1], button, count }, raw, index);
  }

  if (verb === "drag") {
    const v = numbers(tokens, 4);
    if (!v) return bad("drag needs X1 Y1 X2 Y2");
    if (!(inBounds(v[0], v[1]) && inBounds(v[2], v[3]))) return bad("drag point outside screenshot");
    return command("drag", { x1: v[0], y1: v[1], x2: v[2], y2: v[3] }, raw, index);
  }

  if (verb === "scroll") {
    const v = numbers(tokens, 4);
    if (!v) return bad("scroll needs X Y DX DY");
    if (!inBounds(v[0], v[1])) return bad("scroll point outside screenshot");
    return command("scroll", { x: v[0], y: v[1], dx: v[2], dy: v[3] }, raw, index);
  }

  if (verb === "inspect") {
    const v = numbers(tokens, 4);
    if (!v) return bad("inspect needs X Y W H");
    if (v[2] <= 0 || v[3] <= 0) return bad("inspect needs positive W H");
    return command("inspect", { x: v[0], y: v[1], w: v[2], h: v[3] }, raw, index);
  }

  if (verb === "copy") {
    const v = numbers(tokens, 4);
    if (!v) return bad("copy needs X Y W H");
    if (v[2] < 8 || v[3] < 8) return bad("copy needs W and H of at least 8");
    if (!inBounds(v[0], v[1])) return bad("copy region starts outside screenshot");
    return command("copy", { x: v[0], y: v[1], w: v[2], h: v[3] }, raw, index);
  }

  if (verb === "press") {
    if (!tokens.length) return bad("press needs KEY[+KEY]");
    const combo = parseCombo(rest.includes("+") ? rest.replace(/\s+/g, "") : tokens[0], platform);
    if (!combo) return bad(`unknown key in ${rest}`);
    return command("press", { keys: combo }, raw, index);
  }

  if (verb === "hold" || verb === "release") {
    if (!tokens.length) return bad(`${verb} needs KEY`);
    if (tokens[0].toLowerCase() === "mouse") {
      const button = tokens.length > 1 ? tokens[1].toLowerCase() : "left";
      if (!["left", "right", "middle"].includes(button)) return bad(`unknown mouse button ${tokens[1]}`);
      return command(verb, { key: "mouse", button, modifier: false }, raw, index);
    }
    const key = normalizeKey(tokens[0], platform);
    if (!key) {
      if (verb === "release" && tokens[0].toLowerCase() === "all") return command("release", { key: "all" }, raw, index);
      return bad(`unknown key ${tokens[0]}`);
    }
    return command(verb, { key, modifier: MODIFIERS.has(key) }, raw, index);
  }

  if (verb === "wait") {
    const v = numbers(tokens, 1);
    if (!v) return bad("wait needs MS");
    if (!(v[0] >= 0 && v[0] <= MAX_WAIT_MS)) return bad(`wait must be 0-${MAX_WAIT_MS} ms`);
    return command("wait", { ms: v[0] }, raw, index);
  }

  if (verb === "task") {
    const [sub, , tail] = splitAt(rest, " ");
    if (sub.toLowerCase() === "add") {
      if (unterminatedQuote(tail)) return bad("unterminated quoted string");
      const text = unquote(tail);
      if (!text) return bad("task add needs text");
      return command("task", { op: "add", text: maskCards(text) }, raw, index);
    }
    if (["activate", "done"].includes(sub.toLowerCase())) {
      const id = tail.trim().replace(/^"+|"+$/g, "");
      if (!/^[0-9]{1,18}$/.test(id)) return bad(`task ${sub.toLowerCase()} needs a numeric ID`);
      return command("task", { op: sub.toLowerCase(), id: Number(id) }, raw, index);
    }
    return bad("task needs add|activate|done");
  }

  return null;
}

// --------------------------------------------------------------- coordinates
// How a model writes X and Y. "pixels": screenshot pixels (the grammar's native
// space). "norm1000": a 0-1000 grid over the screenshot, used by Gemini and
// Qwen3-VL. Lines on the grid are validated there, then converted to the
// frame's pixels, so the safety gate, the logs and the kernel only see pixels.
export const PIXELS = "pixels";
export const NORM1000 = "norm1000";
export const COORDINATE_SPACES = Object.freeze([PIXELS, NORM1000]);
export const GRID = 1000;

export function gridToPx(value, size) {
  const bounded = clamp(Number(value) || 0, 0, GRID - 1);
  return clamp(Math.trunc(bounded / GRID * size), 0, size - 1);
}

/** A width or height on the grid -> pixels, at least 1. */
export function gridLenToPx(value, size) {
  return Math.max(1, Math.round(clamp(Number(value) || 0, 0, GRID) / GRID * size));
}

/** Canonical line for a pointer command (used after a coordinate change). */
export function formatCommand(cmd) {
  const a = cmd.args;
  switch (cmd.verb) {
    case "move": case "double": return `${cmd.verb} ${a.x} ${a.y}`;
    case "click": return `click ${a.x} ${a.y}${a.button === "left" ? "" : ` ${a.button}`}${a.count > 1 ? ` x${a.count}` : ""}`;
    case "drag": return `drag ${a.x1} ${a.y1} ${a.x2} ${a.y2}`;
    case "scroll": return `scroll ${a.x} ${a.y} ${a.dx} ${a.dy}`;
    case "inspect": case "copy": return `${cmd.verb} ${a.x} ${a.y} ${a.w} ${a.h}`;
    case "point_at": return `point ${a.x} ${a.y}${a.label ? ` ${quote(a.label)}` : ""}`;
    default: return cmd.raw;
  }
}

/** Convert a command written on the 0-1000 grid to frame pixels. */
export function gridToFrame(cmd, width, height) {
  if (!COORD_VERBS.has(cmd.verb)) return cmd;
  const a = { ...cmd.args };
  for (const [kx, ky] of [["x", "y"], ["x1", "y1"], ["x2", "y2"]]) {
    if (kx in a) [a[kx], a[ky]] = [gridToPx(a[kx], width), gridToPx(a[ky], height)];
  }
  if (RECT_VERBS.has(cmd.verb)) [a.w, a.h] = [gridLenToPx(a.w, width), gridLenToPx(a.h, height)];
  const out = command(cmd.verb, a, formatCommand({ ...cmd, args: a }), cmd.index, cmd.raw);
  return out;
}

// A reasoning model's thinking, when the reply text carries it between
// THINK_OPEN and THINK_CLOSE: the model talks to itself there, drafting lines
// for later turns and writing done before anything is done. None of that is
// its reply.
export const THINK_OPEN = "<think>";
export const THINK_CLOSE = "</think>";
export const THINK_UNCLOSED = `the reply ended inside this thinking block, so nothing after it ran. Keep the thinking short, close it with ${THINK_CLOSE}, then write the command lines`;

export class LineParser {
  /** Feed streamed text; get complete, validated commands back immediately. */
  constructor({ width = null, height = null, space = PIXELS, elements = null, platform } = {}) {
    if (!COORDINATE_SPACES.includes(space)) throw new ValueError(`unknown coordinate space ${space}; use one of ${COORDINATE_SPACES}`);
    if (space === NORM1000 && !(width > 0 && height > 0)) {
      // Without the frame size, grid points could not be converted and would
      // reach the client as if they were pixels.
      throw new ValueError(`${NORM1000} needs the frame width and height, got ${width}x${height}`);
    }
    this.width = width;
    this.height = height;
    this.space = space;
    this.elements = elements;
    this.platform = platform;
    this.buffer = "";
    this.count = 0;
    this.inFence = false;
    this.thinking = false;
    this.prose = [];
  }

  feed(chunk) {
    this.buffer += chunk;
    const out = [];
    let at;
    while ((at = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 1);
      out.push(...this._line(line));
    }
    return out;
  }

  flush() {
    const line = this.buffer;
    this.buffer = "";
    const out = line.trim() ? this._line(line) : [];
    if (this.thinking) {
      // The reply ended inside its thinking: nothing of the block ran.
      this.thinking = false;
      out.push(rejected(THINK_OPEN, THINK_UNCLOSED, this.count));
      this.count += 1;
    }
    return out;
  }

  _line(line) {
    let text = line;
    while (this.thinking || text.trimStart().startsWith(THINK_OPEN)) {
      // Thinking is skipped whole: not run, not rejected, not prose. Text after
      // the closing tag on the same line is read as a line.
      const end = text.indexOf(THINK_CLOSE);
      this.thinking = end < 0;
      if (this.thinking) return [];
      text = text.slice(end + THINK_CLOSE.length);
    }
    const stripped = text.trim();
    if (stripped.startsWith("```")) {
      this.inFence = !this.inFence;
      const rest = stripped.replace(/^`+/, "").trim();
      // ```text -> language tag, ignore; ```click 1 2``` -> command
      if (!rest || (/^[A-Za-z0-9_-]+$/.test(rest) && !VERBS.has(rest.toLowerCase()))) return [];
      text = rest;
    }
    const options = { index: this.count, elements: this.elements, platform: this.platform };
    let parsed = this.space === NORM1000
      ? parseLine(text, { ...options, width: GRID + 1, height: GRID + 1 })
      : parseLine(text, { ...options, width: this.width, height: this.height });
    if (parsed?.kind === "command" && this.space === NORM1000) parsed = gridToFrame(parsed, this.width, this.height);
    if (!parsed) {
      if (stripped) this.prose.push(stripped);
      return [];
    }
    this.count += 1;
    return [parsed];
  }
}

export function parseAll(text, options = {}) {
  const parser = new LineParser(options);
  return [...parser.feed(String(text ?? "")), ...parser.flush()];
}

// ------------------------------------------------------------- to the kernel
const UNSUPPORTED = Object.freeze({
  drag: "drag is not available in this control kernel yet",
  hold: "holding keys or mouse buttons is not available in this control kernel yet",
  release: "holding keys or mouse buttons is not available in this control kernel yet",
  copy: "copying part of the screen to the clipboard is not available yet"
});

/**
 * What the control kernel should do for `command`.
 *
 * `{ supported: true, action, input }`  a kernel action
 * `{ supported: true, observe }`        a kernel observation
 * `{ supported: true, control }`        the plan handles it (say, done, wait...)
 * `{ supported: true, show }`           draw on the overlay, never act
 * `{ supported: false, reason }`        refused before anything runs
 *
 * `context`: `{ frameId, width, height }` of the visual frame the coordinates
 * were written for. Without a frame there are no pixel targets.
 */
export function kernelInput(command, context = {}) {
  const { frameId, width, height } = context;
  const unsupported = reason => ({ supported: false, reason });
  const at = (x, y) => ({ frameId, normalized: { x: clamp(x / width, 0, 1), y: clamp(y / height, 0, 1) } });
  const pointer = (action, target) => (frameId && width > 0 && height > 0
    ? { supported: true, action, input: { action, target, pointerDurationMs: 0 } }
    : unsupported("no visual frame to act on: capture one first"));
  const element = command.args.element;
  const ref = element?.ref;
  const byRef = input => (ref ? { supported: true, action: input.action, input: { ...input, target: { ref } } }
    : unsupported("the element has no accessibility ref"));
  const a = command.args;

  switch (command.verb) {
    case "move": return pointer("hover", at(a.x, a.y));
    case "double": return pointer("double_click", at(a.x, a.y));
    case "click":
      if (a.button === "middle" || a.count > 2) return unsupported("only a left, right or double click is available");
      return pointer(a.count === 2 ? "double_click" : a.button === "right" ? "right_click" : "click", at(a.x, a.y));
    case "scroll":
      if (!(frameId && width > 0 && height > 0)) return unsupported("no visual frame to scroll on: capture one first");
      return { supported: true, action: "coordinate_scroll", input: { action: "coordinate_scroll", target: at(a.x, a.y), dx: a.dx, dy: a.dy } };
    case "type":
      return { supported: true, action: "type", input: { action: "type", text: typedText(a.typed) } };
    case "press":
      return { supported: true, action: "press", input: { action: "press", keys: kernelKeys(a.keys) } };
    case "el_press": return byRef({ action: "click" });
    case "el_type": return byRef({ action: "type", text: typedText(a.typed) });
    case "el_focus": return byRef({ action: "focus" });
    case "el_scroll": return byRef({ action: "scroll", direction: a.direction, amount: a.amount });
    case "open": {
      if (/^mailto:/i.test(a.text)) return unsupported("starting a mail draft is not available yet");
      const link = /^https?:/i.test(a.text);
      return link
        ? { supported: true, action: "open_url", input: { action: "open_url", url: a.text } }
        : { supported: true, action: "open", input: { action: "open", app: a.text } };
    }
    case "inspect":
      if (!(frameId && width > 0 && height > 0)) return unsupported("no visual frame to inspect: capture one first");
      return {
        supported: true,
        observe: {
          view: "visual_zoom",
          frameId,
          region: { normalized: { x: clamp(a.x / width, 0, 1), y: clamp(a.y / height, 0, 1), width: clamp(a.w / width, 0, 1), height: clamp(a.h / height, 0, 1) } }
        }
      };
    case "wait": return { supported: true, control: "wait", ms: a.ms };
    case "say": case "done": case "note": case "task": return { supported: true, control: command.verb };
    case "point_at": return { supported: true, show: { kind: "point", x: a.x, y: a.y, label: a.label } };
    case "el_point": return { supported: true, show: { kind: "point", ref, label: a.label } };
    default: return UNSUPPORTED[command.verb] ? unsupported(UNSUPPORTED[command.verb]) : unsupported(`${command.verb} is not a command`);
  }
}
