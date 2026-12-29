import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Let the first requested page create the window. Never guess which existing
// tab is safe to reuse, or suppress a page the caller explicitly asked to open.
export function windowArgs(args: readonly string[]) {
  const hasStartup = args.some(
    (arg, i) =>
      /^--(?:headless|no-startup-window|app|app-id|restore-last-session)(?:=|$)/.test(arg) ||
      (!arg.startsWith("-") && args[i - 1] !== "--user-data-dir"),
  );
  return hasStartup ? args : [...args, "--no-startup-window"];
}

const DISABLE_FEATURES = "--disable-features=";
// Chromium fetches scripts off the main thread and reports them only when they are complete, so a page that is still
// loading over a slow line looks dead. Without that feature the data is reported as it arrives (navigation-progress.ts).
const BACKGROUND_FETCH = "BackgroundResourceFetch";

/** The switches a browser started here gets. Chromium obeys only the last `--disable-features`, so ours joins it. */
export function launchArgs(args: readonly string[]) {
  const last = args.findLastIndex((arg) => arg.startsWith(DISABLE_FEATURES));
  if (last === -1) return windowArgs([...args, DISABLE_FEATURES + BACKGROUND_FETCH]);
  return windowArgs(args.with(last, `${args[last]},${BACKGROUND_FETCH}`));
}

export function assertManagedArgs(
  args: readonly string[],
  options: { profileDir?: string | undefined; userDataDir?: string | undefined; profileName?: string | undefined } = {},
) {
  if (
    options.profileDir ||
    options.userDataDir ||
    options.profileName ||
    args.some((a) => /^--(?:user-data-dir|profile-directory|profile|use-mock-keychain)(?:=|$)/i.test(a))
  )
    throw new TypeError("Managed Chromium owns its disposable profile and keychain switches");
}
export function managedLaunch(
  args: readonly string[],
  platform = process.platform,
  options: { profileDir?: string | undefined; userDataDir?: string | undefined; profileName?: string | undefined } = {},
) {
  assertManagedArgs(args, options);
  const profile = mkdtempSync(path.join(tmpdir(), "omowright-"));
  chmodSync(profile, 0o700);
  const d = path.join(profile, "Default");
  mkdirSync(d, { mode: 0o700 });
  writeFileSync(
    path.join(d, "Preferences"),
    JSON.stringify({
      credentials_enable_service: false,
      profile: { password_manager_enabled: false },
      autofill: { profile_enabled: false, credit_card_enabled: false },
    }),
    { mode: 0o600 },
  );
  const browserArgs = [`--user-data-dir=${profile}`, "--no-first-run", ...args.filter((a) => a !== "--no-first-run")];
  if (platform === "darwin") browserArgs.push("--use-mock-keychain");
  return { profile, browserArgs, dispose: () => rmSync(profile, { recursive: true, force: true, maxRetries: 3 }) };
}
