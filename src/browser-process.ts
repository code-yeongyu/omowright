// Lifecycle of a browser the pipe transport spawns. Chrome removes its per-launch
// state (the macOS code-sign clone of the app bundle, a temp profile) only when
// it quits cleanly, so nothing here sends SIGKILL before a quit request and a
// bounded grace window (omo#12067). On POSIX a requested CDP quit gets the full
// quit grace before SIGTERM, then a shorter signal grace before SIGKILL; without
// one, SIGTERM is immediate. Windows has no SIGTERM, so a requested CDP quit is
// the only wait before termination (see terminateChild).
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isPidAlive } from "./instance-lock.ts";
import { processIsDefunct } from "./process-defunct.ts";
import { ownProcessStartTime, processStartTime } from "./process-start-time.ts";
import { readProperty } from "./read-property.ts";

export const TERM_GRACE_MS = 5_000;
// Time between SIGTERM and SIGKILL after a requested quit has already had its grace.
export const SIGNAL_GRACE_MS = 2_000;
const PID_FILE_NAME = "omowright-browser.pid";
const REAP_POLL_MS = 50;
const KILL_SETTLE_MS = 2_000;

// Own process group on POSIX: a group-wide SIGKILL of the caller (an eval cell
// settling, `timeout -s KILL`) no longer takes the browser with it; the browser
// instead reads EOF on its CDP pipe and quits on its own. Windows has no process
// groups to escape, and `detached` there would open a console window.
export const browserSpawnDetached = process.platform !== "win32";

export function profileDirFromArgs(browserArgs: readonly string[]): string | null {
  for (const [index, argument] of browserArgs.entries()) {
    const next = browserArgs[index + 1];
    if (argument === "--user-data-dir" && next) return path.resolve(next);
    if (argument.startsWith("--user-data-dir=")) return path.resolve(argument.slice("--user-data-dir=".length));
  }
  return null;
}

// On Windows child.kill() is TerminateProcess whatever signal it names, so no
// signal can ask the browser to quit. There the request is the CDP
// Browser.close the caller already sent (`quitRequested`), and the quit grace
// window runs only when one was sent.
const signalsCanAskToQuit = process.platform !== "win32";

function waitForExit(exited: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([exited, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

export async function terminateChild(child: ChildProcess, { quitRequested = false }: { quitRequested?: boolean } = {}) {
  // No pid means the spawn itself failed (e.g. ENOENT): there is no process to
  // end. Neither runtime emits "exit" for such a child; node at least sets a
  // negative exitCode, but bun leaves it null, so the wait below would hang
  // forever (#154).
  if (child.pid === undefined) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<unknown>((resolve) => child.once("exit", resolve));
  const alive = () => child.exitCode === null && child.signalCode === null;
  if (quitRequested) {
    await waitForExit(exited, TERM_GRACE_MS);
    if (!alive()) return;
    if (signalsCanAskToQuit) {
      try {
        child.kill("SIGTERM");
      } catch {}
      await waitForExit(exited, SIGNAL_GRACE_MS);
      if (!alive()) return;
    }
    if (alive()) {
      try {
        child.kill("SIGKILL");
      } catch {}
      await exited;
    }
    return;
  }
  if (signalsCanAskToQuit) {
    try {
      child.kill("SIGTERM");
    } catch {}
    await waitForExit(exited, TERM_GRACE_MS);
  }
  if (alive()) {
    try {
      child.kill("SIGKILL");
    } catch {}
    await exited;
  }
}

function pidFilePath(profileDir: string) {
  return path.join(profileDir, PID_FILE_NAME);
}

// Records the browser and the caller that owns it. The profile dir is created
// first: the pidfile is written right after spawn, before Chrome has made its
// --user-data-dir (Chrome itself is happy with a dir that already exists).
export async function writeBrowserPidFile(profileDir: string | null | undefined, pid: number | undefined) {
  if (!profileDir || !pid) return;
  const [start, ownerStart] = await Promise.all([processStartTime(pid), ownProcessStartTime()]);
  mkdirSync(profileDir, { recursive: true });
  const record = { pid, start, profileDir, owner: { pid: process.pid, start: ownerStart } };
  writeFileSync(pidFilePath(profileDir), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

export function removeBrowserPidFile(profileDir: string | null | undefined, pid: number) {
  if (!profileDir) return;
  try {
    const recorded: unknown = JSON.parse(readFileSync(pidFilePath(profileDir), "utf8"));
    if (readProperty(recorded, "pid") !== pid) return;
  } catch {
    return;
  }
  rmSync(pidFilePath(profileDir), { force: true });
}

// Same process as when recorded: alive, and (when a start time was recorded and
// can be read now) the same start time, so a recycled pid does not count.
// Returns null when the answer cannot be determined.
async function sameProcessAlive(pid: unknown, start: unknown) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  if (!isPidAlive(pid)) return false;
  if (start === null || start === undefined) return null;
  const now = await processStartTime(pid);
  if (now === null) return null;
  return now === start;
}

// A pidfile left in the profile names a browser whose caller died without
// close(). Give it the same SIGTERM-then-grace treatment before reusing the
// profile. Every doubt fails toward keeping the browser: it is reaped only when
// it is provably the recorded process AND its recorded caller is provably gone,
// so a live client's browser on the same profile is never touched.
export async function reapOrphanedBrowser(profileDir: string | null | undefined) {
  if (!profileDir) return;
  let recorded: unknown;
  try {
    recorded = JSON.parse(readFileSync(pidFilePath(profileDir), "utf8"));
  } catch {
    return;
  }
  const pid = readProperty(recorded, "pid");
  const start = readProperty(recorded, "start");
  const owner = readProperty(recorded, "owner");
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    rmSync(pidFilePath(profileDir), { force: true });
    return;
  }
  const browserAlive = await sameProcessAlive(pid, start);
  if (browserAlive === false) {
    rmSync(pidFilePath(profileDir), { force: true });
    return;
  }
  if (browserAlive === null || pid === process.pid) return;
  const ownerAlive =
    owner === null || owner === undefined
      ? await sameProcessAlive(undefined, undefined)
      : await sameProcessAlive(readProperty(owner, "pid"), readProperty(owner, "start"));
  if (ownerAlive !== false) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
  if (!(await processGone(pid, TERM_GRACE_MS)) && !(await processIsDefunct(pid))) {
    // The pid may have passed to another process during the grace window, so it is compared with the recorded
    // start time again right before SIGKILL. The comparison and the signal are two steps: a pid that changes
    // hands between them is not protected. `false` means the browser is gone or the pid is someone else's
    // now, and the reap is done.
    const stillTheBrowser = await sameProcessAlive(pid, start);
    if (stillTheBrowser === true) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    // SIGKILL lands at once, but the process leaves the table only when its parent collects it. Wait for
    // that, bounded, so the profile is free before the caller launches on it (#361). What is still listed
    // after the bound is either an entry nothing collects (a zombie under an init that does not reap), which
    // holds no files, or a process that is still running. Only the first is passed: for the second the
    // caller is told and the pidfile stays, so the next launch tries again (#369).
    const stillRunning =
      stillTheBrowser !== false &&
      !(await processGone(pid, KILL_SETTLE_MS)) &&
      !(await processIsDefunct(pid)) &&
      isPidAlive(pid);
    if (stillRunning) {
      const sent = stillTheBrowser === true ? "SIGTERM and SIGKILL" : "SIGTERM";
      throw new Error(
        `omowright: the orphaned browser (pid ${pid}) is still running after ${sent}; its profile ${profileDir} is not reused`,
      );
    }
  }
  rmSync(pidFilePath(profileDir), { force: true });
}

// A process this one did not spawn raises no exit event here, so its exit is observed by polling.
async function processGone(pid: number, withinMs: number) {
  const deadline = Date.now() + withinMs;
  while (isPidAlive(pid) && Date.now() < deadline) await sleep(REAP_POLL_MS);
  return !isPidAlive(pid);
}
