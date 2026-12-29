import { compactSnapshot } from "./llm.ts";
import type { SnapshotResult } from "./llm.ts";
import type { CaptchaBounds, CaptchaDriver } from "./captcha-driver.ts";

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

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function pageDriver(page: CaptchaPage): CaptchaDriver {
  return {
    async press(point, approachSteps) {
      if (approachSteps !== undefined) await page.mouse.move(point.x, point.y, { steps: approachSteps });
      await page.mouse.click(point.x, point.y);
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
