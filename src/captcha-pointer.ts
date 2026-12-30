import type { CaptchaPoint } from "./captcha-driver.ts";

export interface PointerMove extends CaptchaPoint {
  waitMs: number;
}

export interface PressPlan {
  moves: PointerMove[];
  dwellMs: number;
  holdMs: number;
}

const STEP_MS = 10;
const MAX_TRAVEL_MS = 900;

/**
 * One press the way a hand makes it: a slightly bowed path that starts and ends slowly, a look before the press, and a
 * button held for a moment. Widgets that take several presses refuse right answers without them.
 */
export function planPress(from: CaptchaPoint, to: CaptchaPoint, random: () => number): PressPlan {
  const between = (low: number, high: number) => low + random() * (high - low);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  const travelMs = Math.min(between(230, 350) + distance * 1.5, MAX_TRAVEL_MS);
  const steps = distance === 0 ? 1 : Math.ceil(travelMs / STEP_MS);
  const bow = between(-0.16, 0.16);
  const moves = Array.from({ length: steps }, (_, index): PointerMove => {
    if (index === steps - 1) return { ...to, waitMs: 0 };
    const t = (index + 1) / steps;
    const eased = t * t * t * (10 - 15 * t + 6 * t * t);
    const side = Math.sin(Math.PI * eased) * bow;
    return { x: from.x + dx * eased - dy * side, y: from.y + dy * eased + dx * side, waitMs: STEP_MS };
  });
  return { moves, dwellMs: between(130, 420), holdMs: between(65, 125) };
}
