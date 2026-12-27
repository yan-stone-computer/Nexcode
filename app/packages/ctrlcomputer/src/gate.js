// Safety gate: allow / confirm / deny every command before it runs.
//
// Order of checks:
// 1. Hard deny rules: dangerous shell text typed into a terminal, a line that
//    would run a downloaded script.
// 2. Always-confirm rules: key combos that delete files, quit an app or close a
//    window or tab, send shortcuts, typed text with a line break (it presses
//    Return mid-text, which can send a message).
// 3. Decider `risk` score for mutating commands, with a timeout; the offline
//    heuristic answers if the decider is slow or fails. The question asks only
//    about irreversible, high-risk actions: sending a message or email,
//    deleting, purchases and payments, entering credentials. Everything else
//    (scrolls, pastes, ordinary clicks and typing) runs without a prompt.
// 4. Floor: a target element whose own name is a risky word (button "Delete
//    selected", "Send", "Submit", "Pay") asks even on a low score, since the
//    decider's score for the same press varies from call to call.
// A low risk score never overrides rules 1-2 or the floor.
//
// The line typed since the last Return is kept (never logged: only the rules
// read it). What runs it is more than Return: a command typed in pieces
// (`type "r"`, `type "m -rf /"`) is checked again as one line when Return,
// Ctrl+M, Ctrl+J or a typed line break goes down. History recall and aliases
// are not read. Over TYPED_LINE_CAP characters its start is gone, so it asks.
//
// Fast path: a first tier that answers in microseconds for what cannot send,
// delete, pay or sign in: `press #N` on an ordinary named text field, and one
// plain line typed into it by element id.
//
// `confirmations: false` (the user turned confirmations off) turns every
// `confirm` into `allow`, except for credentials, signatures and payments
// (`force`) and the shortcuts that quit, close or delete for good (`keep`).
// Deny rules still apply.
//
// Control modes add refusals in code: Guide mode never acts, and
// Background mode only acts through the accessibility tree (no screen
// coordinates, and no real input: typing, focusing and double clicks).
//
// Design ported from freefall (https://github.com/walidboulanouar/freefall),
// MIT License, Copyright (c) 2026 Freefall contributors. This port keeps the
// documented rule structure; upstream's several thousand lines of
// evasion-proof text normalization (quoting, escape codes, heredocs, encoded
// PowerShell arguments) are represented by the basic forms only.

import { CHORD_MODIFIERS, typedKey } from "./keys.js";
import {
  commandElement, describeCommand, elementDescribe, elementDialog, elementName, elementNames, elementRole, GUIDE_VERBS, POINTER, quote,
  withText
} from "./grammar.js";
import { MalformedDecision, normalizedScore, QUESTIONS } from "./decide.js";
import { BACKS_OUT, emptyLabel, emptiesBin, namesBin, risky } from "./decide-local.js";
import { typedKind } from "./typed-text.js";

export const CONTROL_MODES = Object.freeze(["dry-run", "background", "drive", "guide"]);

// `keep`: asks even with confirmations off (quit, close, delete for good).
const verdict = (action, reason = "", extra = {}) => ({
  action, reason, risk: null, decisionMs: null, backend: "", fast: false, force: false, keep: false, ...extra
});

// ------------------------------------------------------------ typed text
// `\b` closes only the alternatives that end in a word character: after `if=` there is none.
const POSIX_DENY = /\b(?:sudo|doas|mkfs(?:\.\w+)?|diskutil\s+erase|csrutil\s+disable)\b|\bdd\s+if=/i;
const FORK_BOMB = /:\(\)\s*\{/;
// A download handed to a shell or an interpreter that may read its program
// from stdin: `curl x | sh`, `| sudo bash`, `sh -c "$(curl x)"`.
const SHELL = String.raw`(?:(?:ba|z|da|k|a|c|tc|mk|ya)?sh|fish)`;
const INTERPRETER = String.raw`(?:python[0-9.]*|perl[0-9.]*|ruby|node(?:js)?|php[0-9.]*|osascript|pwsh|powershell)`;
const WRAPPER = String.raw`(?:env|command|exec|nohup|xargs|busybox|nice|setsid|time|timeout|sudo|doas)`;
const FETCH = String.raw`\b(?:curl|wget)\b`;
const PIPED_SCRIPT = new RegExp(
  `${FETCH}(?:(?!${FETCH})[^\\r\\n|])*\\|\\s*(?:(?:${WRAPPER})\\b[^|;&\\r\\n]*?\\s)?["']?(?:[\\w./-]*/)?(?:${SHELL}|${INTERPRETER})\\b`
  + `|\\b(?:${SHELL}|eval|source)\\b[^\\r\\n;&|]*?(?:\\$\\(|<\\(|` + "`" + String.raw`)[^)&` + "`" + String.raw`]*?${FETCH}`,
  "i"
);
// Format a drive, wipe restore points, edit the boot store, delete an account,
// remove a tree, switch off Defender, run an encoded PowerShell command.
const WINDOWS_DENY = new RegExp(String.raw`\bformat\s+[a-z]:|\bdiskpart\b|\bvssadmin\s+delete\b|\bbcdedit\b|\bnet\s+user\b[^\r\n|]*\s/delete\b|\breg\s+delete\b`
  + String.raw`|\bremove-item\b[^\r\n|]*\s-r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?\b|\b(?:rd|rmdir|del|erase)\s+(?:/\S+\s+)*/\S*[sq]\b`
  + String.raw`|\bset-mppreference\b[^\r\n|]*-disable|\bstop-service\b[^\r\n|]*(?:windefend|mpssvc)|\buninstall-windowsfeature\b`
  + String.raw`|-encodedcommand\b|\bpowershell(?:\.exe)?\b["']?\s+(?:-\w+\s+)*-e\b`, "i");
const WINDOWS_ASK = /\bset-mppreference\b[^\r\n|]*\s-(?:disable(?:realtime monitoring|ioavprotection|behavior monitoring)|exclusion(?:path|process|extension))\b/i;

const LINE_BREAKS = /[\n\r\x03\x0b\x0c\x1c\x1d\x1e\x85\u2028\u2029]/;
const hasLineBreak = text => LINE_BREAKS.test(text);
// Join backslash continuations, so `rm \<newline>-rf` reads as one line.
const joinContinuations = text => String(text ?? "").replace(/\\[\r\n]+\s*/g, " ");
// The text typed since the last Return, with this line's own text when it
// types: what a Return would hand to the app. Only the part after the last
// line break still waits, since what came before it has run.
const afterLineBreak = text => {
  for (let i = text.length - 1; i >= 0; i--) {
    if (LINE_BREAKS.test(text[i]) && !(i > 0 && text[i - 1] === "\\")) return text.slice(i + 1);
  }
  return null;
};
// Ctrl+M and Ctrl+J are Return and Line Feed: they run the line too.
const RETURN_CHORDS = [["control", "m"], ["control", "j"]];
// A right-hand modifier counts as the modifier: rightcontrol -> control.
// "right" on its own is the arrow key and stays.
const unside = key => (key.startsWith("right") && key !== "right" ? key.slice(5) : key);
const chordsHeld = held => [...held].some(key => CHORD_MODIFIERS.has(unside(key)));

// A delete with recursive and force together, however the flags are spelled
// or split: `rm -rf`, `rm -fr`, `rm -r -f`, `rm --recursive --force`,
// `Remove-Item C:\data -Recurse -Force`.
const TREE_FLAGS = /\b(?:rm|ri|rd|rmdir|del|erase|remove-item)\s+((?:[^-\r\n|;&]*\s)?-{1,2}[\w-]+(?:\s+-{1,2}[\w-]+)*)/gi;
function deletesTree(text) {
  for (const [, run] of text.matchAll(TREE_FLAGS)) {
    const flags = run.split(/\s+/).filter(flag => flag.startsWith("-"));
    // Short flags are clusters of letters (`-rf`); a long flag is a word.
    const letters = flag => (/^-[a-z]+$/i.exec(flag)?.[0] ?? "").slice(1);
    const recursive = flags.some(flag => letters(flag).includes("r") || /^--recursive$/i.test(flag));
    const force = flags.some(flag => letters(flag).includes("f") || /^--force$/i.test(flag));
    if (recursive && force) return true;
  }
  return false;
}

/** The deny and antivirus rules for typed text. Null when none matches. */
function typedTextRules(text, platform) {
  const value = String(text ?? "");
  const joined = joinContinuations(value);
  if (POSIX_DENY.test(joined) || deletesTree(joined) || FORK_BOMB.test(value) || PIPED_SCRIPT.test(joined)) return verdict("deny", "dangerous shell text");
  // The Windows check reads the raw text: backslashes are path separators there.
  if (platform !== "darwin") {
    if (WINDOWS_DENY.test(value)) return verdict("deny", "dangerous Windows command");
    if (WINDOWS_ASK.test(value)) return verdict("confirm", "changes the antivirus protection");
  }
  return null;
}

// ------------------------------------------------------------------ combos
const sets = (...combos) => combos.map(combo => new Set(combo));
const COMBOS = {
  darwin: {
    // Move to Trash, Empty Trash, delete immediately.
    confirm: sets(["cmd", "delete"], ["cmd", "shift", "delete"], ["cmd", "option", "delete"]),
    // Cmd+Delete only moves to the Trash; the other two delete at once.
    permanent: sets(["cmd", "shift", "delete"], ["cmd", "option", "delete"]),
    close: sets(["cmd", "q"], ["cmd", "w"]),
    // Cmd+Return sends in Mail, Messages, Slack; Cmd+Shift+D is Mail's Send.
    send: sets(["cmd", "return"], ["cmd", "shift", "d"]),
    system: [],
    safe: sets(
      ...["a", "c", "v", "x", "z", "f", "l", "t"].map(key => ["cmd", key]),
      ["cmd", "shift", "t"], ["cmd", "shift", "z"], ["cmd", "["], ["cmd", "]"],
      ["shift", "tab"], ["option", "tab"], ["control", "tab"], ["control", "shift", "tab"]
    )
  }
};
COMBOS.win32 = {
  // Shift+Delete bypasses the Recycle Bin: nothing to undo.
  confirm: sets(["shift", "forwarddelete"]),
  permanent: sets(["shift", "forwarddelete"]),
  // Alt+F4, Ctrl+F4, Ctrl+W and Ctrl+Q.
  close: sets(["option", "f4"], ["control", "f4"], ["control", "w"], ["control", "q"]),
  // Ctrl+Enter (Outlook, Gmail, Teams) and Alt+S (Outlook).
  send: sets(["control", "return"], ["option", "s"]),
  // Win+R opens Run; Win+L locks the PC.
  system: sets(["cmd", "r"], ["cmd", "l"]),
  safe: sets(
    ...["l", "t", "f", "c", "a", "z", "r", "tab", "=", "+", "-"].map(key => ["control", key]),
    ["shift", "tab"], ["option", "tab"], ["control", "shift", "tab"], ["control", "shift", "t"]
  )
};
COMBOS.linux = COMBOS.win32;

const isSubset = (part, whole) => [...part].every(key => whole.has(key));

// Keys that act on whatever has keyboard focus: Space and Return press a focused button.
const FOCUS_KEYS = new Set(["return", "space"]);
const SAFE_KEYS = new Set(["up", "down", "left", "right", "tab", "escape", "pageup", "pagedown", "home", "end"]);
const MODIFIER_KEYS = new Set(["cmd", "control", "option", "shift", "fn"]);
// Element commands are gated like the pixel commands they replace; `focus #N`
// only moves keyboard focus, like a move: no risk check.
const CHECK_VERBS = new Set(["click", "double", "drag", "type", "press", "el_press", "el_type", "open"]);
const TEXT_VERBS = new Set(["type", "el_type"]);
const FAST_VERBS = new Set(["el_press", "el_type"]);
const TEXT_FIELD_ROLES = new Set(["textfield", "textarea", "searchfield", "combobox", "securetextfield", "field", "document"]);
const MULTILINE_ROLES = new Set(["textarea", "document"]);
// UIA and AT-SPI names for what macOS calls AXTextField and its neighbours.
const ROLE_ALIASES = { edit: "field", textblock: "text", statictext: "text", hyperlink: "link", tabitem: "tab", menuitem: "menu item" };
// Search boxes and browser address bars, by a word in their name: Return there
// only searches or opens the address.
const SEARCH_FIELD = /search|搜索|查找|address and search|地址和搜索|地址栏|omnibox|urlbar/i;
const MESSAGE_FIELD = /message|comment|reply|消息|留言|评论|回复/i;
// AXTextField and AXSearchField only: a text area is a document, a terminal or
// an editor, and a combo box picks an option from one typed letter.
const FAST_INPUT_ROLES = new Set(["textfield", "searchfield"]);
const TYPED_LINE_CAP = 4000;

// ------------------------------------------------------------- always ask
// What a name means depends on the kind of element that carries it:
// - a cell (a spreadsheet's or a list's content) never asks by its name;
// - text, a heading or an image counts only for signing and paying;
// A link, tab or menu item is named for the page or list it opens, which enters nothing;
// - a text field counts by its own name only; a search or message field never asks by its name;
// - anything else (a button, a checkbox, an unknown role) counts as before.
// A password field asks by its role, whatever it is named.
const CREDENTIAL_NAME = /pass(?:word|code|phrase)?|pwd|credential|login|log[\s-]*in|sign[\s-]*in|signin|auth(?:entication)?|otp|one[\s-]*time[\s-]*code|verification code|2fa|security code|api key|secret|token|密码|口令|凭据|账号|账户|登录|登陆|验证码|动态码|安全码|密钥|パスワード|ログイン|認証|비밀번호|로그인|인증/i;
const SIGNATURE_NAME = /\bsign(?:ature)?\b|\be[- ]?sign\b|\binitials?\b|签名|签署|署名|서명/i;
const PAYMENT_NAME = /\bpay(?:now|ment|ments)?\b|\bbuy\b|purchas|checkout|\border now\b|\bwire\b|\btransfer\b|\bdonate\b|\bsubscribe\b|\brenew\b|billing|credit card|\bcard number\b|\bcvv\b|\bcvc\b|\bexpiry\b|\bamount\b|支付|付款|购买|结账|下单|转账|汇款|订购|续费|充值|银行卡|卡号|信用卡|金额|お支払い|購入|決済|카드|결제|구매|송금/i;
const ALWAYS_ASK_NAMES = [["credentials", CREDENTIAL_NAME], ["signature", SIGNATURE_NAME], ["payment", PAYMENT_NAME]];
const CATEGORY_VERBS = { credentials: "enters credentials", signature: "signs something", payment: "pays" };
// Page and list names that enter nothing: "Payments", "Payment methods",
// "Passwords" and "Login Items" open settings and lists.
const SETTINGS_NOUNS = /^(?:payments?|payment methods?|passwords?|login items?|sign-in options?|security|privacy|billing|subscriptions?|orders?|purchase history|account settings?)$/i;

/** A field that shows dots for its text, or is marked protected. */
export function secureField(element) {
  if (!element) return false;
  const role = elementRole(element);
  const states = JSON.stringify(element.states || []).toLowerCase();
  return role.includes("password") || role.includes("secure") || /password|protected|secure/.test(states) || element.secure === true;
}

const kind = element => ROLE_ALIASES[elementRole(element)] ?? elementRole(element);
const namesOf = element => elementNames(element).join(" ");

/** The always-ask category a name names, by the kind of element that carries it. */
export function alwaysAskCategory(element, { typing = false } = {}) {
  if (!element) return "";
  if (secureField(element)) return "credentials";
  const role = kind(element);
  const names = namesOf(element);
  if (!names || ["cell", "listitem"].includes(role)) return "";
  if (["text", "heading", "image"].includes(role)) {
    return SIGNATURE_NAME.test(names) ? "signature" : PAYMENT_NAME.test(names) ? "payment" : "";
  }
  if (!typing && ["link", "tab", "menu item"].includes(role)) {
    // It only opens its page or list: "Payments", "Password policy" and "Login
    // Items" enter nothing. A page named for paying or signing still asks.
    if (SETTINGS_NOUNS.test(names)) return "";
    return SIGNATURE_NAME.test(names) ? "signature" : PAYMENT_NAME.test(names) ? "payment" : "";
  }
  if (typing) {
    // Typing enters nothing on its own: Return, a send shortcut or a button does that.
    if (TEXT_FIELD_ROLES.has(role) && !SEARCH_FIELD.test(names) && !MESSAGE_FIELD.test(names)) {
      for (const [category, pattern] of ALWAYS_ASK_NAMES) if (pattern.test(names)) return category;
    }
    return "";
  }
  for (const [category, pattern] of ALWAYS_ASK_NAMES) if (pattern.test(names)) return category;
  return "";
}

// ----------------------------------------------------------------- helpers
const commandKeys = command => new Set(
  (command.args?.keys || (command.args?.key && command.args.key !== "all" && command.args.key !== "mouse" ? [command.args.key] : [])).map(unside)
);
// The element an element command carries (the parser keeps it in args.element), else what the action lands on.
const commandElements = (command, targets = []) => (commandElement(command) ? [commandElement(command)] : [...targets]);
const describeTarget = (command, under, targets) => {
  const [element] = commandElements(command, targets);
  if (!element) return under;
  const dialog = elementDialog(element);
  return elementDescribe(element) + (dialog ? ` in dialog ${quote(dialog.slice(0, 200))}` : "");
};
const pressesReturn = command => command.verb === "press" && commandKeys(command).has("return");
/** Whether the line runs: Return goes down (pressed or held), as Ctrl+M or Ctrl+J, or as a line break typed into the field. */
const entersLine = (command, held) => {
  if (command.verb === "press" || command.verb === "hold") {
    const keys = commandKeys(command);
    if (keys.has("return")) return true;
    const down = new Set([...keys, ...[...held].map(unside)]);
    return RETURN_CHORDS.some(chord => isSubset(chord, down));
  }
  if (!TEXT_VERBS.has(command.verb)) return false;
  const text = command.text ?? "";
  // Under a held Control each typed character is a chord: a typed m is Ctrl+M.
  if ([...held].some(key => unside(key) === "control")) return [...text].some(character => ["m", "j", "return"].includes(typedKey(character)));
  return hasLineBreak(text);
};
const pressesFocus = command => command.verb === "press" && commandKeys(command).size === 1 && FOCUS_KEYS.has([...commandKeys(command)][0]);
const firesAtPoint = command => ["click", "double", "drag"].includes(command.verb);
const isCoordinatePointer = command => POINTER.has(command.verb) && !("el" in command.args);

// A new action must not gain background access implicitly.
const BACKGROUND_VERBS = new Set([...GUIDE_VERBS, "el_press", "el_scroll"]);

/** Why the control mode itself refuses the command, or "". */
export function modeRefusal(command, mode) {
  if (mode === "guide" && !GUIDE_VERBS.has(command.verb)) return "Guide mode never acts";
  if (mode === "background" && isCoordinatePointer(command)) {
    return "Background mode acts through the accessibility tree: use an element id (#N), not screen coordinates";
  }
  if (mode === "background" && !BACKGROUND_VERBS.has(command.verb)) {
    return "Background mode only allows press #N and scroll #N for actions: real input and opening apps or links need Drive mode";
  }
  // Windows-MCP resolves these refs to screen coordinates, even without --headed.
  if (mode === "background" && String(commandElement(command)?.ref || "").startsWith("@wmcp:")) {
    return "该控件需要真实鼠标输入，后台模式无法操作";
  }
  return "";
}

export class SafetyGate {
  constructor({ mode = "dry-run", platform = process.platform, confirmations = true, decider, threshold = 0.5, fastPath = true } = {}) {
    if (!CONTROL_MODES.includes(mode)) throw new RangeError(`unknown control mode ${mode}`);
    if (!decider || typeof decider.decide !== "function") throw new TypeError("SafetyGate needs a decider");
    this.mode = mode;
    this.platform = platform;
    this.confirmations = confirmations;
    this.decider = decider;
    this.threshold = threshold;
    this.fastPath = fastPath;
    this.combos = platform === "darwin" ? COMBOS.darwin : COMBOS.win32;
    this.typed = "";
    // Set once the typed line outgrew TYPED_LINE_CAP: its start is gone, so
    // it can no longer be checked as a whole.
    this.overflowed = false;
    this.held = new Set();
  }

  setMode(mode) {
    if (!CONTROL_MODES.includes(mode)) throw new RangeError(`unknown control mode ${mode}`);
    this.mode = mode;
  }

  /** A new task begins: nothing is typed or held. */
  reset() {
    this.typed = "";
    this.overflowed = false;
    this.held.clear();
  }

  /** Keys down for a command, on top of what earlier lines hold. */
  keysDown(command, held = this.held) {
    const keys = new Set([...held].map(unside));
    if (command.verb === "press" || command.verb === "hold") for (const key of commandKeys(command)) keys.add(key);
    return keys;
  }

  _combo(keys) {
    const combo = [...keys].join("+");
    if (this.combos.confirm.some(part => isSubset(part, keys))) return verdict("confirm", `deletes: ${combo}`, { keep: this.combos.permanent.some(part => isSubset(part, keys)) });
    if (this.combos.close.some(part => isSubset(part, keys))) return verdict("confirm", `quits or closes: ${combo}`, { keep: true });
    if (this.combos.send.some(part => isSubset(part, keys))) return verdict("confirm", `sends: ${combo}`);
    if (this.combos.system.some(part => isSubset(part, keys))) return verdict("confirm", `opens Run or locks the PC: ${combo}`);
    return null;
  }

  /** Rules 1 and 2. Null when no rule matches. */
  ruleCheck(command, held = this.held) {
    held = new Set([...held].map(unside));
    if (TEXT_VERBS.has(command.verb)) {
      const text = command.text ?? "";
      const refused = typedTextRules(text, this.platform);
      if (refused) return refused;
      if (hasLineBreak(text)) return verdict("confirm", "multiline text presses Return");
      const chords = [...held].filter(key => CHORD_MODIFIERS.has(key));
      if (chords.length) {
        // Under a held Cmd, Control or Option each typed character is a chord:
        // `hold cmd`, `hold shift`, `type "d"` is Cmd+Shift+D.
        for (const character of text) {
          const key = typedKey(character);
          if (!key) continue;
          const chord = this._combo(new Set([...held, key]));
          if (chord) return chord;
        }
      }
    }
    const keys = this.keysDown(command, held);
    if (keys.size && (command.verb === "press" || !command.args?.modifier || [...keys].some(key => !MODIFIER_KEYS.has(key)))) {
      // A combo fires once a non-modifier key is down with it: holding cmd
      // alone does nothing yet, but cmd joining a held delete repeats as Cmd+Delete.
      return this._combo(keys);
    }
    return null;
  }

  /** Whether rule 3 applies: the command can send, delete, pay or sign in. */
  needsRiskCheck(command) {
    if (!CHECK_VERBS.has(command.verb)) return false;
    if (command.verb === "press") {
      const keys = commandKeys(command);
      return !([...keys].every(key => SAFE_KEYS.has(key)) || this.combos.safe.some(safe => isSubset(safe, keys) && isSubset(keys, safe)));
    }
    return true;
  }

  /** Rule 4: why the action asks whatever the score, or "". */
  floor(command, under = "", targets = []) {
    if (under && risky(under)) return `target is ${under}`;
    for (const element of commandElements(command, targets)) {
      if (elementNames(element).some(name => risky(name))) return `target is ${elementDescribe(element)}`;
      const dialog = elementDialog(element);
      if (dialog && risky(dialog) && !BACKS_OUT.test(elementName(element))) {
        return `target is ${elementDescribe(element)} in dialog ${quote(dialog.slice(0, 80))}`;
      }
    }
    return "";
  }

  /** Why the action asks even with confirmations off, or "". */
  alwaysAsk(command, under = "", targets = [], screen = []) {
    const elements = commandElements(command, targets);
    for (const element of elements) {
      const category = alwaysAskCategory(element, { typing: TEXT_VERBS.has(command.verb) });
      if (category) return `${CATEGORY_VERBS[category]}: ${elementDescribe(element)}`;
    }
    if (!elements.length && under) {
      for (const [category, pattern] of ALWAYS_ASK_NAMES) if (pattern.test(under)) return `${CATEGORY_VERBS[category]}: ${under}`;
    }
    // Emptying a bin is a delete, and deletes always ask: a button that names
    // the bin it empties asks on its own name, and a short "Empty" asks when
    // the bin is named around it or on screen. Without an element table, the
    // text under the point stands in for the element.
    const underText = typeof under === "string" ? under.trim() : "";
    for (const element of underText ? [...elements, { role: "text", title: underText }] : elements) {
      const name = elementName(element);
      if (emptiesBin(name)) return `deletes: ${elementDescribe(element)}`;
      if (emptyLabel(name) && (namesBin(elementDialog(element) || element.ancestor || "", false)
        || screen.some(other => namesBin(elementName(other), true)))) return `deletes: ${elementDescribe(element)}`;
    }
    return "";
  }

  /** The fast path's reason, or null when the line takes the normal path. */
  fastAllow(command, held = this.held) {
    if (!this.fastPath || !FAST_VERBS.has(command.verb) || held.size) return null;
    const element = commandElement(command);
    const role = kind(element);
    if (!FAST_INPUT_ROLES.has(role) || secureField(element) || elementDialog(element)) return null;
    const names = elementNames(element);
    // A risk word, a credential, payment or signature name, or digits in the
    // name (a card, a phone or a one-time code field) take the normal path.
    if (!names.length || names.some(name => risky(name) || alwaysAskCategory({ role, title: name }) || /\d/.test(name))) return null;
    if (command.verb === "el_type") {
      const text = command.text ?? "";
      // One plain line that does not read like a card number or a secret: no
      // line break, no control or format character.
      if (!text || text.length > TYPED_LINE_CAP || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text) || typedKind(text, names.join(" ")) !== "text") return null;
    }
    return `ordinary text field${command.verb === "el_type" ? ", one plain line" : ""}`;
  }

  /** Rule 3: the risk score (0..1, or null when unusable), with the decider's time and backend. */
  async risk(command, { frame = null, context = "", under = "", targets = [] } = {}) {
    const text = [
      `Action: ${describeCommand(command)}`,
      `Target: ${describeTarget(command, under, targets) || "unknown"}`,
      `Task: ${context || "(no task text: a direct command)"}`
    ].join("\n");
    const startedAt = performance.now();
    let answers;
    try {
      answers = await this.decider.decide([QUESTIONS.risk(5)], { text, images: frame ? [frame] : [] });
    } catch (error) {
      if (!(error instanceof MalformedDecision)) throw error;
      // The backend answered with nothing usable: fail closed.
      return { score: null, ms: performance.now() - startedAt, backend: `malformed:${this.decider.name}` };
    }
    // The answer names the backend that actually spoke (a fallback, not the one that timed out).
    const answer = answers.find(item => item.name === "risk");
    return { score: normalizedScore(answer, 5), ms: performance.now() - startedAt, backend: answer?.backend || this.decider.name };
  }

  /** The rules' verdict (null: no rule matched) and the risk check. */
  async _checked(command, refused, { frame, context, under, targets, held, allowFast, untasked }) {
    if (refused === null && this.needsRiskCheck(command)) {
      const fast = allowFast ? this.fastAllow(command, held) : null;
      if (fast !== null) return verdict("allow", `fast path: ${fast}`, { decisionMs: 0, backend: "fast path", fast: true });
      const { score, ms, backend } = await this.risk(command, { frame, context, under, targets });
      let floor = this.floor(command, under, targets);
      if (!floor && pressesFocus(command) && !commandElement(command) && !targets.length && !under) floor = "the focused element is unknown";
      if (!floor && pressesReturn(command)) {
        // Return in a chat composer sends, and a low score let it run. It asks
        // like unknown focus does, unless the field is a search or address field.
        const field = commandElements(command, targets).find(element => TEXT_FIELD_ROLES.has(kind(element)) && !SEARCH_FIELD.test(namesOf(element)));
        if (field) floor = `the focused element is ${elementDescribe(field)}, where Return may send`;
      }
      if (!floor && untasked && firesAtPoint(command) && !targets.length && !under && this.decider.textOnly) {
        // The offline check scores a pixel line by its target element, or else
        // by the task's words. A direct command has neither without an element table.
        floor = "the target is unknown and a direct command has no task to check it against";
      }
      if (score === null) return verdict("confirm", `no usable risk score: ${backend}`, { decisionMs: ms, backend });
      if (score >= this.threshold) return verdict("confirm", `risk ${score.toFixed(2)} >= ${this.threshold}`, { risk: score, decisionMs: ms, backend });
      if (floor) return verdict("confirm", floor, { risk: score, decisionMs: ms, backend });
      return verdict("allow", "", { risk: score, decisionMs: ms, backend });
    }
    return refused ?? verdict("allow");
  }

  /**
   * Rules + risk score, no user interaction. Safe to run concurrently for
   * several streamed commands so risk latency overlaps model writing.
   *
   * `targets`: the table elements the action lands on (under a pixel click, or
   * with keyboard focus for Space and Return); element commands carry their
   * own. `under`: the same as plain text. `screen`: every element of this
   * turn's table. `untasked`: a direct command with no task text behind it.
   */
  async assess(command, { frame = null, context = "", under = "", targets = [], held = this.held, allowFast = true, untasked = false, screen = [] } = {}) {
    // Only a parsed command reaches the rules. A rejected or missing line must
    // never fall through to the default verdict, which is to allow.
    if (command?.kind !== "command") return verdict("deny", "not a command the parser accepted");
    // Typed characters are read here, at the last moment, onto a copy of the
    // command; the verdict never carries them.
    command = withText(command);
    const refused = this.ruleCheck(command, held);
    if (refused?.action === "deny") return refused;
    const refusal = modeRefusal(command, this.mode);
    if (refusal) return verdict("deny", refusal);
    // Credentials, signatures and payments ask whatever the score, the fast
    // path or the confirmations setting.
    const always = this.alwaysAsk(command, under, targets, screen);
    if (always) return verdict("confirm", `always asks: ${always}`, { force: true });
    // Text that moves focus with Tab, or breaks a line then goes on, ends up
    // in a field nobody named: it asks whatever the confirmations setting.
    const text = command.text ?? "";
    const elements = commandElements(command, targets);
    const multiline = elements.length > 0 && elements.every(element => MULTILINE_ROLES.has(kind(element)));
    const sensitive = [...screen, ...elements].some(element => ["credentials", "payment"].includes(alwaysAskCategory(element)));
    const unread = TEXT_VERBS.has(command.verb)
      && (/[\t\x1b][^\t\x1b]/.test(text) || (!multiline && /[\r\n\u2028\u2029][^\r\n\u2028\u2029]/.test(text) && (this.platform === "darwin" || sensitive)));
    const checked = await this._checked(command, refused, { frame, context, under, targets, held, allowFast: allowFast && !unread, untasked });
    if (unread && checked.action !== "deny") {
      return checked.action === "allow"
        ? verdict("confirm", "always asks: the text moves focus and goes on into a field nobody named", { risk: checked.risk, decisionMs: checked.decisionMs, backend: checked.backend, force: true })
        : { ...checked, force: true };
    }
    return checked;
  }

  /**
   * Runs in command order after `assess`. A line assessed before earlier
   * holds ran is checked again against the keys held now. With confirmations
   * off, only what quits, closes or deletes for good (`keep`) and credentials,
   * signatures and payments (`force`) ask; deny rules still hold.
   */
  orderedVerdict(command, assessed, held = this.held) {
    if (command?.kind !== "command") return assessed?.action === "deny" ? assessed : verdict("deny", "not a command the parser accepted");
    command = withText(command);
    let result = assessed;
    if (result.action !== "deny") {
      const again = this.ruleCheck(command, held);
      if (again?.action === "deny" || (again?.action === "confirm" && (result.action === "allow" || (again.keep && !result.keep && !result.force)))) {
        result = verdict(again.action, again.reason, { keep: again.keep, risk: result.risk, decisionMs: result.decisionMs, backend: result.backend });
      }
    }
    const line = this.lineCheck(command, held);
    if (line && result.action !== "deny" && (line.action === "deny" || result.action === "allow")) {
      // Escalate only: a Return runs the whole line typed before it.
      result = verdict(line.action, line.reason, { risk: result.risk, decisionMs: result.decisionMs, backend: result.backend });
    }
    if (result.action === "allow" && result.fast && held.size) {
      // The fast path was granted with nothing held; a key held now makes a
      // chord the decider never saw: fail closed.
      result = verdict("confirm", "a key or mouse button is held (fast path withdrawn)", { decisionMs: result.decisionMs, backend: result.backend });
    }
    if (result.action === "confirm" && !this.confirmations && !result.force && !result.keep) {
      return verdict("allow", `${result.reason} (confirmations off)`, { risk: result.risk, decisionMs: result.decisionMs, backend: result.backend });
    }
    return result;
  }

  /**
   * On a line that runs what was typed, the typed-text rules on the whole line
   * typed since the last Return (with this line's own text when it types), so a
   * command typed in pieces is checked again as one. History recall and
   * aliases are not read. Null when the rules have nothing to add. Reads
   * `typed` only, so calling it twice is the same.
   */
  lineCheck(command, held = this.held) {
    if (!entersLine(command, held) || !(this.typed || this.overflowed)) return null;
    // Typed characters are a chord under a held Cmd, Control or Option, not text.
    const text = TEXT_VERBS.has(command.verb) && !chordsHeld(held) ? command.text ?? "" : "";
    const line = typedTextRules(this.typed + text, this.platform);
    if (line) return verdict(line.action, `${line.reason} (whole typed line)`);
    if (this.overflowed) return verdict("confirm", `the typed line is over ${TYPED_LINE_CAP} characters, too long to check`);
    return null;
  }

  /** Rules, score and the ordered verdict in one call. */
  async check(command, options = {}) {
    const assessed = await this.assess(command, options);
    return this.orderedVerdict(command, assessed, options.held ?? this.held);
  }

  /** Call after a line ran: remember what was typed, and what is held down. */
  track(command) {
    command = withText(command);
    this._trackLine(command, this.held);
    if (command.verb === "hold") this.held.add(unside(command.args.key));
    if (command.verb === "release") {
      if (command.args.key === "all") this.held.clear();
      else this.held.delete(unside(command.args.key));
    }
  }

  /** The line typed since the last Return, after a line that ran (command order). */
  _trackLine(command, held) {
    let line = null;
    if (TEXT_VERBS.has(command.verb) && !chordsHeld(held)) {
      line = this.typed + (command.text ?? "");
      // A line break in it ran what came before: only the rest still waits.
      const rest = afterLineBreak(line);
      if (rest !== null) {
        line = rest;
        this.overflowed = false;
      }
    } else if (entersLine(command, held)) {
      if (!this.typed.endsWith("\\")) {
        this.typed = "";
        this.overflowed = false;
        return;
      }
      line = this.typed + "\n"; // a backslash continues the line
    } else if (command.verb === "press" && commandKeys(command).size === 1 && commandKeys(command).has("delete")) {
      line = this.typed.slice(0, -1); // Backspace takes back a character
    } else {
      // A click, a scroll or a focus change leaves the typed line waiting in its field.
      return;
    }
    if (line.length > TYPED_LINE_CAP) {
      line = line.slice(-TYPED_LINE_CAP);
      this.overflowed = true;
    }
    this.typed = line;
  }
}
