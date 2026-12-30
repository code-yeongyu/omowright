import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, readlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { installPinnedBrowser } from "../src/pinned-browser-install.ts";
import { resolvePinnedBrowserTarget } from "../src/pinned-browser-manifest.ts";
import { pinnedBrowserLayout } from "../src/pinned-browser-storage.ts";
import { unpackPinnedBrowserArchive } from "../src/pinned-browser-unpack.ts";
import {
  errorCode,
  makeZip,
  sampleArchive,
  sendArchive,
  startTestServer,
  targetFor,
  tempDir,
} from "./fixtures/pinned-browser.ts";

test("archive entries cannot leave the target folder", async (t) => {
  const names = [
    "../escaped.txt",
    "chrome-linux64/../../escaped.txt",
    "/absolute-escaped.txt",
    "C:/escaped.txt",
    "chrome-linux64\\..\\escaped.txt",
  ];
  for (const name of names) {
    const parent = await tempDir(t);
    const dir = path.join(parent, "store");
    const archive = makeZip([
      { name: "chrome-linux64/", mode: 0o040755 },
      { name: "chrome-linux64/chrome", content: "#!/bin/sh\n", mode: 0o100755 },
      { name, content: "escaped\n", mode: 0o100644 },
    ]);
    const server = await startTestServer((request, response) => sendArchive(request, response, archive));
    try {
      const target = targetFor(archive, { url: server.url });
      await assert.rejects(
        installPinnedBrowser({ dir }, { target }),
        (error: unknown) =>
          errorCode(error) === "unsafe-archive" && error instanceof Error && /browser archive/i.test(error.message),
      );
      assert.equal(existsSync(path.join(parent, "escaped.txt")), false);
      assert.equal(existsSync(path.join(dir, "escaped.txt")), false);
      assert.equal(existsSync(path.join(dir, ".pinned-browser", "escaped.txt")), false);
      assert.equal(existsSync(path.join(dir, "absolute-escaped.txt")), false);
    } finally {
      await server.close();
    }
  }
});

test("symlinks that escape or are written through are rejected", async (t) => {
  const archives = [
    [
      { name: "chrome-linux64/chrome", content: "#!/bin/sh\n", mode: 0o100755 },
      { name: "chrome-linux64/link", content: "../../escaped.txt", mode: 0o120777 },
    ],
    [
      { name: "chrome-linux64/chrome", content: "#!/bin/sh\n", mode: 0o100755 },
      { name: "chrome-linux64/link", content: "/etc/passwd", mode: 0o120777 },
    ],
    [
      { name: "chrome-linux64/chrome", content: "#!/bin/sh\n", mode: 0o100755 },
      { name: "chrome-linux64/dir", content: "data.txt", mode: 0o120777 },
      { name: "chrome-linux64/dir/file.txt", content: "through\n", mode: 0o100644 },
    ],
  ];
  for (const entries of archives) {
    const parent = await tempDir(t);
    const dir = path.join(parent, "store");
    const archive = makeZip(entries);
    const server = await startTestServer((request, response) => sendArchive(request, response, archive));
    try {
      const target = targetFor(archive, { url: server.url });
      await assert.rejects(
        installPinnedBrowser({ dir }, { target }),
        (error: unknown) =>
          errorCode(error) === "unsafe-archive" &&
          error instanceof Error &&
          /symlink|target folder/i.test(error.message),
      );
      assert.equal(existsSync(path.join(parent, "escaped.txt")), false);
      assert.equal(existsSync(pinnedBrowserLayout(dir, target).finalDir), false);
    } finally {
      await server.close();
    }
  }
});

test(
  "extraction preserves symlinks, executable bits and private folders",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = await tempDir(t);
    const archive = makeZip([
      { name: "chrome-linux64/", mode: 0o040755 },
      { name: "chrome-linux64/chrome", content: "#!/bin/sh\necho ok\n", mode: 0o100755, deflate: true },
      { name: "chrome-linux64/data.txt", content: "payload\n", mode: 0o100644 },
      { name: "chrome-linux64/link", content: "data.txt", mode: 0o120777 },
    ]);
    const server = await startTestServer((request, response) => sendArchive(request, response, archive));
    t.after(() => server.close());
    const target = targetFor(archive, { url: server.url });
    const layout = pinnedBrowserLayout(dir, target);
    const result = await installPinnedBrowser({ dir }, { target, platform: "linux" });
    assert.equal(result.path, layout.executablePath);
    assert.equal(await readFile(layout.executablePath, "utf8"), "#!/bin/sh\necho ok\n");
    assert.equal((await lstat(layout.executablePath)).mode & 0o777, 0o755);
    const dataPath = path.join(layout.finalDir, "chrome-linux64", "data.txt");
    assert.equal((await lstat(dataPath)).mode & 0o777, 0o644);
    const linkPath = path.join(layout.finalDir, "chrome-linux64", "link");
    assert.equal((await lstat(linkPath)).isSymbolicLink(), true);
    assert.equal(await readlink(linkPath), "data.txt");
    assert.equal((await lstat(layout.finalDir)).mode & 0o777, 0o700);
    assert.equal((await lstat(path.join(layout.finalDir, "chrome-linux64"))).mode & 0o777, 0o700);
  },
);

test("platform extraction uses absolute system tools with argument arrays", async (t) => {
  const root = await tempDir(t);
  const archivePath = path.join(root, "archive.zip");
  await writeFile(archivePath, sampleArchive());
  const targetDir = path.join(root, "out");
  await mkdir(targetDir, { mode: 0o700 });
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const run = async (file: string, args: readonly string[]) => {
    calls.push({ file, args });
  };
  await unpackPinnedBrowserArchive({ archivePath, targetDir, platform: "darwin", run });
  assert.deepEqual(calls[0]?.file, "/usr/bin/ditto");
  assert.deepEqual(calls[0]?.args, ["-x", "-k", archivePath, targetDir]);
  await unpackPinnedBrowserArchive({ archivePath, targetDir, platform: "win32", env: { SystemRoot: "D:\\Win" }, run });
  assert.deepEqual(calls[1]?.file, "D:\\Win\\System32\\tar.exe");
  assert.deepEqual(calls[1]?.args, ["-xf", archivePath, "-C", targetDir]);
});

test("unsafe archive entries are rejected before a platform extraction command runs", async (t) => {
  const root = await tempDir(t);
  const archivePath = path.join(root, "bad.zip");
  await writeFile(archivePath, makeZip([{ name: "../escape.txt", content: "x" }]));
  const targetDir = path.join(root, "out");
  await mkdir(targetDir, { mode: 0o700 });
  let called = false;
  await assert.rejects(
    unpackPinnedBrowserArchive({
      archivePath,
      targetDir,
      platform: "darwin",
      run: async () => {
        called = true;
      },
    }),
    (error: unknown) => errorCode(error) === "unsafe-archive",
  );
  assert.equal(called, false);
});

test("unsupported platforms get a clear error and supported ones map to their target", () => {
  assert.deepEqual(
    [
      resolvePinnedBrowserTarget("darwin", "arm64").platform,
      resolvePinnedBrowserTarget("darwin", "x64").platform,
      resolvePinnedBrowserTarget("linux", "x64").platform,
      resolvePinnedBrowserTarget("win32", "x64").platform,
    ],
    ["mac-arm64", "mac-x64", "linux64", "win64"],
  );
  assert.throws(
    () => resolvePinnedBrowserTarget("linux", "arm64"),
    (error: unknown) =>
      errorCode(error) === "unsupported-platform" &&
      error instanceof Error &&
      error.message.includes("linux-arm64") &&
      /mac-arm64, mac-x64, linux64, win64/.test(error.message),
  );
});
