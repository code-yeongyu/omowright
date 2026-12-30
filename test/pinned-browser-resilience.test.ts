import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { installPinnedBrowser } from "../src/pinned-browser-install.ts";
import { createProgressEmitter } from "../src/pinned-browser-progress.ts";
import { pinnedBrowserLayout } from "../src/pinned-browser-storage.ts";
import type { PinnedBrowserProgress } from "../src/pinned-browser-types.ts";
import {
  errorCode,
  headerValue,
  requestAt,
  sampleArchive,
  sendArchive,
  startTestServer,
  targetFor,
  tempDir,
} from "./fixtures/pinned-browser.ts";

test("a stalled connection is detected and retried with Range", async (t) => {
  const dir = await tempDir(t);
  const archive = sampleArchive();
  let requestCount = 0;
  const server = await startTestServer((request, response) => {
    requestCount += 1;
    if (requestCount === 1) {
      response.writeHead(200, { etag: '"v1"', "content-length": String(archive.length) });
      response.write(archive.subarray(0, 24));
      return;
    }
    sendArchive(request, response, archive, { etag: '"v1"' });
  });
  t.after(() => server.close());
  const target = targetFor(archive, { url: server.url });
  const layout = pinnedBrowserLayout(dir, target);
  const states: PinnedBrowserProgress[] = [];
  const result = await installPinnedBrowser(
    { dir, onProgress: (state) => states.push(state) },
    {
      target,
      progressIntervalMs: 0,
      stallTimeoutMs: 40,
      retry: { baseDelayMs: 1, maxDelayMs: 1, maxAttempts: 4 },
      sleep: async () => {},
    },
  );
  assert.equal(result.path, layout.executablePath);
  assert.equal(server.requests.length, 2);
  assert.equal(headerValue(requestAt(server, 1), "range"), "bytes=24-");
  assert.equal(headerValue(requestAt(server, 1), "if-range"), '"v1"');
  assert.ok(states.some((state) => state.resumed));
});

test("network failures retry with growing pauses and then stop", async (t) => {
  const dir = await tempDir(t);
  const archive = sampleArchive();
  const server = await startTestServer((_request, response) => {
    response.writeHead(503);
    response.end();
  });
  t.after(() => server.close());
  const target = targetFor(archive, { url: server.url });
  const layout = pinnedBrowserLayout(dir, target);
  const pauses: number[] = [];
  await assert.rejects(
    installPinnedBrowser(
      { dir },
      {
        target,
        retry: { maxAttempts: 4, maxTotalAttempts: 10, baseDelayMs: 100, maxDelayMs: 250 },
        sleep: async (ms) => {
          pauses.push(ms);
        },
      },
    ),
    (error: unknown) =>
      errorCode(error) === "download-failed" && error instanceof Error && /4 attempts/.test(error.message),
  );
  assert.equal(server.requests.length, 4);
  assert.deepEqual(pauses, [100, 200, 250]);
  assert.equal(existsSync(layout.partPath), false);
  assert.equal(existsSync(layout.finalDir), false);
});

test("insufficient free disk space is reported before any request", async (t) => {
  const dir = await tempDir(t);
  const archive = sampleArchive();
  const server = await startTestServer((request, response) => sendArchive(request, response, archive));
  t.after(() => server.close());
  const target = targetFor(archive, { url: server.url, unpackedBytes: 10 * 1024 * 1024 });
  let askedDir: string | undefined;
  await assert.rejects(
    installPinnedBrowser(
      { dir },
      {
        target,
        freeSpace: async (root) => {
          askedDir = root;
          return 1024;
        },
      },
    ),
    (error: unknown) =>
      errorCode(error) === "insufficient-space" &&
      error instanceof Error &&
      /free disk space/i.test(error.message) &&
      /archive plus unpacked browser/i.test(error.message) &&
      error.message.includes(dir),
  );
  assert.equal(askedDir, dir);
  assert.equal(server.requests.length, 0);
  assert.equal(existsSync(pinnedBrowserLayout(dir, target).partPath), false);
  assert.equal(existsSync(pinnedBrowserLayout(dir, target).finalDir), false);
});

test("a download larger than the expected size is rejected and removed without retrying", async (t) => {
  const dir = await tempDir(t);
  const archive = sampleArchive();
  const server = await startTestServer((request, response) => sendArchive(request, response, archive));
  t.after(() => server.close());
  const target = targetFor(archive, { url: server.url, bytes: archive.length - 10 });
  const layout = pinnedBrowserLayout(dir, target);
  await assert.rejects(
    installPinnedBrowser({ dir }, { target }),
    (error: unknown) =>
      errorCode(error) === "verification-failed" &&
      error instanceof Error &&
      /larger than the expected/i.test(error.message),
  );
  assert.equal(server.requests.length, 1);
  assert.equal(existsSync(layout.partPath), false);
  assert.equal(existsSync(layout.etagPath), false);
});

test("progress byte updates are throttled and phase changes are delivered", () => {
  let time = 0;
  const states: PinnedBrowserProgress[] = [];
  const emitter = createProgressEmitter((state) => states.push(state), {
    version: "9.9.9",
    total: 1000,
    now: () => time,
    intervalMs: 250,
  });
  emitter.downloading(0, false);
  time = 100;
  emitter.downloading(100, false);
  time = 200;
  emitter.downloading(200, false);
  time = 249;
  emitter.downloading(300, false);
  time = 250;
  emitter.downloading(400, true);
  time = 1000;
  emitter.phase("checking", 1000, true);
  emitter.phase("unpacking", 1000, true);
  emitter.phase("done", 1000, true);
  assert.deepEqual(
    states.map((state) => state.phase),
    ["downloading", "downloading", "checking", "unpacking", "done"],
  );
  assert.deepEqual(
    states.filter((state) => state.phase === "downloading").map((state) => state.received),
    [0, 400],
  );
  assert.deepEqual(states[1], {
    product: "chrome-for-testing",
    version: "9.9.9",
    phase: "downloading",
    received: 400,
    total: 1000,
    resumed: true,
  });
  assert.equal(createProgressEmitter(undefined, { version: "9.9.9", total: 1000 }).downloading(0, false), undefined);
});
