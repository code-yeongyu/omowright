# Stealth: CloakBrowser through OmOWright

CloakBrowser is a stealth Chromium with source-level fingerprint patches (passes Cloudflare Turnstile, FingerprintJS, BrowserScan). OmOWright drives its binary over the pipe transport: no CDP port and no other CLI.

## Install

`findCloakBrowserPath()` returns the newest build under `~/.cloakbrowser` and throws when none is installed; `CLOAKBROWSER_BIN` names a binary elsewhere. To install one, run `uv pip install "cloakbrowser==0.5.7"` in a venv, then `python -c "import cloakbrowser; cloakbrowser.ensure_binary()"`. The pin is deliberate: these docs are written against 0.5.7, and current releases (0.7.1 on 2026-11-07) ask for a license key on every launch. Moving it is a separate, tested change.

## Launch

```js
// given: omw (the module SKILL.md loads)
const browser = await omw.connectCloakProfile({
  profileDir: `${process.env.HOME}/.local/share/omowright-cloak`, // the default
  fingerprintSeed: 63498, // first use pins it; later runs reuse it and reject a mismatch
  browserArgs: ["--headless=new"], // leave out for a window
});
const page = await browser.newTab("https://target.example");
```

`connectBrowser({ allow: ["cloak"], cloak: { browserArgs } })` takes the same options. The CLI equivalent is `omowright-cloak --profile "$HOME/.local/share/omowright-cloak" --url https://target.example --once --snapshot`.

- On Linux, add `"--no-sandbox"` when the launch fails with Chromium's `No usable sandbox!` (Ubuntu 23.10 and later; CloakBrowser's own launcher always passes it). A machine with no display needs `"--headless=new"`.
- Leave `--headless` out when the WAF is aggressive: a window carries stronger trust signals. The patches apply in both modes.
- Do not pass an init script for `navigator.webdriver`: CloakBrowser patches it in its C++ source. `--user-agent` is the only override worth passing.
- The seed is an identity pin, not a credential. It lives in `.omowright-cloak.json` (mode `0600`) inside the mode-`0700` profile and goes out as `--fingerprint=<seed>` on every launch. `--user-data-dir`, `--fingerprint` and `--fingerprint-platform` in `browserArgs` are rejected.

To verify, `await page.evaluate("navigator.webdriver")` must be `false`. For a full check load `https://bot.sannysoft.com` or `https://browserscan.net` and read the result panel with a snapshot.

## One session, shared by name

CloakBrowser's free build allows one concurrent session. On macOS a second launch hangs in early init until OmOWright times out; on Linux, build 146 ran two profiles side by side (2026-12-21). Either way, reuse the running instance instead of launching another, and give it a name to do so:

```js
const browser = await omw.connectCloakProfile({ name: "cloak-main", browserArgs: ["--headless=new"] });
const page = await browser.newTab("https://target.example");
console.log(await omw.listInstances());
// [{ name, pid, endpoint, webSocketDebuggerUrl, profileDir, browserPath, startedAt, alive, responsive }]
```

A name makes the call attach-or-launch. A healthy registered instance is attached. A stale record (a dead pid, a port that refuses, or another browser answering there) is cleaned up and the browser relaunched. An endpoint that hangs fails fast with an `unresponsive holder` error that names the holder. While one named instance is live, launching the same binary on another profile throws `CloakBrowser allows one instance` with the name to reuse. `connectNamed(name, { browserPath, browserArgs, profileDir, registryRoot })` is the same registry for any Chromium (records live under `~/.local/share/omowright/instances`), and `omowright-cloak --name <name>` reaches it from a shell.

`close()` on the launcher terminates the browser and removes its record. On an attached client it only detaches, and the instance keeps running for the next caller. Attaches in one process share one CDP connection per browser, so keep one handle open across actions instead of attaching per action.

**A named instance is not private.** Naming one replaces the pipe with a TCP endpoint on `127.0.0.1`. Loopback keeps it off the network, but nothing authenticates it: any process or user on this machine can read the registry record or scan the port and drive the browser, with its cookies, logged-in sessions and local file reads. A nameless launch keeps the pipe and exposes no port, so use a name only on a machine you trust and only when the instance is meant to be shared.

A CloakBrowser started outside OmOWright with a debugging port has no record. Pass `legacyProbeUrl: "http://127.0.0.1:9242"` (its usual port) with the name: the launch is then refused while that endpoint answers, and the error tells you to attach instead with `omw.connect("http://127.0.0.1:9242")`. Close only the tabs you opened there.

## Persistent profiles and cookies

Reuse one stable profile directory, not a temp dir, to keep logins across runs: WAF trust builds with profile age. To import cookies from a real browser profile, extract them to JSON and inject them:

```js
// given: page, cookieFile, url
const fs = await import("node:fs");
const cookies = JSON.parse(await fs.promises.readFile(cookieFile, "utf8"));
await omw.injectCookies(page, cookies); // sanitize + Network.setCookies
await page.goto(url); // cookies apply on navigation
```

`injectCookies` omits a non-positive `expires`, forces `secure`, the root path and URL scoping for `__Host-` cookies, drops `SameSite=None` when the cookie is not secure, and keeps one cookie per name and domain. Raw exports fail CDP validation without this. Cookie files are live secrets: mode `0600`, never committed, never printed.

Do everything in one browser session: inject, navigate, read, screenshot, in one run. Reuse across runs dies. Grafana rotates its session token per request, so a reused cookie works once and extracting again yields the same dead token; recovery is a fresh login in the source browser, then extract and use at once.

## NEVER inject Google or 1Password cookies into another browser

This rule was learned by ending the user's real sessions on 2026-08-23.

- Google (any property: youtube.com, google.com, accounts.google.com, mail, drive): the risk engine detects the cookies arriving from a new device fingerprint and invalidates the session server-side, so the source browser is logged out too. One run succeeds, then the account is signed out everywhere the cookies came from. It is a kill, not a rotation you can race. To act as the user on Google, drive the user's own logged-in browser.
- 1Password web (1password.com): sessions are bound to full app state (IndexedDB device keys, SRP session derivation), not to cookies. Injection always lands on the sign-in page, from any machine including the same one. `1password.md` (next to this file) covers working in the vault.

The rule is about a second browser presenting the cookies. Extracting and injecting stays fine for sites with ordinary session cookies (Grafana, internal tools, most SaaS).

## Chromium cookie decryption notes (macOS)

- Keychain `*- Safe Storage` password -> PBKDF2(`saltysalt`, 1003) -> AES-128-CBC with a 16-space IV; strip the `v10` prefix and the 32-byte SHA256 domain hash prepended to the plaintext.
- Read from a GUI login session (for example a LaunchAgent), not plain SSH: the keychain denies secret reads (`-w`) from non-GUI sessions.
- A cookie DB in rollback-journal mode (empty `-journal`) needs only the main `Cookies` file copied; a WAL-mode DB needs its `-wal` file copied alongside.

## When stealth is NOT needed

A plain headless shell is faster and sufficient for most sites. Reach for CloakBrowser when the plain path returns a challenge page (Cloudflare "Verify you are human", DataDome, PerimeterX) or empty content.
