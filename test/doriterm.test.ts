import { describe, expect, test } from "bun:test";
import { connectDoriterm, PipeCdpClient } from "../src/index.ts";
import type { DoritermBrowserApi, DoritermStream } from "../src/index.ts";

// Public API contract: connectDoriterm over the SDK's dt.browser stream. A responder stands in
// for hc's browser host (one client, one page target); unknown methods answer {}.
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
            if (message.method === "Target.getTargets") {
              reply({ ...base, result: { targetInfos: [{ targetId: "PANE", type: "page", url: "http://dev.test/", title: "dev" }] } });
            } else if (message.method === "Target.attachToTarget") {
              reply({ ...base, result: { sessionId: "S-PANE" } });
            } else {
              reply({ ...base, result: {} });
            }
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

describe("connectDoriterm", () => {
  test("hosts the pane's browser, then attaches its page over the SDK stream", async () => {
    const { browser, sent, calls } = fakePaneBrowser();
    const page = await connectDoriterm({ pane: "box/tb3/p7", on: "box", browser });
    expect(calls.slice(0, 2)).toEqual(["host box/tb3/p7", "stream box/tb3/p7"]);
    expect(sent.find((m) => m.method === "Target.attachToTarget")?.params?.["targetId"]).toBe("PANE");
    expect(page).toBeDefined();
    expect(sent.some((m) => m.method === "Target.createTarget")).toBe(false);
  });

  test("a pane on another machine than `on` is refused before anything opens", async () => {
    const { browser, calls } = fakePaneBrowser();
    await expect(connectDoriterm({ pane: "box/tb3/p7", on: "other", browser })).rejects.toThrow(TypeError);
    expect(calls).toEqual([]);
  });

  test("closing a linked client ends its stream and never closes the shared browser", async () => {
    const { browser, sent, calls } = fakePaneBrowser();
    const client = new PipeCdpClient({
      link: async () => {
        const { PassThrough, Writable } = await import("node:stream");
        const readStream = new PassThrough();
        const stream = await browser.stream("box/tb3/p7", { onData: (b) => readStream.write(Buffer.from(b)) });
        const writeStream = new Writable({ write: (chunk: Buffer, _e, done) => void stream.write(chunk).then(() => done()) });
        return { readStream, writeStream, exited: stream.closed, close: async () => stream.close(), headless: true };
      },
    });
    await client.ensureConnected();
    expect(client.isHeadless).toBe(true);
    await client.close();
    expect(calls.at(-1)).toBe("close");
    expect(sent.some((m) => m.method === "Browser.close")).toBe(false);
  });

  test("the SDK's refusal (another agent holds the pane) reaches the caller unchanged", async () => {
    const held = Object.assign(new Error("box/tb3/p7 is driven by t9"), { kind: "wrong_state", code: "held" });
    const { browser } = fakePaneBrowser({ refuse: held });
    await expect(connectDoriterm({ pane: "box/tb3/p7", browser })).rejects.toBe(held);
  });
});
