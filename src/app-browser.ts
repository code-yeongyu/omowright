import { spawn } from "node:child_process";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { appResourceReader, type AppResource } from "./app-resource.ts";
import { ensureBackupExcluded, type BackupExclusionRunner } from "./app-profile-backup.ts";
import { findBrowserBinary } from "./browser-binary.ts";
import type { BrowserConnection } from "./connection.ts";
import {
  browserSpawnDetached,
  reapOrphanedBrowser,
  removeBrowserPidFile,
  terminateChild,
  writeBrowserPidFile,
} from "./browser-process.ts";
import { blockExternalApps } from "./external-apps.ts";
import {
  appOwnedProfileCapability,
  backupExclusionRunnerCapability,
  pipePlatformCapability,
} from "./internal-capability.ts";
import { probeOnce, tryAcquire } from "./lock-backend.ts";
import { windowArgs } from "./managed-launch.ts";
import { connectPipe } from "./pipe.ts";
import { displayPrerequisite, startDisplay, type AppDisplay } from "./virtual-display.ts";

type Env = Readonly<Record<string, string | undefined>>;
type AppPage = Awaited<ReturnType<BrowserConnection["newTab"]>>;

export interface AppBrowserOptions {
  /** The browser's own state directory: the profile lives in `<dir>/profile`, a virtual display's cookie in `<dir>`. */
  readonly dir: string;
  /** Explicit app-owned subprofile. Omitting it keeps the existing `<dir>/profile` layout. */
  readonly profileName?: string;
  /** Exact resource URLs the host permits this app to read with its browser session. Default: none. */
  readonly readableUrls?: readonly string[];
  /** The Chromium-family binary to run; else the first installed Chrome-family browser. */
  readonly browserPath?: string | undefined;
  /** Run without a window (and without a display on Linux). Default false: a real, headed browser. */
  readonly headless?: boolean;
  /** Refuse every non-web scheme so no "Open application?" prompt can take the tab. Default true. */
  readonly blockExternalApps?: boolean;
  /** Default 1280x800. */
  readonly windowSize?: { readonly width: number; readonly height: number };
  /** Appended after the preset's own arguments (host rules or a test certificate for a local fixture). */
  readonly browserArgs?: readonly string[];
  /** The page the first tab opens. Default about:blank. */
  readonly url?: string;
  /** How long `launchAppBrowser` waits for the started browser to answer. Default: 60 s on macOS, otherwise 10 s. */
  readonly readinessTimeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly env?: Env;
  readonly [backupExclusionRunnerCapability]?: BackupExclusionRunner;
}

export interface AppBrowser {
  readonly connection: BrowserConnection;
  /** The first tab, a regular omowright page: locators, snapshot, `setInputFiles`, and the rest. */
  readonly page: AppPage;
  readonly display: AppDisplay;
  /** Read a granted resource in the current document's origin; cookies stay in Chromium. */
  fetch(url: string): Promise<AppResource>;
  /** Closes the browser, then stops a virtual display started for it. */
  close(): Promise<void>;
}

export class NoBrowserError extends Error {
  override readonly name = "NoBrowserError";
}

// macOS checks a browser once, when a new or updated copy first starts, before it can answer.
export function appReadinessTimeoutMs(platform: NodeJS.Platform): number | undefined {
  return platform === "darwin" ? 60_000 : undefined;
}

const NO_BROWSER = "Chrome or Chromium is not installed; install one or pass browserPath";

function appStateDir(options: AppBrowserOptions): string {
  if (options.profileName === undefined) return options.dir;
  const name = options.profileName;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name))
    throw new TypeError("profileName must be a portable lowercase directory name (1-64 characters)");
  if (
    options.browserArgs?.some((arg) =>
      /^--(?:user-data-dir|profile-directory|remote-debugging-port|remote-debugging-address)(?:=|$)/i.test(arg),
    )
  )
    throw new TypeError("named app profiles own their data directory and debugging transport");
  mkdirSync(options.dir, { recursive: true, mode: 0o700 });
  let dir = options.dir;
  for (const segment of ["profiles", name, "profile"]) {
    dir = join(dir, segment);
    const existing = lstatSync(dir, { throwIfNoEntry: false });
    if (existing && !existing.isDirectory())
      throw new TypeError("named app profile path must contain only directories");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return join(options.dir, "profiles", name);
}

/** mkdir leaves an existing folder as it is, so one that others may enter, a link and another user's folder are refused. */
function assertOwnerOnlyFolder(folder: string): void {
  if (process.platform === "win32") return;
  const found = lstatSync(folder);
  const problem = !found.isDirectory()
    ? "is not a real folder"
    : found.uid !== process.getuid?.()
      ? "belongs to another user"
      : (found.mode & 0o777) !== 0o700
        ? `has mode ${(found.mode & 0o777).toString(8).padStart(4, "0")} instead of 0700; run chmod 700 on it if it is yours`
        : null;
  if (problem) throw new Error(`the app browser folder ${folder} ${problem}`);
}

function browserPathOf(options: { readonly browserPath?: string | undefined }): string | null {
  if (options.browserPath !== undefined && options.browserPath !== "") return options.browserPath;
  return findBrowserBinary();
}

/** Everything that would stop `launchAppBrowser` on this host, as readable lines; empty when it can launch. */
export function appBrowserPrerequisites(
  options: Pick<AppBrowserOptions, "browserPath" | "headless" | "platform" | "env"> = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const display = platform === "linux" && options.headless !== true ? displayPrerequisite(env) : null;
  return [...(browserPathOf(options) === null ? [NO_BROWSER] : []), ...(display === null ? [] : [display])];
}

function appBrowserArgs(profileDir: string, options: Omit<AppBrowserOptions, "dir"> = {}): string[] {
  const platform = options.platform ?? process.platform;
  const size = options.windowSize ?? { width: 1280, height: 800 };
  const browserArgs = options.browserArgs ?? [];
  const forwardedArgs =
    platform === "darwin" ? browserArgs.filter((arg) => !/^--use-mock-keychain(?:=|$)/i.test(arg)) : browserArgs;
  return [
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    `--window-size=${size.width},${size.height}`,
    ...(options.headless === true ? ["--headless"] : []),
    ...(platform === "linux" ? ["--password-store=basic"] : []),
    ...(platform === "darwin" ? ["--use-mock-keychain"] : []),
    ...forwardedArgs,
  ];
}

type Prepared = {
  readonly profile: string;
  readonly browserPath: string;
  readonly platform: NodeJS.Platform;
  readonly display: AppDisplay;
  readonly args: string[];
  readonly env: Env;
  /** Stops the display and releases the profile lock; the caller closes its browser first. */
  readonly release: () => Promise<void>;
};

/** The preset both launchers share: state dir, profile, lock, external-app block, display, arguments. */
async function prepareAppBrowser(options: AppBrowserOptions): Promise<Prepared> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const dir = appStateDir(options);
  const profile = join(dir, "profile");
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  assertOwnerOnlyFolder(profile);
  let browserEnv = env;
  if (platform === "darwin") {
    const crashDumps = join(dir, "crashpad");
    mkdirSync(crashDumps, { recursive: true, mode: 0o700 });
    assertOwnerOnlyFolder(crashDumps);
    browserEnv = { ...env, BREAKPAD_DUMP_LOCATION: crashDumps };
  }
  const browserPath = browserPathOf(options);
  if (browserPath === null) throw new NoBrowserError(NO_BROWSER);
  const lockPath = join(dir, "app-profile.flock");
  const lock = options.profileName === undefined ? undefined : await tryAcquire(lockPath);
  if (lock === null) throw new Error("The selected app profile is already open");
  let display: AppDisplay | undefined;
  const release = async () => {
    try {
      await display?.stop();
    } finally {
      await lock?.release();
    }
  };
  try {
    if (lock) await probeOnce(lockPath);
    const exclusionRunner = options[backupExclusionRunnerCapability];
    // A named profile owns its whole folder. Without a name `dir` is the caller's and may hold other data.
    const kept = options.profileName === undefined ? [profile, join(dir, "crashpad")] : [dir];
    await ensureBackupExcluded(dir, kept, exclusionRunner ? { platform, run: exclusionRunner } : { platform });
    if (options.blockExternalApps !== false) blockExternalApps(profile);
    display =
      options.headless === true ? { env: {}, stop: async () => undefined } : await startDisplay({ platform, env, dir });
  } catch (error) {
    await release();
    throw error;
  }
  return {
    profile,
    browserPath,
    platform,
    display,
    args: appBrowserArgs(profile, { ...options, platform }),
    env: browserEnv,
    release,
  };
}

/**
 * Launches a long-lived application browser: a persistent profile under `dir`, driven over a pipe
 * (`--remote-debugging-pipe`) rather than a debugging port that any local process could reach, headed by default
 * with a private virtual display on a Linux host that has none, and no prompts to open other applications. The
 * browser keeps its own identity: no user agent or automation flag is set.
 */
export async function launchAppBrowser(options: AppBrowserOptions): Promise<AppBrowser> {
  const readResource = appResourceReader(options.readableUrls ?? []);
  const prepared = await prepareAppBrowser(options);
  const { display } = prepared;
  let connection: BrowserConnection | undefined;
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      try {
        await connection?.close();
      } finally {
        await prepared.release();
      }
    })());
  try {
    connection = await connectPipe({
      browserPath: prepared.browserPath,
      browserArgs: prepared.args,
      spawnOptions: { env: { ...prepared.env, ...display.env } },
      storageRoot: prepared.profile,
      readinessTimeoutMs: options.readinessTimeoutMs ?? appReadinessTimeoutMs(prepared.platform),
      [pipePlatformCapability]: prepared.platform,
      [appOwnedProfileCapability]: true,
    });
    const page = await connection.newTab(options.url ?? "about:blank");
    return { connection, page, display, close, fetch: (url) => readResource(page, url) };
  } catch (error) {
    await close();
    throw error;
  }
}

/** The id of the host's own Browser.close on the pipe; far above any id a relayed client would use. */
const HOST_CLOSE_ID = 2_147_483_000;

/** An app browser whose DevTools pipe belongs to the caller, who relays it or drives it as it chooses. */
export interface HostedAppBrowser {
  /** The browser's pipe: frames to it go to `writeStream` (its fd 3), frames from it come on `readStream` (fd 4). */
  readonly pipe: { readonly readStream: Readable; readonly writeStream: Writable };
  /** Settles when the browser process exits. */
  readonly exited: Promise<void>;
  readonly display: AppDisplay;
  /** Quits the browser (the same grace path as a launched one), then stops its display and releases its profile. */
  close(): Promise<void>;
}

/**
 * The `launchAppBrowser` preset, with the raw pipe handed to the caller instead of a connection: for a host that
 * relays other clients over it (a `PipeLink` on their side) and keeps sessions of its own. NUL-delimited CDP frames;
 * the first tab is the caller's to open.
 */
export async function hostAppBrowser(options: AppBrowserOptions): Promise<HostedAppBrowser> {
  const prepared = await prepareAppBrowser(options);
  try {
    await reapOrphanedBrowser(prepared.profile);
    const child = spawn(prepared.browserPath, [...windowArgs(prepared.args), "--remote-debugging-pipe"], {
      detached: browserSpawnDetached,
      env: { ...prepared.env, ...prepared.display.env },
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    });
    const spawnFailed = new Promise<Error>((resolve) => child.once("error", resolve));
    const pid = child.pid;
    if (pid === undefined) throw await spawnFailed;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    void exited.then(() => removeBrowserPidFile(prepared.profile, pid));
    const writeStream = child.stdio[3];
    const readStream = child.stdio[4];
    try {
      if (!writeStream || !("write" in writeStream) || !readStream || !("read" in readStream))
        throw new TypeError("CDP pipe streams are missing");
      // A killed browser resets its pipe ends; unheard, that error would crash the host.
      for (const stream of [writeStream, readStream]) stream.on("error", () => {});
      await writeBrowserPidFile(prepared.profile, pid);
    } catch (error) {
      // The browser is already running: a start that fails from here on must not leave it behind.
      await terminateChild(child);
      throw error;
    }
    let closing: Promise<void> | undefined;
    const close = () =>
      (closing ??= (async () => {
        try {
          // Chrome quits cleanly, helpers and profile locks included, only when asked over its pipe; on Windows a kill
          // cannot ask, and a profile still held makes the owner's next start fail. The same request the pipe client sends.
          if (writeStream.writable)
            writeStream.write(`${JSON.stringify({ id: HOST_CLOSE_ID, method: "Browser.close" })}\0`);
          await terminateChild(child, { quitRequested: true });
        } finally {
          await prepared.release();
        }
      })());
    return { pipe: { readStream, writeStream }, exited, display: prepared.display, close };
  } catch (error) {
    await prepared.release();
    throw error;
  }
}
