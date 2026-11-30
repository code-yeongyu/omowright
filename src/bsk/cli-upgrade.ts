// Keeps the bsk CLI and its daemon on the release the connected extension speaks. Protocol majors do not interoperate
// (a 0.5.x daemon speaks 1.x, a 0.6.x one only 2.0, and 0.6.0 dropped the 1.x shims), and the extension updates on the
// browser's schedule, which this library cannot move. So the daemon follows the extension: a daemon that serves a
// browser is left alone, and one that is refusing an extension on another major is moved to that major's release.
import { homedir } from "node:os";
import path from "node:path";
import { readProperty } from "../read-property.ts";
import { findBskBinary, stopDaemonWithCli } from "./daemon-info.ts";
import type { StartDaemonOptions } from "./daemon-info.ts";
import { BskRpcError } from "./ipc-client.ts";
import type { BskClient } from "./ipc-client.ts";
import {
  BSK_CLI_VERSION,
  BSK_LEGACY_CLI_VERSION,
  BSK_PROTOCOL_VERSION,
  cliVersionDefault,
  installBskCli,
  parseBskVersion,
  protocolMajor,
} from "./install-cli.ts";
import { refusedPeer } from "./refused-peer.ts";

export interface CliUpgrade {
  from: string | null;
  to: string | null;
  reinstalled: boolean;
  notice: string;
}

export type UpgradeCli = (release: string) => Promise<CliUpgrade>;
export type Notice = (line: string) => void;

export const warnNotice: Notice = (line) => console.warn(line);

export interface UpgradeBskCliOptions {
  version?: string;
  env?: NodeJS.ProcessEnv;
  bskHome?: string | undefined;
  bskBin?: string | undefined;
  platform?: string;
  installCli?: (options: {
    platform: string;
    home: string;
    installDir?: string | undefined;
    version?: string | undefined;
  }) => Promise<{ installed: boolean; bskBin: string | null }>;
  cliVersion?: (bskBin: string) => Promise<string | null>;
  stopDaemon?: (options: StartDaemonOptions) => Promise<unknown>;
}

const PINNED = `bsk ${BSK_CLI_VERSION} (protocol ${BSK_PROTOCOL_VERSION})`;
const WANT = protocolMajor(BSK_PROTOCOL_VERSION);

function bare(version: string | null): string | null {
  return version === null ? null : version.replace(/^bsk\s+/, "");
}

function sameRelease(installed: string | null, release: string): boolean {
  const have = parseBskVersion(installed);
  const want = parseBskVersion(release);
  return have !== null && want !== null && have.every((part, i) => part === want[i]);
}

// Installs `version` (the pin by default) over whatever CLI is there, in the directory it already lives in, then stops
// the daemon it left running. The next daemon call starts the new daemon through the usual path (the IPC client's
// auto start, onboarding's daemon report, the Windows task), so nothing here starts one itself.
export async function upgradeBskCli({
  version = BSK_CLI_VERSION,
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
  if (!sameRelease(from, version)) {
    const home = env["HOME"] || homedir();
    const installDir = path.isAbsolute(bskBin) ? path.dirname(bskBin) : undefined;
    const result = await installCli({ platform, home, installDir, version });
    if (!result.installed || result.bskBin === null) {
      throw new BskRpcError(
        "cli_upgrade_failed",
        `installing bsk ${version} over ${from ?? "a missing bsk CLI"} failed; run bskOnboard() or the bsk ${version} installer by hand`,
      );
    }
    bin = result.bskBin;
    reinstalled = true;
  }
  await stopDaemon({ home: bskHome, env, bskBin: bin });
  const to = bare(await cliVersion(bin));
  const notice = reinstalled
    ? `omowright: moved the bsk CLI ${from ?? "(missing)"} -> ${to ?? version} and restarted its daemon so the connected BrowserSkill extension's protocol is served`
    : `omowright: restarted the bsk ${to ?? version} daemon so it serves the connected BrowserSkill extension's protocol`;
  return { from, to, reinstalled, notice };
}

export function releaseForMajor(major: number | null): string | null {
  if (major === WANT) return BSK_CLI_VERSION;
  if (major === 1) return BSK_LEGACY_CLI_VERSION;
  return null;
}

export function releaseStep(release: string): string {
  return `Move the bsk CLI to ${release} and restart its daemon so the BrowserSkill extension it is refusing can connect: bskOnboard() does both, or install bsk ${release} and run \`bsk daemon restart\` where the daemon runs.`;
}

async function protocolOf(client: BskClient): Promise<unknown> {
  return readProperty(await client.call("system.status", {}, { idPrefix: "status" }), "protocol_version");
}

// A daemon on a major newer than the pin means this library is the side that is behind; every older major is served.
export async function refuseNewerProtocol(client: BskClient): Promise<unknown> {
  const raw = await protocolOf(client);
  const have = protocolMajor(raw);
  if (have !== null && WANT !== null && have > WANT) {
    throw new BskRpcError(
      "protocol_mismatch",
      `the BrowserSkill daemon speaks protocol ${String(raw)}, newer than the ${PINNED} this omowright pins; update omowright`,
    );
  }
  return raw;
}

export interface FollowOptions {
  bskHome: string;
  upgrade?: UpgradeCli | undefined;
  onNotice?: Notice | undefined;
  now?: number;
}

// Called when no browser is connected. Moves the daemon to the release of the extension it refused in the last minute,
// when there is one; `upgrade` absent (a caller's transport, BSK_AUTO_START=0) gets the remedy instead.
export async function followRefusedExtension(
  client: BskClient,
  { bskHome, upgrade, onNotice = warnNotice, now = Date.now() }: FollowOptions,
): Promise<CliUpgrade | null> {
  const daemonProtocol = await protocolOf(client);
  const refused = refusedPeer(bskHome, daemonProtocol, now);
  if (refused === null) return null;
  const major = protocolMajor(refused.peer);
  const release = releaseForMajor(major);
  if (release === null) {
    throw new BskRpcError(
      "protocol_mismatch",
      major !== null && WANT !== null && major > WANT
        ? `the BrowserSkill extension speaks protocol ${refused.peer}, newer than the ${PINNED} this omowright pins; update omowright`
        : `the BrowserSkill extension speaks protocol ${refused.peer}, which no bsk release this omowright knows serves; update the extension`,
    );
  }
  if (!upgrade) {
    throw new BskRpcError(
      "protocol_mismatch",
      `the BrowserSkill daemon (protocol ${String(daemonProtocol)}) is refusing an extension on protocol ${refused.peer}. ${releaseStep(release)}`,
    );
  }
  const result = await upgrade(release);
  onNotice(result.notice);
  const after = await protocolOf(client);
  if (protocolMajor(after) !== major) {
    throw new BskRpcError(
      "protocol_mismatch",
      `after moving the bsk CLI to ${result.to ?? release} the daemon still speaks protocol ${String(after)}; run \`bsk daemon restart\` where the daemon runs`,
    );
  }
  return result;
}
