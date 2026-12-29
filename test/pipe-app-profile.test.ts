import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectPipe } from "../src/index.ts";
import { appOwnedProfileCapability, pipePlatformCapability } from "../src/internal-capability.ts";
import { fakeBrowserWrapper } from "./fixtures/browser-wrapper.ts";
import { waitFor } from "./fixtures/browser-lifecycle.ts";

const posixOnly = { skip: process.platform === "win32" && "needs a POSIX executable wrapper" };

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omowright-app-profile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the app marker bypasses managed profiles and never deletes the app profile", posixOnly, async (t) => {
  const root = tempDir(t);
  const state = path.join(root, "state");
  const profile = path.join(state, "profile");
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const sentinel = path.join(profile, "keep");
  writeFileSync(sentinel, "keep");
  const logPath = path.join(root, "argv.log");
  const wrapper = fakeBrowserWrapper(root, logPath);
  const connection = await connectPipe({
    browserPath: wrapper,
    browserArgs: [`--user-data-dir=${profile}`, "--no-first-run", "--use-mock-keychain"],
    storageRoot: profile,
    [pipePlatformCapability]: "darwin",
    spawnOptions: { env: { ...process.env, FAKE_ON_CLOSE: "exit" } },
    [appOwnedProfileCapability]: true,
  });
  try {
    await waitFor(() => existsSync(logPath), 2_000);
    const args = readFileSync(logPath, "utf8").trim().split("\n");
    assert.equal(args.filter((arg) => arg === "--use-mock-keychain").length, 1);
    assert.ok(args.includes(`--user-data-dir=${profile}`));
    assert.equal(args.filter((arg) => arg.startsWith("--user-data-dir=")).length, 1);
  } finally {
    await connection.close();
  }
  assert.equal(readFileSync(sentinel, "utf8"), "keep");
  assert.ok(existsSync(profile));
});
