import { crc32, deflateSync, inflateSync } from "node:zlib";
import type { CaptchaBounds } from "./captcha-driver.ts";

// The package is ws+zod-only, so the PNGs Chromium captures are read and cropped here.

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface DecodedPng {
  width: number;
  height: number;
  channels: number;
  data: Uint8Array;
}

// Chromium emits 8-bit, non-interlaced RGB or RGBA PNGs; that is exactly what this decodes,
// loudly refusing anything else instead of misreading pixels.
export function decodePng(png: Buffer): DecodedPng {
  if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new TypeError("capture is not a PNG");
  let width = 0;
  let height = 0;
  let bitDepth = -1;
  let colorType = -1;
  let interlace = -1;
  const idat: Buffer[] = [];
  let position = 8;
  while (position + 8 <= png.length) {
    const length = png.readUInt32BE(position);
    const type = png.toString("latin1", position + 4, position + 8);
    const data = png.subarray(position + 8, position + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8] ?? -1;
      colorType = data[9] ?? -1;
      interlace = data[12] ?? -1;
    } else if (type === "IDAT") {
      idat.push(data);
    }
    position += 12 + length;
  }
  if (width === 0 || height === 0) throw new TypeError("PNG has no IHDR");
  if (bitDepth !== 8) throw new TypeError(`unexpected PNG bit depth ${bitDepth}`);
  if (interlace !== 0) throw new TypeError("interlaced PNG is not supported");
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (channels === 0) throw new TypeError(`unexpected PNG color type ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const decoded = new Uint8Array(stride * height);
  let previous = new Uint8Array(stride);
  let read = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[read] ?? -1;
    read += 1;
    const line = raw.subarray(read, read + stride);
    read += stride;
    const row = decoded.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x += 1) {
      const rawByte = line[x] ?? 0;
      const left = x >= channels ? (row[x - channels] ?? 0) : 0;
      const up = previous[x] ?? 0;
      const upLeft = x >= channels ? (previous[x - channels] ?? 0) : 0;
      let value: number;
      switch (filter) {
        case 0:
          value = rawByte;
          break;
        case 1:
          value = rawByte + left;
          break;
        case 2:
          value = rawByte + up;
          break;
        case 3:
          value = rawByte + ((left + up) >> 1);
          break;
        case 4: {
          const predictor = left + up - upLeft;
          const pa = Math.abs(predictor - left);
          const pb = Math.abs(predictor - up);
          const pc = Math.abs(predictor - upLeft);
          value = rawByte + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
          break;
        }
        default:
          throw new Error(`unknown PNG filter ${filter}`);
      }
      row[x] = value & 0xff;
    }
    previous = row;
  }
  return { width, height, channels, data: decoded };
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** Cuts CSS-pixel `bounds` out of a viewport capture that shows `viewportWidth` CSS pixels across. */
export function cropPng(png: Buffer, bounds: CaptchaBounds, viewportWidth: number): Buffer {
  const { width, height, channels, data } = decodePng(png);
  const scale = width / viewportWidth;
  const left = Math.max(0, Math.floor(bounds.x * scale));
  const top = Math.max(0, Math.floor(bounds.y * scale));
  const right = Math.min(width, Math.ceil((bounds.x + bounds.width) * scale));
  const bottom = Math.min(height, Math.ceil((bounds.y + bounds.height) * scale));
  if (!(right > left && bottom > top)) throw new RangeError("bounds are outside the viewport");
  const row = (right - left) * channels;
  // Each PNG row starts with its filter type; 0 stores the pixels as they are.
  const raw = Buffer.alloc((row + 1) * (bottom - top));
  for (let y = top; y < bottom; y += 1) {
    const from = (y * width + left) * channels;
    raw.set(data.subarray(from, from + row), (y - top) * (row + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(right - left, 0);
  header.writeUInt32BE(bottom - top, 4);
  header.set([8, channels === 4 ? 6 : 2], 8);
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
