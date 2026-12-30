// connectAside(): set up and update the Aside CLI, pick its REPL contract, start the CLI child and
// hand back an AsideSession that can start a fresh child when this one dies.
import { spawn as spawnChild } from "node:child_process";
import { findAsideBinary } from "./cli-binary.ts";
import { asideCliVersion, replTransportFor } from "./cli-contract.ts";
import { ensureLatestAsideCli, uncheckedCliUpdate } from "./cli-update.ts";
import { AsideReplError } from "./errors.ts";
import { asideOnboard } from "./onboard.ts";
import { AsideSession, DEFAULT_CALL_TIMEOUT_MS, DEFAULT_START_TIMEOUT_MS } from "./session.ts";
import type { AsideChildProcess, AsideSpawnedProcess, ConnectAsideOptions } from "./session-types.ts";

const hasPipes = (child: AsideSpawnedProcess): child is AsideChildProcess =>
  child.stdin !== null && child.stdout !== null;

// Budget for each short CLI probe (`--version`, `repl --help`, `mcp --help`), apart from startTimeoutMs.
const CLI_PROBE_TIMEOUT_MS = 5_000;
// `aside guide` runs the CLI's online update check; `aside update` downloads a release.
const DEFAULT_UPDATE_CHECK_TIMEOUT_MS = 15_000;
const DEFAULT_UPDATE_TIMEOUT_MS = 120_000;

export async function connectAside({
  account,
  profile,
  incognito = false,
  host,
  asideCommand,
  autoSetup = true,
  updateCli = true,
  updateCheckTimeoutMs = DEFAULT_UPDATE_CHECK_TIMEOUT_MS,
  updateTimeoutMs = DEFAULT_UPDATE_TIMEOUT_MS,
  env = process.env,
  home,
  startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
  callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  spawn = spawnChild,
}: ConnectAsideOptions = {}) {
  // An empty id would open the default profile, and one that starts with a hyphen would be read as a CLI flag.
  if (profile !== undefined && !/^[^\p{Cc}-][^\p{Cc}]*$/u.test(profile))
    throw new TypeError("profile must be an Aside profile id: not empty, no leading hyphen, no control characters");
  let command = asideCommand;
  if (!command && autoSetup) {
    const setup = await asideOnboard({ env, account, installOnlyWithApp: true, ...(home ? { home } : {}) });
    if (!setup.ready) throw new AsideReplError("aside_not_ready", String(setup.nextStep), { setup });
    command = [setup.cli.bin];
  }
  command ??= [findAsideBinary({ env, ...(home ? { home } : {}) })];
  const [bin, ...lead] = command;
  if (!bin) {
    throw new AsideReplError(
      "aside_not_found",
      "the Aside CLI is not installed: install it from Aside Settings > Developers, or set ASIDE_BIN",
    );
  }
  const cliCommand: readonly [string, ...string[]] = [bin, ...lead];
  const cli = { spawn, command: cliCommand, env };
  const cliUpdate = updateCli
    ? await ensureLatestAsideCli({
        ...cli,
        checkTimeoutMs: updateCheckTimeoutMs,
        updateTimeoutMs,
        versionTimeoutMs: CLI_PROBE_TIMEOUT_MS,
      })
    : uncheckedCliUpdate(
        await asideCliVersion({ ...cli, timeoutMs: CLI_PROBE_TIMEOUT_MS }),
        "the caller passed updateCli: false",
      );
  const protocol = await replTransportFor({ ...cli, timeoutMs: CLI_PROBE_TIMEOUT_MS });
  const subcommand = protocol === "mcp" ? "mcp" : "repl";
  const args = [...lead, subcommand];
  if (account) args.push("--account", account);
  if (profile) args.push("--profile", profile);
  if (host) args.push("--host", host);
  if (incognito) args.push("--incognito");
  // `aside mcp` releases its REPL session after 30 idle minutes by default, which would drop `page`
  // and every global; a piped `aside repl` kept its session for the life of the process.
  const childEnv =
    protocol === "mcp" && env["ASIDE_MCP_REPL_IDLE_TIMEOUT_MS"] === undefined
      ? { ...env, ASIDE_MCP_REPL_IDLE_TIMEOUT_MS: "0" }
      : env;
  const startChild = async (): Promise<AsideChildProcess> => {
    const child = spawn(bin, args, { env: childEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", (error) =>
        reject(new AsideReplError("repl_start_failed", `could not start aside ${subcommand}: ${error.message}`)),
      );
    });
    if (!hasPipes(child)) {
      child.kill();
      throw new AsideReplError("repl_start_failed", `aside ${subcommand} started without stdin and stdout pipes`);
    }
    return child;
  };
  const session = new AsideSession(await startChild(), {
    callTimeoutMs,
    protocol,
    account: account ?? null,
    profile: profile ?? null,
    incognito,
    respawn: startChild,
    startTimeoutMs,
  });
  session.cliUpdate = cliUpdate;
  try {
    await session.ready(startTimeoutMs);
    const which = profile ? `profile ${JSON.stringify(profile)}` : "Aside's default profile";
    console.warn(`[aside] connected to ${which}${incognito ? ", incognito window" : ""}`);
    return session;
  } catch (error) {
    await session.close();
    if (!(error instanceof AsideReplError) || error.code !== "repl_start_timeout") throw error;
    const version = await asideCliVersion({ ...cli, timeoutMs: CLI_PROBE_TIMEOUT_MS });
    throw new AsideReplError(
      "repl_start_timeout",
      `aside ${subcommand} (Aside CLI ${version ?? "of unknown version"}) did not answer within ${startTimeoutMs} ms`,
      { output: error.output },
    );
  }
}
