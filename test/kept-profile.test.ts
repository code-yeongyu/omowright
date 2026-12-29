import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deleteAppProfile, launchAppBrowser } from "../src/index.ts";
import { assertNotSynced, closeToOthers, excludeFromTimeMachine } from "../src/profile-privacy.ts";
import { startSnoopServer } from "./fixtures/snoop-server.ts";

const skip = !process.env["SHELL_BIN"] && "SHELL_BIN is required";

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omowright-kept-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test(
  "a kept profile is closed to others, also when its folder was open before",
  { skip: process.platform === "win32" },
  (t) => {
    const dir = tempDir(t);
    chmodSync(dir, 0o755);
    closeToOthers(dir);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  },
);

test("a kept profile is refused in a synced folder, also behind a link, and allowed beside one", (t) => {
  const home = tempDir(t);
  const cloud = path.join(home, "Library", "Mobile Documents", "dori");
  mkdirSync(cloud, { recursive: true });
  symlinkSync(cloud, path.join(home, "link"), "junction");
  for (const dir of [cloud, path.join(home, "link")])
    assert.throws(() => assertNotSynced(dir, home, {}), /synced folder/);
  mkdirSync(path.join(home, "Library", "Mobile Documents-not"), { recursive: true });
  assertNotSynced(path.join(home, "Library", "Mobile Documents-not"), home, {});
});

test("a kept profile that cannot be left out of the backup is not opened", () => {
  assert.throws(
    () =>
      excludeFromTimeMachine("/p", () => {
        throw new Error("tmutil failed");
      }),
    /tmutil failed/,
  );
});

test(
  "a kept profile is still signed in after reopening, is not deleted while open, and is gone after deleting",
  { skip },
  async (t) => {
    const dir = tempDir(t);
    const site = await startSnoopServer();
    t.after(() => site.close());
    const open = () =>
      launchAppBrowser({
        dir,
        profileName: "own",
        keepPrivate: true,
        browserPath: process.env["SHELL_BIN"],
        headless: true,
        url: site.url,
      });
    const first = await open();
    await first.page.evaluate(() => void (document.cookie = "session=mine; max-age=86400; path=/"));
    assert.equal(await deleteAppProfile({ dir, profileName: "own" }), false);
    await first.close();
    const second = await open();
    assert.match(await second.page.evaluate(() => document.cookie), /session=mine/);
    await second.close();
    assert.equal(await deleteAppProfile({ dir, profileName: "own" }), true);
    assert.equal(existsSync(path.join(dir, "profiles", "own")), false);
  },
);
