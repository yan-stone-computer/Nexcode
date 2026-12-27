// Typed text stays in memory for the running plan only.
//
// Logs, receipts and run events keep a length and a kind, never the
// characters: a password, a card number or a reply the model typed is not ours
// to persist. A command carries `typed: { id, chars, kind }`; whoever is about
// to type it fetches the characters with `typedText(id)`, and the gate reads
// them with the same call.
//
// Design ported from freefall (https://github.com/walidboulanouar/freefall),
// MIT License, Copyright (c) 2026 Freefall contributors.

import { AsyncLocalStorage } from "node:async_hooks";

let sequence = 0;
const plans = new AsyncLocalStorage();
const standalone = new Map();
const memory = () => plans.getStore() ?? standalone;

// A stopped plan must also forget parsed lines it never dispatched, without
// deleting text belonging to another plan waiting for approval.
export async function withTypedScope(work) {
  const entries = new Map();
  try {
    return await plans.run(entries, work);
  } finally {
    entries.clear();
  }
}

// Field names that take a secret: read from the element the text goes into.
// A user name or a sign-in button is the gate's business (always-ask), not a kind.
const SECRET_FIELD = /pass|pwd|secret|token|credential|otp|2fa|pin\b|密码|口令|凭据|密钥|验证码|动态码|安全码/i;

/** `password`, `card` or `text`: what the characters look like, given where they go. */
export function typedKind(text, hint = "") {
  if (typeof hint === "string" && SECRET_FIELD.test(hint)) return "password";
  const digits = String(text).replace(/[\s-]/g, "");
  if (/^\d{13,19}$/.test(digits)) return "card";
  return "text";
}

/** Keep `text` for this plan and return what may be logged about it. */
export function rememberTyped(text, hint = "") {
  const id = `typed-${++sequence}`;
  const value = String(text ?? "");
  const entry = { id, chars: [...value].length, kind: typedKind(value, hint), createdAt: Date.now() };
  memory().set(id, value);
  return entry;
}

/** The characters behind a `typed` entry, or "" once they were forgotten. */
export function typedText(entry) {
  const id = typeof entry === "string" ? entry : entry?.id;
  return memory().get(id) ?? "";
}

/** The log-safe form of a `typed` entry. */
export function describeTyped(entry) {
  if (!entry) return "";
  return `[typed ${entry.chars} chars: ${entry.kind}]`;
}

export function forgetTyped(entry) {
  memory().delete(typeof entry === "string" ? entry : entry?.id);
}

/** The plan ended: nothing typed is needed any more. */
export function forgetAllTyped() {
  memory().clear();
}

// Long card numbers in a line that will be shown back to the model or the user.
const CARD_NUMBER = /\b\d(?:[ -]?\d){12,18}\b/g;

/** A copy of `text` with anything that reads like a card number blanked out. */
export function maskCards(text) {
  return String(text ?? "").replace(CARD_NUMBER, value => `[${[...value].length} digits]`);
}
