// The extension a running daemon is refusing. A BrowserSkill extension on another protocol major never shows up in
// `system.status`: the daemon drops it during the handshake and only its log says so, about once a second while the
// extension keeps retrying (`kicked: protocol major mismatch (peer=1.3, local=2.0)`, target bsk::daemon::ws). The
// log is daily-rolled JSON lines named daemon.log.<UTC date> in the bsk home.
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { protocolMajor } from "./install-cli.ts";

const KICK = /kicked: protocol major mismatch \(peer=(\d+\.\d+), local=(\d+\.\d+)\)/;
const LOG_NAME = /^daemon\.log(\.\d{4}-\d{2}-\d{2})?$/;
// The extension retries about once a second; a kick older than this belongs to a browser that is gone.
const RECENT_MS = 60_000;
const TAIL_BYTES = 256 * 1024;

export interface RefusedPeer {
  peer: string;
  local: string;
}

function newestLog(home: string): string | null {
  let names: string[];
  try {
    names = readdirSync(home);
  } catch {
    return null;
  }
  const logs = names.filter((name) => LOG_NAME.test(name)).toSorted();
  const newest = logs.at(-1);
  return newest === undefined ? null : path.join(home, newest);
}

function tail(file: string): string {
  const size = statSync(file).size;
  const length = Math.min(size, TAIL_BYTES);
  const buffer = Buffer.alloc(length);
  const fd = openSync(file, "r");
  try {
    readSync(fd, buffer, 0, length, size - length);
  } finally {
    closeSync(fd);
  }
  return buffer.toString("utf8");
}

function kickIn(line: string): (RefusedPeer & { at: number }) | null {
  const match = KICK.exec(line);
  if (!match?.[1] || !match[2]) return null;
  let at = Number.NaN;
  try {
    const entry: unknown = JSON.parse(line);
    if (typeof entry === "object" && entry !== null && "timestamp" in entry && typeof entry.timestamp === "string")
      at = Date.parse(entry.timestamp);
  } catch {
    return null;
  }
  return Number.isFinite(at) ? { peer: match[1], local: match[2], at } : null;
}

// The newest refusal the daemon now speaking `daemonProtocol` logged in the last minute, or null. A refusal logged by
// a daemon on another major (the one just replaced) says nothing about the current one.
export function refusedPeer(home: string, daemonProtocol: unknown, now: number = Date.now()): RefusedPeer | null {
  const daemon = protocolMajor(daemonProtocol);
  const file = daemon === null ? null : newestLog(home);
  if (file === null) return null;
  const lines = tail(file).split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const kick = kickIn(lines[i] ?? "");
    if (kick === null) continue;
    if (now - kick.at > RECENT_MS) return null;
    if (protocolMajor(kick.local) === daemon && protocolMajor(kick.peer) !== daemon)
      return { peer: kick.peer, local: kick.local };
  }
  return null;
}
