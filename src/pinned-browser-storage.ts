import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rm, statfs } from "node:fs/promises";
import path from "node:path";
import { restrictToOwner } from "./owner-only.ts";
import { PinnedBrowserError, abortReason, throwIfAborted } from "./pinned-browser-errors.ts";
import { statOrNull } from "./pinned-browser-fs.ts";
import type { PinnedBrowserTarget } from "./pinned-browser-manifest.ts";
import { readProperty } from "./read-property.ts";

export interface PinnedBrowserLayout {
  readonly root: string;
  readonly workDir: string;
  readonly partPath: string;
  readonly etagPath: string;
  readonly lockPath: string;
  readonly stagingPrefix: string;
  readonly finalDir: string;
  readonly executablePath: string;
}

export function pinnedBrowserLayout(dir: string, target: PinnedBrowserTarget): PinnedBrowserLayout {
  const root = path.resolve(dir);
  const workDir = path.join(root, ".pinned-browser");
  const stem = `${target.version}-${target.platform}`;
  const partPath = path.join(workDir, `${stem}.zip.part`);
  const etagPath = `${partPath}.etag`;
  const lockPath = path.join(workDir, `${stem}.lock`);
  const stagingPrefix = path.join(workDir, `${stem}.staging-`);
  const finalDir = path.join(root, `chrome-for-testing-${stem}`);
  const executablePath = path.join(finalDir, ...target.executable.split("/"));
  return { root, workDir, partPath, etagPath, lockPath, stagingPrefix, finalDir, executablePath };
}

export async function prepareDirectories(layout: PinnedBrowserLayout): Promise<void> {
  await mkdir(layout.root, { recursive: true, mode: 0o700 });
  await restrictToOwner(layout.root, "directory");
  await mkdir(layout.workDir, { recursive: true, mode: 0o700 });
  await restrictToOwner(layout.workDir, "directory");
}

export async function defaultFreeSpace(dir: string): Promise<number | undefined> {
  try {
    const info = await statfs(dir);
    return Number(info.bavail) * Number(info.bsize);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const code = readProperty(error, "code");
    if (code === "ENOSYS" || code === "ENOTSUP" || code === "ERR_NOT_IMPLEMENTED") return undefined;
    throw error;
  }
}

function megabytes(bytes: number): string {
  return `${Math.ceil(bytes / (1024 * 1024))} MB`;
}

export async function checkDiskSpace(
  layout: PinnedBrowserLayout,
  target: PinnedBrowserTarget,
  freeSpace: (dir: string) => Promise<number | undefined>,
): Promise<void> {
  const partial = await statOrNull(layout.partPath);
  const remainingArchive =
    partial !== null && partial.size > 0 && partial.size <= target.bytes ? target.bytes - partial.size : target.bytes;
  const required = remainingArchive + target.unpackedBytes;
  const available = await freeSpace(layout.root);
  if (available !== undefined && available < required) {
    throw new PinnedBrowserError(
      "insufficient-space",
      `Not enough free disk space in ${layout.root}: need about ${megabytes(required)} (archive plus unpacked browser), ${megabytes(available)} available`,
    );
  }
}

export async function verifyArchive(
  layout: PinnedBrowserLayout,
  target: PinnedBrowserTarget,
  signal: AbortSignal | undefined,
): Promise<void> {
  const archiveStat = await statOrNull(layout.partPath);
  if (archiveStat === null || archiveStat.size !== target.bytes) {
    const got = archiveStat?.size ?? 0;
    await removeArchiveFiles(layout);
    throw new PinnedBrowserError(
      "verification-failed",
      `Downloaded Chrome for Testing ${target.version} archive size does not match: expected ${target.bytes} bytes, got ${got}; the archive was removed.`,
    );
  }
  const hash = createHash("sha256");
  const stream = createReadStream(layout.partPath);
  try {
    for await (const chunk of stream) {
      throwIfAborted(signal);
      hash.update(chunk);
    }
  } catch (error) {
    stream.destroy();
    if (signal?.aborted) throw abortReason(signal, error);
    throw error;
  }
  const actual = hash.digest("hex");
  if (actual !== target.sha256.toLowerCase()) {
    await removeArchiveFiles(layout);
    throw new PinnedBrowserError(
      "verification-failed",
      `Downloaded Chrome for Testing ${target.version} archive failed sha256 verification: expected ${target.sha256}, got ${actual}; the archive was removed.`,
    );
  }
}

export async function removeArchiveFiles(layout: PinnedBrowserLayout): Promise<void> {
  await rm(layout.partPath, { force: true });
  await rm(layout.etagPath, { force: true });
}
