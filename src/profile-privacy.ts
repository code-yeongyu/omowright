import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

/** Folders whose content leaves this computer by itself. */
function syncedFolders(home: string, env: Readonly<Record<string, string | undefined>>): string[] {
  const named = [
    "Library/Mobile Documents",
    "Library/CloudStorage",
    "Dropbox",
    "OneDrive",
    "Google Drive",
    "iCloudDrive",
  ];
  return [...named.map((name) => join(home, name)), env["OneDrive"], env["OneDriveCommercial"]].filter(
    (path): path is string => path !== undefined && path !== "",
  );
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function inside(path: string, folder: string): boolean {
  const way = relative(folder, path);
  return way !== ".." && !way.startsWith(".." + sep) && !isAbsolute(way);
}

/** A kept profile holds sign-ins: refuse a place that a sync client copies to other computers. */
export function assertNotSynced(
  dir: string,
  home: string = homedir(),
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const place = real(dir);
  const synced = syncedFolders(home, env).find((folder) => inside(place, real(folder)));
  if (synced !== undefined) throw new TypeError(`A browser profile must not lie in a synced folder: ${synced}`);
}

/** Closes the folder to everybody but this user, also when it was made with wider rights before. */
export function closeToOthers(dir: string) {
  if (process.platform === "win32") return;
  const uid = process.getuid?.();
  if (uid !== undefined && lstatSync(dir).uid !== uid)
    throw new Error(`The browser profile belongs to another user: ${dir}`);
  chmodSync(dir, 0o700);
}

/** Keeps the folder out of Time Machine. The mark stays on the folder when it is moved, and needs no administrator. */
export function excludeFromTimeMachine(dir: string, run: (file: string, args: string[]) => unknown = execFileSync) {
  run("/usr/bin/tmutil", ["addexclusion", dir]);
}
