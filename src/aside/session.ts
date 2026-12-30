// Aside engine: drives the user's Aside browser through one long-lived Aside CLI process that
// keeps one REPL session, so `const` bindings, `page` and globals persist between calls. A
// fresh `aside repl "<code>"` per call would start a new session every time and lose `page`.
// Which process that is depends on the CLI (cli-contract.ts): a piped `aside repl` evaluating
// one stdin line per call (line-transport.ts), or `aside mcp`'s `repl` tool where a piped
// `aside repl` runs stdin as one script at EOF (mcp-transport.ts, #255).
// Only `aside repl` and `aside mcp`'s `repl` tool run code: `aside exec` hands the task to Aside's own model.
import { randomBytes, randomUUID } from "node:crypto";
import { findSnapshotLines, validateSnapshotOptions } from "../snapshot-diff.ts";
import { uncheckedCliUpdate } from "./cli-update.ts";
import type { AsideCliUpdate } from "./cli-update.ts";
import { AsideReplError } from "./errors.ts";
import { LineTransport } from "./line-transport.ts";
import { McpTransport } from "./mcp-transport.ts";
import { callLine, parseCallReport, stateProbeLine } from "./repl-line.ts";
import type {
  AsideChildProcess,
  AsideSessionOptions,
  AsideSnapshotOptions,
  AsideWaitOptions,
} from "./session-types.ts";

export { AsideReplError } from "./errors.ts";
export { findAsideBinary } from "./cli-binary.ts";

type JsonObject = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null;

export const DEFAULT_START_TIMEOUT_MS = 15_000;
// Aside stops one REPL evaluation after 120 s (repl-line.ts); wait a little longer for its own error.
export const DEFAULT_CALL_TIMEOUT_MS = 125_000;
// Budget for the one evaluation that asks whether the REPL kept the session's state.
const STATE_PROBE_TIMEOUT_MS = 15_000;
const DEFAULT_WAIT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_WAIT_INTERVAL_MS = 2_000;

type Transport = LineTransport | McpTransport;

export class AsideSession {
  #transport: Transport;
  #queue: Promise<unknown> = Promise.resolve();
  #callTimeoutMs: number;
  #protocol: "line" | "mcp";
  #respawn: (() => Promise<AsideChildProcess>) | null;
  #startTimeoutMs: number;
  // Set on globalThis by every call; a REPL without it lost the session's globals and `page`.
  #marker = randomBytes(8).toString("hex");
  // The current REPL ran a call for this session, so the marker must still be there.
  #hasState = false;
  #closed = false;
  declare engine: "aside";
  declare connectionId: string;
  declare account: string | null;
  declare profile: string | null;
  declare incognito: boolean;
  declare sessionDir: string | null;
  /** What connectAside() did to keep the Aside CLI on its newest release before this session. */
  cliUpdate: AsideCliUpdate = uncheckedCliUpdate(null, "the session was not started by connectAside()");

  // protocol "line" drives a piped `aside repl` child, "mcp" an `aside mcp` child.
  constructor(
    child: AsideChildProcess,
    {
      callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
      protocol = "line",
      account = null,
      profile = null,
      incognito = false,
      respawn,
      startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
    }: AsideSessionOptions = {},
  ) {
    this.#protocol = protocol;
    this.#transport = this.#transportFor(child);
    this.#callTimeoutMs = callTimeoutMs;
    this.#respawn = respawn ?? null;
    this.#startTimeoutMs = startTimeoutMs;
    this.engine = "aside";
    this.connectionId = randomUUID();
    this.account = account;
    this.profile = profile;
    this.incognito = incognito;
    this.sessionDir = null;
  }

  async ready(timeoutMs = DEFAULT_START_TIMEOUT_MS) {
    const { account, sessionDir } = await this.#transport.ready(timeoutMs);
    if (account) this.account = account;
    if (sessionDir) this.sessionDir = sessionDir;
    return this;
  }

  // State the code keeps on globalThis survives between calls; its locals do not.
  async run(code: string): Promise<unknown> {
    return (await this.runWithLogs(code)).value;
  }

  async runWithLogs(code: string): Promise<{ value: unknown; logs: string[] }> {
    if (typeof code !== "string" || code.trim() === "") throw new TypeError("run() needs JavaScript source");
    const run = this.#queue.then(() => this.#runCall(code));
    this.#queue = run.catch(() => {});
    return run;
  }

  // Waits for a human step (a code sent by e-mail, an approval on a phone) for up to timeoutMs:
  // `check` runs as its own short call every intervalMs until it returns a truthy value, which
  // waitFor() returns. One call cannot wait that long: Aside ends any evaluation after 120 s.
  async waitFor(
    check: string,
    { timeoutMs = DEFAULT_WAIT_TIMEOUT_MS, intervalMs = DEFAULT_WAIT_INTERVAL_MS }: AsideWaitOptions = {},
  ): Promise<unknown> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0)
      throw new RangeError(`waitFor() needs a finite timeoutMs of 0 or more, got ${timeoutMs}`);
    if (!Number.isFinite(intervalMs) || intervalMs <= 0)
      throw new RangeError(`waitFor() needs a finite intervalMs above 0, got ${intervalMs}`);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await this.run(check);
      if (value) return value;
      const left = deadline - Date.now();
      if (left <= 0)
        throw new AsideReplError(
          "repl_timeout",
          `waitFor: the check did not pass within ${timeoutMs} ms; the session and its page are still there`,
          { stateLost: false },
        );
      await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, left)));
    }
  }

  async open(url: string) {
    return this.run(
      `const omowTab = await openTab(${JSON.stringify(String(url))});\nreturn { url: omowTab.url(), title: await omowTab.title() };`,
    );
  }

  // Refs in the tree are Aside refs, valid for page.locator() inside run().
  async snapshot({ find, context, interactive, showHidden, selector, ref }: AsideSnapshotOptions = {}) {
    validateSnapshotOptions({ find, context });
    const options = Object.fromEntries(
      Object.entries({ interactive, showHidden, selector, ref }).filter(([, value]) => value !== undefined),
    );
    const result = await this.run(
      `if (!page) throw new Error("no current page: call open(url) first");\nconst omowSnap = await snapshot(page, ${JSON.stringify(options)});\nreturn { tree: omowSnap.tree, diff: omowSnap.diff };`,
    );
    if (find === undefined) return result;
    const tree = isObject(result) && typeof result["tree"] === "string" ? result["tree"] : undefined;
    const found = findSnapshotLines({ tree, refs: {} }, find, context);
    return { tree: found.tree, find: found.find };
  }

  async close() {
    this.#closed = true;
    await this.#transport.close();
  }

  async #runCall(code: string): Promise<{ value: unknown; logs: string[] }> {
    const tag = `OMOW_RESULT_${randomBytes(6).toString("hex")}:`;
    const line = callLine(code, { session: this.#marker, tag, expectState: this.#hasState });
    let output: string[];
    try {
      output = await this.#evaluate(line, tag, this.#callTimeoutMs);
    } catch (error) {
      // The line catches every error the code throws, so a repl_error here is the CLI failing the
      // evaluation itself: its 120 s limit, or a lost connection to the Aside app.
      if (!(error instanceof AsideReplError) || error.code !== "repl_error") throw error;
      throw await this.#afterCliError(error, tag);
    }
    const reportAt = output.findIndex((entry) => entry.startsWith(tag));
    const logs = output.filter((_, at) => at !== reportAt);
    if (reportAt === -1)
      throw new AsideReplError("repl_no_result", "aside repl finished the call without a result line", {
        output,
        stateLost: false,
      });
    this.#hasState = true;
    const report = parseCallReport(output[reportAt]?.slice(tag.length) ?? "");
    switch (report.kind) {
      case "value":
        return { value: report.value, logs };
      case "error":
        throw new AsideReplError("repl_error", report.error, { output: logs, stateLost: false });
      case "unserializable":
        throw new AsideReplError(
          "repl_unserializable",
          "the code returned a value with no JSON form (a function, symbol or undefined member); return plain data",
          { output, stateLost: false },
        );
      case "lost":
        this.#hasState = false;
        throw new AsideReplError(
          "repl_reset",
          "Aside reset its REPL session since the last call: globals and `page` are gone, browser tabs stay open. The call did not run.",
          { output: logs, stateLost: true },
        );
    }
  }

  async #afterCliError(error: AsideReplError, tag: string): Promise<AsideReplError> {
    let answer: string[];
    try {
      answer = await this.#evaluate(stateProbeLine(this.#marker, tag), tag, STATE_PROBE_TIMEOUT_MS);
    } catch {
      // The probe failed too (the CLI lost the Aside app): nothing says the state survived.
      this.#hasState = false;
      return new AsideReplError(error.code, error.message, { output: error.output, stateLost: true });
    }
    if (answer.includes(`${tag}kept`))
      return new AsideReplError("repl_error", error.message, { output: error.output, stateLost: false });
    this.#hasState = false;
    return new AsideReplError(
      "repl_reset",
      `${error.message}\nAside reset its REPL session with that error (it ends any single evaluation after 120 s): globals and \`page\` are gone, browser tabs stay open. The call may have acted on the page; check it before repeating it, and wait for long steps with waitFor().`,
      { output: error.output, stateLost: true },
    );
  }

  // A transport that died (the CLI exited, or an evaluation never answered and the CLI was
  // stopped) is replaced by a fresh CLI child. The interrupted code is never replayed.
  async #evaluate(line: string, tag: string, timeoutMs: number): Promise<string[]> {
    if (this.#closed) throw new AsideReplError("repl_closed", "aside repl session is closed", { stateLost: true });
    if (this.#transport.closed) throw await this.#reconnect(null, false);
    try {
      return await this.#transport.call(line, { tag, timeoutMs });
    } catch (error) {
      if (!(error instanceof AsideReplError)) throw error;
      if (this.#closed) throw this.#closedDuring(error.message, error.output);
      if (!this.#transport.closed) throw error;
      throw await this.#reconnect(error, true);
    }
  }

  #closedDuring(what: string, output: string[]): AsideReplError {
    return new AsideReplError("repl_closed", `${what}; the session was closed`, { output, stateLost: true });
  }

  async #reconnect(cause: AsideReplError | null, mayHaveRun: boolean): Promise<AsideReplError> {
    const what = cause?.message ?? "the Aside CLI process ended after the last call";
    const output = cause?.output ?? [];
    this.#hasState = false;
    if (!this.#respawn)
      return new AsideReplError(cause?.code ?? "repl_closed", `${what}; the session is closed`, {
        output,
        stateLost: true,
      });
    // Reap the old child first: one stopped after a call that never answered may ignore SIGTERM.
    await this.#transport.close();
    if (this.#closed) return this.#closedDuring(what, output);
    try {
      const child = await this.#respawn();
      // Sub-profiles belong to one CLI process, so each spawned process is a new connection identity.
      this.connectionId = randomUUID();
      this.#transport = this.#transportFor(child);
      // close() ran while the child started: close() may have reached only the old transport.
      if (this.#closed) {
        await this.#transport.close();
        return this.#closedDuring(what, output);
      }
      await this.#transport.ready(this.#startTimeoutMs);
    } catch (error) {
      await this.#transport.close();
      const reason = error instanceof Error ? error.message : String(error);
      return new AsideReplError("repl_closed", `${what}; reconnecting to Aside failed: ${reason}`, {
        output,
        stateLost: true,
      });
    }
    if (this.#closed) {
      await this.#transport.close();
      return this.#closedDuring(what, output);
    }
    return new AsideReplError(
      "repl_reset",
      `${what}. omowright started a new Aside REPL session: globals and \`page\` are gone, browser tabs stay open. ${mayHaveRun ? "The interrupted call may have acted on the page; check it before repeating the call." : "The call did not run."}`,
      { output, stateLost: true },
    );
  }

  #transportFor(child: AsideChildProcess): Transport {
    return this.#protocol === "mcp" ? new McpTransport(child) : new LineTransport(child);
  }
}
