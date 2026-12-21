import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { RequestListener } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectCloakProfile, findCloakBrowserPath } from "../src/index.ts";
import type { CdpSendOptions } from "../src/cdp-protocol.ts";
import { removeTreeSync } from "./fixtures/remove-tree.ts";
import { field } from "./fixtures/read-field.ts";

async function withSmokeServer(
  run: (smoke: { profileDir: string; url: string }) => Promise<void>,
  handler?: RequestListener,
) {
  const profileDir = mkdtempSync(path.join(tmpdir(), "omowright-cloak-e2e-"));
  const server = createServer(
    handler ??
      ((_request, response) => {
        response.writeHead(200, { "content-type": "text/html" });
        response.end("<!doctype html><title>profile smoke</title><main>ready</main>");
      }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    await run({
      profileDir,
      url: `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : undefined}/`,
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeTreeSync(profileDir);
  }
}

let cloakBrowser;
try {
  cloakBrowser = findCloakBrowserPath();
} catch {
  cloakBrowser = undefined;
}
const BROWSER = process.env["CLOAKBROWSER_BIN"] ?? cloakBrowser;

// CloakBrowser's Linux build exits with "No usable sandbox!" where unprivileged user namespaces are restricted
// (Ubuntu 23.10 and later), and a window needs a display (#470). Any other binary keeps the default launch.
const launchArgs = (browserPath: string | undefined) =>
  process.platform === "linux" && browserPath !== undefined && browserPath === cloakBrowser
    ? ["--no-sandbox", "--headless=new"]
    : [];

const probe = `(() => ({ webdriver: navigator.webdriver, value: localStorage.getItem("omowright-profile-smoke") }))()`;

// Real renderer ordering: an initial document can become busy between
// Page.enable and DOM.enable. Establish domains before starting that document,
// rather than relying on its load winning the attach race.
test(
  "a reused cloak profile initializes domains before its first navigation",
  { skip: !BROWSER && !process.env["SHELL_BIN"] && "no Chromium binary found", timeout: 60000 },
  async () => {
    const pageEnabled = Promise.withResolvers<void>();
    const domainReady = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>();
    await withSmokeServer(
      async ({ profileDir, url }) => {
        const browserPath = BROWSER ?? process.env["SHELL_BIN"];
        const browserArgs = launchArgs(browserPath);
        const first = await connectCloakProfile({ browserPath, browserArgs, profileDir, fingerprintSeed: 31415 });
        await first.close();
        let second;
        try {
          second = await connectCloakProfile({ browserPath, browserArgs, profileDir, commandTimeoutMs: 5000 });
          const send = second.cdp.send.bind(second.cdp);
          let earlyNavigation: boolean | undefined;
          second.cdp.send = async <M extends string>(
            method: M,
            params?: object,
            sessionId?: string,
            options?: CdpSendOptions,
          ) => {
            if (method === "Target.createTarget") earlyNavigation = field(params, "url") !== "about:blank";
            const result = await send(method, params, sessionId, options);
            if (method === "Page.enable") {
              pageEnabled.resolve();
              // Inject the loaded-host ordering: the document starts synchronous
              // work before the caller can send its next domain command.
              if (earlyNavigation) await blocked.promise;
            }
            if (method === "DOM.enable") domainReady.resolve();
            return result;
          };
          const page = await second.newTab(url);
          assert.equal(await page.evaluate("document.querySelector('main').textContent"), "ready");
        } finally {
          pageEnabled.resolve();
          domainReady.resolve();
          await second?.close();
        }
      },
      (request, response) => {
        if (request.url === "/blocked") {
          blocked.resolve();
          domainReady.promise.then(() => response.end("ready"));
          return;
        }
        response.writeHead(200, { "content-type": "text/html" });
        response.write("<!doctype html><main>ready</main>");
        pageEnabled.promise.then(() =>
          response.end(`<script>
      const request = new XMLHttpRequest();
      request.open("GET", "/blocked", false);
      request.send();
    </script>`),
        );
      },
    );
  },
);

// connectCloakProfile resolves CLOAKBROWSER_BIN first, so this contract runs on any Chromium (CI uses chrome-headless-shell).
test(
  "a cloak profile reuses site state and its fingerprint seed across reloads",
  { skip: !BROWSER && "no Chromium binary found", timeout: 60000 },
  async () => {
    await withSmokeServer(async ({ profileDir, url }) => {
      const browserArgs = launchArgs(BROWSER);
      const first = await connectCloakProfile({ browserArgs, profileDir, fingerprintSeed: 31415 });
      const firstPage = await first.newTab(url);
      await firstPage.evaluate(`localStorage.setItem("omowright-profile-smoke", "persisted")`);
      await first.close();

      const second = await connectCloakProfile({ browserArgs, profileDir });
      const secondState = await (await second.newTab(url)).evaluate(probe);
      await second.close();

      const metadata = JSON.parse(readFileSync(path.join(profileDir, ".omowright-cloak.json"), "utf8"));
      assert.equal(field(secondState, "value"), "persisted");
      assert.equal(metadata.fingerprintSeed, 31415);
    });
  },
);

// navigator.webdriver === false is CloakBrowser's own patch; a stock Chromium reports true, so this needs the real binary.
test(
  "CloakBrowser hides navigator.webdriver on a reused profile",
  { skip: !cloakBrowser && "no CloakBrowser binary installed", timeout: 60000 },
  async () => {
    await withSmokeServer(async ({ profileDir, url }) => {
      const browserArgs = launchArgs(cloakBrowser);
      const first = await connectCloakProfile({
        browserPath: cloakBrowser,
        browserArgs,
        profileDir,
        fingerprintSeed: 31415,
      });
      const firstState = await (
        await first.newTab(url)
      ).evaluate(`(() => { localStorage.setItem("omowright-profile-smoke", "persisted"); return ${probe}; })()`);
      await first.close();

      const second = await connectCloakProfile({ browserPath: cloakBrowser, browserArgs, profileDir });
      const secondState = await (await second.newTab(url)).evaluate(probe);
      await second.close();

      assert.deepEqual(firstState, { webdriver: false, value: "persisted" });
      assert.deepEqual(secondState, { webdriver: false, value: "persisted" });
    });
  },
);
