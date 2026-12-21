import { detectBrowsers } from "./bsk/browsers.ts";
import type { CatalogOptions } from "./bsk/browsers.ts";

export function findBrowserBinary(options: CatalogOptions = {}): string | null {
  return detectBrowsers(options)[0]?.binary ?? null;
}
