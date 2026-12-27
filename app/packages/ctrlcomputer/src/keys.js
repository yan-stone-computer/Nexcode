// Key names, aliases and chords for line commands.
//
// The canonical names are freefall's (themselves macOS virtual-key names) so a
// plan reads the same on every platform; `kernelKeys` translates them into the
// names the control kernel sends (ctrl, alt, win, enter, esc...).
//
// Design ported from freefall (https://github.com/walidboulanouar/freefall),
// MIT License, Copyright (c) 2026 Freefall contributors.

const LETTERS = "abcdefghijklmnopqrstuvwxyz".split("");
const DIGITS = "0123456789".split("");
const PUNCTUATION = ["=", "+", "-", "]", "[", "'", ";", "\\", ",", "/", ".", "`"];
const NAMED = [
  "return", "tab", "space", "delete", "escape", "forwarddelete", "home", "end", "pageup", "pagedown",
  "left", "right", "down", "up", "help", "capslock",
  "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
  "volumeup", "volumedown", "mute"
];
const MODIFIER_NAMES = ["cmd", "shift", "option", "control", "fn", "rightcmd", "rightshift", "rightoption", "rightcontrol"];

export const KEYS = new Set([...LETTERS, ...DIGITS, ...PUNCTUATION, ...NAMED, ...MODIFIER_NAMES]);
export const MODIFIERS = new Set(MODIFIER_NAMES);
// Cmd, Control and Option turn each typed character into a chord; Shift and Fn do not.
export const CHORD_MODIFIERS = new Set(["cmd", "control", "option"]);

const ALIASES = Object.freeze({
  command: "cmd", meta: "cmd", super: "cmd", win: "cmd", "⌘": "cmd", rightwin: "rightcmd",
  rightalt: "rightoption", rightctrl: "rightcontrol",
  alt: "option", opt: "option", "⌥": "option",
  ctrl: "control", ctl: "control", "⌃": "control",
  "⇧": "shift",
  enter: "return", ret: "return", "↩": "return",
  esc: "escape",
  backspace: "delete", bksp: "delete",
  del: "forwarddelete",
  pgup: "pageup", pgdn: "pagedown", page_up: "pageup", page_down: "pagedown",
  arrowleft: "left", arrowright: "right", arrowup: "up", arrowdown: "down",
  spacebar: "space",
  minus: "-", equal: "=", equals: "=", comma: ",", period: ".", slash: "/",
  backslash: "\\", semicolon: ";", quote: "'", backtick: "`", grave: "`", plus: "+"
});

// Canonical name -> what the kernel's key backend understands.
const KERNEL_NAMES = Object.freeze({
  cmd: "win", rightcmd: "win",
  control: "ctrl", rightcontrol: "ctrl",
  option: "alt", rightoption: "alt",
  rightshift: "shift",
  return: "enter", escape: "esc",
  // Canonical "delete" is Backspace (macOS Delete); "forwarddelete" is the Delete key.
  delete: "backspace", forwarddelete: "delete"
});

/** The canonical key name, or null when the key is unknown. */
export function normalizeKey(name, platform = process.platform) {
  const key = String(name ?? "").trim().toLowerCase();
  if (!key) return null;
  if (key.length === 1 && KEYS.has(key)) return key;
  // On Windows the Delete key is forward delete, while Backspace stays its own key.
  if (platform === "win32" && key === "delete") return "forwarddelete";
  const canonical = ALIASES[key] ?? key;
  return KEYS.has(canonical) ? canonical : null;
}

/** `"cmd+shift+t"` -> `["cmd", "shift", "t"]`; null when any key is unknown. */
export function parseCombo(combo, platform) {
  const text = String(combo ?? "").trim();
  if (text === "+") return null;
  let parts = text.replace(/\s+/g, "").split("+");
  // "cmd++" means cmd and "+": an empty trailing part stands for the plus key.
  if (parts.length && parts.at(-1) === "" && text.endsWith("++")) parts = [...parts.slice(0, -2), "+"];
  const keys = [];
  for (const part of parts) {
    if (!part) return null;
    const key = normalizeKey(part, platform);
    if (key === null) return null;
    keys.push(key);
  }
  return keys.length ? keys : null;
}

/** Canonical names joined for the kernel: `["cmd", "shift", "t"]` -> `"win+shift+t"`. */
export function kernelKeys(keys) {
  return keys.map(key => KERNEL_NAMES[key] ?? key).join("+");
}

/** The letter a printable character types, for reading a chord a typed line makes. */
export function typedKey(character) {
  return character === "\n" || character === "\r" ? "return"
    : character === "\t" ? "tab"
      : normalizeKey(character);
}
