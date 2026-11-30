// Keeps the Aside CLI on its newest release before a session starts (#397). The CLI has no
// check-only command: `aside guide` refreshes the CLI's own update check and, when a newer
// release exists, prints "Aside CLI <latest> is available (current <current>). Run: aside update"
// on stderr (CLI 1.26.1107.24; CI and NO_UPDATE_NOTIFIER do not hide it). `aside update --yes`
// installs that release without a prompt. The installed version is read back afterwards, so an
// update is proven by `aside --version`, never by the updater's exit code alone.
// Known limit: this keys on the notice's wording. A CLI that rewords it reads as up to date,
// which is reported as checked; a CLI whose `guide` fails or hangs is reported as not checked.
import { asideCliVersion, captureCli } from "./cli-contract.ts";
import type { AsideCliProbeOptions } from "./cli-contract.ts";
import { AsideReplError } from "./errors.ts";

const NEWER_RELEASE = /Aside CLI (\S+) is available \(current (\S+)\)/;
const OUTPUT_TAIL_CHARS = 400;

export interface AsideCliUpdate {
  /** True when the CLI reported its newest release and the installed CLI matches it. */
  checked: boolean;
  /** `aside --version` after the gate; null when the CLI did not answer it. */
  current: string | null;
  latest: string | null;
  /** The version replaced by `aside update`, or null when nothing was installed. */
  updatedFrom: string | null;
  /** Why the CLI was not checked; null when it was. */
  note: string | null;
}

export interface EnsureLatestAsideCliOptions extends Omit<AsideCliProbeOptions, "timeoutMs"> {
  checkTimeoutMs: number;
  updateTimeoutMs: number;
  versionTimeoutMs: number;
}

// Dotted numeric versions; a part that is not a number compares as 0.
const versionParts = (version: string) => version.split(".").map((part) => Number.parseInt(part, 10) || 0);

function atLeast(version: string, wanted: string) {
  const [have, want] = [versionParts(version), versionParts(wanted)];
  for (let i = 0; i < Math.max(have.length, want.length); i += 1) {
    const diff = (have[i] ?? 0) - (want[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return true;
}

const tail = (text: string) => text.trim().slice(-OUTPUT_TAIL_CHARS);

export function uncheckedCliUpdate(current: string | null, note: string): AsideCliUpdate {
  return { checked: false, current, latest: null, updatedFrom: null, note };
}

export async function ensureLatestAsideCli({
  checkTimeoutMs,
  updateTimeoutMs,
  versionTimeoutMs,
  ...cli
}: EnsureLatestAsideCliOptions): Promise<AsideCliUpdate> {
  const version = () => asideCliVersion({ ...cli, timeoutMs: versionTimeoutMs });
  const guide = await captureCli({ ...cli, args: ["guide"], timeoutMs: checkTimeoutMs });
  if (guide.out === null) {
    const why = guide.timedOut
      ? `\`aside guide\` did not answer within ${checkTimeoutMs} ms`
      : `\`aside guide\` exited ${guide.code ?? "abnormally"}: ${tail(guide.text) || "(no output)"}`;
    const current = await version();
    return uncheckedCliUpdate(
      current,
      `could not check for a newer Aside CLI (${why}); connected with ${current ?? "an unknown version"}`,
    );
  }
  const notice = NEWER_RELEASE.exec(guide.text);
  if (!notice) {
    const current = await version();
    return { checked: true, current, latest: current, updatedFrom: null, note: null };
  }
  const [, latest = "", from = ""] = notice;
  const update = await captureCli({ ...cli, args: ["update", "--yes"], timeoutMs: updateTimeoutMs });
  const after = await version();
  if (update.out !== null && after !== null && atLeast(after, latest))
    return { checked: true, current: after, latest, updatedFrom: from, note: null };
  const outcome = update.timedOut
    ? `did not finish within ${updateTimeoutMs} ms`
    : update.out === null
      ? `exited ${update.code ?? "abnormally"}: ${tail(update.text) || "(no output)"}`
      : `finished, but \`aside --version\` still reports ${after ?? "nothing"}`;
  throw new AsideReplError(
    "aside_update_failed",
    `the Aside CLI is ${from} and ${latest} is available; \`aside update --yes\` ${outcome}. Not connecting with an outdated CLI: run \`aside update\` in a terminal and connect again, or pass updateCli: false to connect with ${from} anyway.`,
  );
}
