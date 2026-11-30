import { homedir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { BrowserConnection } from "./connection.ts";
import { PipeCdpClient } from "./pipe.ts";
import type { PipeLink } from "./pipe.ts";

/** A CDP stream to a pane's browser, as the doriterm-ultimate SDK's `dt.browser.stream` opens it. */
export interface DoritermStream {
  write(bytes: Uint8Array): Promise<void>;
  readonly closed: Promise<unknown>;
  close(): void;
}

/** What connectDoriterm needs from the SDK's `dt.browser`: start the pane's browser, then stream to it. */
export interface DoritermBrowserApi {
  host(pane: string): Promise<unknown>;
  stream(pane: string, options: { onData: (bytes: Uint8Array) => void }): Promise<DoritermStream>;
}

export interface ConnectDoritermOptions {
  /** The pane's address, `"<machine>/<tab>/<pane>"`: its browser runs on that machine. */
  pane: string;
  /** The pane's machine, checked against the address when given. */
  on?: string | undefined;
  /** The SDK's `dt.browser`; by default the installed doriterm-ultimate skill's. */
  browser?: DoritermBrowserApi | undefined;
  storageRoot?: string | undefined;
  commandTimeoutMs?: number | undefined;
}

const SKILL_SDK = path.join(homedir(), ".agents", "skills", "doriterm-ultimate", "scripts", "sdk.ts");

const isBrowserApi = (value: unknown): value is DoritermBrowserApi =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "host") === "function" &&
  typeof Reflect.get(value, "stream") === "function";

async function installedBrowserApi(): Promise<DoritermBrowserApi> {
  const sdk: unknown = await import(SKILL_SDK).catch(() => undefined);
  const dt: unknown = typeof sdk === "object" && sdk !== null ? Reflect.get(sdk, "doriterm") : undefined;
  const browser: unknown = typeof dt === "object" && dt !== null ? Reflect.get(dt, "browser") : undefined;
  if (!isBrowserApi(browser)) {
    throw new Error(
      `connectDoriterm needs the doriterm-ultimate skill with dt.browser (${SKILL_SDK}); install or update it, or pass { browser }`,
    );
  }
  return browser;
}

async function linkTo(browser: DoritermBrowserApi, pane: string): Promise<PipeLink> {
  const readStream = new PassThrough();
  const stream = await browser.stream(pane, { onData: (bytes) => readStream.write(Buffer.from(bytes)) });
  const forward = async (chunk: Buffer, done: (error?: Error) => void) => {
    let failure: Error | undefined;
    try {
      await stream.write(chunk);
    } catch (error) {
      failure = error instanceof Error ? error : Error(String(error));
    }
    done(failure);
  };
  const writeStream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      void forward(chunk, done);
    },
  });
  const exited = stream.closed.then(() => {
    readStream.end();
  });
  return { readStream, writeStream, exited, close: async () => stream.close(), headless: true };
}

/**
 * The page in a Doriterm browser pane, the one the person sees: the browser runs on the pane's
 * machine (hc's browser host) and this is one more client of it, with a CDP session of its own.
 * Refused while another agent holds the pane; waits while a person has it focused (the SDK's rules).
 * Closing the page's connection never closes the pane's browser.
 */
export async function connectDoriterm({ pane, on, browser, storageRoot, commandTimeoutMs }: ConnectDoritermOptions) {
  if (on !== undefined && !pane.startsWith(`${on}/`)) throw new TypeError(`${pane} is not a pane on ${on}`);
  const api = browser ?? (await installedBrowserApi());
  await api.host(pane);
  const client = new PipeCdpClient({ link: () => linkTo(api, pane), commandTimeoutMs, logId: `doriterm:${pane}` });
  const connection = await new BrowserConnection(client, { storageRoot }).initialize();
  const target = (await connection.listTargets()).find((candidate) => candidate.type === "page");
  return target ? connection.attachPage(target.id) : connection.newTab();
}
