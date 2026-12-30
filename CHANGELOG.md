# Changelog

## 0.6.2

### Changed

- On a page, `captcha.click()` moves on a curve from where the pointer is, waits a moment and holds the button for about a tenth of a second instead of jumping there and pressing for 0 ms. Puzzles that take several presses refused right answers before. A press takes up to about 1.5 s; `page.mouse.click()` and locator clicks are unchanged (#494).
- `page.mouse.position` tells the last point the mouse moved to.
- The CAPTCHA skill covers icons and characters pressed in an order, and panels that close when the pointer leaves them.

### Security

- The vision OCR refuses a plain `http` address outside this computer before it sends the API key or the picture (#494).

## 0.6.1

### Added

- `connectAside({ profile })` connects to a chosen Aside profile, and `incognito: true` asks Aside for an incognito window. The incognito option hasn't been tried against a real browser yet. `connectAside()` prints one line naming the profile it connected to.
- `listProfiles()` and `listSessions()` list the profiles and open sessions of Aside, BrowserSkill and CloakBrowser. They only read. The notes of an Aside sub-profile are counted; `includeNotes: true` returns them.
- `ensurePinnedBrowser({ dir, onProgress?, signal? })` installs the package's pinned Chrome for Testing 159.0.8154.112 build into `dir` and returns `{ path, version }` for `browserPath`. Partial downloads resume with Range and ETag and Content-Range checks, size and SHA-256 are verified before unpacking, symlinks and executable bits are preserved, the finished browser appears by atomic rename, concurrent callers share the package lock, and `onProgress` reports downloading, checking, unpacking and done states at most about four times per second. A pinned browser gets no updates by itself; a new version comes with a new version of this package.

### Changed

- The README and the agent skill say when to use the user's own profile, your own kept one or a throwaway one, and how to leave each of them afterwards.
- An application profile folder that already exists must be a real folder of the same user with mode `0700`; otherwise `launchAppBrowser()` and `hostAppBrowser()` fail and say what to change.
- On macOS, cookies in an application profile are encrypted with a fixed key: the folder's permissions and its exclusion from backups protect them.
- On macOS, the profile and the `crashpad` folder beside it are excluded from backups at every start. If that fails, the browser still starts and one warning says they may be included in backups.
- `page.screenshot()`, `locator.screenshot()`, `session.screenshot()`, `page.pdf()` and `page.video()` render `data-sensitive` elements, password fields, and fields whose `autocomplete` names a password, a one-time code or a card as a black box. On a session, mark a cross-origin iframe itself.
- These calls reject when they cannot show that these elements were blank. A recording replaces such a frame with a checked screenshot.
- The frames below an out-of-process iframe, and an iframe that moved between processes, stay reachable.
- `session.screenshot()` syncs by itself, so call `cooperate("sync")` again before the next action. It rejects while a person is using the tab.

### Fixed

- `launchAppBrowser()` on macOS launches its own persistent application profile instead of being refused as a managed browser, and keeps that profile across `close()` and the next start. `launchAppBrowser()` and `hostAppBrowser()` add one `--use-mock-keychain` switch for application-owned profiles, headed or headless; other macOS launches still require a disposable profile and refuse caller-owned profiles or keychain switches.
- `launchAppBrowser()` waits up to 60 s for the browser on macOS, where the first start of a new or updated browser can take longer than 10 s. `readinessTimeoutMs` sets another limit; a browser that exits still fails the launch at once.
- `close()` on a pipe connection and `hostAppBrowser()` gives the browser its quit grace after `Browser.close` before `SIGTERM`, then a bounded signal grace before `SIGKILL`. A last-moment cookie write is kept, and a browser that ignores the quit request still ends within the grace times.

## 0.6.0

### Added

- `createCaptcha()` also takes a `connectBrowserSkill()` session, so an agent solves a CAPTCHA in the user's own signed-in browser with the same `click`, `drag`, `readText` and `waitFor`. A press is refused when the widget is partly out of view or its frame changed after it was measured, and is sent again when something else on the page changed first.
- `captcha.capture(bounds?)` returns the challenge as a PNG, for a model that can look at it.

### Changed

- `captcha.click(bounds)` presses 30 px from the left edge instead of 15% of the width, inside the checkbox reCAPTCHA and hCaptcha draw. Bounds narrower than 60 px are pressed at their center. Pass `point` for any other spot.
- The CAPTCHA skill names the element to measure for reCAPTCHA, hCaptcha and Turnstile, and login and OTP are the steps for a person, not CAPTCHAs.
- `page.setViewportSize()`, `repinViewport()` and the `desktop-1440` preset keep the display's pixel ratio instead of forcing 1. Cross-origin frames and clicks at their reported coordinates stay consistent with the page's scale. On a 2× display, screenshots of a requested size and of `desktop-1440` have twice the CSS dimensions; at 1× they are unchanged. Phone and tablet presets keep their fixed scales.

## 0.5.5

### Changed

- Headed pages use the window's size and pixel ratio by default. Screenshots may have different dimensions, and saved coordinates may no longer match. Headless pages keep the 1440×900 default. Set an explicit viewport for fixed-size captures (#475).
- A headed launch without a requested startup page no longer opens an extra blank window. `listTargets()` may be empty until you call `newTab()`.
- `page.bringToFront()` now asks the browser to raise the window and can reject if activation fails.

## 0.5.4

### Fixed

- `findCloakBrowserPath()` finds an installed CloakBrowser on Linux and Windows and picks the newest build by version number (#462).
- `launchAppBrowser()`, `hostAppBrowser()` and `appBrowserPrerequisites()` use the first catalog browser whose executable is on disk; a leftover profile directory no longer hides an installed browser or sends the launch to a missing path (#464).
- `page.url()` follows `history.pushState` and hash navigations, so `waitForURL()` and `requestHuman()`'s `until.url` see a single-page app's route change (#466).

### Added

- `findBrowserBinary()` returns the executable of the first installed Chrome-family browser that is on disk, or `null`.

### Changed

- The agent skill loads the library from the globally installed package (`bun add -g omowright`), is corrected for Linux, and is 9% smaller (#461).

## 0.5.2

### Changed

- Require Bun 1.5 or newer, run lint and formatting with Bun, and update runtime and development dependencies. Node consumers still use the bundled JavaScript and generated declarations.

## 0.5.1

### Changed

- The CAPTCHA docs describe the helper as acting for the user: a challenge reaching the skill means the user is not watching the screen, so the agent clicks, drags and reads on their behalf until the page passes, and `requestHuman` covers the step that needs the user (#448, #449).

## 0.5.0

### Breaking

- `captcha.click(bounds)` now clicks the left-center of the bounds (`x + width * 0.15`, vertical middle) instead of the geometric center. Checkbox widgets draw the checkbox at the left of their frame, so the whole widget or iframe rectangle now lands on it.

  Migration: pass the center explicitly to keep the old target.

  ```ts
  await captcha.click(bounds, { point: { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 } });
  ```

- `captcha.drag(from, to)` now dispatches its own rounded intermediate moves instead of passing `{ steps }` to `page.mouse.move`, pauses `holdMs` (new, default 200) before the press, after it and before the release, and settles for 2000 ms instead of 3000 ms.

  Migration: restore the old timing with `settleMs` and drop the pauses with `holdMs`.

  ```ts
  await captcha.drag(from, to, { settleMs: 3000, holdMs: 0 });
  ```

- Without `options.ocr`, `createCaptcha` now uses a vision model through an OpenAI-compatible chat completions endpoint when `OMOWRIGHT_OCR_API_KEY` and `OMOWRIGHT_OCR_MODEL` are both set (`OMOWRIGHT_OCR_BASE_URL` optional), and macOS Vision only otherwise. The engine is chosen once, at creation. `createVisionOcr`, `VisionOcrConfig` and `VisionOcrError` are new exports.

  Migration: pin an engine explicitly to keep the old behavior regardless of the environment.

  ```ts
  import { createCaptcha, macOSVisionOcr } from "omowright";
  const captcha = createCaptcha(page, { ocr: macOSVisionOcr });
  ```

## 0.4.0

### Breaking

- The `pageBundle` string export is removed. Use `loadPageBundle()`, which reads `page-bundle.js` beside the module on first use and returns the same string on every later call (#444, #445).

  Importing omowright no longer reads the page bundle, so a program compiled with `bun build --compile` (which has no `page-bundle.js` beside the module) starts instead of failing with ENOENT at import. It fails only when the bundle is actually requested.

  Migration:

  ```ts
  // before (0.3.x)
  import { pageBundle } from "omowright";
  inject(pageBundle);

  // after (0.4.0)
  import { loadPageBundle } from "omowright";
  inject(loadPageBundle());
  ```
