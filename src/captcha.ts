import { waitForCaptcha } from "./captcha-wait.ts";
import type { CaptchaWaitOptions } from "./captcha-wait.ts";
import { defaultCaptchaOcr } from "./captcha-ocr.ts";
import type { CaptchaBounds, CaptchaDriver, CaptchaPoint } from "./captcha-driver.ts";
import { delay, pageDriver } from "./captcha-page.ts";
import type { CaptchaPage } from "./captcha-page.ts";
import { sessionDriver } from "./captcha-session.ts";
import type { CaptchaSession } from "./captcha-session.ts";

export type { CaptchaBounds, CaptchaPoint } from "./captcha-driver.ts";
export type { CaptchaPage } from "./captcha-page.ts";
export type { CaptchaSession } from "./captcha-session.ts";

export type CaptchaOcr = (png: Buffer) => unknown;

export interface CaptchaOptions {
  ocr?: CaptchaOcr | undefined;
}

export interface CaptchaClickOptions {
  point?: CaptchaPoint;
  settleMs?: number;
  approachSteps?: number;
}

export interface CaptchaDragOptions {
  steps?: number;
  settleMs?: number;
  holdMs?: number;
}

const DEFAULT_DRAG_STEPS = 20;
const CLICK_SETTLE_MS = 3000;
const DRAG_SETTLE_MS = 2000;
const DRAG_HOLD_MS = 200;
// Measured from the frame's left edge: reCAPTCHA draws its checkbox at 13-41 px, hCaptcha at 17-45 px.
const CHECKBOX_X = 30;

function validatePoint(point: Partial<CaptchaPoint> | null | undefined): asserts point is CaptchaPoint {
  if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) {
    throw new TypeError("point coordinates must be finite numbers");
  }
}

function defaultClickPoint(bounds: CaptchaBounds) {
  validatePoint(bounds);
  if (
    !Number.isFinite(bounds.width) ||
    bounds.width <= 0 ||
    !Number.isFinite(bounds.height) ||
    bounds.height <= 0 ||
    !Number.isFinite(bounds.x + bounds.width) ||
    !Number.isFinite(bounds.y + bounds.height)
  ) {
    throw new RangeError("bounds must have positive finite dimensions and finite edges");
  }
  return { x: bounds.x + Math.min(CHECKBOX_X, bounds.width / 2), y: bounds.y + bounds.height / 2 };
}

function validateSteps(steps: number) {
  if (!Number.isSafeInteger(steps) || steps <= 0) {
    throw new RangeError("steps must be a positive safe integer");
  }
}

function validateDelayMs(name: string, value: number) {
  if (!Number.isFinite(value) || value < 0 || value > 2147483647) {
    throw new RangeError(`${name} must be between 0 and 2147483647`);
  }
}

const driverFor = (target: CaptchaPage | CaptchaSession): CaptchaDriver =>
  "cooperate" in target ? sessionDriver(target) : pageDriver(target);

/** CAPTCHA input on a page this library drives, or on the user's own browser through a BrowserSkill session. */
export function createCaptcha<P extends CaptchaPage | CaptchaSession>(page: P, options: CaptchaOptions = {}) {
  const ocr: CaptchaOcr = options.ocr ?? defaultCaptchaOcr(process.env);
  const driver = driverFor(page);

  async function settleAndSnapshot(settleMs: number) {
    await delay(settleMs);
    return driver.read();
  }

  return {
    page,

    waitFor(opts?: CaptchaWaitOptions<P>) {
      return waitForCaptcha(page, opts);
    },

    async click(bounds: CaptchaBounds, opts: CaptchaClickOptions = {}) {
      const target = defaultClickPoint(bounds);
      const point = opts.point === undefined ? target : opts.point;
      validatePoint(point);
      if (
        point.x < bounds.x ||
        point.x >= bounds.x + bounds.width ||
        point.y < bounds.y ||
        point.y >= bounds.y + bounds.height
      ) {
        throw new RangeError("point must be inside bounds");
      }
      const settleMs = opts.settleMs === undefined ? CLICK_SETTLE_MS : opts.settleMs;
      validateDelayMs("settleMs", settleMs);
      if (opts.approachSteps !== undefined) {
        validateSteps(opts.approachSteps);
      }
      await driver.press(point, opts.approachSteps);
      return settleAndSnapshot(settleMs);
    },

    async drag(from: CaptchaPoint, to: CaptchaPoint, opts: CaptchaDragOptions = {}) {
      validatePoint(from);
      validatePoint(to);
      const steps = opts.steps === undefined ? DEFAULT_DRAG_STEPS : opts.steps;
      validateSteps(steps);
      const settleMs = opts.settleMs === undefined ? DRAG_SETTLE_MS : opts.settleMs;
      validateDelayMs("settleMs", settleMs);
      const holdMs = opts.holdMs === undefined ? DRAG_HOLD_MS : opts.holdMs;
      validateDelayMs("holdMs", holdMs);
      await driver.slide(from, to, { steps, holdMs });
      return settleAndSnapshot(settleMs);
    },

    /** The challenge as a PNG, for a caller that can look at it. */
    capture(bounds?: CaptchaBounds) {
      return driver.capture(bounds);
    },

    async readText(bounds?: CaptchaBounds) {
      return ocr(await driver.capture(bounds));
    },
  };
}
