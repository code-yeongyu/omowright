import { globSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function findCloakBrowserPath({
  browserRoot = path.join(os.homedir(), ".cloakbrowser"),
}: { browserRoot?: string | undefined } = {}): string {
  const candidates = globSync(
    path.join(path.resolve(browserRoot), "chromium-*", "Chromium.app", "Contents", "MacOS", "Chromium"),
  ).toSorted();
  const browserPath = candidates.at(-1);
  if (!browserPath) {
    throw new Error(`CloakBrowser binary not found under ${path.resolve(browserRoot)}; set CLOAKBROWSER_BIN`);
  }
  return browserPath;
}
