import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SHELL } from "./fixtures/oopif-harness.ts";
import { removeTreeSync } from "./fixtures/remove-tree.ts";
import { connectDoriterm, PipeCdpClient } from "../src/index.ts";
import type { DoritermBrowserApi, DoritermStream } from "../src/index.ts";

// Public API contract: connectDoriterm over the SDK's dt.browser stream. A responder stands in
// for hc's browser host where no real browser is needed: every command answers {}.
interface Sent {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

function fakePaneBrowser(options: { refuse?: Error } = {}) {
  const sent: Sent[] = [];
  const calls: string[] = [];
  let ended: (() => void) | undefined;
  const browser: DoritermBrowserApi = {
    host: async (pane) => {
      calls.push(`host ${pane}`);
    },
    stream: async (pane, { onData }) => {
      calls.push(`stream ${pane}`);
      if (options.refuse) throw options.refuse;
      const reply = (message: object) => onData(new TextEncoder().encode(`${JSON.stringify(message)}\0`));
      let pending = "";
      const stream: DoritermStream = {
        write: async (bytes) => {
          pending += new TextDecoder().decode(bytes);
          for (let end = pending.indexOf("\0"); end !== -1; end = pending.indexOf("\0")) {
            const message: Sent = JSON.parse(pending.slice(0, end));
            pending = pending.slice(end + 1);
            sent.push(message);
            const base = { id: message.id, ...(message.sessionId ? { sessionId: message.sessionId } : {}) };
            reply({ ...base, result: {} });
          }
        },
        closed: new Promise<void>((resolve) => (ended = resolve)),
        close: () => {
          calls.push("close");
          ended?.();
        },
      };
      return stream;
    },
  };
  return { browser, sent, calls };
}

test(
  "hosts the pane's browser, then drives its existing tab over the SDK stream",
  { skip: !SHELL && "no chromium binary found" },
  async () => {
    const profile = mkdtempSync(path.join(tmpdir(), "omowright-doriterm-"));
    const shell = spawn(
      String(SHELL),
      ["--headless", "--remote-debugging-pipe", `--user-data-dir=${profile}`, "data:text/html,<title>pane</title>"],
      {
        stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
      },
    );
    const [toBrowser, fromBrowser] = [shell.stdio[3], shell.stdio[4]];
    assert.ok(toBrowser && "write" in toBrowser && fromBrowser && "on" in fromBrowser);
    const calls: string[] = [];
    let written = "";
    // hc's browser host, reduced to its contract: host, then a byte stream to the pane's browser.
    const browser: DoritermBrowserApi = {
      host: async (pane) => void calls.push(`host ${pane}`),
      stream: async (pane, { onData }) => {
        calls.push(`stream ${pane}`);
        fromBrowser.on("data", (chunk: Buffer) => onData(chunk));
        return {
          write: async (bytes) => {
            written += Buffer.from(bytes).toString("utf8");
            toBrowser.write(bytes);
          },
          closed: once(shell, "exit"),
          close: () => calls.push("close"),
        };
      },
    };
    try {
      const page = await connectDoriterm({ pane: "box/tb3/p7", on: "box", browser });
      assert.deepEqual(calls.slice(0, 2), ["host box/tb3/p7", "stream box/tb3/p7"]);
      assert.ok(written.includes('"Target.attachToTarget"'), "attached to the pane's tab");
      assert.ok(!written.includes('"Target.createTarget"'), "the pane's own tab, not a new one");
      assert.equal(await page.evaluate("2 + 3"), 5);
    } finally {
      shell.kill();
      await once(shell, "exit");
      removeTreeSync(profile);
    }
  },
);

test("a pane on another machine than `on` is refused before anything opens", async () => {
  const { browser, calls } = fakePaneBrowser();
  await assert.rejects(connectDoriterm({ pane: "box/tb3/p7", on: "other", browser }), TypeError);
  assert.deepEqual(calls, []);
});

test("closing a linked client ends its stream and never closes the shared browser", async () => {
  const { browser, sent, calls } = fakePaneBrowser();
  const client = new PipeCdpClient({
    link: async () => {
      const { PassThrough, Writable } = await import("node:stream");
      const readStream = new PassThrough();
      const stream = await browser.stream("box/tb3/p7", { onData: (b) => readStream.write(Buffer.from(b)) });
      const writeStream = new Writable({
        write: (chunk: Buffer, _e, done) => {
          void (async () => {
            await stream.write(chunk);
            done();
          })();
        },
      });
      return { readStream, writeStream, exited: stream.closed, close: async () => stream.close(), headless: true };
    },
  });
  await client.ensureConnected();
  assert.equal(client.isHeadless, true);
  await client.close();
  assert.equal(calls.at(-1), "close");
  assert.equal(
    sent.some((m) => m.method === "Browser.close"),
    false,
  );
});

test("the SDK's refusal (another agent holds the pane) reaches the caller unchanged", async () => {
  const held = Object.assign(new Error("box/tb3/p7 is driven by t9"), { kind: "wrong_state", code: "held" });
  const { browser } = fakePaneBrowser({ refuse: held });
  await assert.rejects(connectDoriterm({ pane: "box/tb3/p7", browser }), (error) => error === held);
});
