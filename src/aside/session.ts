// Aside engine: drives the user's Aside browser through one long-lived Aside CLI process that
// keeps one REPL session, so `const` bindings, `page` and globals persist between calls. A
// fresh `aside repl "<code>"` per call would start a new session every time and lose `page`.
// Which process that is depends on the CLI (cli-contract.ts): a piped `aside repl` evaluating
// one stdin line per call (line-transport.ts), or `aside mcp`'s `repl` tool where a piped
// `aside repl` runs stdin as one script at EOF (mcp-transport.ts, #255).
// Only `aside repl` and `aside mcp`'s `repl` tool run code: `aside exec` hands the task to Aside's own model.
import { randomBytes } from "node:crypto";
import { findSnapshotLines, validateSnapshotOptions } from "../snapshot-diff.ts";
import { uncheckedCliUpdate } from "./cli-update.ts";
import type { AsideCliUpdate } from "./cli-update.ts";
import { AsideReplError } from "./errors.ts";
import { LineTransport } from "./line-transport.ts";
import { McpTransport } from "./mcp-transport.ts";
import { parseJobProbe, parseJobReport, pollJobLine, probeJobLine, startJobLine } from "./repl-job.ts";
import type { AsideChildProcess, AsideSessionOptions, AsideSnapshotOptions } from "./session-types.ts";

export { AsideReplError } from "./errors.ts";
export { findAsideBinary } from "./cli-binary.ts";

type JsonObject = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null;

export const DEFAULT_START_TIMEOUT_MS = 15_000;
export const DEFAULT_CALL_TIMEOUT_MS = 125_000;
// `aside repl --help` and the mcp repl tool: "120s timeout" per evaluation (repl-job.ts).
export const DEFAULT_REPL_EVAL_LIMIT_MS = 120_000;
// Evaluations the CLI itself may fail in a row while the job lives on before the call gives up.
const MAX_CLI_FAILURES = 3;

type Transport = LineTransport | McpTransport;

export class AsideSession {
  #transport: Transport;
  #queue: Promise<unknown> = Promise.resolve();
  #callTimeoutMs: number;
  // One evaluation waits at most half the CLI's limit, and gets the other half to answer.
  #sliceMs: number;
  #protocol: "line" | "mcp";
  #respawn: (() => Promise<AsideChildProcess>) | null;
  #startTimeoutMs: number;
  // The current REPL ran a call for this session, so its job table must still be there.
  #hasState = false;
  #closed = false;
  declare engine: "aside";
  declare account: string | null;
  declare sessionDir: string | null;
  /** What connectAside() did to keep the Aside CLI on its newest release before this session. */
  cliUpdate: AsideCliUpdate = uncheckedCliUpdate(null, "the session was not started by connectAside()");

  // protocol "line" drives a piped `aside repl` child, "mcp" an `aside mcp` child.
  constructor(
    child: AsideChildProcess,
    {
      callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
      replEvalLimitMs = DEFAULT_REPL_EVAL_LIMIT_MS,
      protocol = "line",
      account = null,
      respawn,
      startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
    }: AsideSessionOptions = {},
  ) {
    this.#protocol = protocol;
    this.#transport = this.#transportFor(child);
    this.#callTimeoutMs = callTimeoutMs;
    this.#sliceMs = Math.max(1, Math.floor(replEvalLimitMs / 2));
    this.#respawn = respawn ?? null;
    this.#startTimeoutMs = startTimeoutMs;
    this.engine = "aside";
    this.account = account;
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

  // A call lasts up to callTimeoutMs however long that is: the code runs as a job in the REPL and
  // each evaluation waits on it for one slice below the CLI's own limit (repl-job.ts).
  async runWithLogs(code: string): Promise<{ value: unknown; logs: string[] }> {
    if (typeof code !== "string" || code.trim() === "") throw new TypeError("run() needs JavaScript source");
    const run = this.#queue.then(() => this.#runJob(code));
    this.#queue = run.catch(() => {});
    return run;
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

  async #runJob(code: string): Promise<{ value: unknown; logs: string[] }> {
    const id = randomBytes(6).toString("hex");
    const tag = `OMOW_RESULT_${id}:`;
    const deadline = Date.now() + this.#callTimeoutMs;
    const logs: string[] = [];
    let started = false;
    let cliFailures = 0;
    for (;;) {
      const waitMs = Math.max(0, Math.min(this.#sliceMs, deadline - Date.now()));
      const line = started
        ? pollJobLine(id, tag, waitMs)
        : startJobLine(code, { id, tag, waitMs, expectState: this.#hasState });
      let output: string[];
      try {
        output = await this.#evaluate(line, tag, waitMs + this.#sliceMs, started);
      } catch (error) {
        // The REPL lines catch every error the code throws, so a repl_error here is the CLI failing
        // the evaluation itself: its evaluation limit, or a lost connection to the Aside app.
        if (!(error instanceof AsideReplError) || error.code !== "repl_error") throw error;
        const answer = await this.#evaluate(probeJobLine(id, tag), tag, this.#sliceMs, true);
        const probe = parseJobProbe(answer.find((entry) => entry.startsWith(tag))?.slice(tag.length) ?? "");
        if (probe.job && ++cliFailures <= MAX_CLI_FAILURES && Date.now() < deadline) {
          started = true;
          continue;
        }
        if (probe.table)
          throw new AsideReplError("repl_error", error.message, { output: error.output, stateLost: false });
        this.#hasState = false;
        throw new AsideReplError(
          "repl_reset",
          `${error.message}\nAside reset its REPL session with that error: globals and \`page\` are gone, browser tabs stay open. The call may have acted on the page; check it before repeating the call.`,
          { output: error.output, stateLost: true },
        );
      }
      started = true;
      this.#hasState = true;
      const reportAt = output.findIndex((entry) => entry.startsWith(tag));
      logs.push(...output.filter((_, at) => at !== reportAt));
      if (reportAt === -1)
        throw new AsideReplError("repl_no_result", "aside repl finished the call without a result line", { output });
      const report = parseJobReport(output[reportAt]?.slice(tag.length) ?? "");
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
            `Aside reset its REPL session (it ends any single evaluation after its limit): globals and \`page\` are gone, browser tabs stay open. ${report.ran ? "The call had started and may have acted on the page; check it before repeating the call." : "The call did not run."}`,
            { output: logs, stateLost: true },
          );
        case "pending":
          if (Date.now() < deadline) continue;
          throw new AsideReplError(
            "repl_timeout",
            `the call did not finish within ${this.#callTimeoutMs} ms; its code is still running in the REPL, and the session stays usable`,
            { output: logs, stateLost: false },
          );
      }
    }
  }

  // A transport that died (the CLI exited, or an evaluation never answered and the CLI was
  // stopped) is replaced by a fresh CLI child. The interrupted code is never replayed.
  async #evaluate(line: string, tag: string, timeoutMs: number, jobStarted: boolean): Promise<string[]> {
    if (this.#closed) throw new AsideReplError("repl_closed", "aside repl session is closed", { stateLost: true });
    if (this.#transport.closed) throw await this.#reconnect(null, false);
    try {
      return await this.#transport.call(line, { tag, timeoutMs });
    } catch (error) {
      if (this.#closed || !this.#transport.closed || !(error instanceof AsideReplError)) throw error;
      throw await this.#reconnect(error, jobStarted || error.code === "repl_timeout");
    }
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
    try {
      this.#transport = this.#transportFor(await this.#respawn());
      await this.#transport.ready(this.#startTimeoutMs);
    } catch (error) {
      await this.#transport.close();
      const reason = error instanceof Error ? error.message : String(error);
      return new AsideReplError("repl_closed", `${what}; reconnecting to Aside failed: ${reason}`, {
        output,
        stateLost: true,
      });
    }
    if (this.#closed) await this.#transport.close();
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
