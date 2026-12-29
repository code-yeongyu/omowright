import type { DecodedPng } from "../../src/png.ts";

export { decodePng, type DecodedPng } from "../../src/png.ts";

// Pixel reads shared by the data-sensitive (#380) and fillSecret (#411) captures.

export function pixel(image: DecodedPng, x: number, y: number): readonly number[] {
  const index = (y * image.width + x) * image.channels;
  return [image.data[index] ?? 0, image.data[index + 1] ?? 0, image.data[index + 2] ?? 0];
}

export function isColor(actual: readonly number[], expected: readonly number[]): boolean {
  return actual[0] === expected[0] && actual[1] === expected[1] && actual[2] === expected[2];
}
