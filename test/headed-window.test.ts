import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  BrowserConnection,
  createAgentTabs,
  hostAppBrowser,
  launchAppBrowser,
  PipeCdpClient,
  type AppBrowser,
} from "../src/index.ts";
import { waitUntil } from "./fixtures/oopif-harness.ts";
import { removeTreeSync } from "./fixtures/remove-tree.ts";

// Use a private display even when the test runner has its own desktop.
const env = { HOME: process.env["HOME"], PATH: process.env["PATH"] };
const browserPath = process.env["FULL_BROWSER_BIN"];
const skip = (process.platform !== "linux" || !browserPath) && "needs Linux with FULL_BROWSER_BIN, Xvfb and x11-utils";

// Chrome's cold start belongs to this dedicated display fixture, not the
// first assertion's clock. Keep one X server and one browser for the file.
async function start() {
  const dir = mkdtempSync(join(tmpdir(), "omowright-headed-"));
  try {
    const app = await launchAppBrowser({
      dir,
      env,
      browserPath,
      browserArgs: ["--force-device-scale-factor=2", "--site-per-process"],
    });
    return { dir, app };
  } catch (error) {
    removeTreeSync(dir);
    throw error;
  }
}

const fixture = skip ? undefined : await start();
after(async () => {
  if (!fixture) return;
  try {
    await fixture.app.close();
  } finally {
    removeTreeSync(fixture.dir);
  }
});

async function headed(run: (app: AppBrowser) => Promise<void>) {
  assert.ok(fixture);
  await run(fixture.app);
}

test("the first headed page is the only page, with no idle startup window", { skip }, async () => {
  await headed(async ({ connection, page }) => {
    const pages = (await connection.listTargets()).filter((target) => target.type === "page");
    assert.deepEqual(
      pages.map((target) => target.id),
      [page.targetId],
    );
  });
});

test("a hosted pipe leaves the first window to its caller", { skip }, async () => {
  assert.ok(fixture);
  const host = await hostAppBrowser({
    dir: join(fixture.dir, "hosted"),
    browserPath,
    env: { ...env, ...fixture.app.display.env },
  });
  const connection = new BrowserConnection(
    new PipeCdpClient({
      link: async () => ({ ...host.pipe, exited: host.exited, headless: false, close: host.close }),
    }),
  );
  try {
    await connection.initialize();
    const page = await connection.newTab();
    const pages = (await connection.listTargets()).filter((target) => target.type === "page");
    assert.deepEqual(
      pages.map((target) => target.id),
      [page.targetId],
    );
  } finally {
    await connection.close();
    await host.close();
  }
});

test("the page and tab manager track a native window resize", { skip }, async () => {
  await headed(async ({ connection, page }) => {
    const tabs = createAgentTabs(connection);
    const { windowId } = await connection.cdp.send("Browser.getWindowForTarget", { targetId: page.targetId });
    const initial = await page.evaluate(() => innerWidth);
    await connection.cdp.send("Browser.setWindowBounds", { windowId, bounds: { width: initial - 100 } });
    await page.waitForFunction((width) => innerWidth !== width, initial);
    const width = await page.evaluate(() => innerWidth);
    // The native event and the renderer's new width can arrive in either order.
    await waitUntil(async () => tabs.get(page.targetId)?.viewport.width === width, { label: "native tab width" });
    assert.equal(page.viewportSize()?.width, width);
    assert.equal(tabs.get(page.targetId)?.viewport.width, width);
  });
});

// At 2×, forcing DPR 1 in the parent can lay out this 400px cross-site frame at 800px.
// The fixed-size images then start 200px apart and the last two fall outside the frame.
const cell = `<td><div><img src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='96' height='96'%3E%3Crect width='96' height='96' fill='red'/%3E%3C/svg%3E"></div></td>`;
const grid = `<!doctype html><style>
body{margin:0}table{width:100%;table-layout:fixed;border-collapse:collapse}
td{padding:2px}div{position:relative;overflow:hidden;width:96px;height:96px}img{position:absolute}
</style><table>${`<tr>${cell.repeat(4)}</tr>`.repeat(4)}</table>
<script>onload = async () => {
  await Promise.all(Array.from(document.images, image => image.decode()));
  requestAnimationFrame(() => requestAnimationFrame(() =>
    parent.postMessage({ width: innerWidth, columns: Array.from(document.images, image => image.getBoundingClientRect().x) }, "*")));
}</script>`;

test("a headed page keeps all sixteen images inside a 400px cross-site frame at 2x", { skip }, async () => {
  const server = createServer((request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(
      request.url === "/tiles"
        ? grid
        : `<!doctype html><title>Grid</title>
      <script>onmessage = event => document.body.dataset.columns = JSON.stringify(event.data)</script>
      <iframe width="400" height="400" src="http://localhost:${port}/tiles"></iframe>`,
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { port } = address;
  try {
    await headed(async ({ page }) => {
      const url = `http://127.0.0.1:${port}/`;
      await page.goto(url, { waitUntil: "load" });
      await page.waitForFunction(() => document.body.dataset["columns"]);
      const columns = await page.evaluate<string>(() => document.body.dataset["columns"] ?? "");
      const expected = Array.from({ length: 16 }, (_, i) => 2 + (i % 4) * 100);
      assert.deepEqual(JSON.parse(columns), { width: 400, columns: expected });
      assert.equal(await page.evaluate(() => devicePixelRatio), 2);
      await page.setViewportSize({ width: 804, height: 602 });
      await page.goto(url, { waitUntil: "load" });
      const png = await page.screenshot();
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [804, 602]);
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// The page transport emulates document focus. Only the native stacking order proves which window is on top.
test("bringToFront raises the requested window above another visible page", { skip }, async () => {
  await headed(async ({ connection, page, display }) => {
    await page.goto("data:text/html,<title>FirstWindow</title>", { waitUntil: "load" });
    const other = await connection.newTab();
    await other.goto("data:text/html,<title>SecondWindow</title>", { waitUntil: "load" });
    const top = () => {
      const tree = execFileSync("xwininfo", ["-root", "-tree"], { encoding: "utf8", env: { ...env, ...display.env } });
      const windows = [...tree.matchAll(/"(FirstWindow|SecondWindow) - /g)];
      return windows.length === 2 ? windows[0]?.[1] : undefined;
    };
    await connection.cdp.send("Target.activateTarget", { targetId: other.targetId });
    await waitUntil(async () => top() === "SecondWindow", { label: "second window on top" });
    await page.bringToFront();
    assert.equal(top(), "FirstWindow");
  });
});
