import { strict as assert } from "node:assert";
import { stat } from "node:fs/promises";
import { test } from "bun:test";
import { assertManagedArgs, managedLaunch } from "../src/managed-launch.ts";

test("managedLaunch adds an owned disposable profile and macOS keychain switch", async () => {
  const launch = managedLaunch(["--headless"], "darwin");
  try {
    assert.match(launch.browserArgs[0] ?? "", /^--user-data-dir=/);
    assert.equal(launch.browserArgs.includes("--use-mock-keychain"), true);
    assert.equal(launch.browserArgs.includes("--headless"), true);
    assert.equal((await stat(launch.profile)).isDirectory(), true);
  } finally {
    launch.dispose();
    await assert.rejects(stat(launch.profile));
  }
});

test("managedLaunch keeps Linux arguments isolated without macOS switches", () => {
  const launch = managedLaunch(["--headless"], "linux");
  try {
    assert.match(launch.browserArgs[0] ?? "", /^--user-data-dir=/);
    assert.equal(launch.browserArgs.includes("--use-mock-keychain"), false);
  } finally {
    launch.dispose();
  }
});

test("managed launches reject caller-owned profile and keychain arguments", () => {
  assert.throws(() => assertManagedArgs(["--user-data-dir=/tmp/profile"]), /Managed Chromium owns/);
  assert.throws(() => assertManagedArgs(["--profile-directory=Default"]), /Managed Chromium owns/);
  assert.throws(() => assertManagedArgs(["--use-mock-keychain"]), /Managed Chromium owns/);
});
