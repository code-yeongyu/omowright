import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";

// A local decoder for the PNGs Chromium captures, so pixel contracts need no image dependency
// (the package is ws+zod-only). Shared by the data-sensitive (#380) and fillSecret (#411) captures.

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
  assert.ok(png.length > 8 && png.subarray(0, 8).equals(PNG_SIGNATURE), "capture is not a PNG");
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
  assert.ok(width > 0 && height > 0, "PNG has no IHDR");
  assert.equal(bitDepth, 8, `unexpected PNG bit depth ${bitDepth}`);
  assert.equal(interlace, 0, "interlaced PNG is not supported");
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  assert.ok(channels > 0, `unexpected PNG color type ${colorType}`);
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

export function pixel(image: DecodedPng, x: number, y: number): readonly number[] {
  const index = (y * image.width + x) * image.channels;
  return [image.data[index] ?? 0, image.data[index + 1] ?? 0, image.data[index + 2] ?? 0];
}

export function isColor(actual: readonly number[], expected: readonly number[]): boolean {
  return actual[0] === expected[0] && actual[1] === expected[1] && actual[2] === expected[2];
}
