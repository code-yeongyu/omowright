import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectPipe, hostAppBrowser, launchAppBrowser } from "../src/index.ts";

const CHROME = "/usr/bin/google-chrome";
const skip = (process.platform !== "linux" || !existsSync(CHROME)) && "needs Linux with /usr/bin/google-chrome";
const COOKIE = /(?:^|;\s*)app=kept(?:;|$)/;
const writeCookie = () => {
  document.cookie = "app=kept; max-age=3600; path=/";
};

/** A profile folder and a made-up page on one origin, both there before the first session and gone after the last. */
function fixture() {
  const state = { dir: "", url: "" };
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>cookie-check</title><p>made-up page</p>");
  });
  before(async () => {
    if (skip) return;
    state.dir = mkdtempSync(path.join(tmpdir(), "omowright-cookie-"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address === "object", "the test server listens on a TCP port");
    state.url = `http://127.0.0.1:${address.port}/`;
  });
  after(async () => {
    if (skip) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    rmSync(state.dir, { recursive: true, force: true });
  });
  return state;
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

describe("launchAppBrowser keeps a lasting cookie across close and start", () => {
  const at = fixture();
  before(async () => {
    if (skip) return;
    const app = await launchAppBrowser({ dir: at.dir, browserPath: CHROME, headless: true, url: at.url });
    try {
      await app.page.evaluate(writeCookie);
    } finally {
      await app.close();
    }
  });
  test("the next start has it", { skip }, async () => {
    const app = await launchAppBrowser({ dir: at.dir, browserPath: CHROME, headless: true, url: at.url });
    try {
      assert.match(String(await app.page.evaluate("document.cookie")), COOKIE);
    } finally {
      await app.close();
    }
  });
});

describe("hostAppBrowser keeps a lasting cookie across close and start", () => {
  const at = fixture();
  before(async () => {
    if (skip) return;
    const written = await openHosted(at.dir, at.url);
    try {
      await written.page.evaluate(writeCookie);
    } finally {
      await closeHosted(written);
    }
  });
  test("the next start has it", { skip }, async () => {
    const read = await openHosted(at.dir, at.url);
    try {
      assert.match(String(await read.page.evaluate("document.cookie")), COOKIE);
    } finally {
      await closeHosted(read);
    }
  });
});
