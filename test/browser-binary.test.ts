import assert from "node:assert/strict";
import { test } from "node:test";
import { findBrowserBinary } from "../src/index.ts";

const only =
  (...paths: string[]) =>
  (file: string) =>
    paths.includes(file);

// Platform contract of the application browser preset (#464): the browser it launches is one whose executable
// is on disk. A catalog row is "installed" on a leftover profile alone, so the first row is not always that one.
test("findBrowserBinary skips a browser that left only its profile behind", () => {
  assert.equal(
    findBrowserBinary({
      platform: "linux",
      home: "/h",
      exists: only("/h/.config/google-chrome", "/usr/bin/chromium"),
    }),
    "/usr/bin/chromium",
  );
});

test("findBrowserBinary reports no browser when the only catalog row has no executable", () => {
  assert.equal(
    findBrowserBinary({
      platform: "darwin",
      home: "/h",
      exists: only("/h/Library/Application Support/Google/Chrome"),
    }),
    null,
  );
});

test("findBrowserBinary returns the first installed browser's executable", () => {
  assert.equal(
    findBrowserBinary({
      platform: "darwin",
      home: "/h",
      exists: only("/Applications/Google Chrome.app", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    }),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  );
});
