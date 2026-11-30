// Keeps the bsk CLI and its daemon on the release this library pins. Protocol majors do not interoperate (a 0.5.x
// daemon speaks 1.x, a 0.6.x extension only 2.0), and a daemon this library starts asks only the pinned release for
// updates (daemonEnv), so an install made for an older pin stays there until something here moves it.
import { homedir } from "node:os";
import path from "node:path";
import { readProperty } from "../read-property.ts";
import { findBskBinary, stopDaemonWithCli } from "./daemon-info.ts";
import type { StartDaemonOptions } from "./daemon-info.ts";
import { BskRpcError } from "./ipc-client.ts";
import type { BskClient } from "./ipc-client.ts";
import {
  BSK_CLI_VERSION,
  BSK_PROTOCOL_VERSION,
  cliVersionDefault,
  installBskCli,
  isBelowPinnedCli,
  protocolMajor,
} from "./install-cli.ts";

export interface CliUpgrade {
  from: string | null;
  to: string | null;
  reinstalled: boolean;
  notice: string;
}

export type UpgradeCli = () => Promise<CliUpgrade>;
export type Notice = (line: string) => void;

export const warnNotice: Notice = (line) => console.warn(line);

export interface UpgradeBskCliOptions {
  env?: NodeJS.ProcessEnv;
  bskHome?: string | undefined;
  bskBin?: string | undefined;
  platform?: string;
  installCli?: (options: {
    platform: string;
    home: string;
    installDir?: string | undefined;
  }) => Promise<{ installed: boolean; bskBin: string | null }>;
  cliVersion?: (bskBin: string) => Promise<string | null>;
  stopDaemon?: (options: StartDaemonOptions) => Promise<unknown>;
}

const PINNED = `bsk ${BSK_CLI_VERSION} (protocol ${BSK_PROTOCOL_VERSION})`;

function bare(version: string | null): string | null {
  return version === null ? null : version.replace(/^bsk\s+/, "");
}

// Installs the pinned CLI over an older (or missing) one, in the directory it already lives in, then stops the
// daemon it left running. The next daemon call starts the pinned daemon through the usual path (the IPC client's
// auto start, onboarding's daemon report, the Windows task), so nothing here starts one itself.
export async function upgradeBskCli({
  env = process.env,
  bskHome,
  bskBin = findBskBinary(env),
  platform = process.platform,
  installCli = installBskCli,
  cliVersion = cliVersionDefault,
  stopDaemon = stopDaemonWithCli,
}: UpgradeBskCliOptions = {}): Promise<CliUpgrade> {
  const from = bare(await cliVersion(bskBin));
  let bin = bskBin;
  let reinstalled = false;
  if (from === null || isBelowPinnedCli(from)) {
    const home = env["HOME"] || homedir();
    const installDir = path.isAbsolute(bskBin) ? path.dirname(bskBin) : undefined;
    const result = await installCli({ platform, home, installDir });
    if (!result.installed || result.bskBin === null) {
      throw new BskRpcError(
        "cli_upgrade_failed",
        `installing ${PINNED} over ${from ?? "a missing bsk CLI"} failed; run bskOnboard() or the bsk ${BSK_CLI_VERSION} installer by hand`,
      );
    }
    bin = result.bskBin;
    reinstalled = true;
  }
  await stopDaemon({ home: bskHome, env, bskBin: bin });
  const to = bare(await cliVersion(bin));
  const notice = reinstalled
    ? `omowright: upgraded the bsk CLI ${from ?? "(missing)"} -> ${to ?? BSK_CLI_VERSION} and restarted its daemon; BrowserSkill protocol ${BSK_PROTOCOL_VERSION} needs the CLI and the extension on ${BSK_CLI_VERSION} together`
    : `omowright: restarted a bsk daemon left on an older protocol so the ${to ?? BSK_CLI_VERSION} CLI serves protocol ${BSK_PROTOCOL_VERSION}`;
  return { from, to, reinstalled, notice };
}

const WANT = protocolMajor(BSK_PROTOCOL_VERSION);

export function behindPin(cliVersion: unknown, daemonProtocol: unknown): boolean {
  const daemon = protocolMajor(daemonProtocol);
  return isBelowPinnedCli(cliVersion) || (daemon !== null && WANT !== null && daemon < WANT);
}

export const UPGRADE_STEP = `Upgrade the bsk CLI to ${PINNED} and restart its daemon: bskOnboard() does both. BrowserSkill extension ${BSK_CLI_VERSION} cannot connect to an older daemon.`;

async function protocolOf(client: BskClient): Promise<unknown> {
  return readProperty(await client.call("system.status", {}, { idPrefix: "status" }), "protocol_version");
}

// Reads the daemon's protocol before anything else is sent. An older major is upgraded when `upgrade` is given (this
// library owns the CLI and may restart its daemon) and refused with the remedy otherwise; a newer major means this
// library is the side that is behind.
export async function ensurePinnedProtocol(
  client: BskClient,
  { upgrade, onNotice = warnNotice }: { upgrade?: UpgradeCli | undefined; onNotice?: Notice | undefined } = {},
): Promise<CliUpgrade | null> {
  const raw = await protocolOf(client);
  const have = protocolMajor(raw);
  if (have === null || WANT === null || have === WANT) return null;
  if (have > WANT) {
    throw new BskRpcError(
      "protocol_mismatch",
      `the BrowserSkill daemon speaks protocol ${String(raw)}, newer than the ${PINNED} this omowright pins; update omowright`,
    );
  }
  if (!upgrade) {
    throw new BskRpcError(
      "protocol_mismatch",
      `the BrowserSkill daemon speaks protocol ${String(raw)}, but this omowright and BrowserSkill extension ${BSK_CLI_VERSION} need ${PINNED}; run bskOnboard(), or install bsk ${BSK_CLI_VERSION} and run \`bsk daemon restart\` where the daemon runs`,
    );
  }
  const result = await upgrade();
  onNotice(result.notice);
  const after = await protocolOf(client);
  if (protocolMajor(after) !== WANT) {
    throw new BskRpcError(
      "protocol_mismatch",
      `after upgrading the bsk CLI to ${result.to ?? "?"} the daemon still speaks protocol ${String(after)}; run \`bsk daemon restart\` where the daemon runs`,
    );
  }
  return result;
}
