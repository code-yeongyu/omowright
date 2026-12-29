import { execFile } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";

const TMUTIL = "/usr/bin/tmutil";
const COMMAND_TIMEOUT_MS = 1_000;
const WARNING_FILE = ".omowright-backup-exclusion-warned";
const warnedInProcess = new Set<string>();

export interface BackupExclusionCommand {
  readonly file: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
}

export type BackupExclusionRunner = (command: BackupExclusionCommand) => Promise<{ readonly stdout: string }>;

export interface BackupExclusionOptions {
  readonly platform?: NodeJS.Platform;
  readonly run?: BackupExclusionRunner;
  readonly warn?: (line: string) => void;
}

function runTmutil({ file, args, timeoutMs }: BackupExclusionCommand): Promise<{ readonly stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 64 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve({ stdout: String(stdout) });
    });
  });
}

function isExcluded(result: { readonly stdout: string } | null): boolean {
  return result !== null && result.stdout.includes("[Excluded]");
}

function clearWarning(marker: string): void {
  warnedInProcess.delete(marker);
  try {
    rmSync(marker, { force: true });
  } catch {}
}

function warnOnce(marker: string, folder: string, warn: (line: string) => void): void {
  try {
    writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
  } catch {
    if (existsSync(marker) || warnedInProcess.has(marker)) return;
  }
  warnedInProcess.add(marker);
  try {
    warn(`[app-browser] could not exclude ${folder} from backups; it may be included in backups`);
  } catch {}
}

export async function ensureBackupExcluded(profileDir: string, options: BackupExclusionOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return;
  const folder = resolvePath(profileDir);
  const run = options.run ?? runTmutil;
  const warn = options.warn ?? console.warn;
  const marker = join(dirname(folder), WARNING_FILE);
  const tmutil = async (args: string[]) => {
    try {
      return await run({ file: TMUTIL, args, timeoutMs: COMMAND_TIMEOUT_MS });
    } catch {
      return null;
    }
  };
  if (isExcluded(await tmutil(["isexcluded", folder]))) {
    clearWarning(marker);
    return;
  }
  const marked = await tmutil(["addexclusion", folder]);
  if (marked !== null && isExcluded(await tmutil(["isexcluded", folder]))) {
    clearWarning(marker);
    return;
  }
  warnOnce(marker, folder, warn);
}
