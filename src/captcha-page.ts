import { compactSnapshot } from "./llm.ts";
import type { SnapshotResult } from "./llm.ts";
import type { CaptchaBounds, CaptchaDriver, CaptchaPoint } from "./captcha-driver.ts";
import { planPress } from "./captcha-pointer.ts";

export interface CaptchaPage {
  snapshot(): Promise<string | SnapshotResult>;
  mouse: {
    move(x: number, y: number, options?: { steps?: number }): Promise<unknown>;
    /** Where the pointer is; without it a press starts at its own point. */
    readonly position?: CaptchaPoint;
    down(): Promise<unknown>;
    up(): Promise<unknown>;
  };
  screenshot(options: { type: "png"; clip?: CaptchaBounds }): Promise<Buffer>;
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function pageDriver(page: CaptchaPage): CaptchaDriver {
  return {
    async press(point, approachSteps) {
      const { moves, dwellMs, holdMs } = planPress(page.mouse.position ?? point, point, Math.random);
      if (approachSteps !== undefined) {
        await page.mouse.move(point.x, point.y, { steps: approachSteps });
      } else {
        for (const { x, y, waitMs } of moves) {
          await page.mouse.move(x, y);
          await delay(waitMs);
        }
      }
      await delay(dwellMs);
      await page.mouse.down();
      try {
        await delay(holdMs);
      } finally {
        await page.mouse.up();
      }
    },
    async slide(from, to, { steps, holdMs }) {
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
    },
    capture: (bounds) => page.screenshot(bounds ? { type: "png", clip: bounds } : { type: "png" }),
    async read() {
      return compactSnapshot(await page.snapshot());
    },
  };
}
