# OmOWright tools — agent-facing reference

Drive a browser with Playwright-shaped JS. Two transports: `connectPipe`
(launch a browser, zero TCP port) and `connect(cdpHttpUrl)` (attach to a
running Chromium DevTools endpoint).

## Core loop

1. Open or attach a tab: `connection.newTab(url)` / `connection.attachPage(targetId)`.
2. Read the page with `page.snapshot()` — never `page.content()` for reading.
3. Act through `page.locator(refOrCss)` using `[ref=eN]` ids from the snapshot.

## Tools

### Kernel tool catalog

These are the names published in `toolSchemas`. A name describes a kernel
operation; it does not grant access to a browser or a host path. The reference
after the table also describes host setup, JavaScript-only APIs and methods
on returned objects. Those are not independently registered kernel tools.

| Use | Registered names |
| --- | --- |
| Tabs | `newTab`, `listTargets`, `attachPage` |
| Navigation and waits | `page.goto`, `page.waitForLoadState`, `page.waitForURL`, `page.waitForFunction`, `page.waitForRequest`, `page.waitForResponse` |
| Page reads | `page.snapshot`, `compactSnapshot`, `page.evaluate`, `page.screenshot`, `page.annotatedScreenshot`, `page.pdf` |
| Locators | `page.locator`, `page.getByRole`, `page.getByText`, `page.getByLabel`, `page.getByPlaceholder`, `page.getByAltText`, `page.getByTitle`, `page.getByTestId` |
| Input | `page.keyboard.down`, `page.keyboard.up`, `page.keyboard.press`, `page.keyboard.type`, `page.keyboard.insertText`, `page.mouse.move`, `page.mouse.down`, `page.mouse.up`, `page.mouse.click`, `page.mouse.dblclick`, `page.mouse.wheel` |
| Field references | `page.fillSecret`, `locator.fillSecret` |
| Viewport and page helpers | `page.setViewportSize`, `emulate`, `createCua`, `createCaptcha`, `describeLayers`, `snapshotWithLayers` |
| Browser helpers | `createChromeApi`, `context.cookies`, `injectCookies`, `connectPipe.dialogPolicy`, `requestHuman`, `reconcileFrames`, `snapshotWithFrames` |
| Network observation | `createNetworkSnoop`, `snoop.waitFor`, `snoop.popJson`, `snoop.summary`, `collectWhileScrolling` |
| Trace | `createTrace`, `trace.step`, `trace.stop` |
| Request fixtures | `page.route`, `page.unroute`, `page.unrouteAll`, `route.request`, `route.fallback`, `route.continue`, `route.fulfill`, `route.abort`, `createRoutes` |
| Artifacts and pacing | `display`, `workspace.path.join`, `workspace.fs.writeFile`, `workspace.fs.readFile`, `sleep` |
| Standard app resources | `app.fetch` |

### Runtime reference

- `newTab(url)` — open a tab, waits for interactivity, returns page.
  A headed page follows its window's size and pixel ratio. Recheck saved coordinates
  after a resize. `await page.setViewportSize({ width: 1440, height: 900 })` sets the
  CSS size and keeps the display's pixel ratio; on a 2× display the screenshot is
  2880×1800. Headless agent tabs still default to 1440×900 at the display's pixel ratio.
- `listTargets()` — list open tabs (id, type, url, title).
  A fresh headed launch may have no page targets. Call `newTab(url)` instead of
  assuming a startup tab exists.
- `attachPage(targetId)` — attach an existing tab.
- `await page.bringToFront()` — activate this tab and raise its window. It can
  reject if the page is gone or the browser refuses activation.
- `page.goto(url, { waitUntil? }?)` — navigate; resolves when interactive by default with the main-frame
  document response (the final hop after redirects), or `null` for a
  same-document navigation such as a `#hash` change. `page.reload()`,
  `page.goBack()` and `page.goForward()` resolve the same way once the new
  document is active (they do not wait for `load`), and `null` when there is
  no history entry (also `null` when the transport emits no network events).
  The response is the object described under `page.on("request" | "response")`;
  its body stays readable after the call. `waitUntil` accepts `commit`,
  `domcontentloaded`, `load`, `networkidle`, `interactive` or `stable`.
- `page.waitForURL(url, { timeout?, waitUntil? })` — wait until the page URL
  matches a Playwright glob (`**` crosses `/`, `*` does not, `{a,b}` is a
  choice, `?` is a literal question mark), a RegExp, or a predicate
  `(url: URL) => boolean`. With `waitUntil` it then waits for that load state;
  without it, it returns as soon as the URL matches.
- `page.waitForLoadState(state, { timeout? })` — `domcontentloaded` and `load`
  wait for those document events; `networkidle` waits until no request has been
  in flight for 500 ms (requests already running when the wait starts are not
  seen); `interactive` (default) and `stable` use the `goto` readiness probe.
  `commit` returns immediately.
- `page.setContent(html, { waitUntil, timeout })` — replace the document with
  `html`; waits for `load` by default (`domcontentloaded`, `networkidle`,
  `commit`), timeout 30000ms (0 disables it).
- `page.waitForTimeout(ms)` — discouraged: a fixed sleep. Wait for the state
  you need instead (`locator.waitFor`, `page.waitForURL`, `page.waitForLoadState`).
- `page.waitForEvent("popup")` / `page.on("popup", listener)` — deliver the
  newly opened page after attachment and interactivity. Subscribe before
  `window.open(...)` or a `target="_blank"` click. The result supports `url()`,
  `snapshot()`, `goto()`, and the other page methods. The old `{ url, windowName }`
  event metadata is available as `popup.popupMetadata` (`url` is the originally
  requested URL; `popup.url()` is the current URL). Only popups from agent-owned
  tabs with an active popup listener or waiter are adopted. User tabs attached
  with `attachPage()` and unobserved popups remain untouched. Adopted popups are
  registered with `createAgentTabs(connection)` and closed with its owned tabs
  or the connection. Disconnecting leaves ordinary `newTab()` tabs open.
  A popup that closes before attachment rejects its popup waiter promptly.
- `page.snapshot(options?)` — PRIMARY read. Returns `{tree, refs}`; tree lines
  look like `- link "Learn more" [ref=e1]`. Options: `maxDepth` (50),
  `maxChars`, `interactive`, `showHidden`, `selector`, `ref`.
- `compactSnapshot(snapshot)` — returns the raw tree without the refs map
  (refs resolve in-page; dropping the map saved 7% to 64% of the bytes across
  pages measured on 2026-11-09). Use before
  sending snapshots to a model.
- `page.locator(refOrCss)` — `click`, `fill`, `press`, `pressSequentially`,
  `hover`, `check`, `selectOption`, `dragTo`, `setInputFiles`, `textContent`,
  `innerText`, `allTextContents`, `allInnerTexts`, `isVisible`, `waitFor`,
  `first/nth/last`, `filter`, `and` (both match), `or` (either matches, document order).
  `setInputFiles(paths | payload | payloads | null)`: a payload is
  `{ name, mimeType?, buffer }`; `null` clears. A missing path, a directory or a
  target with no file input rejects with `FileInputError` (`code`).
- `launchAppBrowser({ dir, profileName?, browserPath?, headless?, url? })` — a long-lived
  application browser: persistent profile in `<dir>/profile`, pipe transport,
  headed (private Xvfb on a display-less Linux host), non-web schemes blocked.
  Returns `{ connection, page, display, close() }`.
  To keep two owned accounts open in standard Chromium, launch once per
  explicitly selected `profileName`, for example `work` and `personal`.
  Each uses its own `<dir>/profiles/<name>/profile` and display state. Closing
  one leaves the other open; reopening the same name reuses its state. Supply
  a private app-owned `dir`; no profile discovery, copying or account creation
  takes place. Omit `profileName` to keep using `<dir>/profile`. An existing
  profile folder must be a real folder of the same user with mode `0700`, else
  the launch fails. On macOS, cookies in such a profile are encrypted with a
  fixed key, not one from the login keychain: the folder's permissions and its
  exclusion from backups protect them, and the same user can read them. Keep
  `dir` out of Desktop, Documents and other folders iCloud may sync. The profile
  and the `crashpad` folder beside it are excluded from backups at each start; a
  failed exclusion warns once and still starts. `browserPath`
  may point to a separately installed Chromium-family browser, which an
  application can use to pin a browser version.
- `hostAppBrowser({ dir, profileName?, browserPath?, headless? })` — the same preset with the
  raw DevTools pipe handed to the caller: `{ pipe: { readStream, writeStream }, exited, display, close() }`.
  For a host that relays clients over it and keeps sessions of its own; `close()` quits the browser over its
  pipe first, and a start that fails after spawn quits the browser before rejecting.
- `ensurePinnedBrowser({ dir, onProgress?, signal? })` — **host setup**. Install
  or reuse the package's pinned Chrome for Testing 159.0.8154.112 build under
  `dir` and returns `{ path, version }`; pass `path` as `browserPath` to
  `launchAppBrowser` or `hostAppBrowser`. It never changes the default browser:
  `findBrowserBinary`, `detectBrowsers` and the default choice stay as they
  are. An existing complete install returns without network access. Partial
  downloads stay in `dir` with a saved ETag beside the partial archive and
  continue with HTTP Range and If-Range; every 206 must match that ETag and
  the Content-Range start and total, and a changed file, ignored range or
  mismatched response restarts from zero. Retries are bounded with growing
  pauses, stalls are retried, and a slow progressing download has no total
  time limit. Byte size and SHA-256 are verified before unpacking; a wrong sum
  deletes the archive and fails without looping. The SHA-256
  identifies the browser: Chrome for Testing carries no publisher's signature on
  Apple silicon. Unpacking preserves symlinks and executable bits (`/usr/bin/ditto`; Windows
  `SystemRoot\System32\tar.exe`; Linux built-in ZIP extraction), rejects
  entries that escape the target folder, exposes the browser by atomic rename
  and removes the archive after success. Concurrent callers serialize through
  the package lock and share the result or take over if the first exited. The
  directory and work folders are mode 0700; free space for the archive plus
  unpacked browser (about 620 MB) is checked before starting. `onProgress`
  receives `{ product: "chrome-for-testing", version, phase: "downloading" |
  "checking" | "unpacking" | "done", received, total, resumed }`, throttled
  to about four updates per second; `signal` aborts cleanly and keeps the
  partial file. Only the fixed official address is used and redirects are
  refused; proxy settings follow the runtime. A pinned browser gets no updates
  by itself; a new version comes with a new version of this package.
- `app.fetch(url)` — read a resource in the standard app browser's current
  document origin. The host supplies exact absolute `readableUrls` when it
  launches the app (none by default). Relative inputs resolve against the
  page URL. Chromium sends its own same-origin cookies; the kernel receives
  `{ status, contentType, body }`, not cookie values. GET only, no redirects,
  15-second deadline and an 8 MiB response limit. `body` is a Buffer, also
  for non-2xx responses. Grant only resources the caller should be able to read.
- `page.getByRole(role, options?)`, `getByText(text, { exact })`,
  `getByLabel(text, { exact })`, `getByPlaceholder(text, { exact })`,
  `getByAltText(text, { exact })`, `getByTitle(text, { exact })`,
  `getByTestId(testId)` — Playwright locators. Frames (`page.frames()`,
  `page.mainFrame()`), frame locators (`page.frameLocator(css)`) and locators
  (`page.locator(css).getByTestId(id)`, scoped to that locator) have the same
  getters. They match inside open shadow roots, never inside closed ones.
  For placeholder, alt text and title, a string matches a
  case-insensitive substring of the attribute, `exact: true` the whole
  case-sensitive value, and a RegExp the raw value. `getByTestId` matches
  `data-testid` exactly (or by RegExp); `selectors.setTestIdAttribute(name)`
  switches the attribute for locators created afterwards.
- `page.evaluate(expression)` — run JS in the page.
- `page.addInitScript(script, arg?)` — register a function (with one serializable
  argument), a source string, `{ content }`, or `{ path }` (relative to the
  working directory). It runs in the main world before document scripts on
  every navigation and child-frame attachment/navigation, including
  out-of-process frames. It does not run in the current document.
- `page.exposeFunction(name, callback)` — install an async function on every
  frame's `window`, including existing frames and future documents. Browser
  calls forward their arguments to the host callback; its result resolves the
  browser promise and a thrown error rejects it. Duplicate names reject.
  Supports JSON-like values, `undefined`, non-finite numbers, `-0` and bigints.
  This member enables Runtime on demand and keeps it enabled for the binding's
  lifetime; ordinary page setup does not enable Runtime.
- `page.exposeBinding(name, callback)` — like `exposeFunction`, but the host
  callback receives `{ context, page, frame }` before the browser arguments.
  `context` is the real `page.context()` object and `frame` is the calling
  frame, including a same-process or out-of-process child. Bindings survive
  frame and page navigation and are installed in existing frames.
- `page.setExtraHTTPHeaders(headers)` — replace the page's extra request
  headers, including frame requests; values must be strings. Pass `{}` to
  clear them. Network ownership is shared with readiness and request capture,
  so ending a transient subscription does not remove the headers.
- `page.setViewportSize({ width, height })` — set positive integer CSS-pixel
  viewport and screen dimensions while keeping the display's pixel ratio. On an
  agent-owned tab this also updates its navigation pin, using the manager's
  serialized repin queue. `repinViewport(page, size, { deviceScaleFactor })` sets an
  explicit scale, including 1.
- `page.emulateMedia({ media?, colorScheme?, reducedMotion?, forcedColors?, contrast? })`
  — emulate CSS media and preferences. `media` accepts `"screen"` or `"print"`;
  `colorScheme` accepts `"light"`, `"dark"` or `"no-preference"`;
  `reducedMotion` accepts `"reduce"` or `"no-preference"`;
  `forcedColors` accepts `"active"` or `"none"`; `contrast` accepts `"more"` or
  `"no-preference"`. Omitted properties retain their overrides; `null` clears
  that property's override. Applies to current and future frame sessions.
- `page.context()` — the page's browser context (shared by pages in the same
  context on this connection). Cookie reads, writes and clears are scoped to
  that CDP browser context, including when attached to an incognito tab.
  The supported [Playwright context methods](https://playwright.dev/docs/api/class-browsercontext)
  are:
  - `context.cookies(urls?)` — all cookies, or those affecting a URL string or
    array of URLs. Returns `{ name, value, domain, path, expires, httpOnly,
    secure, sameSite, partitionKey? }`; `expires` is Unix seconds (`-1` for a
    session cookie), and values include `HttpOnly` session cookies.
  - `context.addCookies(cookies)` — each cookie requires `name`, `value` and
    either `url` or both `domain` and `path`. Optional fields: `expires`,
    `httpOnly`, `secure`, `sameSite` (`"Strict"`, `"Lax"`, `"None"`) and
    `partitionKey`. Unlike raw-export `injectCookies`, this preserves
    same-name cookies at different paths.
  - `context.clearCookies({ name?, domain?, path? }?)` — clear all cookies or
    only those matching every supplied string or RegExp filter.
  - `context.storageState({ path? }?)` — return `{ cookies, origins }`, where
    each origin is `{ origin, localStorage: [{ name, value }] }`. Includes
    localStorage for HTTP(S) origins observed by attached pages, even after
    navigating away or closing them. A temporary, intercepted blank page reads
    storage without running those sites' scripts or navigating existing pages.
    With `path`, also write the same JSON, creating parent directories; relative
    paths resolve from the current working directory. IndexedDB is not included.
    Restore cookies with `addCookies(state.cookies)` and localStorage by
    navigating a fresh page to each origin and setting its saved entries.
  - `context.newPage()` — create an agent-owned blank page in this context.
- `page.waitForRequest(urlOrPredicate, { timeout? })` /
  `page.waitForResponse(urlOrPredicate, { timeout? })` — wait for the next
  matching request or response headers (default timeout: 30000ms). Match an
  exact URL string, a RegExp, or a sync/async predicate over the object.
  Register the wait before triggering the request.
- `page.on("request" | "response", listener)` — observe traffic; the returned
  function unsubscribes, as does `page.off(event, listener)`. Both waits and
  listeners receive objects with `url()`, `method()`, `headers()` (lowercase
  names), and async `body()` (Buffer), `text()`, `json()`. Request bodies are
  the CDP request's post data; responses also expose `status()` and `ok()`
  (status 200-299). Response body reads wait for transfer completion and
  decode base64 when necessary.
  Bodies are cached on completion for response objects delivered to listeners.
  If the transport refuses `Network.getResponseBody`, these reads reject with
  the exported `NetworkBodyUnavailableError` (the transport error is `cause`),
  never `null`. Failed transfers and redirects also reject body reads.
  Network subscriptions and domain ownership are shared with
  `createNetworkSnoop()` and readiness tracking. They start on demand and
  release after the last consumer and its pending response bodies finish;
  no Runtime domain is enabled. A refused Network enable does not break page
  setup, but a transport that emits no network events will time out waits.
- `page.waitForFunction(pageFunction, arg?, { timeout, polling })` — wait for
  app-specific page state instead of sleeping. Runs `pageFunction(arg)` (a
  function, or a string expression) in the page's main world until it returns a
  truthy value, then resolves with that value by value: DOM nodes and functions
  come back as `{}`, and a value CDP cannot return by value (a cycle such as
  `window`, a symbol or a bigint) as `true`. `polling` is `"raf"` (default,
  every animation frame, or every 100 ms when the page gets no frames, as a
  background tab of a headful browser does) or a positive number of
  milliseconds. `timeout`
  defaults to 30000; `0` waits forever. A same-tab navigation during the wait
  re-runs the function in the new document. An error thrown by the function,
  or closing the page, rejects at once; a timeout rejects with
  `WaitForFunctionTimeoutError` (exported; `timeoutMs`, and the message
  carries the function source cut at 200 characters). Example:
  `await page.waitForFunction(n => document.querySelector(".badge")?.textContent === String(n), 3)`.
- `page.screenshot(options?)` — image bytes (path, fullPage, clip, type, quality).
- `page.annotatedScreenshot(options?)` — PNG screenshot `Buffer` with numbered boxes over each interactive element matching `page.snapshot()` refs from the same call, leaving the DOM unchanged. Returns `{ png, refs: [{ ref, role, name, box: { x, y, width, height } }] }`. Options: `fullPage` (boolean), `clip` (`{ x, y, width, height }`), `maxElements` (default `200`).
- `page.pdf(options?)` — PDF bytes (path, format, margin, printBackground).
- `page.keyboard` — `press(key, options?)`, `type(text, options?)`, `insertText(text)`, `down(key)` and `up(key)`.
- `page.mouse` — `move(x, y, options?)`, `click(x, y, options?)`, `dblclick(x, y, options?)`,
  `down(options?)`, `up(options?)` and `wheel(deltaX, deltaY)`.
- `page.on(event, listener)` / `page.off(event, listener)` /
  `page.waitForEvent(event, { timeout?, predicate? })` — page events; `on`
  returns an unsubscribe function. The accepted names are the exported
  `PAGE_EVENT_NAMES`: `close`, `console`, `crash`, `dialog`,
  `domcontentloaded`, `download`, `filechooser`, `frameattached`,
  `framedetached`, `framenavigated`, `load`, `pageerror`, `popup`, `request`,
  `response`. Any other name throws a `TypeError` that lists them.
  `pageerror` receives an `Error` (page `name`, `message` and `stack`) for each
  uncaught exception or unhandled rejection in the page or its frames. The
  Runtime domain it needs is enabled only while a `pageerror` or `console`
  listener or an exposed function exists (pages can detect it), and exceptions thrown before the
  subscription are not replayed. `close` fires once the tab is gone, whether
  `page.close()`, `window.close()`, the user or another client closed it; the
  page is disposed with it.
- `createCua(page)` — coordinate fallback (visual-browse equivalent): `click`,
  `doubleClick`, `drag({path})`, `move`, `scroll`, `type`, `keypress`,
  `getVisibleScreenshot()` (base64 PNG). Use only when refs/locators cannot
  target the UI (canvas, custom controls, stale refs).
- `createCaptcha(pageOrSession, { ocr? })` — clicks, drags and reads challenge widgets
  on the user's behalf, on a page or on a `connectBrowserSkill()` session, with OCR and explicit condition waits. A challenge
  reaching this helper means the user is not watching the page, so work it to
  the cleared state. `click(bounds, opts?)` defaults to
  30 px from the left of the bounds, vertically centered, where checkbox widgets draw
  their checkbox (the center when the bounds are narrower than 60 px), so the whole widget or iframe rectangle can be passed as is;
  optional `opts.point` is any absolute top-level viewport CSS-pixel point inside
  the bounds. Positive integer `opts.approachSteps` adds intermediate movement,
  not a human-likeness guarantee, and needs a page. Re-measure after scrolling/resizing.
  `drag(from, to, {steps?, holdMs?, settleMs?})` moves to `from`, holds, presses,
  holds, moves through `steps` (default 20) rounded points, holds and releases
  (release also runs when a move fails); `holdMs` defaults to 200. Both return a
  compact snapshot tree string after settling (`settleMs` defaults to 3000ms for
  `click` and 2000ms for `drag`, allows 0); read it to see whether the challenge
  cleared.
  `waitFor({until, timeoutMs = 10000, pollMs = 100, signal?})` separately returns
  `{outcome: "matched" | "timed_out" | "cancelled", elapsedMs}`, with no tree.
  Use `click(bounds, {settleMs: 0})`, then an application-specific acceptance
  predicate: only literal `true` matches. Checks are serial under one deadline;
  abort takes priority over timeout, then match. Predicate errors propagate;
  cancellation cannot retract dispatched input/requests or interrupt blocking
  synchronous code. `capture(bounds?)` returns the region as a PNG for a caller
  that can look at it. `readText(bounds?)` OCRs that PNG and returns text or `null`, never
  a tree. Without `ocr`, it uses a vision model through an OpenAI-compatible
  endpoint when `OMOWRIGHT_OCR_API_KEY` and `OMOWRIGHT_OCR_MODEL` are set
  (`OMOWRIGHT_OCR_BASE_URL` optional; see `createVisionOcr`), else macOS Vision
  (`macOSVisionOcr`); pass `ocr: async (pngBuffer) => string` for anything else.
  Full bounds, timing, and engine details:
  [CAPTCHA skill](presets/captcha/SKILL.md).
- `createChromeApi(connection, { profilePath?, downloadDir? })` — Chrome
  MV3-shaped APIs: `tabs.query/get`, `windows.get/getCurrent/getAll` (no
  `focused` field and `windows.getLastFocused` throws: CDP exposes no window
  focus), `bookmarks.*` (read-only), `history.search/getVisits`,
  `downloads.search/download`, `topSites.get`. Profile-backed methods need
  `profilePath`. Write methods throw `UnsupportedOperationError` (extension
  bridge required). Full reference: presets/chrome/.
- `injectCookies(page, cookies)` — inject raw cookie exports (e.g. from a
  real browser profile) with CDP sanitization handled: negative `expires`
  dropped, `__Host-` cookies forced secure + root path + url-scoped,
  `SameSite=None` dropped when not secure, name+domain deduped.
  `sanitizeCookies(cookies)` is the pure transform if you need it.

Every tool below is exported from `src/index.ts`, the same import as the core
loop; the module files next to it are implementation detail.

- `connectNamed(name, { browserPath, browserArgs, profileDir, registryRoot?,
  dialogPolicy?, probeTimeoutMs?, launchTimeoutMs?, connectTimeoutMs?,
  lockTimeoutMs? })`:
  attach-or-launch a named Chromium. A healthy registered instance is attached;
  a stale record is cleaned up and relaunched; a live pid whose recorded port
  refuses connections, or answers as a different browser, is treated as a reused
  pid (stale → relaunch), while an endpoint that hangs or answers wrongly throws
  an `unresponsive holder` error naming the holder (name, pid, endpoint). The
  record stores the browser's `webSocketDebuggerUrl` (it carries the browser
  GUID) and an attach happens only while the endpoint still answers with it, so
  a reused pid plus a rebound port cannot hand you a stranger's browser. Every
  wait is bounded: discovery by `probeTimeoutMs`, the launch by
  `launchTimeoutMs`, the CDP handshake by `connectTimeoutMs`, the registry lock
  by `lockTimeoutMs` (default: the other three plus a margin).
  The registry lock is kernel-held and released when its holder closes it or
  exits. A timeout names the `.flock` path; use `lsof`, `fuser`, or Windows
  `handle.exe` on that path to find its holder.
  **The named endpoint is unauthenticated.** CDP listens on 127.0.0.1 with a
  kernel-chosen port: off the network, but any local process or user can drive
  that browser. Name-less launches (`connectPipe`, `connectCloakProfile()`
  without `name`) expose no port at all.
  `newTab()` works on both paths; `close()` from the launcher terminates the
  browser and removes its record, from an attached client it only detaches.
  Attaches in one process share one CDP connection per browser, because
  Chrome asks the user to allow remote debugging once per connection: each
  attach returns a handle on it, `close()` releases that handle, and the last
  release disconnects. Every connection handle is also async-disposable, so a
  script can write `await using browser = await connect(url)`: the handle is
  released when the scope ends, also on a throw, and the script exits without
  a trailing `close()` or `process.exit()`. Agent tabs stay open for the next
  script's `attachPage(targetId)`; popups the script attached are closed with
  the connection, so create tabs that must outlive the script with
  `createAgentTabs`. A dropped socket is reconnected once, and a browser
  with another GUID always gets its own connection. Callers passing different
  connection options (storage root, client options, `dialogPolicy`) are not
  shared. A holder never changes what another holder gets: on a shared handle
  `setDialogPolicy` throws `SharedConnectionError` (`error.code ===
  "shared_connection"`; pass `dialogPolicy` when attaching instead), a sole holder's `setDialogPolicy` works and that
  connection is never shared again, properties set on a handle stay on it,
  writing or defining `cdp`, `close` or `setDialogPolicy` on a handle throws
  `TypeError`, the shared client can't be written through it, and listeners
  added through `handle.cdp` are removed by that handle's `close()`.
  `handle.cdp.transportEvents.clearListeners()` removes only that handle's
  transport listeners, and `handle.cdp.transportEvents.emit()` throws
  `TypeError`. The connection keeps a frozen copy of the options it was
  attached with, so mutating your options object after attaching changes
  nothing. `handle.cdp.dialogPolicy` on a shared connection is that frozen
  copy (or a frozen default when you passed none), not your object, so it
  can't be changed in place. `setDialogPolicy(undefined)` resets to the default (accept every
  dialog).
  `listInstances()` returns every record (`{ name, pid, endpoint,
  webSocketDebuggerUrl, profileDir, browserPath, startedAt }`) with `alive` /
  `responsive` liveness.
- `createNetworkSnoop(page, { match?, bodies=true, maxEntries=500, maxBodyBytes? })`:
  buffer finished network entries for one page. `match` is a predicate or
  `{ url: string|RegExp, method, mimeType, resourceType }`. Methods: `pop()`
  (drain), `peek()` (copy), `popJson()` (drain and parse JSON bodies),
  `waitFor(match, { timeoutMs })` (resolves with the next matching entry),
  `summary({ max })` (one line per entry: method status mime bytes url),
  `dispose()`. Entries carry `requestId, url, method, resourceType, status,
  statusText, mimeType, requestHeaders, responseHeaders, postData,
  encodedDataLength, body, base64Encoded, bodySkipped, failed, errorText,
  startedAt, finishedAt`.
- `collectWhileScrolling(page, snoop, { minItems, maxScrolls=10, extract, scroll:
  "wheel"|"end", settleMs=800 })`: async generator. Each round scrolls, waits for the next
  response or page growth (at most `settleMs`), drains
  `snoop.popJson()` through `extract(json) => items[]`, yield each item. Returns
  `{ rounds, total, stoppedBecause: "minItems"|"maxScrolls"|"noGrowth" }`.
- `createTrace(page, { dir, screenshots=true, network=true, console=true,
  maxBodyBytes?, events? })`: flight recorder. `step(name, fn)` runs `fn` with
  before/after screenshots and timing, `mark(name, data)` drops a marker,
  `stop()` flushes and returns the summary. Writes `dir/trace.jsonl` (kinds:
  step, network, console, dialog, navigation, download, mark, warning),
  `dir/trace.har` (HAR 1.2), `dir/summary.json`, and
  `dir/screenshots/<seq>-<slug>-before|after.png`. `trace.dir` is the resolved
  directory. Never sends `Runtime.enable`.
- `toHar(entries, { creator?, pages? })`: pure HAR 1.2 builder over snoop entries.
- `reconcileFrames(page)`: re-links OOPIF child frames that lost their parent;
  returns the frames it added. `snapshotWithFrames(page, opts?)`: snapshot that
  runs the repair first and adds `missingFrames` only when a frame could not be
  entered at all. Details in "Frames (OOPIF) and shadow DOM" below.
- `requestHuman(page, { prompt, until?, timeoutMs=300000, pollMs=500, signal? })`:
  bring the window to front, show a shadow-DOM banner with a Done button, and
  wait. `until` is `{ url: string|RegExp }`, `{ selector }`, or
  `async (page) => boolean`. Resolves `{ outcome: "continued"|"timed_out"|
  "cancelled", elapsedMs, reason: "until"|"done-button"|"timed_out"|"signal" }`.
  The banner is removed on every path.
- `describeLayers(page, { grid=5 })`: hit-test a grid over the viewport and
  report `{ blocking: null | { tagName, role, name, coverage, position,
  selectorHint, ariaModal }, candidates, viewport }`. `layersHeader(result)`
  renders `@layers none` or `@layers blocking=<role|tag> "<name>" coverage=NN%
  hint=<sel>`. `snapshotWithLayers(page, opts?)` prepends that header to
  `tree` and adds a `layers` field.
- `DEVICE_PRESETS` (`"iphone-14"` 390x844 @3x touch, `"pixel-7"` 412x915,
  `"ipad-air"` 820x1180, `"desktop-1440"` 1440x900 at the display's pixel ratio)
  and `emulate(page, nameOrPreset)`: set metrics, touch, and UA together. Phone
  and tablet presets keep their fixed scales; `desktop-1440` follows the display.
  `emulate(page, null)` clears the override, returns the page to its window's
  size and pixel ratio, and restores the UA captured on the first call.
- `page.route(urlGlobOrRegExpOrPredicate, handler, { times }?)`,
  `page.unroute(url, handler?)`, `page.unrouteAll()`: request interception.
  Strings match the whole URL: `*` excludes `/`, `**` crosses directories,
  `{png,jpg}` matches alternatives, and `?` is literal. Predicates receive
  a `URL`. The newest matching handler runs first; `route.fallback()` passes
  to the next match, while `route.continue({ url, method, headers, postData })`
  sends directly to the network. Handlers receive `(route, request)`;
  `route.request()` returns that request, with `url()`, `method()`, `headers()`,
  `postData()` and `resourceType()`. Respond with
  `route.fulfill({ status, headers, contentType, body, json, path })` or
  `route.abort(errorCode?)` (default `"failed"`, also `"blockedbyclient"`, etc.).
  `times` limits matching invocations. Fetch stays off until registration and
  is disabled after the last route is removed or exhausted. Page methods and
  `createRoutes(page)` share one dispatcher; `unrouteAll()` clears both.
- `createRoutes(page)`: legacy request interception. `route(match, handler)`,
  `unroute(match?)`, `dispose()`, `enabled`. `match` is a glob string (`*` and
  `?`; plain substring otherwise), a RegExp, or a predicate over
  `{ url, method, resourceType, headers }`. The handler receives `{ request,
  continue(overrides), fulfill({ status, headers, contentType, body }),
  abort(reason) }`. `Fetch.enable` is sent on the first `route()` only.
- Dialog policy: `connectPipe({ dialogPolicy })`, `connect(url, { dialogPolicy })`,
  `new PipeCdpClient({ dialogPolicy })`, `client.setDialogPolicy(policy)`, `client.dialogPolicy`,
  `BrowserConnection.setDialogPolicy(policy)`. Pure helpers in
  `src/dialog-policy.js`: `normalizeDialogPolicy(policy)`,
  `resolveDialogAction(policy, dialogParams)`. See "Dialogs" below.

## Browser artifacts and pacing

- `createBrowserWorkspace(directory)` — **host setup**. Grant an existing private
  artifact directory, separate from the browser profile. Pass the resulting
  workspace to the calling kernel; do not let page content choose the root.
  The host controls the directory and its parents. This helper is not an OS
  sandbox for other code or processes running as the host.
- `workspace.path.join(...parts)` — build a portable relative artifact name.
- `workspace.fs.writeFile(name, data)` — atomically replace an artifact with
  text or bytes, creating parent directories. `workspace.fs.readFile(name)`
  returns its bytes. Absolute names, traversal and links are not accepted.
- `display(imageBytes)` — the **calling kernel's** image sink. Pass it the
  bytes from `page.screenshot({ type: "png" })` to render the image inline,
  rather than printing base64. `AppBrowser.display` is the operating-system
  display handle and is not this function.
- `sleep(ms, signal?)` — wait for an explicit elapsed-time requirement, such
  as rate-limit spacing. Integer milliseconds only, from 0 through 10,000;
  abort rejects the wait. Use `page.waitForFunction` for page readiness.

## Attached engine (BrowserSkill)

- `connectBrowserSkill({ name, browser, width, height, focused, home, sockPath,
  autoStart, timeoutMs })`: starts a session in the user's own browser through
  the BrowserSkill daemon's IPC socket and returns a `BskSession`. `browser`
  takes an instance id, a unique label, or a browser name such as `"chrome"`
  that exactly one connected browser carries. Throws
  `BskRpcError` `no_browser_connected` when no extension is attached, and
  `extension_outdated` when the chosen extension is 0.4.0 (its task tab groups
  stay in the user's browser after the task); with no `browser` named it picks
  an up-to-date connected browser over a 0.4.0 one. An extension before 0.4.0
  has no shared control: `cooperate("sync")` resolves without a `context_id`
  there and actions run ungated. Never launches a browser of
  its own.
- `BskSession`: `navigate`, `back`, `forward`, `reload`, `observe`, `snapshot`,
  `getHtml`, `screenshot({ ref, fullPage })`, `click`, `hover`, `fill`,
  `press`, `select`, `focus`, `blur`, `scrollTo`, `wheel`, `evaluate`,
  `tabList`, `tabCreate`, `tabClose`, `tabSelect`, `tabBorrow`, `tabReturn`,
  `waitForNavigation`, `requestHelp`, `console`, `network`, `resize`,
  `emulate`, `cooperate(action)`, `stop()`. Targets: `"e3"` / `"@e3"` (daemon
  refs), a CSS selector, or `{ captureId, x, y }`. BrowserSkill 0.4 refuses
  page actions (`cooperation_sync_required`) without `{ context }` from the
  latest `cooperate("sync")`; `dependsOn` narrows that check
  (`skills/omowright/references/browserskill.md`).
- `bskSnapshot(session, options)`: OmOWright `{ tree, refs, css }` from an
  attached tab with no page global and no DOM mutation; `css[ref]` is `null`
  inside shadow roots.
- `bskDoctor({ browser })` / `bskOnboard({ browser, onHumanStep })`: CLI install
  (official installer, rc-file changes reverted), daemon start, then Web Store
  extension registration through Chrome's External Extensions
  (`registerExternalExtension` / `unregisterExternalExtension`) for the one
  browser the user actually uses, then a wait on
  `system.status{wait_for_browser_ms}`. The one human step is returned as
  `humanStep`; `needsChoice: true` means nothing was registered and the user
  has to name the browser. While the daemon is down nothing is registered,
  `humanStep` is `null`, and `nextStep` says how to start the daemon; otherwise
  `nextStep` is the same step as `humanStep` (`null` once ready).
- `identifyBrowser({ catalog, signals, explicit, connected })` /
  `probeBrowserSignals()` / `catalogBrowsers()` / `detectBrowsers()`: the
  browser choice on its own — the daemon's connected `browser_name`s, default
  browser, running process and recent-use signals, ranked; ambiguity returns
  `needsChoice` instead of a guess.
- `BskIpcClient` / `BskRpcError` / `readDaemonInfo` / `resolveBskHome`: the
  raw JSON Lines IPC client (`call`, `callWithHandle`, `cancel`) for daemon
  methods the session does not wrap.

## Secret text (data-sensitive)

Mark an element `data-sensitive` (any value except the exact string `"false"` —
`"false"` is inert and does not unseal a marked ancestor). Every omowright output —
snapshot trees, refs maps, diff/find/scoped reads, locator `textContent`/
`innerText`/`inputValue`/`getAttribute`/`innerHTML`, `page.content()` (including
`<template>` content and an iframe `srcdoc` that carries the marker, which
`getAttribute('srcdoc')` withholds too), `page.title()`, the values `selectOption`
returns, BSK snapshots (tree, refs, css paths) and layer headers — replaces that subtree with a `[redacted: sensitive]`
placeholder that keeps the element's role and ref, so buttons outside it stay
findable and clickable. Accessible names never source from a sealed subtree: an
`aria-labelledby` target or `<label>` inside it contributes nothing. Password
input values were already redacted; the marker extends that to page text the
page itself declares secret.

A sealed `<iframe>` (or one inside a sealed element) seals the document it hosts
and every frame below it: snapshots show only the iframe's placeholder line, refs
into those frames resolve as stale, and `frameLocator(...)` reads return the
placeholder. Text, label and role-name matchers (`getByText`, `getByLabel`,
`getByRole({ name })`, `:has-text`, `filter({ hasText, hasNotText })`) and the
attribute matchers `getByTitle`, `getByPlaceholder` and `getByAltText` read a sealed
subtree as the placeholder, so a match count cannot confirm a guessed secret.
`getByTestId` still matches a sealed element, so a sealed block can be located by
its test id. On a `<select>` that is sealed, holds a sealed option, or sits in a
sealed frame, `selectOption` accepts only `{ index }`: a value or label would
confirm a guess through what ends up selected. In a document with sealed content, a CSS selector that could depend on
a sealed element's attribute values, language or form state is refused by
locators, `waitForSelector` and scoped snapshots (`snapshot({ selector })`): an
attribute comparison (`[value^="k"]`, in any spelling, also inside
`:has()`/`:not()`) or a pseudo-class outside the structural and interaction set
(`:lang()`, `:placeholder-shown`, `:invalid`, `:empty`, `:checked` and the like).
Presence selectors (`[data-sensitive]`), ids, classes, the test id, and
structural pseudo-classes (`:nth-child()`, `:first-of-type`, `:enabled`, ...)
still run. `requestHuman`'s `until.selector`, like its predicate, runs page
JS directly and is not covered.

Captures blank the pixels too. These calls — `page.screenshot()` (viewport, clipped and
full-page), `locator.screenshot()`, `page.pdf()`, `page.video()` and an attached session's
`session.screenshot()`, and what is built on them: `page.annotatedScreenshot()`, CUA and
trace step shots and the captcha pictures — go through one choke point that first injects a
temporary style rendering each marked element as an opaque black block of its own box,
captures, then removes the style, so the page is exactly restored even when the capture
fails. Everything a marked element paints turns black: its text, input values, children,
pseudo-element content, the content of a marked `<img>`, `<canvas>` or `<video>`, the
shadow tree of a marked host (open or closed), and the frames it hosts. Every frame the
text outputs seal stays blank in pixels too: a marked `<iframe>`, `<frame>`, `<object>` or
`<embed>` of any origin, a frame inside a marked element, and every frame below either.
The style is injected into the document, every open shadow root and every frame's document,
of any origin; a document without a marked element is not touched. Overlapping captures
share one page-wide hold, and the injection and removal count against the `timeout` of
`page.screenshot`.

A field that asks for a password, a one-time code or a card is blanked without a marker, and
also with `data-sensitive="false"`: `input[type=password]`, and any element whose
`autocomplete` names `current-password`, `new-password`, `one-time-code`, `cc-number`,
`cc-csc`, `cc-exp`, `cc-exp-month` or `cc-exp-year`. A field that says none of this at the
time of the picture (a password field switched to `type="text"` included) is marked by the
page or by `fillSecret`.

A capture checks itself: every marked element has to render blank before the picture and
still be blank after it, in the same documents. A page that changed in between is captured
again, up to three times, and then the call rejects, as it does when a document gives no
answer or cannot be blanked (a page that outranks the blanking with its own `!important`
inline style included).

Limits: an attached session runs scripts in the top document only, so for
`session.screenshot()` mark a cross-origin iframe itself; no script reaches into a closed
shadow root, so mark its host rather than an element inside it; and a marked host styled
`display: contents` with a closed shadow root has no box to blank (mark a wrapper that has
one). `page.evaluate` with your own JS reads the DOM directly and is not redacted, and
neither is a tool you call by name (`session.tool(...)`, its `video` and `record_*` tools
included, and `page.cdp.send(...)`).

`page.video()` recordings hold the blanking for the whole recording. A frame is written only
when every document rendered blank at the time the frame was composed; any other frame is
replaced by a screenshot. While the page cannot be captured, the recording keeps its last
frame.

## Fill by secret reference (fillSecret)

`page.fillSecret(selector, { ref })` and `locator.fillSecret({ ref })` type a secret the
caller never holds (a mailed one-time code, a vault item) into one field:

```js
// given: page
await page.fillSecret("#otp", { ref: "typevault://mail-otp/<id>" })
// -> { filled: true, origin: "https://accounts.example.com" }
// -> { filled: false, code: "no_resolver" | "not_a_field" | "not_found" | "origin_mismatch"
//      | "unverified_sender" | "not_allowed" | "unavailable" }
```

The value comes from the resolver the host installs on the realm under
`SECRET_RESOLVER_HOOK` (`Symbol.for("omowright/secret-resolver/v1")`), a function
`({ ref, origin }) => Promise<{ ok: true, value } | { ok: false, code }>`; an agent runtime
(senpi's eval kernel) installs it. Without one the answer is `no_resolver`. In order:

1. The target (a label follows to its field, like `fill`) must be one enabled, writable
   text `<input>` or `<textarea>`; anything else is `not_a_field`, decided before the
   reference is resolved, so a one-shot reference is never spent on a bad target.
2. The origin is the field's own frame as the browser reports it (`URL.origin`, after
   redirects; a field in a cross-origin iframe resolves for the iframe's origin). The
   caller cannot pass one.
3. The resolver is asked last. A refusal comes back as its code and the field is left
   untouched; a resolver that throws or answers any other shape is `unavailable`.
4. The field is sealed (`data-sensitive="omowright-fill-secret"`) before the value enters
   it, so every read and capture above shows the placeholder or a blank box from then on.

The value is never in the answer or in an error a failed fill raises. `page.evaluate` with
your own JS still reads the field's DOM value; keeping that out of a transcript is the
host's job (senpi scrubs a resolved value from every later output of the session).

On an attached session the blanking style is injected with `evaluate`, a gated action, so
`session.screenshot()` syncs by itself and supersedes the context you hold: call
`cooperate("sync")` again before the next action. A `context` you pass with
`{ fullPage: true }` is still checked first. A session that is to run under the `target`
policy makes its first `cooperate("sync", { controlPolicy: "target" })` before its first
screenshot. When a person is using the tab, the screenshot waits a few seconds and then
rejects with `cooperation_sync_required`. The picture is of the tab that was blanked, also
when another one comes to the front. The person sees the black boxes while the picture is
taken, for a full page as long as the capture runs. A picture whose page could not be
restored is not returned; the blanking ends by itself after 30 seconds (a full-page capture
adds its own `timeoutMs`, 120 seconds by default).

## Rules

- Ref ids are virtual: pass them straight to `page.locator('e1')`, never into
  CSS selectors. A ref stays valid while its element stays in the page; one whose
  element is gone throws `RefStaleError`, and a navigation restarts the numbering.
  Attached-engine
  refs from `session.observe()` are `@eN` strings for `session.click("@e3")`;
  `bskSnapshot` refs are clicked through `css[ref]`.
- Raw CDP `page._sendToTarget(method, params)` exists but is an escape hatch;
  prefer the tools above.

## Dialogs (alert / confirm / prompt / beforeunload)

Every JavaScript dialog is **answered at the transport layer**: by a `dialog`
listener that answers it, otherwise by a dialog policy, so the page never hangs
waiting for a human, including a click that triggers `window.print()`. The default policy accepts everything, which keeps
the old behaviour: `alert()` returns immediately, `confirm()` returns `true`,
`prompt()` returns `""`, `beforeunload` never blocks navigation, and dialogs
during page load are handled the same way (`page.goto()` still completes because
readiness is content-probe based).

A policy is either an object or a function:

```js
const { connectPipe } = await import("omowright");
// given: browserPath, browserArgs, storageRoot
const browser = await connectPipe({ browserPath, browserArgs, storageRoot, dialogPolicy: { accept: false } }); // confirm() -> false, prompt() -> null
browser.setDialogPolicy({ accept: true, promptText: "agent@example.com" }); // prompt() -> the text
browser.setDialogPolicy((dialog) => {
  // { type, message, defaultPrompt, url }
  if (dialog.type === "beforeunload") return true;
  return { accept: !/delete/i.test(dialog.message), promptText: dialog.defaultPrompt };
});
browser.cdp.dialogPolicy; // read the current policy (client getter)
```

- `{ accept: false }` dismisses: `confirm()` returns `false`, `prompt()` returns
  `null`. `alert()` returns either way.
- `promptText` is the value `prompt()` resolves to when accepted.
- A function policy may return `boolean` or `{ accept, promptText }`, sync or
  async. A policy that throws falls back to accept, so a bug in the policy
  cannot hang the page.
- `connectPipe({ dialogPolicy })` and `connect(url, { dialogPolicy })` set it
  up front; `browser.setDialogPolicy()` swaps it later (it forwards to the pipe
  or WebSocket client and throws for a transport without policy support).
- `page.on('dialog', dialog => ...)` hands each listener a Playwright-style
  `Dialog`: `type()`, `message()`, `defaultValue()` (the prompt's default
  text), `url`, `accept(promptText?)` and `dismiss()`. A listener that answers
  replaces the policy for that dialog. The policy answers once the listeners
  have run and none of them answered, so a listener that only looks (a trace,
  `page.waitForEvent('dialog')`) leaves the dialog to the policy:

  ```js
  // given: page
  page.on("dialog", (dialog) => (dialog.type() === "prompt" ? dialog.accept("agent@example.com") : dialog.dismiss()));
  ```

  Answer inside the listener or in a promise it returns: the policy waits for
  that promise. A dialog is answered once: a second `accept()` / `dismiss()`,
  or one after the policy answered, rejects.

- CDP listeners of `Page.javascriptDialogOpening` get the same `Dialog` as
  `meta.dialog`. On a shared connection the policy is the connection's and a
  listener belongs to the handle that added it: it answers until that handle
  closes, then the policy answers again.

## Frames (OOPIF) and shadow DOM

- Out-of-process iframes are stitched into the snapshot as child trees under
  the owning `- iframe [ref=eK]:` line. Child refs look like `f<N>e<M>` and go
  straight to `page.locator("f1e3")`; the page routes them to the right frame
  session. There is no separate frame object to hold.
- Plain `page.snapshot()` sees OOPIFs that existed before `attachPage()`; no
  extra call is needed for the common case.
- Closed shadow roots hide the host link, so a frame inside one lands in an
  orphan `- iframe:` block at the end of the tree. Its refs still work.
- `reconcileFrames(page)` re-links child frames whose parent link was lost (it
  returns the frames it added). `snapshotWithFrames(page)` runs that repair and
  reports `missingFrames` only when a frame could not be entered at all. Reach
  for these when a snapshot shows an `iframe` with no children you expected.
- Rough edge: the first click into a freshly adopted OOPIF can land on the
  embedder. Re-snapshot and click the ref again.

## Stealth notes

- The `Network` domain is already enabled for every page session, and pages
  cannot observe it. `createNetworkSnoop` and `createTrace` add no new signal.
- `Fetch` interception changes request timing and blocking patterns that bot
  defenses can fingerprint. It's off until the first `createRoutes().route()`
  call, and `dispose()` turns it off again. Keep routes out of stealth runs.
- None of these modules send `Runtime.enable`; `requestHuman` and
  `describeLayers` use `page.evaluate`, which shares the existing path.
- Device emulation swaps the UA and metrics; pair it with a matching
  fingerprint seed when the target scores consistency.

## Readiness probe

`page.goto()` waits for meaningful content, not just `document.readyState`:
the page is ready when `body` exists AND (interactive elements > 0 OR
landmarks > 0 OR visible text >= 20 chars). A near-empty page (e.g.
`<h1>ok</h1>`) never satisfies the probe and `goto` times out after 30s — use
`page.goto(url, { waitUntil: "commit" })` for content-free fixtures.
