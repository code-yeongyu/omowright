import { setTimeout } from "node:timers/promises";

/** Pace a non-readiness operation, e.g. an explicit rate-limit window. */
export async function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (!Number.isInteger(milliseconds) || milliseconds < 0 || milliseconds > 10_000)
    throw new RangeError("sleep expects an integer between 0 and 10000 milliseconds");
  await setTimeout(milliseconds, undefined, { signal });
}
