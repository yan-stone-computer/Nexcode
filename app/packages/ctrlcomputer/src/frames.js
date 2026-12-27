// Change gate for screen frames: keep a frame only when the screen changed,
// or when a heartbeat passed so the model never works from a stale view.
//
// Three checks, cheapest first. The same gray pixels, byte for byte: no
// change, nothing more to compute (an idle screen). The mean difference of a
// small thumbnail reaching `threshold`: a broad change (a new page, a dialog).
// Otherwise the largest change of any small cell: a typed character, a label or
// a checkbox that the thumbnail's mean averages away. A small change that only
// a text caret's blink explains is no change.
//
// Design ported from freefall (https://github.com/walidboulanouar/freefall),
// MIT License, Copyright (c) 2026 Freefall contributors.

const THUMB = Object.freeze({ width: 96, height: 60 });
// One cell per CELL x CELL pixels, and a cell whose mean gray moved by more than
// LOCAL_PER_THRESHOLD x the gate's threshold is a change.
const CELL = 4;
const LOCAL_PER_THRESHOLD = 4.0;
// A change no wider than a caret and no taller than a text line is a caret blink,
// not the app reacting: typing moves the caret and draws a character, which is wider.
const CARET = Object.freeze({ width: 4, height: 48 });

function assertFrame(gray, width, height) {
  if (!gray || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new TypeError("frame needs gray pixels and a positive width and height");
  }
  if (gray.length < width * height) throw new TypeError(`frame has ${gray.length} pixels, needs ${width * height}`);
}

/** Box-average a gray frame to `targetWidth` x `targetHeight`. */
export function resizeGray(gray, width, height, targetWidth, targetHeight) {
  assertFrame(gray, width, height);
  const out = new Float32Array(targetWidth * targetHeight);
  for (let y = 0; y < targetHeight; y += 1) {
    const y0 = Math.floor(y * height / targetHeight);
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * height / targetHeight));
    for (let x = 0; x < targetWidth; x += 1) {
      const x0 = Math.floor(x * width / targetWidth);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * width / targetWidth));
      let sum = 0;
      for (let row = y0; row < y1; row += 1) {
        const base = row * width;
        for (let column = x0; column < x1; column += 1) sum += gray[base + column];
      }
      out[y * targetWidth + x] = sum / ((y1 - y0) * (x1 - x0));
    }
  }
  return out;
}

/** Mean absolute difference of two same-size arrays; 255 when there is no baseline. */
export function diffScore(before, after) {
  if (!before || before.length !== after.length) return 255;
  let sum = 0;
  for (let index = 0; index < after.length; index += 1) sum += Math.abs(after[index] - before[index]);
  return sum / after.length;
}

/** `[x, y, w, h]` around pixels of `b` that differ from `a` by more than `level`. */
export function movedRect(a, b, width, height, level) {
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < height; y += 1) {
    const base = y * width;
    for (let x = 0; x < width; x += 1) {
      if (Math.abs(b[base + x] - a[base + x]) > level) {
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
  }
  return right < 0 ? null : [left, top, right - left + 1, bottom - top + 1];
}

const cellsOf = (gray, width, height) => resizeGray(gray, width, height, Math.ceil(width / CELL), Math.ceil(height / CELL));

export class ChangeGate {
  constructor({ threshold = 1.5, heartbeatS = 2.0 } = {}) {
    this.threshold = threshold;
    this.heartbeatS = heartbeatS;
    this.lastThumb = null;
    this.lastKeptT = null;
    this.rect = [];
    this._lastGray = null;
    this._lastCells = null;
  }

  /** Forget the baseline: the next frame is always kept (a new target or size). */
  reset() {
    this.lastThumb = null;
    this.lastKeptT = null;
    this._lastGray = null;
    this._lastCells = null;
    this.rect = [];
  }

  /**
   * Return `{ keep, changed, score }` for a gray frame captured at `t` seconds.
   * `score` is the thumbnail's mean difference from the last kept frame;
   * `rect` is the changed area in frame pixels ([] when unchanged).
   */
  check(gray, width, height, t) {
    assertFrame(gray, width, height);
    const sameSize = this._lastGray && this._lastGray.width === width && this._lastGray.height === height;
    let score = 0;
    let changed = false;
    let rect = [];
    let thumb = null;
    let cells = null;
    if (this.threshold > 0 && sameSize && gray.length === this._lastGray.data.length
      && gray.every((value, index) => value === this._lastGray.data[index])) {
      // An identical frame keeps the baseline it already matches.
    } else {
      thumb = resizeGray(gray, width, height, THUMB.width, THUMB.height);
      score = diffScore(this.lastThumb, thumb);
      changed = score >= this.threshold;
      const local = LOCAL_PER_THRESHOLD * this.threshold;
      if (changed) {
        const full = [0, 0, width, height];
        rect = sameSize ? movedRect(this._lastGray.data, gray, width, height, local) || full : full;
      } else if (sameSize) {
        this._lastCells ||= cellsOf(this._lastGray.data, width, height);
        cells = cellsOf(gray, width, height);
        let cellChanged = false;
        for (let index = 0; index < cells.length; index += 1) {
          if (Math.abs(cells[index] - this._lastCells[index]) > local) {
            cellChanged = true;
            break;
          }
        }
        if (cellChanged) {
          const area = movedRect(this._lastGray.data, gray, width, height, local);
          const caret = area !== null && area[2] <= CARET.width && area[3] <= CARET.height;
          changed = !caret;
          rect = area || [];
        }
      }
    }
    const heartbeat = this.lastKeptT === null || t - this.lastKeptT >= this.heartbeatS;
    const keep = changed || heartbeat;
    if (keep) {
      this.lastThumb = thumb || this.lastThumb;
      this._lastGray = { data: gray.slice(), width, height };
      this._lastCells = cells;
      this.lastKeptT = t;
    }
    this.rect = changed ? rect : [];
    return { keep, changed, score, rect: this.rect };
  }
}
