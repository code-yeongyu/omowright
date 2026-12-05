import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrowserWorkspace, sleep } from "../src/index.ts";

test("workspace artifacts round-trip bytes and stay within their granted directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "browser-artifacts-"));
  try {
    const root = join(dir, "workspace");
    await mkdir(root);
    const ws = await createBrowserWorkspace(root);
    const name = ws.path.join("images", "shot.png");
    await ws.fs.writeFile(name, Uint8Array.of(0, 127, 255));
    assert.deepEqual(await ws.fs.readFile(name), Buffer.from([0, 127, 255]));
    await ws.fs.writeFile(name, "replaced");
    assert.equal(await readFile(join(root, name), "utf8"), "replaced");

    await writeFile(join(dir, "outside"), "unchanged");
    for (const path of ["../outside", join(dir, "outside"), "nested\\..\\outside", "x:stream"]) {
      await assert.rejects(ws.fs.readFile(path), /workspace artifact path/);
      await assert.rejects(ws.fs.writeFile(path, "unexpected"), /workspace artifact path/);
    }
    await symlink(dir, join(root, "link"), process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(ws.fs.readFile("link/outside"), /plain directory/);
    await assert.rejects(ws.fs.writeFile("link/outside", "unexpected"), /plain directory/);
    assert.equal(await readFile(join(dir, "outside"), "utf8"), "unchanged");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the explicit pacing delay rejects invalid bounds and honors cancellation", async () => {
  for (const ms of [-1, NaN, 0.5, 10_001]) await assert.rejects(sleep(ms), RangeError);
  await sleep(0);
  await assert.rejects(sleep(10_000, AbortSignal.abort()), { name: "AbortError" });
});
