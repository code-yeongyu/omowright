// CAPTCHA input on an attached BrowserSkill session. Its only input at an arbitrary point is `drag`, which starts
// from an element plus an offset, so a viewport point is sent as an offset from the element under it.
import { BskRpcError } from "./bsk/ipc-client.ts";
import type { BskSession } from "./bsk/session.ts";
import { CSS_PATH_FN } from "./bsk/snapshot.ts";
import type { CaptchaBounds, CaptchaDriver, CaptchaPoint } from "./captcha-driver.ts";
import { cropPng } from "./png.ts";
import { optionalProperty } from "./bsk/reply-fields.ts";

export type CaptchaSession = Pick<BskSession, "cooperate" | "drag" | "evaluate" | "observe" | "screenshot">;

interface Anchor {
  readonly selector: string;
  readonly offset: CaptchaPoint;
  /** The `src` of a widget frame; undefined when the element is not a frame. */
  readonly frameSrc: string | null | undefined;
}

// The extension measures the offset from the center of the element's largest visible box and scrolls a partly
// visible element first, which would move the point; only a fully visible element keeps the two in agreement.
const ANCHOR_FN = String(function measureAnchor(
  point: { x: number; y: number },
  cssPath: (el: Element) => string | null,
) {
  const el = document.elementFromPoint(point.x, point.y);
  const selector = el && cssPath(el);
  if (!el || !selector) return null;
  let box = el.getBoundingClientRect();
  if (box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > innerHeight) return null;
  const boxes = Array.from(el.getClientRects());
  if (boxes.length > 1) box = boxes.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
  return {
    selector,
    x: point.x - (box.left + box.width / 2),
    y: point.y - (box.top + box.height / 2),
    frame: el.localName === "iframe",
    src: el.getAttribute("src"),
  };
});

// `unverified` compares nothing about the page, so other extensions and widgets that keep changing it do not refuse a
// read; a person using the tab still does.
async function evaluate(session: CaptchaSession, expression: string): Promise<unknown> {
  const { context_id } = await session.cooperate("sync");
  const reply = await session.evaluate(expression, { context: context_id, unverified: true });
  if (optionalProperty(reply, "ok") === false) {
    const text = optionalProperty(optionalProperty(reply, "error"), "text");
    throw new Error(`captcha could not measure the page: ${typeof text === "string" ? text : "unknown error"}`);
  }
  return optionalProperty(reply, "value");
}

async function anchorAt(session: CaptchaSession, point: CaptchaPoint): Promise<Anchor> {
  const value = await evaluate(
    session,
    `(${ANCHOR_FN})(${JSON.stringify({ x: point.x, y: point.y })}, ${CSS_PATH_FN})`,
  );
  const selector = optionalProperty(value, "selector");
  const x = optionalProperty(value, "x");
  const y = optionalProperty(value, "y");
  if (typeof selector !== "string" || typeof x !== "number" || typeof y !== "number") {
    throw new RangeError(
      `no fully visible element at (${point.x}, ${point.y}): scroll the whole widget into view and measure it again`,
    );
  }
  const src = optionalProperty(value, "src");
  const frameSrc = optionalProperty(value, "frame") === true ? (typeof src === "string" ? src : null) : undefined;
  return { selector, offset: { x, y }, frameSrc };
}

const PRESS_ATTEMPTS = 5;
const SETTLE_TIMEOUT_MS = 2000;

// The page changed before the press. `dispatched: false` is the extension saying that no input went out, even when it
// reports the effect as unknown. A false precondition is the swapped widget: never pressed.
function isBusyPage(error: unknown): error is BskRpcError {
  return (
    error instanceof BskRpcError &&
    optionalProperty(error.data, "reason") === "cooperation_sync_required" &&
    (optionalProperty(error.data, "effect_state") === "none" || optionalProperty(error.data, "dispatched") === false) &&
    !error.message.startsWith("Precondition failed")
  );
}

async function dragFrom(
  session: CaptchaSession,
  from: CaptchaPoint,
  delta: CaptchaPoint,
  timing: { durationMs: number; holdMs: number },
): Promise<void> {
  const { selector, offset, frameSrc } = await anchorAt(session, from);
  // The provider can swap the widget after the measurement; the extension checks this right before the press.
  const expect =
    frameSrc === undefined
      ? undefined
      : [{ target: selector, field: "attribute", attribute: "src", equals: frameSrc } as const];
  // Trying again is safe only after the measurement: the press follows the measured element, not a point.
  for (let attempt = 1; ; attempt += 1) {
    try {
      const { context_id } = await session.cooperate("sync");
      await session.drag({ selector, offset }, { delta, ...timing, context: context_id, expect });
      return;
    } catch (error) {
      if (!isBusyPage(error) || attempt === PRESS_ATTEMPTS) throw error;
      const { ready } = await session.cooperate("wait", { timeoutMs: SETTLE_TIMEOUT_MS });
      if (ready === false) throw error;
    }
  }
}

const PRESS = { delta: { x: 1, y: 0 }, durationMs: 50 } as const;
// The extension sends one move per 16 ms of a drag and accepts at most 5000 ms.
const STEP_MS = 16;
const MAX_DRAG_MS = 5000;

export function sessionDriver(session: CaptchaSession): CaptchaDriver {
  return {
    async press(point, approachSteps) {
      if (approachSteps !== undefined) {
        throw new TypeError("approachSteps needs a page: an attached session moves to the point by itself");
      }
      await dragFrom(session, point, PRESS.delta, { durationMs: PRESS.durationMs, holdMs: 0 });
    },
    async slide(from, to, { steps, holdMs }) {
      const durationMs = Math.min(steps * STEP_MS, MAX_DRAG_MS);
      await dragFrom(session, from, { x: to.x - from.x, y: to.y - from.y }, { durationMs, holdMs });
    },
    async capture(bounds?: CaptchaBounds) {
      const shot = await session.screenshot();
      if (bounds === undefined) return shot.buffer;
      const width = await evaluate(session, "innerWidth");
      if (typeof width !== "number") throw new TypeError("the page reported no viewport width");
      return cropPng(shot.buffer, bounds, width);
    },
    async read() {
      const text = optionalProperty(await session.observe(), "text");
      if (typeof text !== "string") throw new TypeError("observe returned no text");
      return text;
    },
  };
}
