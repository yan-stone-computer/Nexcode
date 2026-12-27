// Instant commands: a small grammar matched before any model call.
//
//   open <app or folder>       -> open "<name>"
//   scroll up|down [N]         -> scroll X Y 0 DY   (N notches, default 3)
//   scroll down a page ...     -> scroll X Y 0 DY   (a page is 85% of the frame height)
//   next tab | previous tab    -> press control+tab | press control+shift+tab
//   zoom in | zoom out         -> press cmd+= | press cmd-   (ctrl on Windows and Linux)
//   find | back | forward | reload | new tab | undo
//                              -> one key chord; all but undo only in a known browser
//   press <key chord>          -> press <chord>
//   click | double click | right click   -> at the pointer
//   type <text>                -> type "<text>"
//   again | a little more      -> within 15 s of a scroll: the same scroll
//
// The same in Chinese (NexcoreWork addition): 往下翻、向上滚、翻一页、翻半页、下一个标签页、
// 放大、缩小、查找、后退、前进、刷新、撤销、按 ctrl+t、单击、双击、右键、输入你好、打开记事本、
// 再来一次、再来一点.
//
// A match becomes ordinary command lines. The plan runs them through the safety
// gate and its mode exactly like lines a model wrote. Anything else, including
// a phrase that only looks like one of these ("open the settings and turn on
// dark mode", "打开设置并开启深色模式"), returns null and goes to the model as
// before. No model, network or key is needed for a match.
//
// Design ported from freefall (https://github.com/walidboulanouar/freefall),
// MIT License, Copyright (c) 2026 Freefall contributors.

import { parseCombo } from "./keys.js";
import { instantLink, linkError, MAX_TYPE_CHARS, quote } from "./grammar.js";

export const REPEAT_WINDOW_S = 15.0;
// One scroll notch: 3 lines of 40 px in screenshot space.
export const NOTCH_PX = 120;
export const DEFAULT_NOTCHES = 3;
export const MAX_NOTCHES = 30;
const MAX_OPEN_CHARS = 60;
// A page: this much of the frame height, so a little context stays.
export const PAGE_FRACTION = 0.85;
const MAX_PAGES = 10;
const isMac = platform => platform === "darwin" || platform === "macos";

// Words that make a phrase a task for the model rather than an instant command.
const TASKY = /\b(?:and|then|in|into|on|onto|to|with|for|from|at|about|after|before|until|so|that|which|if)\b|[,;:!?]/i;
// The same for Chinese, as plain substrings: 再 is left out ("再来一次" repeats a scroll).
const TASKY_PLAIN = /然后|并且|并|接着|之后|以后|同时|还有|和|给|把|将|从|到|里面|进入/;
const ARTICLE = /^(?:a|an|the|my|some|this|that|new)\b/i;
const OPEN_NAME = /^[\w .'&+~/-]+$/u;
const POLITE = /^(?:(?:please\s+|hey\s+(?:freefall|nexcode)[,\s]+|nexcode[,\s]+|can you\s+|could you\s+|请|请你|麻烦|帮我|帮忙|劳驾)+)/i;
const PLEASE_SUFFIX = /\splease[.!]*$/i;
const SCROLL = /^scroll\s+(up|down)(?:\s+(?:by\s+)?(\d{1,3})(?:\s+(?:times|notches|steps|lines))?|\s+(a\s+(?:little\s+)?bit|a\s+little|a\s+lot|more))?$/i;
const NUM = { a: 1, one: 1, "1": 1, two: 2, "2": 2, three: 3, "3": 3, four: 4, "4": 4, five: 5, "5": 5 };
const PAGE_SCROLL = /^(?:scroll|go|move)\s+(up|down)\s+(?:by\s+)?(?:(half)\s+(?:a\s+|of\s+a\s+)?|(a|one|two|three|four|five|\d{1,2})\s+(?:full\s+|whole\s+|entire\s+)?)?(?:page|screen)s?$/i;
const PAGE_KEY = /^page\s+(up|down)$/i;
const ANOTHER_PAGE = /^(?:another|one\s+more|next)\s+(?:full\s+)?(?:page|screen)$|^another(?:\s+one)?$/i;
const TAB = /^(?:(?:go|switch)\s+to\s+)?(?:the\s+)?(next|previous|prev)\s+tab$/i;
const ZOOM = /^zoom\s+(in|out)$/i;
const CLICK = /^(?:(double|right)[\s-]+)?click(?:\s+(?:here|there|it|that))?$/i;
// Common app shortcuts, English and Spanish, by exact phrasing only: anything
// longer ("find Jev on this page") goes to the model. Each is one key chord,
// so nothing is typed and no text field is involved.
const SHORTCUT_PHRASES = {
  find: String.raw`find|find\s+(?:on|in)\s+(?:this\s+|the\s+)?page|(?:open|show)\s+(?:the\s+)?find(?:\s+bar)?|search\s+(?:on\s+)?(?:this|the)\s+page`,
  back: String.raw`(?:go\s+)?back|go\s+back\s+a\s+page`,
  forward: String.raw`go\s+forward`, // a bare "forward" could mean an email
  reload: String.raw`(?:reload|refresh)(?:\s+(?:the|this)\s+page)?`,
  new_tab: String.raw`(?:open\s+)?(?:a\s+)?new\s+tab`,
  undo: String.raw`undo(?:\s+(?:that|it|this))?`
};
const SHORTCUT = new RegExp(`^(?:${Object.entries(SHORTCUT_PHRASES).map(([name, source]) => `(?<${name}>${source})`).join("|")})$`, "i");
// The same in Chinese.
const SHORTCUT_PLAIN = [
  ["find", "^(?:在此页查找|页内查找|网页内查找|查找|搜索此页)$"],
  ["back", "^(?:后退|返回上一页|回退|返回)$"],
  ["forward", "^(?:前进|前进一页)$"],
  ["reload", "^(?:刷新|重新加载|重载|刷新页面)$"],
  ["new_tab", "^(?:新建标签页|新标签页|新建标签|开一个新标签页)$"],
  ["undo", "^(?:撤销|撤销上一步|悔棋)$"]
].map(([name, source]) => [name, new RegExp(source)]);
// These keys mean something else outside a browser: ctrl+r is Run in an IDE and
// Reply in Mail, ctrl+f finds in the source, not on a page. They run locally
// only when the app input goes to is a known browser. Undo is global.
const BROWSER_ONLY = new Set(["find", "back", "forward", "reload", "new_tab"]);
// Browser app names as reported, lowercased, without ".exe".
const BROWSER_NAMES = new Set([
  "chrome", "msedge", "edge", "arc", "orion", "zen", "zen browser", "duckduckgo", "librewolf", "tor browser", "mullvad browser",
  "waterfox", "floorp", "vivaldi", "sigmaos", "dia", "comet", "thorium", "yandex", "whale", "naver whale", "epiphany", "gnome web",
  "konqueror", "brave", "360se", "360chrome", "360安全浏览器", "qqbrowser", "qq浏览器", "2345explorer", "2345浏览器", "sogouexplorer",
  "搜狗浏览器", "uc浏览器", "quark", "夸克", "华为浏览器", "小米浏览器", "opera"
]);
const BROWSER_FAMILY = /^(?:google\s+chrome|chromium|microsoft\s+edge|mozilla\s+firefox|firefox|safari|brave(?:\s+browser)?|opera)(?:\s.*)?$/;

const REPEAT = /^(?:(again|once\s+more|one\s+more\s+time|keep\s+going|keep\s+scrolling|scroll\s+more|more)|((?:a\s+)?(?:little|tiny|bit|wee)(?:\s+bit)?\s+more))$/i;

// Chinese phrases: words are not split by \b, so every pattern is anchored whole.
const HAN = /\p{Script=Han}/u;
const ZH_OPEN = /^打开\s*(.+)$/u;
const ZH_TYPE = /^(?:输入|打字|键入)\s*(\S.*)$/u;
const ZH_SCROLL = /^(往下|向下|朝下|往上|向上|朝上)\s*(?:翻|滚动|滚|卷动)\s*(?:一\s*)?(点|一下|一些|很多|多|\d{1,2}\s*(?:次|下))?$/u;
const ZH_PAGE = /^(?:(往下|向下|往上|向上))?\s*翻\s*(半|一|\d{1,2})?\s*(?:页|屏|屏幕|面)$/u;
const ZH_PAGE_KEY = /^(下一页|上[一]?页)$/u;
const ZH_ANOTHER_PAGE = /^(?:再翻|继续翻|接着翻|再来)(?:一)?(?:页|屏)?$/u;
const ZH_TAB = /^(?:切换到|切到|换成)?(下|上)(?:一)?个?(?:标签页|标签|选项卡|页签)$/u;
const ZH_ZOOM = /^(放大|缩小)(?:页面|视图|一点)?$/u;
const ZH_PRESS = /^(?:按下?|按一下)\s*(\S.*)$/u;
const ZH_CLICK = /^(双击|双点|右键单击|右键点击|右击|右键|单击|点击|点一下|点这里|点它)$/u;
const ZH_REPEAT = /^(再来一次|再来一遍|再来一下|继续翻|继续滚|继续|再来一点|再翻一点|再多一点|少来一点)$/u;
const DOWN = /^(?:往下|向下|朝下)/u;
const UP = /^(?:往上|向上|朝上)/u;

export class InstantError extends Error {}

/** True when `app` (a reported or target app name) is a known web browser. */
export function isBrowser(app) {
  if (typeof app !== "string") return false;
  const name = app.replace(/\.exe$/i, "").trim().toLowerCase();
  return BROWSER_NAMES.has(name) || BROWSER_FAMILY.test(name);
}

function shortcutKeys(name, platform) {
  const mac = isMac(platform);
  if (name === "back") return mac ? ["cmd", "["] : ["alt", "left"];
  if (name === "forward") return mac ? ["cmd", "]"] : ["alt", "right"];
  return [mac ? "cmd" : "control", { find: "f", reload: "r", new_tab: "t", undo: "z" }[name]];
}

const quoted = value => {
  const s = value.trim();
  if (s.length >= 2 && (s[0] === s.at(-1) || (s[0] === "“" && s.at(-1) === "”")) && "\"'“".includes(s[0])) return s.slice(1, -1);
  return null;
};

const printable = text => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text);

/** The Chinese instant intent in `s` (punctuation and politeness already removed), or null. */
function matchPlain(s, { lastScroll, now, platform, app }) {
  let m = ZH_OPEN.exec(s);
  if (m) {
    const rest = m[1].trim();
    const inner = quoted(rest);
    const name = (inner ?? rest).trim();
    if (!name || TASKY_PLAIN.test(name) && inner === null) return null;
    const link = instantLink(name);
    if (link && !/\s/.test(name)) return { kind: "open", text: link };
    if (name.length <= MAX_OPEN_CHARS && !TASKY.test(name) && !/^(?:设置|设置页|它|这个|那个|新标签页|一个新标签页)$/.test(name)) return { kind: "open", text: name };
    return null;
  }
  m = ZH_TYPE.exec(s);
  if (m) {
    const rest = m[1].trim();
    const inner = quoted(rest);
    // Unquoted: literal text only when it does not read like a task.
    let body = inner ?? rest;
    if (inner === null && TASKY_PLAIN.test(body)) body = null;
    if (body && body.length <= MAX_TYPE_CHARS && printable(body)) return { kind: "type", text: body };
    return null;
  }
  // Quoted words are text to act on, never a shortcut.
  if (!/["'“”‘«»]/.test(s)) {
    for (const [name, pattern] of SHORTCUT_PLAIN) {
      if (pattern.test(s)) return BROWSER_ONLY.has(name) && !isBrowser(app) ? null : { kind: "press", keys: shortcutKeys(name, platform) };
    }
    m = ZH_TAB.exec(s);
    if (m) return { kind: "press", keys: m[1] === "下" ? ["control", "tab"] : ["control", "shift", "tab"] };
    m = ZH_ZOOM.exec(s);
    if (m) return { kind: "press", keys: [isMac(platform) ? "cmd" : "control", m[1] === "放大" ? "=" : "-"] };
    m = ZH_PRESS.exec(s);
    if (m) {
      const chord = m[1].trim();
      const words = chord.replace(/\+/g, " ").split(/\s+/);
      if (words.length > 5) return null;
      const keys = parseCombo(words.join("+"), platform);
      return keys ? { kind: "press", keys } : null;
    }
    m = ZH_CLICK.exec(s);
    if (m) {
      const word = m[1];
      if (/双/.test(word)) return { kind: "click", count: 2 };
      if (/右/.test(word)) return { kind: "click", button: "right" };
      return { kind: "click" };
    }
    m = ZH_SCROLL.exec(s);
    if (m) {
      const sign = DOWN.test(m[1]) ? 1 : -1;
      const amount = m[2];
      let notches = DEFAULT_NOTCHES;
      if (amount && /^\d/.test(amount)) notches = Number.parseInt(amount, 10);
      else if (amount) notches = /很多|多/.test(amount) ? 8 : /一些/.test(amount) ? 2 : 1;
      if (!(notches >= 1 && notches <= MAX_NOTCHES)) return null;
      return { kind: "scroll", dx: 0, dy: sign * notches * NOTCH_PX };
    }
    m = ZH_PAGE.exec(s) || ZH_PAGE_KEY.exec(s);
    if (m) {
      const up = UP.test(m[1] || "") || /^上/.test(m[1] || "");
      const count = m[2] === "半" ? 0.5 : m[2] && /^\d/.test(m[2]) ? Number(m[2]) : 1;
      if (!(count >= 0.5 && count <= MAX_PAGES)) return null;
      return { kind: "scroll", pages: (up ? -1 : 1) * count };
    }
    if (ZH_ANOTHER_PAGE.test(s)) {
      if (lastScroll !== null && now !== null && now - lastScroll[0] >= 0 && now - lastScroll[0] <= REPEAT_WINDOW_S && (lastScroll[1] || lastScroll[2])) {
        return { kind: "repeat", dx: lastScroll[1], dy: lastScroll[2] };
      }
      return { kind: "scroll", pages: 1 };
    }
    m = ZH_REPEAT.exec(s);
    if (m && lastScroll !== null && now !== null && now - lastScroll[0] >= 0 && now - lastScroll[0] <= REPEAT_WINDOW_S && (lastScroll[1] || lastScroll[2])) {
      return { kind: "repeat", dx: lastScroll[1], dy: lastScroll[2], scale: /一点/.test(m[1]) ? 0.5 : 1 };
    }
  }
  return null;
}

/**
 * The instant intent in `text`, as plain data; null sends it to the model.
 *
 * `lastScroll` is `[time, dx, dy]` of the last scroll that ran in this session;
 * "again" and "a little more" match only within 15 s of it. `platform`: "darwin"
 * or "macos" uses cmd, everything else ctrl. `app` is the app input goes to;
 * find, back, forward, reload and new tab match only when it is a known browser.
 */
export function match(text, { lastScroll = null, now = null, platform = process.platform, app = null } = {}) {
  if (typeof text !== "string" || text.trim().includes("\n") || text.length > MAX_TYPE_CHARS + 16) return null;
  // Strip sentence punctuation before matching: a dictated "往下翻。" is "往下翻".
  let request = text.trim().replace(POLITE, "");
  if (PLEASE_SUFFIX.test(request)) request = request.slice(0, request.search(PLEASE_SUFFIX)).trim().replace(/,$/, "");
  if (/^open\s+(.+)/i.test(request)) {
    const rest = /^open\s+(.+)/i.exec(request)[1];
    const inner = quoted(rest);
    if (inner !== null || !/\s/.test(rest)) {
      let link = instantLink(inner || rest);
      // A dictated sentence ends in a full stop: "Open Amazon.com." Retry an
      // unquoted bare name without the period; app names such as "Notes." stay names.
      if (inner === null && rest.endsWith(".") && !/[#?/]/.test(rest) && link?.startsWith("https://") !== true) {
        const retry = instantLink(rest.slice(0, -1));
        if (retry?.startsWith("https://")) link = retry;
      }
      if (link) return { kind: "open", text: link };
    }
  }
  const s = request.replace(/[.。!！]+$/, "").trim();
  if (!s) return null;
  const low = s.toLowerCase();
  if (HAN.test(s)) return matchPlain(s, { lastScroll, now, platform, app });

  // Quoted words are text to act on, never a shortcut ("search 'undo'").
  if (!/["'“”‘«»]/.test(s)) {
    const found = SHORTCUT.exec(low);
    if (found?.groups) {
      const name = Object.keys(found.groups).find(key => found.groups[key] !== undefined);
      if (BROWSER_ONLY.has(name) && !isBrowser(app)) {
        // Not here, and not as anything else either: "open the find bar" must
        // not become `open "find bar"`.
        return null;
      }
      return { kind: "press", keys: shortcutKeys(name, platform) };
    }
  }

  let m = /^type\s+(.+)$/is.exec(s);
  if (m) {
    const rest = m[1].trim();
    const inner = quoted(rest);
    // Unquoted: literal text only when it does not read like a task
    // ("type a reply to Anna" goes to the model; quote it to type it).
    let body = inner ?? rest;
    if (inner === null && (ARTICLE.test(body) || TASKY.test(body))) body = null;
    if (body && body.length <= MAX_TYPE_CHARS && !/\n/.test(body) && printable(body)) return { kind: "type", text: body };    return null;
  }

  if (/^open\s+/i.test(s)) {
    let name = s.replace(/^open\s+/i, "").replace(/^(?:the|my)\s+/i, "").trim();
    name = name.replace(/\s(?:app|application|folder)$/i, "").trim();
    if (!name || name.length > MAX_OPEN_CHARS || name.split(/\s+/).length > 4 || !OPEN_NAME.test(name)
      || ARTICLE.test(name) || TASKY.test(name) || ["tab", "window", "it", "this", "that", "up", "a new tab", "new tab"].includes(name.toLowerCase())) {
      return null;
    }
    return { kind: "open", text: name };
  }

  m = SCROLL.exec(low);
  if (m) {
    const sign = m[1] === "down" ? 1 : -1;
    let notches = DEFAULT_NOTCHES;
    if (m[2]) {
      notches = Number(m[2]);
      if (!(notches >= 1 && notches <= MAX_NOTCHES)) return null;
    } else if (m[3]) {
      const word = m[3];
      notches = word.includes("lot") ? 8 : word === "more" ? DEFAULT_NOTCHES : 1;
    }
    return { kind: "scroll", dx: 0, dy: sign * notches * NOTCH_PX };
  }

  m = PAGE_SCROLL.exec(low);
  if (m) {
    const sign = m[1] === "down" ? 1 : -1;
    if (m[2]) return { kind: "scroll", pages: sign * 0.5 };
    const count = NUM[m[3]] || Number(m[3]);
    if (!(count >= 1 && count <= MAX_PAGES)) return null;
    return { kind: "scroll", pages: sign * count };
  }

  m = PAGE_KEY.exec(low);
  if (m) return { kind: "scroll", pages: m[1] === "down" ? 1 : -1 };

  if (ANOTHER_PAGE.test(low)) {
    if (lastScroll !== null && now !== null && now - lastScroll[0] >= 0 && now - lastScroll[0] <= REPEAT_WINDOW_S && (lastScroll[1] || lastScroll[2])) {
      return { kind: "repeat", dx: lastScroll[1], dy: lastScroll[2] };
    }
    if (low === "another" || low === "another one") return null; // means nothing without a scroll just before
    return { kind: "scroll", pages: 1 };
  }

  m = TAB.exec(low);
  if (m) return { kind: "press", keys: m[1] === "next" ? ["control", "tab"] : ["control", "shift", "tab"] };

  m = ZOOM.exec(low);
  if (m) return { kind: "press", keys: [isMac(platform) ? "cmd" : "control", m[1] === "in" ? "=" : "-"] };

  m = /^press\s+(.+)$/is.exec(s);
  if (m) {
    let chord = m[1].replace(/^the\s+/i, "").replace(/\s(?:key|keys)$/i, "").trim();
    const words = chord.replace(/\+/g, " ").split(/\s+/);
    if (!words.length || words.length > 5) return null;
    const keys = parseCombo(words.join("+"), platform);
    return keys ? { kind: "press", keys } : null;
  }

  m = CLICK.exec(low);
  if (m) {
    if (m[1] === "double") return { kind: "click", count: 2 };
    if (m[1] === "right") return { kind: "click", button: "right" };
    return { kind: "click" };
  }

  m = REPEAT.exec(low);
  if (m && lastScroll !== null && now !== null && now - lastScroll[0] >= 0 && now - lastScroll[0] <= REPEAT_WINDOW_S && (lastScroll[1] || lastScroll[2])) {
    return { kind: "repeat", dx: lastScroll[1], dy: lastScroll[2], scale: m[2] ? 0.5 : 1 };
  }
  return null;
}

function scaled(value, factor) {
  // `value` times `factor`, at least one 40 px line, same direction.
  if (!value) return 0;
  return Math.sign(value) * Math.max(40, Math.round(Math.abs(value) * factor));
}

/**
 * Command lines for `intent` on a frame of `width` x `height` pixels.
 *
 * `pointer` is the user's pointer in that frame's pixels, or null when it is
 * unknown or outside the frame. Scrolls land at the pointer when known (the
 * pointer then does not jump), else at the frame centre. A click needs the pointer.
 */
export function plan(intent, width, height, pointer = null) {
  if (!(width > 0 && height > 0)) throw new InstantError("no screen frame yet");
  if (pointer && !(pointer[0] >= 0 && pointer[0] < width && pointer[1] >= 0 && pointer[1] < height)) pointer = null;
  const [x, y] = pointer || [Math.floor(width / 2), Math.floor(height / 2)];
  switch (intent.kind) {
    case "scroll": {
      let dy = intent.dy || 0;
      if (intent.pages) dy = Math.sign(intent.pages) * Math.max(NOTCH_PX, Math.round(Math.abs(intent.pages) * height * PAGE_FRACTION));
      return [`scroll ${x} ${y} ${intent.dx || 0} ${dy}`];
    }
    case "repeat":
      return [`scroll ${x} ${y} ${scaled(intent.dx, intent.scale)} ${scaled(intent.dy, intent.scale)}`];
    case "press":
      return [`press ${intent.keys.join("+")}`];
    case "type":
      return [`type ${quote(intent.text)}`];
    case "open": {
      const error = linkError(intent.text);
      if (error) throw new InstantError(error);
      if (intent.text.length > MAX_OPEN_CHARS) throw new InstantError(`open address exceeds ${MAX_OPEN_CHARS} characters`);
      return [`open ${quote(intent.text)}`];
    }
    case "click":
      if (!pointer) throw new InstantError("Point at what to click, then say \"click\": the pointer is not over the screen the assistant sees.");
      if (intent.count === 2) return [`double ${x} ${y}`];
      return [`click ${x} ${y}${intent.button === "right" ? " right" : ""}`];
    default:
      throw new InstantError(`unknown instant command ${intent.kind}`);
  }
}
