// The Aside CLI's update surface for fake-aside-repl.ts, as the real CLI 1.26.1107.24 shows it:
// - `aside guide` prints the guide on stdout and, when a newer release exists, the notice
//   "Aside CLI <latest> is available (current <current>). Run: aside update" on stderr.
// - `aside update --yes` installs the newest release without asking; without --yes it would prompt.
// FAKE_ASIDE_VERSION_FILE holds the installed version, so an update changes what later calls
// (`--version`, `repl`) report. FAKE_ASIDE_LATEST is the newest release. FAKE_ASIDE_NO_GUIDE makes
// `guide` unknown (a CLI from before it existed), FAKE_ASIDE_GUIDE_HANG makes it never answer.
// FAKE_ASIDE_UPDATE is "fail" (exits 1), "hang" (never answers) or "noop" (exits 0, installs
// nothing). FAKE_ASIDE_LOG gets one line per invocation, so a test can read the call order.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const env = process.env;
const versionFile = env["FAKE_ASIDE_VERSION_FILE"];

export function installedVersion(fallback: string): string {
  return versionFile && existsSync(versionFile) ? readFileSync(versionFile, "utf8").trim() : fallback;
}

const hang = (): Promise<never> => {
  setInterval(() => {}, 1 << 30);
  return new Promise(() => {});
};

// Exits the process when `args` is an update-surface command; returns otherwise.
export async function handleUpdateCommands(args: readonly string[], version: string): Promise<void> {
  if (env["FAKE_ASIDE_LOG"]) appendFileSync(env["FAKE_ASIDE_LOG"], `${args.join(" ")}\n`);
  const latest = env["FAKE_ASIDE_LATEST"] ?? version;
  if (args[0] === "guide" && !env["FAKE_ASIDE_NO_GUIDE"]) {
    if (env["FAKE_ASIDE_GUIDE_HANG"]) await hang();
    process.stdout.write(`Aside CLI ${version} · Skill version 4\n\n# Aside\n`);
    if (latest !== version)
      process.stderr.write(`Aside CLI ${latest} is available (current ${version}). Run: aside update\n`);
    process.exit(0);
  }
  if (args[0] !== "update") return;
  if (!args.includes("--yes")) {
    process.stderr.write("fake aside: update would prompt without --yes\n");
    process.exit(2);
  }
  const mode = env["FAKE_ASIDE_UPDATE"];
  if (mode === "hang") await hang();
  if (mode === "fail") {
    process.stderr.write("error: could not download the release\n");
    process.exit(1);
  }
  if (mode !== "noop" && latest !== version && versionFile) writeFileSync(versionFile, `${latest}\n`);
  process.stdout.write(latest === version ? `Aside CLI ${version} is up to date\n` : `Updated to ${latest}\n`);
  process.exit(0);
}
