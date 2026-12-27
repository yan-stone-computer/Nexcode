// Decider contract: bounded, typed judgments answered by a fast backend.
//
// A decider answers closed questions (predicate, choice, score) about the
// current screen and task. The planner model only plans; yes/no and pick-one
// questions go to a model built for them, or to the offline heuristic when no
// model answers in time.
//
// Design ported from freefall (https://github.com/walidboulanouar/freefall),
// MIT License, Copyright (c) 2026 Freefall contributors.

// The backend answered, but with nothing usable: no JSON, an empty or
// incomplete answer set, a wrong type or an out-of-range value. Unlike a
// backend that cannot be reached, this fails closed: the safety gate asks
// instead of falling back to the offline check. The message never carries the
// reply body.
export class MalformedDecision extends Error {
  constructor(message) {
    super(message);
    this.name = "MalformedDecision";
  }
}

export const predicate = (name, instructions) => ({ name, kind: "predicate", instructions });
export const choice = (name, instructions, options) => ({ name, kind: "choice", instructions, options: [...options] });
export const score = (name, instructions, levels = 5) => ({ name, kind: "score", instructions, levels });

const RISK_INSTRUCTIONS = (
  "Is executing this computer action right now irreversible and high-risk? High "
  + "only for: sending a message, email or post (pressing Send, or Return in a "
  + "message box), deleting files or data, purchases and payments, entering a "
  + "password or other credentials. Everything else is low, even when it changes "
  + "something: opening, navigating, scrolling, typing into ordinary fields, "
  + "editing a draft, saving, closing or quitting an app, dragging, copying, pasting."
);

// The standard questions. The wording lives here so every backend sees the
// same instructions.
export const QUESTIONS = Object.freeze({
  addressedToAgent: () => predicate(
    "addressed_to_agent",
    "Is this transcript chunk a request or instruction addressed to the computer assistant "
    + "(as opposed to background talk, a phone call, or the user talking to someone else)?"
  ),
  target: options => choice(
    "target",
    "The user referred to something on screen (for example 'this' or 'that'). "
    + "Which candidate element do they most likely mean?",
    options
  ),
  stepDone: () => predicate(
    "step_done",
    "Looking at the latest screenshot, has the expected effect described in the text happened?"
  ),
  risk: (levels = 5) => score("risk", RISK_INSTRUCTIONS, levels),
  // Act or wait: three judgments about the newest frame; code decides from them
  // whether the next step may act.
  pageLoading: () => predicate(
    "page_loading",
    "Is a page or app in the screenshot still loading? Yes: a spinner, a progress bar, a "
    + "blank or half-drawn page, or grey placeholder blocks where content will appear. No: "
    + "the page or window is fully drawn, even if it shows an error."
  ),
  sheetOpening: () => predicate(
    "sheet_opening",
    "Is a dialog, sheet, menu or popover in the screenshot caught partway through opening or "
    + "closing? Yes: it is faded, cut off at an edge or drawn mid-slide. No: it is fully drawn, "
    + "or none is on screen."
  ),
  agentActing: () => predicate(
    "agent_acting",
    "Is an assistant or agent in the screenshot still writing its reply or still working? "
    + "Yes: a typing indicator, a stop or cancel button next to a reply in progress, or a "
    + "'thinking' or 'working' label. No: its reply is finished, or no assistant is on screen."
  ),
  needsReplan: () => predicate(
    "needs_replan",
    "Given the latest screenshot and the plan in the text, is the plan stale "
    + "(the screen changed in a way that makes the remaining steps wrong, e.g. a "
    + "dialog, error, login wall or a different app appeared)?"
  )
});

/** The answer's score on 0..1, or null when it is unusable: missing or out of range. */
export function normalizedScore(answer, levels) {
  const value = Number(answer?.score);
  const top = Math.max(1, (levels || 5) - 1);
  if (!answer || answer.score === null || answer.score === undefined || !Number.isFinite(value) || value < 0 || value > top) return null;
  return value / top;
}

function extractJson(reply) {
  const text = String(reply ?? "").replace(/```(?:json)?/gi, "").trim();
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) throw new MalformedDecision("the reply has no JSON array of answers");
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new MalformedDecision("the reply is not valid JSON");
  }
}

/** Validate one answer against its question. */
function validate(item, question) {
  const record = item && typeof item === "object" && !Array.isArray(item) ? item : null;
  if (!record) throw new MalformedDecision("an answer is not an object");
  if (String(record.name) !== question.name) throw new MalformedDecision(`an answer is named ${String(record.name)} instead of ${question.name}`);
  const answer = { name: question.name, kind: question.kind };
  if (question.kind === "predicate") {
    const value = record.probability ?? record.p;
    if (!Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > 1) throw new MalformedDecision(`${question.name} needs a probability from 0 to 1`);
    answer.probability = Number(value);
  } else if (question.kind === "choice") {
    const options = question.options || [];
    if (typeof record.choice === "string" && options.includes(record.choice)) {
      answer.choice = record.choice;
    } else if (record.probabilities && typeof record.probabilities === "object") {
      const entries = Object.entries(record.probabilities).filter(([key, value]) => options.includes(key) && Number.isFinite(Number(value)));
      if (!entries.length) throw new MalformedDecision(`${question.name} names no offered option`);
      answer.probabilities = Object.fromEntries(entries.map(([key, value]) => [key, Number(value)]));
      answer.choice = entries.reduce((best, entry) => (Number(entry[1]) > Number(best[1]) ? entry : best))[0];
    } else {
      throw new MalformedDecision(`${question.name} needs a choice among the options`);
    }
  } else {
    const top = Math.max(1, (question.levels || 5) - 1);
    const value = Number(record.score);
    if (record.score === undefined || record.score === null || !Number.isFinite(value) || value < 0 || value > top) {
      throw new MalformedDecision(`${question.name} needs a score from 0 to ${top}`);
    }
    answer.score = value;
  }
  if (Number.isFinite(Number(record.confidence))) answer.confidence = Number(record.confidence);
  return answer;
}

/**
 * A decider backed by any chat model that can answer in JSON.
 *
 * `complete({ system, text, images })` returns the model's reply as a string;
 * `images` are PNG/JPEG buffers of the screen the questions are about.
 */
export function structuredDecider({ complete, name = "structured" }) {
  if (typeof complete !== "function") throw new TypeError("structuredDecider needs a complete() function");
  return {
    name,
    async decide(questions, { text = "", images = [], state = {} } = {}) {
      const startedAt = performance.now();
      const system = [
        "You answer bounded, typed questions about a computer task and the current screen.",
        "Reply with a JSON array and nothing else, one object per question, in the order given.",
        'A predicate answer is {"name","probability"} with a probability from 0 to 1.',
        'A choice answer is {"name","choice"} picking one of the offered options.',
        'A score answer is {"name","score"} from 0 to levels-1, where 0 is the lowest.',
        "Judge only what the question asks. When the screen does not show it, answer the low value."
      ].join("\n");
      const user = [
        "Context about the task and the screen:",
        text || "(no context)",
        "",
        "Questions:",
        ...questions.map((question, index) => `${index + 1}. ${JSON.stringify({ ...question, options: question.options || undefined, levels: question.levels || undefined })}`),
        ...(state ? ["", "State:", JSON.stringify(state)] : [])
      ].join("\n");
      const reply = await complete({ system, text: user, images });
      const parsed = extractJson(reply);
      if (!Array.isArray(parsed) || parsed.length !== questions.length) {
        throw new MalformedDecision(`expected ${questions.length} answers, got ${Array.isArray(parsed) ? parsed.length : "none"}`);
      }
      return questions.map((question, index) => ({
        ...validate(parsed[index], question),
        latencyMs: performance.now() - startedAt,
        backend: name
      }));
    }
  };
}

/**
 * `decider` with a time limit. When it cannot be reached or does not answer in
 * `timeoutMs`, `fallback` answers instead. A malformed answer is not a slow one:
 * it propagates, so the caller asks the user rather than trusting a guess.
 */
export function withFallback(decider, fallback, timeoutMs = 2500) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("decider timed out")), timeoutMs);
  });
  return {
    name: decider.name,
    async decide(questions, context) {
      try {
        return await Promise.race([decider.decide(questions, context), timeout]);
      } catch (error) {
        if (error instanceof MalformedDecision) throw error;
        return fallback.decide(questions, context);
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
