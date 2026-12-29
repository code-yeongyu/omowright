/** The longest a navigation is waited for while data keeps arriving. */
const RECEIVING_CAP_MS = 15 * 60_000;

/** When a navigation is given up: `silenceMs` after the page last received anything, and never later than the cap. */
export interface NavigationPatience {
  received(): void;
  /** The time left before giving up; zero or less when it is over. */
  remainingMs(): number;
}

export function navigationPatience(silenceMs: number, now: () => number = Date.now): NavigationPatience {
  const startedAt = now();
  let heardAt = startedAt;
  return {
    received() {
      heardAt = now();
    },
    remainingMs() {
      return Math.min(heardAt + silenceMs, startedAt + Math.max(RECEIVING_CAP_MS, silenceMs)) - now();
    },
  };
}
