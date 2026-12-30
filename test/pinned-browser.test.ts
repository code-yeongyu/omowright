import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { test } from "node:test";
import { installPinnedBrowser } from "../src/pinned-browser-install.ts";
import { pinnedBrowserLayout } from "../src/pinned-browser-storage.ts";
import type { PinnedBrowserProgress } from "../src/pinned-browser-types.ts";
import {
  headerValue,
  sampleArchive,
  sendArchive,
  startTestServer,
  targetFor,
  tempDir,
} from "./fixtures/pinned-browser.ts";

function phaseNames(states: readonly PinnedBrowserProgress[]): string[] {
  return states.map((state) => state.phase);
}

test("fresh install downloads once, verifies, unpacks and removes the archive", async (t) => {
  const dir = await tempDir(t);
  const archive = sampleArchive();
  const server = await startTestServer((request, response) => sendArchive(request, response, archive));
  t.after(() => server.close());
  const target = targetFor(archive, { url: server.url });
  const layout = pinnedBrowserLayout(dir, target);
  const states: PinnedBrowserProgress[] = [];
  const result = await installPinnedBrowser(
    { dir, onProgress: (state) => states.push(state) },
    { target, progressIntervalMs: 0 },
  );
  assert.deepEqual(result, { path: layout.executablePath, version: target.version });
  assert.equal(await readFile(layout.executablePath, "utf8"), "#!/bin/sh\necho pinned-browser\n");
  assert.equal(
    await readFile(`${dir}/chrome-for-testing-${target.version}-${target.platform}/chrome-linux64/data.txt`, "utf8"),
    "data\n",
  );
  assert.equal(server.requests.length, 1);
  assert.equal(headerValue(server.requests[0] ?? { method: "", url: "", headers: {} }, "range"), undefined);
  assert.equal(existsSync(layout.partPath), false);
  assert.equal(existsSync(layout.etagPath), false);
  assert.equal(existsSync(layout.finalDir), true);
  const workEntries = await readdir(layout.workDir);
  assert.deepEqual(
    workEntries.filter((name) => name.includes(".staging-") || name.includes(".zip.part")),
    [],
  );
  if (process.platform !== "win32") {
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.equal((await stat(layout.workDir)).mode & 0o777, 0o700);
    assert.equal((await stat(layout.finalDir)).mode & 0o777, 0o700);
    assert.ok(((await stat(layout.executablePath)).mode & 0o111) !== 0, "executable bit is preserved");
  }
  assert.ok(states.length >= 4);
  assert.deepEqual(states[0], {
    product: "chrome-for-testing",
    version: target.version,
    phase: "downloading",
    received: 0,
    total: target.bytes,
    resumed: false,
  });
  assert.ok(states.every((state) => state.product === "chrome-for-testing" && state.version === target.version));
  assert.ok(states.every((state) => state.total === target.bytes));
  const phases = phaseNames(states);
  assert.ok(phases.includes("checking") && phases.includes("unpacking") && phases.at(-1) === "done");
  assert.ok(phases.indexOf("checking") < phases.indexOf("unpacking"));
  assert.ok(phases.indexOf("unpacking") < phases.indexOf("done"));
  assert.equal(states.at(-1)?.received, target.bytes);
});

test("an already installed browser returns without any network access", async (t) => {
  const dir = await tempDir(t);
  const archive = sampleArchive();
  const server = await startTestServer((request, response) => sendArchive(request, response, archive));
  t.after(() => server.close());
  const target = targetFor(archive, { url: server.url });
  const first = await installPinnedBrowser({ dir }, { target });
  await server.close();
  const states: PinnedBrowserProgress[] = [];
  const second = await installPinnedBrowser({ dir, onProgress: (state) => states.push(state) }, { target });
  assert.deepEqual(second, first);
  assert.equal(server.requests.length, 1);
  assert.deepEqual(phaseNames(states), ["done"]);
  assert.equal(states[0]?.received, target.bytes);
  assert.equal(states[0]?.resumed, false);
});

test("aborting keeps the partial file and the next call resumes from it", async (t) => {
  const dir = await tempDir(t);
  const archive = sampleArchive();
  let requestCount = 0;
  const server = await startTestServer((request, response) => {
    requestCount += 1;
    if (requestCount === 1) {
      response.writeHead(200, { etag: '"v1"', "content-length": String(archive.length) });
      response.write(archive.subarray(0, 20));
      return;
    }
    sendArchive(request, response, archive, { etag: '"v1"' });
  });
  t.after(() => server.close());
  const target = targetFor(archive, { url: server.url });
  const layout = pinnedBrowserLayout(dir, target);
  const controller = new AbortController();
  await assert.rejects(
    installPinnedBrowser(
      {
        dir,
        signal: controller.signal,
        onProgress: (state) => {
          if (state.phase === "downloading" && state.received > 0) controller.abort();
        },
      },
      { target, progressIntervalMs: 0 },
    ),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
  const partialSize = (await stat(layout.partPath)).size;
  assert.ok(partialSize > 0 && partialSize < archive.length);
  assert.equal(await readFile(layout.etagPath, "utf8"), '"v1"');
  assert.equal(existsSync(layout.finalDir), false);
  const states: PinnedBrowserProgress[] = [];
  const result = await installPinnedBrowser(
    { dir, onProgress: (state) => states.push(state) },
    { target, progressIntervalMs: 0 },
  );
  assert.equal(result.path, layout.executablePath);
  assert.equal(server.requests.length, 2);
  assert.equal(
    headerValue(server.requests[1] ?? { method: "", url: "", headers: {} }, "range"),
    `bytes=${partialSize}-`,
  );
  assert.equal(headerValue(server.requests[1] ?? { method: "", url: "", headers: {} }, "if-range"), '"v1"');
  assert.equal(await readFile(layout.executablePath, "utf8"), "#!/bin/sh\necho pinned-browser\n");
  assert.equal(states[0]?.resumed, true);
  assert.equal(states.at(-1)?.phase, "done");
  assert.equal(states.at(-1)?.resumed, true);
  assert.equal(existsSync(layout.partPath), false);
});
