import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { prepareNamedLaunch } from "../src/instances.ts";
import { managedLaunch } from "../src/managed-launch.ts";

test("Darwin named discovery uses the disposable profile passed to Chromium", () => {
  const launch = prepareNamedLaunch({ browserArgs: ["--headless"] }, "darwin");
  const profileDir = launch.profileDir;
  try {
    assert.ok(profileDir);
    if (process.platform !== "win32") assert.equal(statSync(profileDir).mode & 0o777, 0o700);
    assert.deepEqual(launch.browserArgs, [
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--headless",
      "--use-mock-keychain",
    ]);
  } finally {
    launch.dispose?.();
  }
  assert.equal(existsSync(profileDir), false);
});

test("Darwin named launches reject caller profiles and keychain switches", () => {
  assert.throws(() => prepareNamedLaunch({ profileDir: "caller" }, "darwin"), /Managed Chromium owns/);
  assert.throws(() => managedLaunch([], "darwin", { profileName: "caller" }), /Managed Chromium owns/);
  for (const arg of [
    "--user-data-dir=caller",
    "--profile-directory=Default",
    "--profile=Default",
    "--use-mock-keychain",
  ]) {
    assert.throws(() => prepareNamedLaunch({ browserArgs: [arg] }, "darwin"), /Managed Chromium owns/);
  }
});

test("Linux named launches preserve caller arguments and resolve the discovery directory", () => {
  const browserArgs = ["--user-data-dir=caller", "--headless"];
  const launch = prepareNamedLaunch({ browserArgs }, "linux");
  assert.deepEqual(launch.browserArgs, ["--user-data-dir=caller", "--headless"]);
  assert.equal(launch.profileDir, path.resolve("caller"));
  assert.equal(launch.dispose, undefined);
  assert.equal(prepareNamedLaunch({ profileDir: "explicit" }, "linux").profileDir, path.resolve("explicit"));
});
