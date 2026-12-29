import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";
import { PinnedBrowserError } from "./pinned-browser-errors.ts";

export interface ZipEntry {
  readonly name: string;
  readonly method: number;
  readonly flags: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly externalAttributes: number;
  readonly unixMode: number;
}

export function zipError(message: string): PinnedBrowserError {
  return new PinnedBrowserError("unsafe-archive", `Invalid or unsafe browser archive: ${message}`);
}

const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  CRC_TABLE[index] = value >>> 0;
}

export function crc32Update(crc: number, bytes: Uint8Array): number {
  let value = crc;
  for (let index = 0; index < bytes.length; index += 1) {
    const tableIndex = (value ^ (bytes[index] ?? 0)) & 0xff;
    value = (CRC_TABLE[tableIndex] ?? 0) ^ (value >>> 8);
  }
  return value;
}

export function crc32Final(crc: number): number {
  return (crc ^ 0xffffffff) >>> 0;
}

export async function readAt(handle: FileHandle, length: number, position: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) throw zipError("unexpected end of archive");
    offset += bytesRead;
  }
  return buffer;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const MAX_EOCD_COMMENT = 0xffff;

export async function readZipEntries(archivePath: string): Promise<ZipEntry[]> {
  const handle = await open(archivePath, "r");
  try {
    const size = (await handle.stat()).size;
    if (size < 22) throw zipError("archive is too small");
    const tailLength = Math.min(size, 22 + MAX_EOCD_COMMENT);
    const tail = await readAt(handle, tailLength, size - tailLength);
    let eocd = -1;
    for (let index = tailLength - 22; index >= 0; index -= 1) {
      if (tail.readUInt32LE(index) !== EOCD_SIGNATURE) continue;
      if (index + 22 + tail.readUInt16LE(index + 20) === tailLength) {
        eocd = index;
        break;
      }
    }
    if (eocd === -1) throw zipError("no end-of-central-directory record");
    const diskNumber = tail.readUInt16LE(eocd + 4);
    const directoryDisk = tail.readUInt16LE(eocd + 6);
    const entriesOnDisk = tail.readUInt16LE(eocd + 8);
    const entriesTotal = tail.readUInt16LE(eocd + 10);
    const directorySize = tail.readUInt32LE(eocd + 12);
    const directoryOffset = tail.readUInt32LE(eocd + 16);
    if (diskNumber !== 0 || directoryDisk !== 0 || entriesOnDisk !== entriesTotal) {
      throw zipError("multi-disk archives are not supported");
    }
    if (entriesTotal === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
      throw zipError("ZIP64 archives are not supported");
    }
    if (directoryOffset + directorySize > size) throw zipError("central directory is outside the archive");
    const directory = await readAt(handle, directorySize, directoryOffset);
    const entries: ZipEntry[] = [];
    let cursor = 0;
    for (let index = 0; index < entriesTotal; index += 1) {
      if (cursor + 46 > directory.length) throw zipError("truncated central directory");
      if (directory.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) throw zipError("invalid central directory entry");
      const flags = directory.readUInt16LE(cursor + 8);
      const method = directory.readUInt16LE(cursor + 10);
      const crc = directory.readUInt32LE(cursor + 16);
      const compressedSize = directory.readUInt32LE(cursor + 20);
      const uncompressedSize = directory.readUInt32LE(cursor + 24);
      const nameLength = directory.readUInt16LE(cursor + 28);
      const extraLength = directory.readUInt16LE(cursor + 30);
      const commentLength = directory.readUInt16LE(cursor + 32);
      const externalAttributes = directory.readUInt32LE(cursor + 38);
      const localHeaderOffset = directory.readUInt32LE(cursor + 42);
      const entryEnd = cursor + 46 + nameLength + extraLength + commentLength;
      if (entryEnd > directory.length) throw zipError("truncated central directory entry");
      const name = directory.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
      if ((flags & 0x1) !== 0) throw zipError("encrypted archive entries are not supported");
      if (method !== 0 && method !== 8) {
        throw zipError(`unsupported compression method ${method} in ${JSON.stringify(name)}`);
      }
      if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
        throw zipError("ZIP64 entries are not supported");
      }
      entries.push({
        name,
        method,
        flags,
        crc32: crc,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
        externalAttributes,
        unixMode: (externalAttributes >>> 16) & 0xffff,
      });
      cursor = entryEnd;
    }
    return entries;
  } finally {
    await handle.close();
  }
}

export async function locateEntryData(handle: FileHandle, entry: ZipEntry, archiveSize: number): Promise<number> {
  if (entry.localHeaderOffset + 30 > archiveSize)
    throw zipError(`entry ${JSON.stringify(entry.name)} starts outside the archive`);
  const local = await readAt(handle, 30, entry.localHeaderOffset);
  if (local.readUInt32LE(0) !== LOCAL_SIGNATURE) {
    throw zipError(`entry ${JSON.stringify(entry.name)} has an invalid local header`);
  }
  const nameLength = local.readUInt16LE(26);
  const extraLength = local.readUInt16LE(28);
  const localName = nameLength === 0 ? Buffer.alloc(0) : await readAt(handle, nameLength, entry.localHeaderOffset + 30);
  if (localName.toString("utf8") !== entry.name) {
    throw zipError(`entry ${JSON.stringify(entry.name)} does not match its local header`);
  }
  const dataOffset = entry.localHeaderOffset + 30 + nameLength + extraLength;
  if (dataOffset + entry.compressedSize > archiveSize) {
    throw zipError(`entry ${JSON.stringify(entry.name)} extends past the archive`);
  }
  return dataOffset;
}

export async function readZipEntryData(archivePath: string, entry: ZipEntry, maxBytes: number): Promise<Buffer> {
  if (entry.uncompressedSize > maxBytes) {
    throw zipError(`entry ${JSON.stringify(entry.name)} is larger than ${maxBytes} bytes`);
  }
  const handle = await open(archivePath, "r");
  try {
    const archiveSize = (await handle.stat()).size;
    const dataOffset = await locateEntryData(handle, entry, archiveSize);
    if (entry.compressedSize === 0) return Buffer.alloc(0);
    const compressed = await readAt(handle, entry.compressedSize, dataOffset);
    let data: Buffer;
    if (entry.method === 0) {
      data = compressed;
    } else {
      try {
        data = inflateRawSync(compressed);
      } catch {
        throw zipError(`entry ${JSON.stringify(entry.name)} cannot be decompressed`);
      }
    }
    if (data.length !== entry.uncompressedSize) {
      throw zipError(`entry ${JSON.stringify(entry.name)} has the wrong size`);
    }
    return data;
  } finally {
    await handle.close();
  }
}
