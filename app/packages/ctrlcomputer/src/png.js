// Decode a PNG screenshot to gray pixels, for the change gate.
//
// Only what screenshots actually are: 8-bit gray, gray+alpha, RGB or RGBA,
// not interlaced. Anything else (a JPEG, a 16-bit PNG) returns null, and the
// caller keeps the frame rather than guessing that nothing changed.
// Uses node:zlib only, so no image dependency rides along with the kernel.

import { inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = Object.freeze({ 0: 1, 2: 3, 4: 2, 6: 4 });

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** `{ width, height, gray }` for a non-interlaced 8-bit PNG, else null. */
export function decodePngGray(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 57 || !buffer.subarray(0, 8).equals(SIGNATURE)) return null;
  let offset = 8;
  let header = null;
  const idat = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === "IHDR") {
      header = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        depth: data[8],
        colorType: data[9],
        interlace: data[12]
      };
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  const channels = header && CHANNELS[header.colorType];
  if (!header || !channels || header.depth !== 8 || header.interlace !== 0 || !idat.length || !header.width || !header.height) return null;
  const { width, height } = header;
  const stride = width * channels;
  let raw;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height + 1 });
  } catch {
    return null; // not a stream of `height` rows: let the caller keep the frame
  }
  if (raw.length !== (stride + 1) * height) return null;
  const lines = Buffer.allocUnsafe(stride * height);
  let previous = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const source = y * (stride + 1) + 1;
    const line = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[source + x];
      const left = x >= channels ? lines[line + x - channels] : 0;
      const up = previous ? lines[previous + x] : 0;
      const corner = previous && x >= channels ? lines[previous + x - channels] : 0;
      let undone;
      switch (filter) {
        case 0: undone = value; break;
        case 1: undone = value + left; break;
        case 2: undone = value + up; break;
        case 3: undone = value + ((left + up) >> 1); break;
        case 4: undone = value + paeth(left, up, corner); break;
        default: return null;
      }
      lines[line + x] = undone & 0xff;
    }
    previous = line;
  }
  const gray = new Uint8Array(width * height);
  for (let index = 0, pixel = 0; index < gray.length; index += 1, pixel += channels) {
    gray[index] = channels === 1 ? lines[pixel]
      : channels >= 3 ? (lines[pixel] * 77 + lines[pixel + 1] * 150 + lines[pixel + 2] * 29) >> 8
        : lines[pixel];
  }
  return { width, height, gray };
}
