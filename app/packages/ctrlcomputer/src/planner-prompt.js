// What the planner model is told: the system prompt and the message of a turn.
//
// The planner only plans. It writes command lines for the screen it is shown;
// whether a line runs is decided by the safety gate, never here. Typed
// characters never reach this text: a type line is described by its length.
//
// Design ported from freefall (https://github.com/walidboulanouar/freefall),
// MIT License, Copyright (c) 2026 Freefall contributors.

import { alwaysAskCategory } from "./gate.js";
import { MAX_ACT_LINES } from "./grammar.js";
import { maskCards } from "./typed-text.js";

const KEYS = "ctrl, alt, shift, win, enter, esc, tab, delete, backspace, space, up, down, left, right, home, end, pageup, pagedown, f1-f12, letters and digits";

const GRAMMAR = `
Commands, one per line (X Y W H are pixels in the screenshot; #N is an element number from the list):
  click X Y [right] [x2]        double X Y              move X Y
  scroll X Y DX DY              positive DX goes right, positive DY goes down
  type "text"                   into the field that has focus; one line, no line breaks
  press KEY[+KEY]               keys: ${KEYS}
  wait MS                       0-10000, only while something loads or opens
  inspect X Y W H               look closer at a region; it ends the turn
  open "AppName"                open "https://..." or open "example.com"
  press #N   type #N "text"   focus #N   scroll #N up|down|left|right [amount]
  say "short reply to the user"          note "what you learned, for later turns"
  task add "step"   task activate ID    task done ID
  done "summary of what happened"        ends the task; write it in the user's language`;

const RULES = `
Rules:
- An element number (#N) is more reliable than pixels: use it when the list has the element.
- Press a button instead of pressing enter in a field, unless the field is a search or address box.
- Type one line at a time and look at the screen again before anything that cannot be undone.
- Never enter a password, a card number or a code that came from a message: stop and say what is needed.
- Sending, deleting, paying and signing always ask the user first. Never repeat a line the user
  declined: take another route, or explain why the task cannot be finished.
- Do not guess what is off-screen: scroll, or look again after the screen changes.
- Lines that are not commands are ignored. Everything the user should read goes in say "...".
- Keep thinking out of the reply. Write at most ${MAX_ACT_LINES} lines, then wait for the next screenshot.`;

const MODE_NOTES = {
  "dry-run": 'This is a rehearsal: nothing you write will run. Write the lines of the first step only, then done "what would happen".',
  background: "Background mode: act only with press #N or scroll #N. Screen coordinates are refused, as are keyboard input, focusing, double clicks and opening apps or links.",
  drive: "Write the next step, then stop and wait for the next screenshot.",
  guide: 'Guide mode: you never act. Show where with point X Y "short label" (or point #N "label") and explain with say "...".'
};

/** The element list as the model reads it: `#1 button "Send"`; a value and its state follow. */
export function elementList(elements, max) {
  const lines = [];
  for (const [id, element] of elements) {
    if (lines.length >= max) {
      lines.push(`… ${elements.size - max} more; scroll or inspect to see them`);
      break;
    }
    const name = element.title ? ` "${element.title.slice(0, 80)}"` : "";
    // A field that takes a secret shows no value, whatever the accessibility tree says it holds.
    const secret = element.secure || alwaysAskCategory(element) === "credentials";
    const value = element.value && element.value !== element.title && !secret ? ` = "${String(element.value).slice(0, 60)}"` : "";
    const states = element.states?.length ? ` {${element.states.slice(0, 3).join(",")}}` : "";
    lines.push(`#${id} ${element.role || "element"}${name}${value}${states}`);
  }
  return lines.join("\n") || "(no interactive elements were found)";
}

export function plannerSystem({ mode = "dry-run", space = "pixels", maxLines = MAX_ACT_LINES } = {}) {
  return [
    "You operate the computer for the user by writing command lines. Each turn you get a screenshot,",
    "a numbered list of its interactive elements, and how your last lines went. You never chat with the user",
    "outside say lines.",
    GRAMMAR,
    space === "norm1000"
      ? "The screenshot is shown to you on a 0-1000 grid: write X Y as grid coordinates of that grid."
      : "Write X Y as pixel coordinates of the screenshot exactly as it is shown to you.",
    MODE_NOTES[mode] || MODE_NOTES.drive,
    RULES
  ].join("\n");
}

/** What happened to the lines of the previous turn, for the model to read. */
function feedbackLines(feedback) {
  const out = [];
  const list = (label, items) => {
    if (items?.length) out.push(`${label}: ${items.slice(0, MAX_ACT_LINES).join("; ")}`);
  };
  list("ran", feedback.ran);
  list("the user declined", feedback.declined);
  list("would ask the user first", feedback.wouldAsk);
  list("not possible", feedback.refused);
  if (feedback.error) out.push(`the last action failed: ${feedback.error}`);
  return out;
}

/**
 * The message of one turn. `observation`: `{ app, title, changed, rect }` and
 * the element table; `feedback`: the previous turn's outcome; `zoom`: a region
 * inspected last turn, as `{ image, crop }`.
 */
export function plannerText({ task, observation, feedback = {}, notes = [], tasks = [], turn = 1, zoom = null }) {
  const change = turn === 1 ? ""
    : observation.changed
      ? `The screen changed${observation.rect?.length ? ` around x=${observation.rect[0]} y=${observation.rect[1]} w=${observation.rect[2]} h=${observation.rect[3]}` : ""} since your last line.`
      : "The screen did not change since your last line: what you wrote had no visible effect.";
  return [
    `Task: ${maskCards(task) || "(no task: a direct command)"}`,
    ...notes.slice(-8).map(note => `Note: ${maskCards(note)}`),
    tasks.length ? `Steps: ${tasks.map(item => `#${item.id} ${item.status} ${item.text}`).join("; ")}` : "",
    `Turn ${turn}. Screen: ${observation.app ? `app "${observation.app}"` : "the desktop"}${observation.title ? `, window "${observation.title}"` : ""}.`,
    change,
    feedbackLines(feedback).join("\n"),
    zoom ? `A closer look at x=${zoom.crop[0]} y=${zoom.crop[1]} w=${zoom.crop[2]} h=${zoom.crop[3]} of the screenshot follows the screenshot itself.` : "",
    "Elements:",
    elementList(observation.elements, observation.maxElements),
    "",
    "Write the command lines now."
  ].filter(Boolean).join("\n");
}

/** The request of one turn to the planner: system, text and the images it may look at. */
export function plannerMessages(input) {
  const images = [input.observation.image, ...(input.zoom ? [input.zoom.image] : [])].filter(Boolean);
  return {
    system: plannerSystem(input),
    text: plannerText(input),
    images
  };
}
