# Eval-kernel integration

An `eval` tool's JS kernel keeps state between cells, which makes it the cheapest way to drive OmOWright step by step and in parallel. Connect once and keep the module, the browser and the page on `globalThis`: a new connect in every cell throws away the page state and pays the launch again. (omo's kernel also keeps top-level `const` and `let`; `globalThis` works in every kernel.)

Whether a browser launched in a cell outlives it depends on the harness. omo's kernel keeps a `connectPipe` browser and an unawaited wait alive across cells (measured 2026-12-21); an older kernel killed child processes when the cell ended. A handle whose process is gone rejects every call, so later cells start with a probe. A job that fits in one cell connects, acts and closes there, like the parallel lanes below.

## Setup cell (once per session)

```js
globalThis.omw ??= await import(`${process.env.HOME}/.bun/install/global/node_modules/omowright/dist/index.js`);
const fs = await import("node:fs");
const os = await import("node:os");
globalThis.browserPath = omw.findBrowserBinary() ?? Bun.which("chromium") ?? Bun.which("google-chrome");
globalThis.profile = fs.mkdtempSync(`${os.tmpdir()}/omowright-eval-`);
globalThis.browser = await omw.connectPipe({ browserPath, browserArgs: ["--headless", `--user-data-dir=${profile}`] });
globalThis.page = await browser.newTab("about:blank");
```

## Later cells

```js
await browser.listTargets(); // throws when the browser is gone: run the setup cell again
await page.goto("https://example.com");
print(omw.compactSnapshot(await page.snapshot()));
await page.locator("e1").click();
display(await page.screenshot({ type: "png" })); // display() renders the image inline
```

In a harness that kills a cell's child processes, launch the browser outside the kernel instead. Start it under the harness's background monitor on a loopback debugging port, and attach in a later cell, after the monitor reports the `DevTools listening` line:

```js
await tool.monitor({
  description: "omowright browser",
  command: `${browserPath} --headless --remote-debugging-port=9333 --user-data-dir=${profile} about:blank`,
  filter: "DevTools listening",
});
```

```js
globalThis.browser = await omw.connect("http://127.0.0.1:9333"); // loopback only, but unauthenticated
globalThis.page = await browser.newTab("about:blank");
```

## Waits that outlast a cell

A cell that awaits a person, a deploy or a slow job is detached by the harness (after 30 s in omo) and then holds the kernel: every later cell queues behind it. Subscribe the harness watcher first, start the wait without awaiting it, and return:

```js
const fs = await import("node:fs");
const os = await import("node:os");
const flag = `${os.tmpdir()}/omowright-signed-in-${Date.now()}.flag`;
await tool.monitor({ description: "sign-in finished", path: flag, event: "create" });
globalThis.pending = page
  .waitForFunction(() => document.querySelector("[data-user]") !== null, undefined, { timeout: 600_000 })
  .then(
    () => fs.writeFileSync(flag, "ok"),
    (error) => fs.writeFileSync(flag, `failed: ${error.message}`),
  );
```

The cell returns at once, the kernel stays free for other cells on the same `page`, and the file event wakes the turn on success and on timeout alike, so a wait never ends silently. Read the flag, then continue from the live page. `tool.monitor` is omo's watcher; in another harness use its file or command watch. The same rule covers a dev server or a deploy the page depends on: watch it with a command monitor that prints one line when it is ready, never with a loop in a cell.

## Parallel lanes (research fan-out)

Each lane gets its own browser and profile: no shared state, and the pipe transport has no ports to collide on. Every lane connects, acts and closes inside the cell.

```js
// given: urls
const fs = await import("node:fs");
const os = await import("node:os");
const results = await parallel(
  urls.map((url) => async () => {
    const lane = fs.mkdtempSync(`${os.tmpdir()}/omowright-lane-`);
    const br = await omw.connectPipe({ browserPath, browserArgs: ["--headless", `--user-data-dir=${lane}`] });
    try {
      const tab = await br.newTab(url);
      return omw.compactSnapshot(await tab.snapshot());
    } finally {
      await br.close();
      fs.rmSync(lane, { recursive: true, force: true });
    }
  }),
);
```

## Cleanup cell

```js
const fs = await import("node:fs");
await browser.close().catch(() => {}); // nothing to do when the process is already gone
fs.rmSync(profile, { recursive: true, force: true });
delete globalThis.browser;
delete globalThis.page;
```

For a monitor-launched browser, stop the monitor after `close()` so the profile directory is not in use when you delete it.
