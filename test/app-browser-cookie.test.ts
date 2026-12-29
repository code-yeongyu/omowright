import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectPipe, hostAppBrowser, launchAppBrowser } from "../src/index.ts";

const CHROME = "/usr/bin/google-chrome";
const skip = (process.platform !== "linux" || !existsSync(CHROME)) && "needs Linux with /usr/bin/google-chrome";

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omowright-cookie-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function pageServer(t: { after(fn: () => void | Promise<void>): void }): Promise<string> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>cookie-check</title><p>made-up page</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  assert.ok(address !== null && typeof address === "object", "the test server listens on a TCP port");
  return `http://127.0.0.1:${address.port}/`;
}

function openHosted(dir: string, url: string) {
  return (async () => {
    const hosted = await hostAppBrowser({ dir, browserPath: CHROME, headless: true });
    const connection = await connectPipe({
      storageRoot: dir,
      link: async () => ({
        readStream: hosted.pipe.readStream,
        writeStream: hosted.pipe.writeStream,
        exited: hosted.exited,
        close: async () => undefined,
        headless: true,
      }),
    });
    try {
      const page = await connection.newTab(url);
      return { hosted, connection, page };
    } catch (error) {
      await connection.close();
      await hosted.close();
      throw error;
    }
  })();
}

async function closeHosted(opened: Awaited<ReturnType<typeof openHosted>>) {
  await opened.connection.close();
  await opened.hosted.close();
}

for (let run = 1; run <= 10; run += 1) {
  test(`launchAppBrowser keeps a lasting cookie across close and start (${run}/10)`, { skip }, async (t) => {
    const dir = tempDir(t);
    const url = await pageServer(t);
    let app = await launchAppBrowser({ dir, browserPath: CHROME, headless: true, url });
    try {
      await app.page.evaluate(() => {
        document.cookie = "app=kept; max-age=3600; path=/";
      });
    } finally {
      await app.close();
    }
    app = await launchAppBrowser({ dir, browserPath: CHROME, headless: true, url });
    try {
      const cookies = await app.page.evaluate("document.cookie");
      assert.match(String(cookies), /(?:^|;\s*)app=kept(?:;|$)/);
    } finally {
      await app.close();
    }
  });
}

for (let run = 1; run <= 10; run += 1) {
  test(`hostAppBrowser keeps a lasting cookie across close and start (${run}/10)`, { skip }, async (t) => {
    const dir = tempDir(t);
    const url = await pageServer(t);
    const written = await openHosted(dir, url);
    try {
      await written.page.evaluate(() => {
        document.cookie = "app=kept; max-age=3600; path=/";
      });
    } finally {
      await closeHosted(written);
    }
    const read = await openHosted(dir, url);
    try {
      const cookies = await read.page.evaluate("document.cookie");
      assert.match(String(cookies), /(?:^|;\s*)app=kept(?:;|$)/);
    } finally {
      await closeHosted(read);
    }
  });
}
