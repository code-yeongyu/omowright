import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fakeBrowser = fileURLToPath(new URL("./fake-pipe-browser.ts", import.meta.url));

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function wrapper(
  dir: string,
  logPath: string | null,
  command: string,
  args: readonly string[],
  envLogPath: string | null = null,
): string {
  const file = path.join(dir, "browser-wrapper.sh");
  const log = logPath === null ? "" : `printf '%s\\n' "$@" > ${quote(logPath)}\n`;
  const envLog = envLogPath === null ? "" : `printf '%s\\n' "\${BREAKPAD_DUMP_LOCATION-}" > ${quote(envLogPath)}\n`;
  const exec = [command, ...args].map(quote).join(" ");
  writeFileSync(file, `#!/bin/sh\n${envLog}${log}exec ${exec} "$@"\n`, { mode: 0o700 });
  return file;
}

export function fakeBrowserWrapper(
  dir: string,
  logPath: string | null = null,
  envLogPath: string | null = null,
): string {
  return wrapper(dir, logPath, process.execPath, [fakeBrowser], envLogPath);
}

export function recordingBrowserWrapper(
  dir: string,
  logPath: string,
  browserPath: string,
  envLogPath: string | null = null,
): string {
  return wrapper(dir, logPath, browserPath, [], envLogPath);
}
