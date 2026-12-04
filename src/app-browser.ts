import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { detectBrowsers } from "./bsk/browsers.ts";
import type { BrowserConnection } from "./connection.ts";
import { blockExternalApps } from "./external-apps.ts";
import { connectPipe } from "./pipe.ts";
import { displayPrerequisite, startDisplay, type AppDisplay } from "./virtual-display.ts";

type Env = Readonly<Record<string, string | undefined>>;
type AppPage = Awaited<ReturnType<BrowserConnection["newTab"]>>;

export interface AppBrowserOptions {
  /** The browser's own state directory: the profile lives in `<dir>/profile`, a virtual display's cookie in `<dir>`. */
  readonly dir: string;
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
  readonly platform?: NodeJS.Platform;
  readonly env?: Env;
}

export interface AppBrowser {
  readonly connection: BrowserConnection;
  /** The first tab, a regular omowright page: locators, snapshot, `setInputFiles`, and the rest. */
  readonly page: AppPage;
  readonly display: AppDisplay;
  /** Closes the browser, then stops a virtual display started for it. */
  close(): Promise<void>;
}

export class NoBrowserError extends Error {
  override readonly name = "NoBrowserError";
}

const NO_BROWSER = "Chrome or Chromium is not installed; install one or pass browserPath";

function browserPathOf(options: { readonly browserPath?: string | undefined }): string | null {
  if (options.browserPath !== undefined && options.browserPath !== "") return options.browserPath;
  return detectBrowsers()[0]?.binary ?? null;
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
  return [
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    `--window-size=${size.width},${size.height}`,
    ...(options.headless === true ? ["--headless"] : []),
    ...(platform === "linux" ? ["--password-store=basic"] : []),
    ...(options.browserArgs ?? []),
  ];
}

/**
 * Launches a long-lived application browser: a persistent profile under `dir`, driven over a pipe
 * (`--remote-debugging-pipe`) rather than a debugging port that any local process could reach, headed by default
 * with a private virtual display on a Linux host that has none, and no prompts to open other applications. The
 * browser keeps its own identity: no user agent or automation flag is set.
 */
export async function launchAppBrowser(options: AppBrowserOptions): Promise<AppBrowser> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const profile = join(options.dir, "profile");
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  if (options.blockExternalApps !== false) blockExternalApps(profile);
  const browserPath = browserPathOf(options);
  if (browserPath === null) throw new NoBrowserError(NO_BROWSER);
  const display =
    options.headless === true
      ? { env: {}, stop: async () => undefined }
      : await startDisplay({ platform, env, dir: options.dir });
  try {
    const connection = await connectPipe({
      browserPath,
      browserArgs: appBrowserArgs(profile, { ...options, platform }),
      spawnOptions: { env: { ...env, ...display.env } },
      storageRoot: profile,
    });
    const page = await connection.newTab(options.url ?? "about:blank");
    return {
      connection,
      page,
      display,
      close: async () => {
        await connection.close();
        await display.stop();
      },
    };
  } catch (error) {
    await display.stop();
    throw error;
  }
}
