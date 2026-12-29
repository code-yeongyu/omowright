import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, globSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { compactSnapshot, connectPipe } from "../src/index.ts";
import { removeTreeSync } from "./fixtures/remove-tree.ts";

// Contract: a click resolves once the page has answered it and gone quiet. A menu that opens late, and a result that
// follows the menu closing, are in the first snapshot after the click; a click the page never answers still resolves.

const SHELL =
  process.env["SHELL_BIN"] ??
  globSync(
    path.join(
      homedir(),
      "Library/Caches/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-mac-arm64/chrome-headless-shell",
    ),
  )
    .toSorted()
    .at(-1);

const PAGE = `<!doctype html><button id="menu">Open</button><button id="idle">Idle</button><div id="out"></div>
<script>
  document.querySelector("#menu").onclick = () => setTimeout(() => {
    document.querySelector("#out").innerHTML = '<div role="menu"><button id="item" role="menuitem">Late item</button></div>';
    document.querySelector("#item").onclick = () => {
      document.querySelector("#out").innerHTML = "";
      setTimeout(() => { document.querySelector("#out").innerHTML = "<button>Result</button>"; }, 300);
    };
  }, 600);
</script>`;

test(
  "a click waits for a page that answers it late",
  { skip: SHELL !== undefined && existsSync(SHELL) ? false : "set SHELL_BIN to a Chromium headless shell" },
  async () => {
    assert.ok(SHELL);
    const server = createServer((_request, response) => {
      response.setHeader("content-type", "text/html").end(PAGE);
    });
    const { promise: listening, resolve } = Promise.withResolvers<void>();
    server.listen(0, "127.0.0.1", resolve);
    await listening;
    const address = server.address();
    assert.ok(typeof address === "object" && address !== null);
    const profile = mkdtempSync(path.join(tmpdir(), "omowright-late-"));
    const browser = await connectPipe({
      browserPath: SHELL,
      browserArgs: ["--headless", "--no-first-run", "--user-data-dir=" + profile],
      storageRoot: profile,
    });
    try {
      const page = await browser.newTab(`http://127.0.0.1:${address.port}/`);
      await page.locator("#idle").click();
      assert.doesNotMatch(compactSnapshot(await page.snapshot()), /Late item/);
      await page.locator("#menu").click();
      assert.match(compactSnapshot(await page.snapshot()), /Late item/);
      await page.locator("#item").click();
      assert.match(compactSnapshot(await page.snapshot()), /Result/);
    } finally {
      await browser.close();
      server.close();
      removeTreeSync(profile);
    }
  },
);
