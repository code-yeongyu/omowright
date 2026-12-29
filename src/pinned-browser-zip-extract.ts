import { createReadStream, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, open, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import type { TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflateRaw } from "node:zlib";
import { PinnedBrowserError, abortReason, errorMessage, throwIfAborted } from "./pinned-browser-errors.ts";
import { isMissing } from "./pinned-browser-fs.ts";
import { crc32Final, crc32Update, locateEntryData, zipError } from "./pinned-browser-zip.ts";
import type { ZipPlanEntry } from "./pinned-browser-zip-plan.ts";

export interface ExtractZipOptions {
  readonly signal?: AbortSignal | undefined;
}

export async function extractZipPlan(
  archivePath: string,
  targetDir: string,
  plan: readonly ZipPlanEntry[],
  options: ExtractZipOptions = {},
): Promise<void> {
  const root = path.resolve(targetDir);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const handle = await open(archivePath, "r");
  try {
    const archiveSize = (await handle.stat()).size;
    for (const entry of plan) {
      throwIfAborted(options.signal);
      const destination = path.resolve(root, ...entry.segments);
      if (destination === root || !destination.startsWith(root + path.sep)) {
        throw zipError(`entry ${JSON.stringify(entry.name)} leaves the target folder`);
      }
      if (entry.directory) {
        await ensureDirectory(root, entry.segments);
        await chmod(destination, 0o700);
        continue;
      }
      await ensureDirectory(root, entry.segments.slice(0, -1));
      await ensureAbsent(destination, entry.name);
      if (entry.symlink) {
        if (entry.linkTarget === null) throw zipError(`symlink ${JSON.stringify(entry.name)} has no target`);
        await symlink(entry.linkTarget, destination);
        continue;
      }
      const mode = (entry.unixMode & 0o777) === 0 ? 0o644 : (entry.unixMode & 0o777) | 0o600;
      const dataOffset = await locateEntryData(handle, entry, archiveSize);
      await extractFile(archivePath, entry, destination, mode, dataOffset, options.signal);
      await chmod(destination, mode);
    }
  } finally {
    await handle.close();
  }
}

async function ensureDirectory(root: string, segments: readonly string[]): Promise<void> {
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (!isMissing(error)) throw error;
      await mkdir(current, { mode: 0o700 });
      await chmod(current, 0o700);
      continue;
    }
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw zipError(`archive path conflicts with ${JSON.stringify(segment)}`);
    }
  }
}

async function ensureAbsent(destination: string, name: string): Promise<void> {
  try {
    await lstat(destination);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  throw zipError(`duplicate or conflicting entry ${JSON.stringify(name)}`);
}

async function extractFile(
  archivePath: string,
  entry: ZipPlanEntry,
  destination: string,
  mode: number,
  dataOffset: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (entry.compressedSize === 0) {
    if (entry.uncompressedSize !== 0 || entry.crc32 !== 0) {
      throw zipError(`entry ${JSON.stringify(entry.name)} has an invalid empty body`);
    }
    await writeFile(destination, new Uint8Array(0), { mode, flag: "wx" });
    return;
  }
  let bytes = 0;
  let crc = 0xffffffff;
  const verify = new Transform({
    transform(chunk: Buffer, encoding: BufferEncoding, callback: TransformCallback) {
      void encoding;
      bytes += chunk.byteLength;
      crc = crc32Update(crc, chunk);
      if (bytes > entry.uncompressedSize) {
        callback(zipError(`entry ${JSON.stringify(entry.name)} is larger than declared`));
        return;
      }
      callback(null, chunk);
    },
  });
  const source = createReadStream(archivePath, { start: dataOffset, end: dataOffset + entry.compressedSize - 1 });
  const sink = createWriteStream(destination, { mode, flags: "wx" });
  try {
    if (entry.method === 8) {
      if (signal === undefined) await pipeline(source, createInflateRaw(), verify, sink);
      else await pipeline(source, createInflateRaw(), verify, sink, { signal });
    } else if (signal === undefined) {
      await pipeline(source, verify, sink);
    } else {
      await pipeline(source, verify, sink, { signal });
    }
  } catch (error) {
    if (signal?.aborted) throw abortReason(signal, error);
    if (error instanceof PinnedBrowserError) throw error;
    throw zipError(`failed to unpack ${JSON.stringify(entry.name)}: ${errorMessage(error)}`);
  }
  if (bytes !== entry.uncompressedSize || crc32Final(crc) !== entry.crc32) {
    throw zipError(`entry ${JSON.stringify(entry.name)} failed its checksum or size check`);
  }
}
