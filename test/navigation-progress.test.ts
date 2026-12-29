import { test } from "node:test";
import assert from "node:assert/strict";
import { navigationPatience } from "../src/navigation-progress.ts";

test("silence ends the wait, data renews it, and the cap ends even a page that never stops receiving", () => {
  let now = 0;
  const patience = navigationPatience(30_000, () => now);
  now = 29_000;
  assert.equal(patience.remainingMs(), 1000);
  patience.received();
  assert.equal(patience.remainingMs(), 30_000);
  now = 59_000;
  assert.equal(patience.remainingMs(), 0);
  now = 15 * 60_000 - 1000;
  patience.received();
  assert.equal(patience.remainingMs(), 1000);
});
