// The plan loop: look at the screen, let the planner write command lines while
// it streams, run through the safety gate every line that was accepted, do what
// was allowed in order, then look again. Until the planner says done, the user
// stops it, a rule denies a line, or a limit is reached.
//
//   observe     a semantic snapshot (the element table) and a screenshot
//   plan        the model writes lines; each starts its risk check at once
//   gate        in line order: the rules, the score, the user's confirmation
//   act         only outside dry-run; Guide mode never gets here
//   feedback    the snapshot after the actions: did the screen change?
//
// Nothing typed is ever written down: events carry a line as the parser made
// it (a length and a kind), never the characters, and neither does the text
// sent to the planner.
//
// Design ported from freefall (https://github.com/walidboulanouar/freefall),
// MIT License, Copyright (c) 2026 Freefall contributors.

import { alwaysAskCategory, CONTROL_MODES, modeRefusal, secureField } from "./gate.js";
import { ChangeGate } from "./frames.js";
import { describeCommand, kernelInput, LineParser, MAX_ACT_LINES, MAX_WAIT_MS, parseAll } from "./grammar.js";
import { decodePngGray } from "./png.js";
import { plannerMessages } from "./planner-prompt.js";
import { maskCards, withTypedScope } from "./typed-text.js";
import { createTiming } from "./timing.js";

export const PLAN_LIMITS = Object.freeze({
  maxTurns: 12,
  // One turn carries at most this many lines; the rest of the reply is not read.
  maxLines: MAX_ACT_LINES,
  // Element numbers the planner is shown, and the table the parser accepts.
  maxElements: 120,
  // After an action: give the app this long to react before looking again.
  responseWaitMs: 1500,
  // The user may decline this many times before the plan gives up.
  maxDeclines: 3,
  maxNotes: 20
});
export const PLAN_STATUSES = Object.freeze(["done", "denied", "stopped", "limit", "no-command", "failed"]);

const TEXT_VERBS = new Set(["type", "el_type"]);
const FOCUS_KEYS = new Set(["return", "space"]);

/**
 * The element table of a turn: `#N` -> what the planner and the gate need to
 * know about it. `semantic.refs` come from the control kernel; `visual` gives
 * the display bounds, to place an element's screen bounds on the screenshot.
 */
export function buildElements(semantic, visual, max = PLAN_LIMITS.maxElements) {
  const table = new Map();
  table.table = semantic?.revision || null;
  const display = visual?.display;
  const refs = Array.isArray(semantic?.refs) ? semantic.refs : [];
  const scaleX = display?.width && visual?.width ? visual.width / display.width : 0;
  const scaleY = display?.height && visual?.height ? visual.height / display.height : 0;
  refs.slice(0, max).forEach((item, index) => {
    const states = Array.isArray(item.states) ? item.states.map(String) : [];
    const b = item.bounds;
    const placed = b && scaleX && scaleY && [b.x, b.y, b.width, b.height].every(value => Number.isFinite(Number(value)));
    const element = {
      ref: item.ref,
      role: item.role || "element",
      title: typeof item.name === "string" ? item.name.trim() : "",
      value: "",
      states,
      actions: Array.isArray(item.actions) ? item.actions : [],
      enabled: !states.some(state => /disabled|unavailable/i.test(state))
    };
    if (placed) {
      element.bounds = {
        x: (Number(b.x) - display.x) * scaleX,
        y: (Number(b.y) - display.y) * scaleY,
        width: Number(b.width) * scaleX,
        height: Number(b.height) * scaleY
      };
    }
    element.secure = item.secure === true || secureField(element);
    if (alwaysAskCategory(element) !== "credentials") element.value = String(item.value ?? "");
    table.set(index + 1, element);
  });
  return table;
}

const area = element => element.bounds.width * element.bounds.height;

/** The elements containing a screenshot point, the smallest (most specific) first. */
export function underPoint(screen, x, y) {
  return screen
    .filter(element => {
      const b = element.bounds;
      return b && x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height;
    })
    .sort((a, b) => area(a) - area(b))
    .slice(0, 4);
}

/** The elements that have keyboard focus. */
export const focusedElements = screen => screen.filter(element => element.states.some(state => /focus/i.test(state)));

/** What may be written about a verdict: no typed characters ever ride along. */
const publicVerdict = ({ action, reason, risk, backend, decisionMs, fast, force, keep }) =>
  ({ action, reason, risk, backend, decisionMs: decisionMs === null ? null : Math.round(decisionMs), fast, force, keep });

export function createPlan({
  kernel, planner, gate, confirm = null, mode = "dry-run", platform = process.platform,
  limits = {}, onEvent = () => {}, signal = null, space = "pixels", clock = () => performance.now() / 1000
} = {}) {
  if (!kernel) throw new TypeError("createPlan needs a kernel");
  if (typeof planner?.stream !== "function") throw new TypeError("createPlan needs a planner with a stream() function");
  if (!gate || typeof gate.assess !== "function") throw new TypeError("createPlan needs a safety gate");
  if (!CONTROL_MODES.includes(mode)) throw new RangeError(`unknown control mode ${mode}`);
  const cap = { ...PLAN_LIMITS, ...limits };
  const changeGate = new ChangeGate();
  const emit = event => onEvent(event);
  const aborted = () => signal?.aborted === true;

  /** Wait `ms`, or until the plan is stopped. */
  const pause = ms => new Promise(resolve => {
    if (aborted() || !(ms > 0)) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });

  /** The risk check of one line, started as soon as the line is parsed. */
  async function check(command, observation, task) {
    const point = Number.isFinite(command.args?.x) && Number.isFinite(command.args?.y);
    const hits = point ? underPoint(observation.screen, command.args.x, command.args.y) : [];
    const focusKey = command.verb === "press" && command.args.keys.length === 1 && FOCUS_KEYS.has(command.args.keys[0]);
    const targets = command.args.el !== undefined ? [] : hits.length ? hits : focusKey ? focusedElements(observation.screen) : [];
    // Without an element there, what the point lands on is at least this text.
    const under = hits[0] ? [hits[0].title, hits[0].value].filter(Boolean).join(" ") : "";
    try {
      return await gate.assess(command, { frame: observation.image, context: task, under, targets, screen: observation.screen, untasked: !task });
    } catch (error) {
      // The decider could not be asked at all: the line asks, it never runs on its own.
      return { action: "confirm", reason: `the safety check could not run: ${error?.message || error}`, risk: null, decisionMs: null, backend: "", fast: false, force: true, keep: false };
    }
  }

  /** say, note, task, wait and done: the plan handles them; nothing reaches the system. */
  async function control(command, state, turn) {
    const args = command.args;
    switch (command.verb) {
      case "wait":
        if (mode !== "dry-run") await pause(Math.min(Number(args.ms) || 0, MAX_WAIT_MS));
        return false;
      case "say":
        state.said.push(args.text);
        emit({ type: "plan.say", turn, text: args.text });
        return false;
      case "note":
        state.notes = [...state.notes, args.text].slice(-cap.maxNotes);
        return false;
      case "task": {
        if (args.op === "add") {
          const task = { id: (state.tasks.at(-1)?.id || 0) + 1, text: args.text, status: "pending" };
          state.tasks.push(task);
          emit({ type: "plan.task", turn, op: "add", id: task.id, text: task.text });
        } else {
          const task = state.tasks.find(item => item.id === args.id);
          if (task) task.status = args.op === "done" ? "done" : "active";
          emit({ type: "plan.task", turn, op: args.op, id: args.id, found: Boolean(task) });
        }
        return false;
      }
      case "done":
        state.status = "done";
        state.summary = args.text;
        return true;
      default:
        return false;
    }
  }

  /**
   * Run the lines of one turn in order. Returns false once the plan is over
   * (done, denied or stopped); true when the planner should see the screen again.
   */
  async function dispatch(items, observation, state, turn) {
    const feedback = state.feedback = { ran: [], declined: [], wouldAsk: [], refused: [], error: "" };
    // Risk latency overlaps the rest of the reply: every check starts now.
    const checks = items.map(item => item.kind === "command" ? check(item, observation, state.task) : null);
    const refuse = (line, reason) => {
      emit({ type: "plan.refused", turn, line, reason });
      feedback.refused.push(`${line} (${reason})`);
    };
    for (const [index, item] of items.entries()) {
      if (aborted()) {
        state.status = "stopped";
        state.summary ||= "stopped before it finished";
        return false;
      }
      if (item.kind !== "command") {
        refuse(item.raw, item.reason);
        return true;
      }
      const command = item;
      const line = describeCommand(command);
      emit({ type: "plan.line", turn, index, verb: command.verb, line });
      if (await control(command, state, turn)) return false;
      if (["say", "note", "task", "wait"].includes(command.verb)) continue;

      const refusal = modeRefusal(command, mode);
      if (refusal) {
        refuse(line, refusal);
        return true;
      }
      const mapped = kernelInput(command, { frameId: observation.frameId, width: observation.width, height: observation.height });
      if (!mapped.supported) {
        refuse(line, mapped.reason);
        return true;
      }
      if (mapped.show) {
        state.shown.push(mapped.show);
        emit({ type: "plan.show", turn, line, ...mapped.show });
        continue;
      }
      if (mapped.observe) {
        // A closer look ends the turn: the next reply sees the region.
        const looked = await kernel.zoom({ frameId: observation.frameId, region: mapped.observe.region });
        state.zoom = looked;
        emit({ type: "plan.inspect", turn, line, region: mapped.observe.region });
        return true;
      }

      let verdict;
      try {
        verdict = gate.orderedVerdict(command, await checks[index], gate.held);
      } catch (error) {
        verdict = { action: "confirm", reason: `the safety check could not run: ${error?.message || error}`, risk: null, decisionMs: null, backend: "", fast: false, force: true, keep: false };
      }
      emit({ type: "plan.verdict", turn, line, ...publicVerdict(verdict) });
      if (verdict.action === "deny") {
        state.status = "denied";
        state.summary = `stopped without running anything more: ${verdict.reason}`;
        return false;
      }
      if (verdict.action === "confirm") {
        emit({ type: "plan.confirm", turn, line, reason: verdict.reason, rehearsal: mode === "dry-run" });
        if (mode === "dry-run") {
          feedback.wouldAsk.push(line);
        } else {
          // With nobody to ask, the answer is no.
          const answer = typeof confirm === "function" ? await confirm({ command, verdict, turn, line }) : "reject";
          // The trail says what the user decided, so a declined line never still reads as waiting.
          const approved = answer === "approve" && !aborted();
          emit({ type: "plan.decided", turn, line, decision: approved ? "approve" : "reject" });
          if (!approved) {
            state.declines += 1;
            feedback.declined.push(line);
            if (state.declines >= cap.maxDeclines || aborted()) {
              state.status = "stopped";
              state.summary = "the user did not allow the next step";
              return false;
            }
            return true;
          }
          // The user's thinking time belongs to no clock.
          state.timing.lap("confirmation");
        }
      }
      if (mode !== "dry-run") {
        if (aborted()) {
          state.status = "stopped";
          state.summary ||= "stopped before it ran";
          return false;
        }
        const startedAt = performance.now();
        let result = null;
        try {
          result = await kernel.act(mapped.input);
        } catch (error) {
          result = { ok: false, error: error?.message || String(error), code: error?.code };
        }
        state.timing.lap("dispatch");
        const failed = !result || result.ok === false || result.delivery === "not_delivered";
        // A failed type line says only that: an upstream error may echo the text.
        // Which window is in front is another matter, and the planner must hear it.
        const error = !failed ? ""
          : result?.code === "FOREGROUND_CHANGED" ? "前台换了窗口或无法确认窗口身份，键盘输入已阻止。请重新观察屏幕。"
          : result?.code === "CONTROL_MODE_CHANGED" ? "电脑控制模式已变更，原规划已停止。"
          : TEXT_VERBS.has(command.verb) ? "the text could not be typed" : String(result?.error || "控制内核未送达该操作");
        emit({ type: "plan.act", turn, line, ok: !failed, elapsedMs: Math.round(performance.now() - startedAt), delivery: String(result?.delivery || ""), error });
        if (failed) {
          feedback.error = error;
          if (result?.code === "CONTROL_MODE_CHANGED" || aborted()) {
            state.status = "stopped";
            state.summary = error;
            return false;
          }
          return true;
        }
        await pause(cap.responseWaitMs);
        state.timing.lap("response");
        gate.track(command);
        state.ran.push(line);
        feedback.ran.push(line);
      } else {
        // The rehearsal follows the sequence as if it had run; nothing did.
        gate.track(command);
      }
    }
    return true;
  }

  /** Read the planner's reply as command lines, as it arrives. */
  async function listen(observation, state, turn) {
    const request = plannerMessages({
      mode, space, maxLines: cap.maxLines, task: state.task,
      observation: { ...observation, maxElements: cap.maxElements },
      feedback: state.feedback, notes: state.notes, tasks: state.tasks, turn, zoom: state.zoom
    });
    const parser = new LineParser({ width: observation.width, height: observation.height, space, elements: observation.elements, platform });
    // The closer look was for this reply alone.
    state.zoom = null;
    const items = [];
    const settled = () => items.length >= cap.maxLines || items.some(item => item.kind === "rejected" || item.verb === "done" || item.verb === "inspect");
    let first = true;
    for await (const chunk of planner.stream(request)) {
      if (first) {
        state.timing.lap("transport");
        first = false;
      }
      items.push(...parser.feed(String(chunk ?? "")));
      if (aborted() || settled()) break;
    }
    if (first) state.timing.lap("transport");
    items.push(...parser.flush());
    state.timing.lap("inference");
    state.prose = parser.prose;
    return items.slice(0, cap.maxLines);
  }

  /** The screen of a turn: the element table and a screenshot the planner can trust. */
  async function look(turn, state, reused) {
    const [semantic, visual] = await Promise.all([reused || kernel.semantic(), kernel.visual()]);
    state.timing.lap("observe");
    const gray = decodePngGray(visual.png);
    // A frame that cannot be read is never assumed to be the same as before.
    const change = gray ? changeGate.check(gray.gray, gray.width, gray.height, clock()) : { keep: true, changed: true, rect: [] };
    const observation = {
      semantic,
      visual,
      elements: buildElements(semantic, visual, cap.maxElements),
      frameId: visual.frameId,
      width: visual.width,
      height: visual.height,
      image: visual.image,
      app: visual.app || semantic.app || "",
      title: visual.title || "",
      changed: change.changed,
      rect: change.rect
    };
    observation.screen = [...observation.elements.values()];
    emit({
      type: "plan.look", turn, app: observation.app, width: observation.width, height: observation.height,
      changed: change.changed, frame: String(visual.frameId || "").slice(0, 12), elements: observation.screen.length
    });
    return observation;
  }

  /**
   * Run a task. `lines`: command lines to run directly, with no planner (an
   * instant command, a saved program); they go through the same gate.
   */
  async function run(task = "", { lines = null } = {}) {
    gate.reset();
    changeGate.reset();
    const state = {
      task: String(task ?? ""), status: "stopped", summary: "", turns: 0, ran: [], said: [], notes: [], tasks: [], shown: [],
      feedback: {}, declines: 0, prose: [], zoom: null, timing: createTiming()
    };
    const timing = state.timing;
    const scripted = typeof lines === "function" || (Array.isArray(lines) && lines.length > 0);
    emit({ type: "plan.start", mode, task: maskCards(state.task), scripted });
    let reused = null;
    let exhausted = true;
    try {
      for (let turn = 1; turn <= cap.maxTurns; turn += 1) {
        if (aborted()) {
          state.status = "stopped";
          state.summary ||= "stopped before it started";
          exhausted = false;
          break;
        }
        state.turns = turn;
        const observation = await look(turn, state, reused);
        const commands = typeof lines === "function" ? lines(observation.width, observation.height) : lines;
        const items = scripted
          ? parseAll(commands.join("\n"), { width: observation.width, height: observation.height, space, elements: observation.elements, platform })
          : await listen(observation, state, turn);
        if (!items.length) {
          state.status = "no-command";
          state.summary = "the planner wrote no command";
          exhausted = false;
          break;
        }
        const again = await dispatch(items, observation, state, turn);
        if (!again || scripted || mode === "dry-run" || mode === "guide") {
          if (again) {
            const { error, refused, declined } = state.feedback;
            const problem = error || refused[0];
            if (declined.length || aborted()) {
              state.status = "stopped";
              state.summary = declined.length ? "the user did not allow the next step" : "stopped before it finished";
            } else if (problem) {
              state.status = "failed";
              state.summary = problem;
            } else {
              state.status = "done";
              state.summary = state.ran.length ? "ran every line" : "the planner's lines were checked; nothing was run";
            }
          }
          exhausted = false;
          break;
        }
        // Read the result back: the table of the next turn is the screen after the actions.
        if (state.feedback.ran.length) {
          reused = await kernel.semantic();
          timing.lap("feedback");
        } else {
          reused = null;
        }
        emit({ type: "plan.turn", turn, timing: timing.snapshot(), changed: reused ? reused.revision !== observation.semantic.revision : null });
      }
      if (exhausted) {
        state.status = "limit";
        state.summary ||= `stopped after ${cap.maxTurns} turns without the planner finishing`;
      }
    } catch (error) {
      state.status = "failed";
      state.summary = `the plan could not go on: ${error?.message || error}`;
    } finally {
      gate.reset();
    }
    const result = {
      status: state.status, summary: maskCards(state.summary), turns: state.turns, ran: state.ran, said: state.said,
      notes: state.notes, tasks: state.tasks, shown: state.shown, declines: state.declines, timing: timing.snapshot()
    };
    emit({ type: "plan.done", ...result });
    return result;
  }

  return { run: (...args) => withTypedScope(() => run(...args)), mode };
}
