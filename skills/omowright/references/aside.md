# Aside engine: the user's Aside browser through one `aside repl` session

Aside is the first engine `connectBrowser()` tries. It drives the user's own
Aside browser, signed in as they are, through the Aside CLI's REPL. omowright
keeps ONE CLI process per session, and `globalThis` state survives between
calls. `aside repl --help` decides which process: CLIs up to 1.26.916 keep a
piped `aside repl` (each call is one stdin line, 4-17 ms); CLIs whose help says
"piped stdin runs as one script" (1.26.1107 on) keep `aside mcp` and run each
call through its `repl` tool. The help probe has its own 5 s budget, apart from
the start timeout; if `aside repl --help` does not answer in time, omowright
uses `aside mcp` when `aside mcp --help` lists a `repl` tool, else the piped
`aside repl`. Only `aside repl`, `aside mcp`'s `repl` tool, the two `--help` probes,
`aside --version`, `aside account status`, `aside guide` and `aside update --yes`
are run, never a prompt or `aside exec`, which would hand the task to Aside's own model.

## The CLI is updated before every connect

`connectAside()` keeps the Aside CLI on its newest release before it starts a
session. `aside guide` (15 s budget) runs the CLI's own update check; when it
announces a newer release, `aside update --yes` installs it (120 s budget) and
`aside --version` must then report that release. `session.cliUpdate` says what
happened: `{ checked, current, latest, updatedFrom, note }`.

- An update that fails, times out or installs nothing rejects with
  `AsideReplError` `aside_update_failed`; its message names both versions and
  the manual step (`aside update` in a terminal). `connectBrowser()` records it
  as the aside attempt's reason and moves on, so tell the user why Aside was
  not used.
- A CLI whose `guide` fails or hangs still connects; `cliUpdate.note` (and the
  attempt's `verified` text) says the version could not be checked. Relay it.
- `connectAside({ updateCli: false })` skips the gate for a deliberately pinned
  CLI; `updateCheckTimeoutMs` and `updateTimeoutMs` change the budgets.

## Core loop

```js
const { connectAside } = await import("omowright");
const aside = await connectAside(); // runs asideOnboard() first
await aside.open("https://example.com/"); // new tab, becomes `page`
const { tree } = await aside.snapshot({ find: "checkout" });
await aside.run('await page.locator("e3").click();');
const title = await aside.run("return await page.title();");
await aside.run("await closeTab(page);"); // close tabs you opened
await aside.close(); // ALWAYS, in finally
```

`run(code)` executes Playwright-style JavaScript in Aside's REPL scope (`page`,
`tabs`, `openTab`, `closeTab`, `snapshot`, `listBrowserTabs`,
`attachBrowserTab`, `attachActiveBrowserTab`, `annotatedScreenshot`,
`keepTab`, `display`, `setViewportSize`, `sleep`) and resolves with the JSON value the code returns; return
plain data, never a handle. `runWithLogs(code)` also returns console output.
Refs from `snapshot()` are Aside refs: use them only with `page.locator(ref)`
inside `run()`. There is no raw CDP (`page.context()` is undefined), so the
omowright Page API, `compactSnapshot` and CUA do not apply; when the task needs
them, use the next engine.

## Long calls and human steps

Aside itself ends any single REPL evaluation after 120 s. It answers with a
misleading "Could not connect to Aside" error and resets the REPL, so `page`
and globals are gone. It also cancels every timer an evaluation started once
that evaluation ends, so no work started in one call keeps running after it.
No client setting lifts this: keep each `run()` well under two minutes, and a
call that runs into the limit fails with `repl_reset`.

To wait for a person (a code that arrives by e-mail, an approval on a phone),
wait across many short calls with `waitFor(check, { timeoutMs, intervalMs })`.
It runs `check` as its own call every `intervalMs` (default 2 s) until the check
returns a truthy value, and returns that value. `page` and globals stay between
checks:

```js
// ... reach the page that asks for the code, then tell the user what to do ...
await aside.waitFor('return !(await page.locator("input[name=code]").count());', {
  timeoutMs: 15 * 60_000,
});
```

If the check never passes, `waitFor` fails with `repl_timeout` (`stateLost:
false`): the session and the page are still there.

## Working in the REPL

- **Use the tab the user already has before opening one.** A session starts
  neutral; `page` is not the user's tab. When the task names the current page
  or a site that may be open, list first and attach:

  ```js
  // given: aside
  const tabs = await aside.run("return (await listBrowserTabs()).map(({ targetId, active, title, url }) => ({ targetId, active, title, url }));");
  await aside.run("await attachActiveBrowserTab();"); // or attachBrowserTab(targetId)
  ```

  `aside.open(url)` (`openTab`) only when no matching tab exists or the user asks for a new one.
- **`snapshot()` returns `{ tree, diff }` together.** Print `tree` once, then
  after each action print `diff` only. Every snapshot reissues refs.
- **Read escalation:** `snapshot({ interactive: true })`, then `snapshot()`,
  then one more snapshot only if the page is still changing, then
  `annotatedScreenshot(page)` (boxes labelled with refs) or `page.screenshot()`.
- **Downloads:** for a trusted same-origin link, `fetch(url)` inside `run()`
  carries the user's cookies; write the body under `./artifacts/`. For buttons,
  blob URLs or POST-backed downloads, start `page.waitForEvent('download')`
  before the click and read `download.path()` in the same call. `fs` cannot
  browse the real `~/Downloads`.

## Setup and failures

`asideDoctor()` reads the Aside app (macOS), the CLI and its sign-in without
changing anything; `asideOnboard()` also installs a missing CLI with Aside's
official installer. `connectAside()` runs the setup itself and rejects with
`AsideReplError` code `aside_not_ready`, whose message is the one step only the
user can take (install the app, or run the printed `aside login` command and
approve the code in Aside). Relay that step; do not try another engine on the
user's behalf without saying why.

Every failed call carries `error.stateLost`: `false` means globals and `page`
are as they were, `true` means they are gone (browser tabs stay open).

- `repl_error` is the page code's own exception; the session stays usable.
- `repl_timeout`: `waitFor` gave up; the session and its page are unchanged.
- `repl_reset`: the REPL behind the session was lost. The call ran into Aside's
  120 s limit, outlived `callTimeoutMs` (default 125 s), or the CLI exited or
  stopped answering. omowright already reconnected, so the next call works:
  attach your tab again (`listBrowserTabs()`, `attachBrowserTab(targetId)`)
  and read the page before acting. The interrupted code is never repeated for
  you.
- `repl_closed`: you closed the session, or reconnecting failed: connect again.

`repl_start_timeout` and
`repl_unsupported_cli` name the CLI version; relay them with `aside update`.
`aside_update_failed` is the update gate above.
