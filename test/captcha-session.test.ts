import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectPipe, createAgentTabs, createCaptcha } from "../src/index.ts";
import { BskRpcError } from "../src/bsk/ipc-client.ts";
import { BskSession } from "../src/bsk/session.ts";
import { decodePng, isColor, pixel } from "./fixtures/png.ts";
import { stubClient } from "./fixtures/bsk-stub-client.ts";
import { removeTreeSync } from "./fixtures/remove-tree.ts";
import { SHELL } from "./fixtures/oopif-harness.ts";

const html = `<!doctype html><body style="margin:0;height:3000px">
<iframe id="widget" src="about:blank?challenge=1" style="position:absolute;left:100px;top:200px;width:300px;height:76px;border:0"></iframe>
<div id="handle" style="position:absolute;left:100px;top:400px;width:40px;height:40px;background:rgb(0,102,204)"></div>
<div id="cut" style="position:absolute;left:100px;top:560px;width:300px;height:200px"></div>`;

const live = { skip: !SHELL && "no chromium binary found", timeout: 60_000 };

type Page = Awaited<ReturnType<ReturnType<typeof createAgentTabs>["create"]>>["page"];

async function withWidgetPage(run: (page: Page) => Promise<void>) {
  assert.ok(SHELL);
  const profile = mkdtempSync(path.join(tmpdir(), "omowright-captcha-session-"));
  try {
    const browser = await connectPipe({
      browserPath: SHELL,
      browserArgs: ["--headless", "--no-first-run", `--user-data-dir=${profile}`],
      storageRoot: profile,
    });
    try {
      const { page } = await createAgentTabs(browser).create("about:blank");
      await page.setViewportSize({ width: 800, height: 600 });
      await page.goto(`data:text/html,${encodeURIComponent(html)}`);
      await run(page);
    } finally {
      await browser.close();
    }
  } finally {
    removeTreeSync(profile);
  }
}

// The daemon is the boundary: scripts run in the real page, input is recorded as the extension would receive it.
const refusal = (message: string, effect: Record<string, unknown>) =>
  new BskRpcError("permission_denied", message, { reason: "cooperation_sync_required", ...effect });

interface Refusals {
  readonly syncs?: readonly number[];
  readonly drags?: Readonly<Record<number, string>>;
  readonly personBusy?: boolean;
  /** What the extension reports for a refused drag: it moves the pointer first, so the effect alone is unknown. */
  readonly dragEffect?: Record<string, unknown>;
}

const NOT_SENT = { effect_state: "unknown", dispatched: false };

function attached(page: Page, { syncs = [], drags = {}, personBusy = false, dragEffect = NOT_SENT }: Refusals = {}) {
  let sync = 0;
  let drag = 0;
  const pressed: unknown[] = [];
  const client = stubClient({
    "tool.cooperate": ({ action }: { action: string }) => {
      if (action !== "sync") return { ready: !personBusy };
      sync += 1;
      if (syncs.includes(sync)) throw refusal("Page changed while synchronizing", { effect_state: "none" });
      return { context_id: `ctx-${sync}` };
    },
    "tool.drag": (params: unknown) => {
      drag += 1;
      const message = drags[drag];
      if (message !== undefined) throw refusal(message, dragEffect);
      pressed.push(params);
      return {};
    },
    "tool.evaluate": async ({ expression }: { expression: string }) => ({
      ok: true,
      value: await page.evaluate(expression),
    }),
    "tool.observe": { text: "observed page" },
    "tool.screenshot": async () => ({
      image_base64: (await page.screenshot({ type: "png" })).toString("base64"),
      width: 800,
      height: 600,
    }),
  });
  const captcha = createCaptcha(new BskSession(client, { sessionId: "abcd" }), { ocr: () => null });
  return { captcha, drags: () => pressed, attempts: () => drag };
}

test("click on an attached session presses the frame at the checkbox and pins the frame it measured", live, () =>
  withWidgetPage(async (page) => {
    const { captcha, drags } = attached(page);
    const tree = await captcha.click({ x: 100, y: 200, width: 300, height: 76 }, { settleMs: 0 });
    assert.equal(tree, "observed page");
    assert.deepEqual(drags(), [
      {
        session_id: "abcd",
        // The frame's center is (250, 238); the checkbox point is (130, 238).
        source: { selector: "#widget", offset: { x: -120, y: 0 } },
        delta: { x: 1, y: 0 },
        duration_ms: 50,
        hold_ms: 0,
        context_id: "ctx-2",
        expect: [{ target: "#widget", field: "attribute", attribute: "src", equals: "about:blank?challenge=1" }],
      },
    ]);
  }),
);

test("drag on an attached session starts at the handle and moves by the distance", live, () =>
  withWidgetPage(async (page) => {
    const { captcha, drags } = attached(page);
    await captcha.drag({ x: 110, y: 420 }, { x: 330, y: 422 }, { steps: 40, holdMs: 120, settleMs: 0 });
    assert.deepEqual(drags(), [
      {
        session_id: "abcd",
        source: { selector: "#handle", offset: { x: -10, y: 0 } },
        delta: { x: 220, y: 2 },
        duration_ms: 640,
        hold_ms: 120,
        context_id: "ctx-2",
      },
    ]);
  }),
);

const WIDGET = { x: 100, y: 200, width: 300, height: 76 };
const BUSY = "The action's observed content changed; synchronize and replan";
const SWAPPED = "Precondition failed: #widget attribute src";

test("a page that keeps changing delays the press", live, () =>
  withWidgetPage(async (page) => {
    const { captcha, drags, attempts } = attached(page, { syncs: [2], drags: { 1: BUSY, 2: BUSY } });
    await captcha.click(WIDGET, { settleMs: 0 });
    assert.equal(attempts(), 3);
    assert.equal(drags().length, 1);
  }),
);

test("a swapped widget, a person at the tab or a change before the measurement stops the press", live, () =>
  withWidgetPage(async (page) => {
    const cases: [Refusals, RegExp, number][] = [
      [{ drags: { 1: SWAPPED } }, /Precondition failed/, 1],
      [{ drags: { 1: BUSY }, personBusy: true }, /observed content changed/, 1],
      [{ drags: { 1: BUSY }, dragEffect: { effect_state: "unknown" } }, /observed content changed/, 1],
      [{ syncs: [1] }, /Page changed while synchronizing/, 0],
      [{ drags: { 1: BUSY, 2: BUSY, 3: BUSY, 4: BUSY, 5: BUSY } }, /observed content changed/, 5],
    ];
    for (const [refusals, message, tried] of cases) {
      const { captcha, drags, attempts } = attached(page, refusals);
      await assert.rejects(captcha.click(WIDGET, { settleMs: 0 }), message);
      assert.equal(attempts(), tried);
      assert.deepEqual(drags(), []);
    }
  }),
);

test("a point on a cut-off element or with approachSteps sends no input", live, () =>
  withWidgetPage(async (page) => {
    const { captcha, drags } = attached(page);
    const cut = { x: 100, y: 560, width: 300, height: 40 };
    await assert.rejects(captcha.click(cut, { settleMs: 0 }), /scroll the whole widget into view/);
    await assert.rejects(
      captcha.click({ x: 100, y: 200, width: 300, height: 76 }, { approachSteps: 3, settleMs: 0 }),
      /approachSteps/,
    );
    assert.deepEqual(drags(), []);
  }),
);

test("capture on an attached session is the viewport cut to the bounds", live, () =>
  withWidgetPage(async (page) => {
    const { captcha } = attached(page);
    const image = decodePng(await captcha.capture({ x: 90, y: 400, width: 60, height: 40 }));
    assert.deepEqual([image.width, image.height], [60, 40]);
    assert.ok(isColor(pixel(image, 9, 20), [255, 255, 255]));
    assert.ok(isColor(pixel(image, 10, 20), [0, 102, 204]));
    assert.ok(isColor(pixel(image, 49, 39), [0, 102, 204]));
    await assert.rejects(captcha.capture({ x: 900, y: 0, width: 10, height: 10 }), /outside the viewport/);
  }),
);
