import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { launchAppBrowser } from "../src/index.ts";

test(
  "an app reads only granted same-origin resources using its browser session",
  { skip: !process.env["SHELL_BIN"] },
  async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      const path = req.url ?? "";
      hits.push(path);
      if (path === "/") {
        res.writeHead(200, { "content-type": "text/html", "set-cookie": "fixture=ok; Path=/; HttpOnly" });
        res.end("<main>Application resource fixture</main>");
      } else if (path === "/redirect") {
        res.writeHead(302, { location: "/not-granted" }).end();
      } else if (req.headers.cookie === "fixture=ok") {
        res.writeHead(200, { "content-type": "application/octet-stream" }).end(Buffer.from([0, 128, 255]));
      } else {
        res.writeHead(401).end();
      }
    });
    const dir = await mkdtemp(join(tmpdir(), "app-resource-"));
    let app;
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const origin = `http://127.0.0.1:${address.port}`;
      const other = `http://localhost:${address.port}/other`;
      app = await launchAppBrowser({
        dir,
        headless: true,
        browserPath: process.env["SHELL_BIN"],
        url: origin,
        readableUrls: [`${origin}/bytes`, `${origin}/redirect`, other],
      });
      const resource = await app.fetch("/bytes");
      assert.equal(resource.status, 200);
      assert.equal(resource.contentType, "application/octet-stream");
      assert.deepEqual(resource.body, Buffer.from([0, 128, 255]));
      await assert.rejects(app.fetch("/not-granted"), /not granted/);
      await assert.rejects(app.fetch(other), /document origin/);
      await assert.rejects(app.fetch("/redirect"));
      assert.ok(hits.includes("/redirect"));
      assert.ok(!hits.includes("/other") && !hits.includes("/not-granted"));
    } finally {
      try {
        await app?.close();
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
      }
    }
  },
);
