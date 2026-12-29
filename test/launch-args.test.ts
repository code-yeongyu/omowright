import { test } from "node:test";
import assert from "node:assert/strict";
import { launchArgs } from "../src/managed-launch.ts";

const disabled = (args: readonly string[]) => args.filter((arg) => arg.startsWith("--disable-features="));

test("a started browser reports data as it arrives", () => {
  assert.deepEqual(disabled(launchArgs(["--headless"])), ["--disable-features=BackgroundResourceFetch"]);
});

test("the caller's disabled features stay in force", () => {
  // Chromium reads only the last switch of that name.
  assert.deepEqual(
    disabled(launchArgs(["--disable-features=A", "--disable-features=B,C", "--headless"])).at(-1),
    "--disable-features=B,C,BackgroundResourceFetch",
  );
});
