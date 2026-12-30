---
name: omowright
description: "MUST USE for interactive browser work: scraping, blocked/WAF/JS-rendered pages, logins, the user's logged-in sites and open tabs, extension popups, form filling, screenshots, web QA, CAPTCHAs. A code library: a11y snapshots with ref clicks, condition waits, coordinate control, CAPTCHA solving (reCAPTCHA, Turnstile, hCaptcha, slider, text OCR), network snoop, human handoff, and one connectBrowser() that picks the engine: the user's agent browser (Aside, Ego Lite), their own browser through BrowserSkill, or an owned stealth CloakBrowser. The ulw-research browsing lane runs on ultimate-browsing, not this skill."
---

# OmOWright

Browser automation as a code library (Bun >= 1.5, Node >= 22). `bun add -g omowright@latest` installs or updates the library and these docs together, at `~/.bun/install/global/node_modules/omowright`. That directory is the package root: `TOOLS.md` and `presets/` named below are in it. Load the module once; every example takes its names from `omw`:

```js
globalThis.omw ??= await import(`${process.env.HOME}/.bun/install/global/node_modules/omowright/dist/index.js`);
```

A project that depends on omowright can use `await import("omowright")` instead.

## Choose whose profile to use

Decide this before the engine: the profile decides who you are on every site.

|Profile|Use it when|Call|
|---|---|---|
|The user's own|The task needs their accounts, their open tabs, or acts in their name|`connectBrowser({ allow: ["aside", "ego", "bsk"] })`|
|Your own, kept|You have an account of your own, the work repeats or runs unattended, or it must not disturb the user's windows|`launchAppBrowser({ dir, profileName })`|
|A throwaway one|Public pages, tests, anything that needs no sign-in|`connectPipe` with a temp profile ("Owned browser" below)|

If the user names a profile, use that one. If they don't, take the first row that fits and say in your report which one you used. When the user's browser doesn't connect, your own profile can't stand in for it: it isn't signed in as them.

When the user's Aside has several profiles, list them and connect to the one they mean; ask when the names don't tell:

```js
// given: omw (the module SKILL.md loads)
const { profiles, engines } = await omw.listProfiles(); // reads only; engines says which browsers answered
const work = profiles.find((p) => p.engine === "aside" && p.label === "Work");
if (!work) throw new Error("no such Aside profile: ask the user"); // without an id you would get the default profile
const aside = await omw.connectAside({ profile: work.id });
```

`listSessions()` lists what is open for a limited time: BrowserSkill sessions, named CloakBrowser instances and, with `{ aside: { session } }`, Aside sub-profiles.

Your own profile keeps its sign-ins until you delete it, so sign in once and reuse it:

```js
const app = await omw.launchAppBrowser({
  dir: `${process.env.HOME}/.local/share/my-agent-browser`, // yours alone, the same on every run
  profileName: "work", // one name per account
});
try {
  await app.page.goto("https://example.com/inbox");
  print(omw.compactSnapshot(await app.page.snapshot()));
} finally {
  await app.close(); // the profile stays
}
```

A second start of the same name is refused while the first is open.

**Leave each profile as you found it:**

- **The user's:** close only the tabs you opened (Aside: `closeTab(page)`), then end your session; `session.stop()` returns borrowed tabs. Don't sign out, clear cookies, change settings or close the browser.
- **Your own:** close the browser and keep the folder. Delete it only when its account is no longer needed or the user asks.
- **A throwaway one:** close the browser, then delete its folder.

Don't copy sign-ins from one profile to another.

## Pick the engine

Start every browser task with `connectBrowser()`. It tries the engines in this order and returns the first that connects:

|Engine|Handle|Read|
|---|---|---|
|Aside: the user's Aside browser, signed in|`AsideSession` (`run`, `open`, `snapshot`)|`references/aside.md`|
|Ego Lite: an agent task space in the user's Ego browser (only inside `ego-browser nodejs`)|`BrowserConnection` (full Page API)|`references/ego.md`|
|BrowserSkill: the user's own Chrome/Edge/Brave through an extension|`BskSession`|`references/browserskill.md`|
|CloakBrowser: an owned stealth browser with no user profile|`BrowserConnection`|`references/stealth.md`|

```js
// the task needs the user's sessions, so CloakBrowser may not stand in
const { engine, handle, attempts, closeAll } = await omw.connectBrowser({ allow: ["aside", "ego", "bsk"] });
```

**Set `allow` on every call.** Leave `"cloak"` out when the task needs the user's sessions (the default allows all four), and pass only `["cloak"]` for scraping or WAF targets. `prefer` tries one engine first, and an engine's own options go under its name (`{ cloak: { profileDir } }`). The handle type follows `engine`, so branch on it, and end with `await closeAll()`.

`attempts` has one entry per try: `ok`, `ms`, and `verified` (the check that proved it attached) or the `reason` it did not. When nothing connects the call throws `NoBrowserEngineError`, which carries the same `attempts`. A reason is often one step only the user can take, such as `aside login`: tell them that step, and which engine you used instead.

`crossCheck: true` also attaches the other allowed engines, returned in `crossCheck`. Each is a second browser: compare results through it and act through `handle`. A signed-in browser on another machine is tried before all of these through `remotes` (`references/browserskill.md`, "Browsers on another machine").

## Core loop (Page API: every `BrowserConnection`)

```js
const { handle: browser } = await omw.connectBrowser({ allow: ["ego", "cloak"] });
const page = await browser.newTab("https://example.com");
const tree = omw.compactSnapshot(await page.snapshot()); // compact before a model reads it
await page.locator("e1").click(); // a ref from the snapshot
const changes = omw.compactSnapshot(await page.snapshot({ diff: true }));
await browser.close(); // Ego: the user's browser stays open
```

Snapshot once, act on refs, then re-snapshot with `{ diff: true }` after each batch of actions. An element keeps its ref while it stays in the page. A delta is `{ full: false, diff: { added, changed, removed, focused } }`, which `compactSnapshot` prints with `+` on additions and `~` on changes. `full: true` with a `reason` is a whole tree: read it as the new baseline.

To find one thing on a long page, search instead of reading the tree: `page.snapshot({ find: "Checkout" })` (text, or a RegExp matched per line) returns the matching lines, `context` lines around each (default 2) and `refs` for those lines only. No match is an empty tree, and `find` cannot be combined with `diff`. More in `references/quickstart.md`.

## Wait for a state, never for a clock

Never write a fixed delay (`Bun.sleep`, `setTimeout`, `waitForTimeout`): it fails on a slow page and wastes itself on a fast one. Wait for the state you need, and start the wait before the action that causes it.

|Waiting for|Call|
|---|---|
|Something appearing or changing in the page|`page.waitForFunction(fn, arg, { timeout })` (options are the third argument), `page.locator(ref).waitFor({ state: "visible" })`|
|The request an action triggers|`const got = page.waitForResponse(urlOrPredicate)`, act, `await got`; `snoop.waitFor(match)` with a snoop open|
|A navigation|`page.waitForURL(globOrRegExp)`, `page.waitForLoadState("networkidle")`|
|A new tab|`page.waitForEvent("popup")`, subscribed before the click|
|A person (login, OTP)|`requestHuman(page, { prompt, until })`|

Nothing follows `goto` or `newTab`: both already wait for content. A required interval, such as a rate-limit window, is `await omw.sleep(ms)`, an integer up to 10,000 that says nothing about page readiness. A wait that can outlast one tool call (a person, a deploy, a slow job) is not awaited in that call: start it, hand its completion to your harness's watcher and keep working. Pattern in `references/eval-kernel.md`.

## Owned browser

When omowright owns the browser, use the CloakBrowser binary, not a plain headless shell: most real targets sit behind WAFs or bot scoring, and CloakBrowser's source-level fingerprint patches (Cloudflare Turnstile, FingerprintJS, BrowserScan) make it the safe choice. `connectBrowser({ allow: ["cloak"] })` finds the installed binary and reuses one profile with a pinned fingerprint. Installing it, headless and Linux arguments, named instances and its one-session limit are in `references/stealth.md`.

A plain Chromium is the speed fallback for local pages and open sites. Take the binary from code, never from a guessed path:

```js
const fs = await import("node:fs");
const os = await import("node:os");
const browserPath = omw.findBrowserBinary() ?? Bun.which("chromium") ?? Bun.which("google-chrome");
const profile = fs.mkdtempSync(`${os.tmpdir()}/omowright-`);
const browser = await omw.connectPipe({ browserPath, browserArgs: ["--headless", `--user-data-dir=${profile}`] });
try {
  const page = await browser.newTab("http://localhost:3000");
  print(omw.compactSnapshot(await page.snapshot()));
} finally {
  await browser.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
```

`connectPipe` drives the browser over a pipe, so no debugging port exists for another process to reach.

## Getting past obstacles

A blocked page is a rung to climb, not a reason to stop and report.

|Rung|Use|Advance when|
|---|---|---|
|1. `snapshot()` + `locator(ref)`|Anything with a usable ref|Ref absent, stale, obscured, or the click hits the wrong node twice|
|1b. `snapshotWithLayers` / `describeLayers`|A blocking overlay explains two identical misses; dismiss it first|`@layers none`, or the overlay is gone and the click still misses|
|2. `createCua(page)` coordinates|Canvas, extension popups, custom controls|Click misses, or screenshot and coordinates disagree|
|3. Pin the viewport, retry rung 2|Coordinate drift after a resize, DPI scale, or foreign tab|Coordinates land right but the widget still refuses input|
|4. `createCaptcha(pageOrSession)`|A challenge widget is the blocker|Widget solved, flow still stalls|
|5. Read the browser log|Browser-level failure|The log names a cause outside the page|

Two identical failures select the next rung; a third identical attempt is a defect. Verify after every action batch: `snapshot({ diff: true })` for DOM state, a fresh screenshot for visual state. Report a stop only when every rung is exhausted, naming the rung that failed and its evidence. Rung 5 ends in a written diagnosis, never a speculative code change: a browser process problem (a missing entitlement, an extension service-worker failure, FIDO unavailable) is not fixed by editing automation code.

CUA acts in viewport pixels. When the render surface and the coordinate space disagree, every coordinate is off by a constant and retrying repeats the miss. Pin every page you act on, including tabs you did not open, then take a fresh screenshot:

```js
// given: page
await omw.repinViewport(page, omw.DEFAULT_AGENT_VIEWPORT); // -> { width: 1440, height: 900 }
```

For a device instead of a box, `omw.emulate(page, "iphone-14")` (also `pixel-7`, `ipad-air`, `desktop-1440`) sets metrics, touch and user agent together, and `page.emulateMedia({ colorScheme })` covers media features. Neither needs raw `Emulation.*` CDP.

## Route by task

|Task|Read|
|---|---|
|The user's Aside browser: REPL session, setup, failure codes|`references/aside.md`|
|The user's own signed-in browser and tabs, BrowserSkill sessions, trace-free `bskSnapshot`, one-click extension onboarding, browsers on another machine|`references/browserskill.md`|
|Visual browsing, coordinate UI, viewport pinning, extension popups|`presets/visual-browse/SKILL.md` — consider delegating, below|
|CAPTCHA (checkbox, slider, text OCR, image grid)|`presets/captcha/SKILL.md` — consider delegating, below|
|WAF/Cloudflare/bot-detection pages, CloakBrowser, cookie rules|`references/stealth.md`|
|First use, page API, snapshot options, locator rules|`references/quickstart.md`; dialogs and readiness in `TOOLS.md`|
|Driving a browser inside `eval` cells, waits that outlast a cell, parallel lanes|`references/eval-kernel.md`|
|Tabs/windows/bookmarks/history/downloads/topSites (Chrome MV3)|`presets/chrome/SKILL.md`|
|Tab, popup and download lifecycle as push events, manager-owned background tabs (no polling)|`presets/agent-events/SKILL.md`|
|A user-driven CloakBrowser profile that needs MV3 Chrome writes/events through the native-messaging bridge|`presets/cloak-bridge/SKILL.md`|
|API JSON instead of DOM scraping, wait for a request, infinite scroll, QA flight trace (jsonl/HAR), request routes|`presets/network/SKILL.md`|
|Cross-origin iframes and shadow DOM, overlays that swallow clicks, login/OTP handoff to a human, device emulation|`references/frames-layers-human.md`|
|Reading an item from the 1Password web vault (tab-scoped session, sign-in check, secret handling)|`references/1password.md`|

Preset and `TOOLS.md` examples import `"omowright"` by name; in a cell, read those names from `omw`.

## Rules

- **NEVER inject Google or 1Password cookies into another browser.** Google's risk engine ends the session server-side and logs the user out of their own browser, on every Google property; 1Password sessions are device-bound and never work from cookies. To act as the user there, drive the user's own browser. Injecting cookies is fine for ordinary sessions (Grafana, internal tools). Detail in `references/stealth.md`.
- Read within a budget. `compactSnapshot()` before a model reads any snapshot (the refs map resolves in-page and was 7% to 64% of the bytes). Check `snapshotTokens(snapshot)` (`{ bytes, estTokens }`) before printing a tree you have not measured, and narrow a large one with `find`, `selector`, `interactive: true` or `maxChars`. `page.evaluate` returns the fields you need, never `innerHTML` or a whole document's `innerText`.
- Take refs from the latest snapshot and pass them straight to `page.locator("e1")`, never into CSS. A ref whose element left the page throws `RefStaleError`: snapshot again.
- Refs stay page-level. A child-frame ref looks like `f1e3` and still goes to `page.locator("f1e3")`; never fetch a frame handle to click inside an iframe.
- Dialogs never block: `alert`, `confirm`, `prompt` and `beforeunload` are accepted by default (`confirm() -> true`, `prompt() -> ""`). Change that with `dialogPolicy` on `connectPipe` or `connect`, or with `browser.setDialogPolicy()`; a `page.on("dialog", (d) => d.accept(text))` listener answers in place of the policy. Details in `TOOLS.md`.
- `goto` waits for meaningful content, not `readyState`: a body plus interactive elements, landmarks or 20 characters of text. A near-empty page times out after 30 s, so use `page.goto(url, { waitUntil: "commit" })` there.
- Clean up in the same `finally`: close what you opened (`closeAll()`, `browser.close()`, `session.stop()`), then delete a temp profile dir. Your own kept profile stays.

## Delegating the pixel loop

Working through a CAPTCHA and pixel-level visual browsing are iterative (screenshot, reason,
act, verify). When that loop would consume your own context, delegate the blocked
page to a `deep` subagent that loads these references. Drive it yourself when the
flow is short or the state is already in your hands.

The captcha preset runs while the user is away from the screen: it clicks,
drags and reads on their behalf, so drive the challenge to the cleared state
yourself. For a step that needs the user, `requestHuman(page, { prompt,
until })` brings the tab to front, shows a Done banner, and resumes when the
condition holds. Recipe in `references/frames-layers-human.md`.

```
task(category: "deep", run_in_background: true, prompt: `
TASK: Get past the CAPTCHA blocking <url> and return the post-solve state.
1. Read `presets/captcha/SKILL.md`, `presets/visual-browse/SKILL.md` (package
   root), and `references/stealth.md` (this skill).
2. connectPipe with the CloakBrowser binary.
3. Pin the viewport (setDeviceMetricsOverride 1440x900 + refreshViewportSize)
   before computing any coordinate.
4. createCaptcha(page) - capture(bounds) to look, click(bounds) for checkbox widgets, drag(from, to,
   {steps}) for sliders, readText(bounds) for text (vision model when
   OMOWRIGHT_OCR_API_KEY and OMOWRIGHT_OCR_MODEL are set, else macOS Vision).
   Image grids: capture(bounds), then click(cell) per match.
5. VERIFY by reading the tree click/drag return for the cleared state; when the
   application exposes an acceptance condition, use captcha.waitFor({ until })
   and count only outcome "matched". Two failures of one
   strategy select the next strategy; do not repeat a third time.
STOP WHEN the page is past the challenge, or all strategies are exhausted -
then report which failed and the browser-log evidence.
DELIVERABLE: post-solve snapshot tree + screenshot path.`)
```

## Choosing this over everything else

Plain `webfetch`/`curl` is fine for one static page. The moment a page needs JS, interaction, login, screenshots, CAPTCHAs, or WAF bypass, use this skill rather than ultimate-browsing: one library covers tiers 1-2 with a persistent browser, smaller snapshots, and no agent-browser/CloakBrowser CLI plumbing.
