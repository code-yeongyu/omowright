import { compactSnapshot } from "./llm.ts";
import type { SnapshotResult } from "./llm.ts";
import { waitForCaptcha } from "./captcha-wait.ts";
import type { CaptchaWaitOptions } from "./captcha-wait.ts";
import { defaultCaptchaOcr } from "./captcha-ocr.ts";

export interface CaptchaPoint {
  x: number;
  y: number;
}

export interface CaptchaBounds extends CaptchaPoint {
  width: number;
  height: number;
}

export type CaptchaOcr = (png: Buffer) => unknown;

export interface CaptchaPage {
  snapshot(): Promise<string | SnapshotResult>;
  mouse: {
    move(x: number, y: number, options?: { steps?: number }): Promise<unknown>;
    click(x: number, y: number): Promise<unknown>;
    down(): Promise<unknown>;
    up(): Promise<unknown>;
  };
  screenshot(options: { type: "png"; clip?: CaptchaBounds }): Promise<Buffer>;
}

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
// Checkbox widgets draw the checkbox at the left of their frame.
const DEFAULT_CLICK_X_FRACTION = 0.15;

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
  return { x: bounds.x + bounds.width * DEFAULT_CLICK_X_FRACTION, y: bounds.y + bounds.height / 2 };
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

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createCaptcha<P extends CaptchaPage>(page: P, options: CaptchaOptions = {}) {
  const ocr: CaptchaOcr = options.ocr ?? defaultCaptchaOcr(process.env);

  async function settleAndSnapshot(settleMs: number) {
    await delay(settleMs);
    return compactSnapshot(await page.snapshot());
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
        await page.mouse.move(point.x, point.y, { steps: opts.approachSteps });
      }
      await page.mouse.click(point.x, point.y);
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
      await page.mouse.move(from.x, from.y);
      await delay(holdMs);
      await page.mouse.down();
      try {
        await delay(holdMs);
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          await page.mouse.move(Math.round(from.x + (to.x - from.x) * t), Math.round(from.y + (to.y - from.y) * t));
        }
        await delay(holdMs);
      } finally {
        await page.mouse.up();
      }
      return settleAndSnapshot(settleMs);
    },

    async readText(bounds?: CaptchaBounds) {
      const buffer = await page.screenshot(bounds ? { type: "png", clip: bounds } : { type: "png" });
      return ocr(buffer);
    },
  };
}
