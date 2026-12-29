import { test } from "node:test";
import assert from "node:assert/strict";
import { repinViewport } from "../src/index.ts";
import type { CdpResult, CdpSend, CdpSendOptions } from "../src/cdp-protocol.ts";
import type { ViewportSize } from "../src/viewport.ts";
import { field } from "./fixtures/read-field.ts";

type Call = { method: string; params?: unknown; sessionId?: unknown };
type Send = (method: string, params?: unknown, sessionId?: unknown, options?: CdpSendOptions) => Promise<unknown>;

// The fake answers only the command the viewport path drives; the overload is CdpSend's contract.
function cdpSend(reply: Send): CdpSend {
  function send<M extends string>(
    method: M,
    params?: object,
    sessionId?: string,
    options?: CdpSendOptions,
  ): Promise<CdpResult<M>>;
  function send(method: string, params?: object, sessionId?: string, options?: CdpSendOptions): Promise<unknown> {
    return reply(method, params, sessionId, options);
  }
  return send;
}

function recordingPage() {
  const calls: Call[] = [];
  const cached: ViewportSize[] = [];
  return {
    calls,
    cached,
    page: {
      cdp: {
        send: cdpSend(async (method, params, sessionId) => {
          calls.push({ method, params, sessionId });
          return {};
        }),
      },
      resolveSessionId: async () => "session",
      setCachedViewportSize(size: ViewportSize) {
        cached.push(size);
      },
    },
  };
}

function metric(call: Call | undefined, key: string) {
  assert.ok(call, "setDeviceMetricsOverride not called");
  assert.equal(call.method, "Emulation.setDeviceMetricsOverride");
  return field(call.params, key);
}

// Public protocol contract: an unnamed scale is 0 (the display's own), and a named
// scale is sent exactly, including 1.
test("repinViewport leaves the scale to the display when none is named", async () => {
  const { calls, cached, page } = recordingPage();
  const size = await repinViewport(page, { width: 1440, height: 900 });
  assert.deepEqual(size, { width: 1440, height: 900 });
  const call = calls.at(-1);
  assert.equal(metric(call, "width"), 1440);
  assert.equal(metric(call, "height"), 900);
  assert.equal(metric(call, "screenWidth"), 1440);
  assert.equal(metric(call, "screenHeight"), 900);
  assert.equal(metric(call, "deviceScaleFactor"), 0);
  assert.equal(metric(call, "mobile"), false);
  assert.equal(call?.sessionId, "session");
  assert.deepEqual(cached, [{ width: 1440, height: 900 }]);
});

test("repinViewport sends a named scale exactly, including 1", async () => {
  const { calls, page } = recordingPage();
  await repinViewport(page, { width: 800, height: 600 }, { deviceScaleFactor: 1 });
  assert.equal(metric(calls.at(-1), "deviceScaleFactor"), 1);
  await repinViewport(page, { width: 800, height: 600 }, { deviceScaleFactor: 2.625, mobile: true });
  assert.equal(metric(calls.at(-1), "deviceScaleFactor"), 2.625);
  assert.equal(metric(calls.at(-1), "mobile"), true);
});
