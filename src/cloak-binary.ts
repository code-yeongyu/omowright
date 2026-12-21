import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// CloakBrowser's installer unpacks each build into `<root>/chromium-<version>/`, and the executable's place
// inside that directory depends on the platform: an app bundle on macOS, a flat binary elsewhere.
function executableParts(): string[] {
  if (process.platform === "darwin") return ["Chromium.app", "Contents", "MacOS", "Chromium"];
  return [process.platform === "win32" ? "chrome.exe" : "chrome"];
}

// Versions compare number by number: as text, `177.10` sorts before `177.5` and the older build would win.
function compareBuilds(left: string, right: string): number {
  const a = (left.match(/\d+/g) ?? []).map(Number);
  const b = (right.match(/\d+/g) ?? []).map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

/** The newest CloakBrowser executable under `browserRoot` (default `~/.cloakbrowser`); throws when none is installed. */
export function findCloakBrowserPath({
  browserRoot = path.join(os.homedir(), ".cloakbrowser"),
}: { browserRoot?: string | undefined } = {}): string {
  const root = path.resolve(browserRoot);
  const builds = existsSync(root) ? readdirSync(root).filter((name) => name.startsWith("chromium-")) : [];
  const browserPath = builds
    .toSorted(compareBuilds)
    .map((build) => path.join(root, build, ...executableParts()))
    .findLast((candidate) => existsSync(candidate));
  if (!browserPath) {
    throw new Error(`CloakBrowser binary not found under ${root}; set CLOAKBROWSER_BIN`);
  }
  return browserPath;
}
