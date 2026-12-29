import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { installPinnedBrowser } from "../src/pinned-browser-install.ts";
import { pinnedBrowserLayout } from "../src/pinned-browser-storage.ts";
import {
  errorCode,
  headerValue,
  requestAt,
  sampleArchive,
  seedPartial,
  sendArchive,
  startTestServer,
  targetFor,
  tempDir,
} from "./fixtures/pinned-browser.ts";

test("interrupted downloads resume several times with Range and If-Range", async (t) => {
  const dir = await tempDir(t);
  const archive = sampleArchive();
  const drops = [Math.floor(archive.length / 5), Math.floor(archive.length / 3), Math.floor(archive.length / 2)];
  let requestCount = 0;
  let dropConnection: (() => void) | undefined;
  const server = await startTestServer((request, response) => {
    const index = requestCount;
    requestCount += 1;
    const rangeHeader = request.headers["range"];
    let start = 0;
    if (typeof rangeHeader === "string") {
      const match = /^bytes=(\d+)-$/.exec(rangeHeader);
      if (match !== null) start = Number(match[1] ?? "");
    }
    const headers: Record<string, string> = {
      etag: '"v1"',
      "content-type": "application/zip",
      "content-length": String(archive.length - start),
    };
    if (start > 0) {
      headers["content-range"] = `bytes ${start}-${archive.length - 1}/${archive.length}`;
      response.writeHead(206, headers);
    } else {
      response.writeHead(200, headers);
    }
    const drop = drops[index];
    if (drop !== undefined) {
      const end = Math.max(start + 1, drop);
      dropConnection = () => response.socket?.destroy();
      response.write(archive.subarray(start, end));
      return;
    }
    response.end(archive.subarray(start));
  });
  t.after(() => server.close());
  const target = targetFor(archive, { url: server.url });
  const layout = pinnedBrowserLayout(dir, target);
  const states: boolean[] = [];
  const result = await installPinnedBrowser(
    {
      dir,
      onProgress: (state) => {
        states.push(state.resumed);
        if (state.phase === "downloading" && state.received > 0 && dropConnection !== undefined) {
          const drop = dropConnection;
          dropConnection = undefined;
          drop();
        }
      },
    },
    { target, progressIntervalMs: 0, retry: { baseDelayMs: 1, maxDelayMs: 1, maxAttempts: 8 }, sleep: async () => {} },
  );
  assert.equal(result.path, layout.executablePath);
  assert.equal(server.requests.length, 4);
  assert.equal(headerValue(requestAt(server, 0), "range"), undefined);
  assert.equal(headerValue(requestAt(server, 1), "range"), `bytes=${drops[0]}-`);
  assert.equal(headerValue(requestAt(server, 1), "if-range"), '"v1"');
  assert.equal(headerValue(requestAt(server, 2), "range"), `bytes=${drops[1]}-`);
  assert.equal(headerValue(requestAt(server, 3), "range"), `bytes=${drops[2]}-`);
  assert.ok(states.includes(true), "progress reports resumed after the first interruption");
  assert.equal(await readFile(layout.executablePath, "utf8"), "#!/bin/sh\necho pinned-browser\n");
  assert.equal(existsSync(layout.partPath), false);
});

test("a server that ignores Range restarts from zero and rewrites the partial file", async (t) => {
  const dir = await tempDir(t);
  const archive = sampleArchive();
  const server = await startTestServer((request, response) =>
    sendArchive(request, response, archive, { honorRange: false }),
  );
  t.after(() => server.close());
  const target = targetFor(archive, { url: server.url });
  const layout = pinnedBrowserLayout(dir, target);
  await seedPartial(layout, Buffer.alloc(30, 0xaa), '"v1"');
  const states: boolean[] = [];
  const result = await installPinnedBrowser(
    { dir, onProgress: (state) => states.push(state.resumed) },
    { target, progressIntervalMs: 0 },
  );
  assert.equal(result.path, layout.executablePath);
  assert.equal(server.requests.length, 1);
  assert.equal(headerValue(requestAt(server, 0), "range"), "bytes=30-");
  assert.equal(await readFile(layout.executablePath, "utf8"), "#!/bin/sh\necho pinned-browser\n");
  assert.equal(states.at(-1), false);
});

// The storage server answers 206 to Range even with a stale If-Range, so the saved ETag in the
// response must match the sidecar and the Content-Range start and total must match the manifest.
test("a 206 with a different ETag restarts from zero even when the server ignores If-Range", async (t) => {
  const dir = await tempDir(t);
  const archive = sampleArchive();
  const server = await startTestServer((request, response) =>
    sendArchive(request, response, archive, { etag: '"v2"', ignoreIfRange: true }),
  );
  t.after(() => server.close());
  const target = targetFor(archive, { url: server.url });
  const layout = pinnedBrowserLayout(dir, target);
  await seedPartial(layout, archive.subarray(0, 40), '"v1"');
  const result = await installPinnedBrowser({ dir }, { target });
  assert.equal(result.path, layout.executablePath);
  assert.equal(server.requests.length, 2);
  assert.equal(headerValue(requestAt(server, 0), "range"), "bytes=40-");
  assert.equal(headerValue(requestAt(server, 0), "if-range"), '"v1"');
  assert.equal(headerValue(requestAt(server, 1), "range"), undefined);
  assert.equal(await readFile(layout.executablePath, "utf8"), "#!/bin/sh\necho pinned-browser\n");
  assert.equal(existsSync(layout.partPath), false);
});

test("a 206 whose Content-Range start or total disagrees restarts from zero", async (t) => {
  const archive = sampleArchive();
  const cases = [
    (_start: number) => `bytes 0-${archive.length - 1}/${archive.length}`,
    (start: number) => `bytes ${start}-${archive.length - 1}/${archive.length + 7}`,
  ];
  for (const contentRange of cases) {
    const dir = await tempDir(t);
    const server = await startTestServer((request, response) =>
      sendArchive(request, response, archive, { etag: '"v1"', contentRangeOverride: contentRange(30) }),
    );
    t.after(() => server.close());
    const target = targetFor(archive, { url: server.url });
    const layout = pinnedBrowserLayout(dir, target);
    await seedPartial(layout, archive.subarray(0, 30), '"v1"');
    const result = await installPinnedBrowser({ dir }, { target });
    assert.equal(result.path, layout.executablePath);
    assert.equal(server.requests.length, 2);
    assert.equal(headerValue(requestAt(server, 0), "range"), "bytes=30-");
    assert.equal(headerValue(requestAt(server, 1), "range"), undefined);
    assert.equal(await readFile(layout.executablePath, "utf8"), "#!/bin/sh\necho pinned-browser\n");
  }
});

test("a partial file without an ETag is discarded instead of resumed", async (t) => {
  const dir = await tempDir(t);
  const archive = sampleArchive();
  const server = await startTestServer((request, response) => sendArchive(request, response, archive));
  t.after(() => server.close());
  const target = targetFor(archive, { url: server.url });
  const layout = pinnedBrowserLayout(dir, target);
  await seedPartial(layout, archive.subarray(0, 25), null);
  const result = await installPinnedBrowser({ dir }, { target });
  assert.equal(result.path, layout.executablePath);
  assert.equal(server.requests.length, 1);
  assert.equal(headerValue(requestAt(server, 0), "range"), undefined);
});

test("a wrong SHA-256 deletes the archive and fails without retrying", async (t) => {
  const dir = await tempDir(t);
  const archive = sampleArchive();
  const server = await startTestServer((request, response) => sendArchive(request, response, archive));
  t.after(() => server.close());
  const target = targetFor(archive, { url: server.url, sha256: "0".repeat(64) });
  const layout = pinnedBrowserLayout(dir, target);
  await assert.rejects(
    installPinnedBrowser({ dir }, { target }),
    (error: unknown) =>
      errorCode(error) === "verification-failed" &&
      error instanceof Error &&
      /sha256 verification/i.test(error.message) &&
      /archive was removed/i.test(error.message),
  );
  assert.equal(server.requests.length, 1);
  assert.equal(existsSync(layout.partPath), false);
  assert.equal(existsSync(layout.etagPath), false);
  assert.equal(existsSync(layout.finalDir), false);
});

test("a redirect to another host is refused", async (t) => {
  const dir = await tempDir(t);
  const archive = sampleArchive();
  const server = await startTestServer((_request, response) => {
    response.writeHead(302, { location: "https://example.invalid/archive.zip" });
    response.end();
  });
  t.after(() => server.close());
  const target = targetFor(archive, { url: server.url });
  const layout = pinnedBrowserLayout(dir, target);
  await assert.rejects(
    installPinnedBrowser({ dir }, { target }),
    (error: unknown) =>
      errorCode(error) === "redirect-refused" && error instanceof Error && /redirect/i.test(error.message),
  );
  assert.equal(server.requests.length, 1);
  assert.equal(existsSync(layout.partPath), false);
  assert.equal(existsSync(layout.finalDir), false);
});
