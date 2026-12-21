# Quickstart: connections, pages, snapshots

## Transports

- `omw.connectPipe({ browserPath, browserArgs })` launches a browser over `--remote-debugging-pipe`. No TCP listener exists, so there is nothing for another process to hijack. The default choice. Relative output paths such as `screenshot({ path })` resolve under `storageRoot`, by default the working directory.
- `omw.connect("http://127.0.0.1:9222")` attaches to a running Chromium started with `--remote-debugging-port`, or to a user's own Chrome with remote debugging enabled from `chrome://inspect/#remote-debugging` (its `DevToolsActivePort` names the port and the `ws://127.0.0.1:<port>/devtools/browser/<id>` URL; `connect()` takes either). Use it for a real user browser (its profile, cookies, logins); pair it with `createChromeApi` for bookmarks and history.
- `omw.connectRunningBrowser({ browser })` finds that port for you: it reads `DevToolsActivePort` in each known browser profile, keeps the one whose port answers (a TCP check, so no prompt), and connects to its exact WebSocket URL. It never edits the profile. Two live browsers throw `choose_browser`; none throws `not_found`, which means the user has not allowed remote debugging yet. It works where an extension-based attach is blocked, for example a page that holds another extension's iframe.

All three return a `BrowserConnection` with `newTab(url)`.

**Every new connection to a user's own Chrome shows them an "Allow remote debugging?" prompt.** `connect()` calls in one process share one connection per browser, and `close()` releases your handle (the last release disconnects). So keep one handle for the whole job: across eval cells, store it on `globalThis` and reuse it instead of connecting and closing in every cell.

```js
// given: omw (the module SKILL.md loads)
globalThis.userBrowser ??= await omw.connect("http://127.0.0.1:9222"); // one prompt
const page = await userBrowser.newTab("https://example.com");
// ... work, in this cell and later ones ...
await page.close();
// at the very end of the job:
await userBrowser.close();
```

Always launch with a dedicated `--user-data-dir` (a `mkdtemp` dir) and delete it after `browser.close()`. On Windows a second launch on Chrome's shared default profile exits with code 21. Also on Windows, write `browserPath` with forward slashes or `String.raw`: backslashes in a plain string literal are escapes (usually ENOENT, a SyntaxError for segments such as `\u`).

## Page essentials

```js
// given: browser, url
const page = await browser.newTab(url); // waits for interactivity
await page.goto(url); // content-probe readiness
await page.goto(url, { waitUntil: "commit" }); // escape hatch for tiny pages
await page.title(); page.url();
await page.evaluate("document.readyState");
await page.screenshot({ path: "shot.png", fullPage: true }); // also clip, type, quality
await page.pdf({ path: "page.pdf", format: "A4" }); // also margin
await page.locator("e1").click(); // a ref or CSS
await page.locator("input[name=q]").fill("text");
await page.keyboard.press("Enter"); await page.mouse.wheel(0, 400);
await page.waitForFunction(() => window.ready === true, undefined, { timeout: 10_000 }); // a page state; options are the 3rd argument
const saved = page.waitForResponse("**/api/cart"); // start the wait, then act, then await it
await page.locator("e7").click(); await saved;
await page.waitForURL("**/dashboard"); await page.waitForLoadState("networkidle");
// when you are done with the tab: await page.close()   (the next example reads this page)
```

Wait with these, never with a fixed delay; the full table is in `SKILL.md` ("Wait for a state, never for a clock").

## Snapshots

```js
const snap = await page.snapshot(); // { tree, refs }
const tree = omw.compactSnapshot(snap); // the tree without the refs map: 7%-64% smaller on pages measured 2026-11-09
await page.snapshot({ interactive: true }); // controls, headings, landmarks and state feedback
await page.snapshot({ maxDepth: 20, maxChars: 4000, selector: "main" });
```

Tree lines look like `- link "Learn more" [ref=e1]`: feed `e1` to `page.locator("e1")`. An element keeps its ref from one snapshot to the next while it stays in the page; a ref whose element is gone throws `RefStaleError`, and a navigation starts the numbering over. So re-snapshot after each state change and act on what the latest snapshot shows.

Start with `interactive: true` and escalate to a full snapshot when a target or text you need is missing or cut. An interactive read keeps up to 100 characters of text for each clickable node, scrollable container and live region (roles alert, alertdialog, status, log, timer and marquee, and `aria-live="polite"` or `"assertive"` elements such as a toast); a live region's 100 characters are shared by everything inside it. Other body prose is omitted.

`snapshot({ diff: true })` returns only what changed since the page's last full or diff read: `{ full: false, diff: { added, changed, removed, focused } }`, where added and changed entries are `{ ref, tree }`, removed holds refs and focused is a ref or `null`. Changed lines show the current state and value and omit unchanged labels and placeholders. `compactSnapshot` prints additions with `+`, changes with `~` and removals as ref ranges. A result with `full: true` is a whole tree and replaces the baseline; its `reason` is `no-baseline`, `navigation`, `options-changed`, `unreferenced-content` (text outside any ref changed) or `diff-larger-than-full`. Each page has its own baseline.

`snapshot({ find })` searches instead: a case-insensitive string, or a RegExp matched per line (its `g` and `y` flags are ignored). It returns the matching lines plus `context` lines around each (default 2, 0 to 10), `...` between gaps, `refs` for those lines only and `find: { query, matches }`. No match is an empty tree. A search leaves the diff baseline alone and cannot be combined with `diff`. `maxChars` caps the captured tree before the search runs, so leave it off when searching a large page.

## Errors worth knowing

- `RefStaleError`: the element vanished after your snapshot; re-snapshot.
- `UnsupportedOperationError`: an extension-bridge feature (password managers, `OmO.*` extension commands, MV3 write methods), not available standalone.

`goto` readiness and the dialog policy are in `SKILL.md` ("Rules"), with the full contracts in `TOOLS.md`.
