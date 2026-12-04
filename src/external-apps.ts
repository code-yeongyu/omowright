import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The schemes an application browser may open: web pages and the browser's own documents. */
export const WEB_SCHEMES: readonly string[] = [
  "http://*",
  "https://*",
  "about:*",
  "data:*",
  "blob:*",
  "chrome-extension://*",
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function preferencesOf(file: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    // Chromium itself resets a profile whose Preferences do not parse, so a fresh file loses nothing.
    return {};
  }
}

/**
 * Keeps a profile from handing links to other applications. A page that opens a custom scheme (`mailto:`, or an
 * installed app's own scheme) makes Chromium show a native "Open application?" prompt over the tab; while it is open,
 * CDP mouse and key input on the tab is dropped, and on macOS the prompt raises the window. A URL blocklist of every
 * scheme with the web ones allowed, written into the profile's Preferences before launch, means the prompt never
 * shows: a frame's attempt is refused and a top-level one ends on the browser's blocked page. Other preferences stay.
 */
export function blockExternalApps(profileDir: string): void {
  const dir = join(profileDir, "Default");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "Preferences");
  const prefs = preferencesOf(file);
  const policy = isRecord(prefs["policy"]) ? prefs["policy"] : {};
  const next = { ...prefs, policy: { ...policy, url_blocklist: ["*"], url_allowlist: WEB_SCHEMES } };
  writeFileSync(file, JSON.stringify(next), { mode: 0o600 });
}
