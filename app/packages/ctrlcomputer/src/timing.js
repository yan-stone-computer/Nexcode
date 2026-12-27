// The six clocks of a computer action, from the screen to the result:
//
//   observe   getting a fresh frame or accessibility view
//   transport sending the frame and the task to the model
//   inference the model writing its answer
//   dispatch  posting the input to the operating system
//   response  the app reacting to the input
//   feedback  reading the result back (verify)
//
// Times are milliseconds since the previous lap; several laps of the same
// clock in one action add up. `total` is wall time since the timing started.
//
// Design ported from freefall (https://github.com/walidboulanouar/freefall),
// MIT License, Copyright (c) 2026 Freefall contributors.

export const CLOCKS = Object.freeze(["observe", "transport", "inference", "dispatch", "response", "feedback"]);

const nowMs = () => Number(process.hrtime.bigint()) / 1e6;

/** A timing with every clock at zero. */
export function blankTiming() {
  return Object.fromEntries([...CLOCKS.map(clock => [clock, 0]), ["total", 0]]);
}

export function createTiming(clock = nowMs) {
  const marks = Object.fromEntries(CLOCKS.map(name => [name, 0]));
  const started = clock();
  let last = started;
  return {
    /** Close the previous lap and charge the elapsed time to `name`. */
    lap(name) {
      const at = clock();
      const ms = Math.max(0, at - last);
      last = at;
      if (name in marks) marks[name] += ms;
      return ms;
    },
    snapshot() {
      return { ...marks, total: Math.max(0, clock() - started) };
    }
  };
}

/** Add two timing snapshots clock by clock. */
export function addTiming(a, b) {
  const out = blankTiming();
  for (const key of Object.keys(out)) out[key] = Math.round(((a?.[key] || 0) + (b?.[key] || 0)) * 10) / 10;
  return out;
}
