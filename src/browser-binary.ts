import { existsSync } from "node:fs";
import { detectBrowsers } from "./bsk/browsers.ts";
import type { CatalogOptions } from "./bsk/browsers.ts";

/**
 * The executable of the first installed Chrome-family browser that is on disk, or null when there is none.
 * A catalog row counts as installed when only its profile directory is left, so its binary is checked here.
 */
export function findBrowserBinary(options: CatalogOptions = {}): string | null {
  const exists = options.exists ?? existsSync;
  for (const { binary } of detectBrowsers(options)) {
    if (binary !== null && exists(binary)) return binary;
  }
  return null;
}
