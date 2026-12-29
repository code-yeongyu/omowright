import { test } from "node:test";
import assert from "node:assert/strict";
import { OmOPage } from "../src/core.ts";
import type { PageFrameManager, PageHost } from "../src/core.ts";
import type { CdpEventMeta, CdpEventPayload, CdpResult, CdpSendOptions, CdpUnsubscribe } from "../src/cdp-protocol.ts";

type Listener = (event: unknown, meta: { sessionId: string }) => unknown;

class NavigationCdp {
  listeners = new Map<string, Set<Listener>>();
  errorText: string | undefined;
  ready = false;
  emit(name: string, event: object) {
    for (const listener of this.listeners.get(name) ?? []) listener(event, { sessionId: "s1" });
  }

  on<E extends string>(name: E, listener: (event: CdpEventPayload<E>, meta: CdpEventMeta) => unknown): CdpUnsubscribe;
  on(name: string, listener: Listener) {
    const listeners = this.listeners.get(name) ?? new Set();
    listeners.add(listener);
    this.listeners.set(name, listeners);
    return () => listeners.delete(listener);
  }
  send<M extends string>(name: M, params?: object, sessionId?: string, options?: CdpSendOptions): Promise<CdpResult<M>>;
  async send(name: string, params?: { expression?: string }): Promise<unknown> {
    if (name === "Runtime.evaluate") {
      const probe = {
        bodyExists: true,
        interactiveCount: this.ready ? 3 : 0,
        landmarkCount: 0,
        textChars: this.ready ? 400 : 0,
      };
      return {
        result: { value: params?.expression?.includes("interactiveSelector") ? probe : true, objectId: "window" },
      };
    }
    if (name === "Runtime.callFunctionOn") return { result: {} };
    if (name === "Page.navigate") {
      if (this.errorText) return { errorText: this.errorText };
      return { frameId: "f1" };
    }
    if (name === "Page.getFrameTree") return { frameTree: { frame: { id: "f1", url: "https://example.test/" } } };

    return {};
  }
  async discoverTargets() {
    return [];
  }
}

function pageFor(cdp: NavigationCdp) {
  const frames: PageFrameManager = {
    mainFrameId: "f1",
    getFrame: () => null,
    frames: new Map(),
    hasSession: () => true,
    collectDescendantFrames: () => [],
    ensureInjected: async () => null,
    invalidateContext: () => {},
    resolveFrameIdForSnapshotPrefix: () => null,
    setSnapshotFramePrefixMap: () => {},
  };
  const host: PageHost = {
    extensionBridgeRoute: {},
    page: null,
    resolvePageSession: async () => "s1",
    resolvePath: (value) => value,
    ensurePath: async (value) => value,
    registerReadableDownloadPath: (value) => value,
    resolvePopup: async () => null,
    openPopupTab: async () => null,
    closeTab: async () => null,
  };
  return new OmOPage(cdp, frames, "t1", "s1", host);
}

const SILENCE_MS = 400;

/** A page whose file of `type` arrives in pieces for `forMs`, and which can be used once `done`. */
function arriving(cdp: NavigationCdp, type: string, forMs: number, done: boolean) {
  const requestId = "r1";
  cdp.emit("Network.requestWillBeSent", { requestId, type, request: { url: "https://example.test/app.js" } });
  const piece = setInterval(
    () => cdp.emit("Network.dataReceived", { requestId, dataLength: 1000, encodedDataLength: 1000 }),
    50,
  );
  const end = setTimeout(() => {
    clearInterval(piece);
    cdp.emit("Network.loadingFinished", { requestId, encodedDataLength: 100_000 });
    cdp.ready = done;
  }, forMs);
  return () => (clearInterval(piece), clearTimeout(end));
}

async function open(type: string, forMs: number, done: boolean) {
  const cdp = new NavigationCdp();
  const going = pageFor(cdp).goto("https://example.test/", { timeout: SILENCE_MS });
  const outcome = going.then(
    () => "open",
    (error: Error) => error.name,
  );
  await new Promise((resolve) => setImmediate(resolve));
  const stop = arriving(cdp, type, forMs, done);
  try {
    return await outcome;
  } finally {
    stop();
  }
}

test("goto waits for a page whose script is still arriving after the timeout", async () => {
  assert.equal(await open("Script", SILENCE_MS * 4, true), "open");
});

test("goto gives up on a page that receives nothing any more", async () => {
  assert.equal(await open("Script", 100, false), "NavigationReadinessTimeoutError");
});

test("a stream that keeps sending does not hold goto open", async () => {
  assert.equal(await open("Media", SILENCE_MS * 6, false), "NavigationReadinessTimeoutError");
});
