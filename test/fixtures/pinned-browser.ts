import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import type { PinnedBrowserTarget } from "../../src/pinned-browser-manifest.ts";
import type { PinnedBrowserLayout } from "../../src/pinned-browser-storage.ts";
import { readProperty } from "../../src/read-property.ts";

export interface ZipFixtureEntry {
  readonly name: string;
  readonly content?: string | Uint8Array | undefined;
  readonly mode?: number | undefined;
  readonly deflate?: boolean | undefined;
}

const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  CRC_TABLE[index] = value >>> 0;
}

function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value = (CRC_TABLE[(value ^ byte) & 0xff] ?? 0) ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

export function makeZip(entries: readonly ZipFixtureEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const isDirectory = entry.name.endsWith("/");
    const content =
      typeof entry.content === "string"
        ? Buffer.from(entry.content, "utf8")
        : Buffer.from(entry.content ?? new Uint8Array(0));
    const mode = entry.mode ?? (isDirectory ? 0o040755 : 0o100644);
    const method = entry.deflate === true && content.length > 0 ? 8 : 0;
    const stored = method === 8 ? deflateRawSync(content) : content;
    const checksum = crc32(content);
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    localParts.push(local, stored);
    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centralParts.push(central);
    offset += local.length + stored.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

export function sampleArchive(): Buffer {
  return makeZip([
    { name: "chrome-linux64/", mode: 0o040755 },
    { name: "chrome-linux64/chrome", content: "#!/bin/sh\necho pinned-browser\n", mode: 0o100755, deflate: true },
    { name: "chrome-linux64/data.txt", content: "data\n", mode: 0o100644 },
  ]);
}

export function targetFor(archive: Buffer, overrides: Partial<PinnedBrowserTarget> = {}): PinnedBrowserTarget {
  return {
    platform: "linux64",
    version: "1.2.3.4-test",
    url: "http://127.0.0.1:1/archive.zip",
    bytes: archive.byteLength,
    sha256: createHash("sha256").update(archive).digest("hex"),
    unpackedBytes: 1024 * 1024,
    executable: "chrome-linux64/chrome",
    ...overrides,
  };
}

export async function tempDir(t: { after(fn: () => void | Promise<void>): void }): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omowright-pinned-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}

export interface TestServer {
  readonly url: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

export type TestHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  record: RecordedRequest,
) => void | Promise<void>;

export async function startTestServer(handler: TestHandler): Promise<TestServer> {
  const requests: RecordedRequest[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((request, response) => {
    const record: RecordedRequest = {
      method: request.method ?? "GET",
      url: request.url ?? "/",
      headers: { ...request.headers },
    };
    requests.push(record);
    Promise.resolve(handler(request, response, record)).catch(() => {
      response.destroy();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("test server has no TCP address");
  return {
    url: `http://127.0.0.1:${address.port}/archive.zip`,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function headerValue(record: RecordedRequest, name: string): string | undefined {
  const value = record.headers[name.toLowerCase()];
  if (Array.isArray(value)) return value.join(", ");
  return value;
}

export function requestAt(server: TestServer, index: number): RecordedRequest {
  const request = server.requests[index];
  if (request === undefined) throw new Error(`missing request ${index}`);
  return request;
}

export function errorCode(error: unknown): unknown {
  return readProperty(error, "code");
}

export async function seedPartial(layout: PinnedBrowserLayout, bytes: Uint8Array, etag: string | null): Promise<void> {
  await mkdir(layout.workDir, { recursive: true, mode: 0o700 });
  await writeFile(layout.partPath, bytes, { mode: 0o600 });
  if (etag !== null) await writeFile(layout.etagPath, etag, { mode: 0o600 });
}

export interface ArchiveResponseOptions {
  readonly etag?: string | undefined;
  readonly honorRange?: boolean | undefined;
  readonly ignoreIfRange?: boolean | undefined;
  readonly contentRangeOverride?: string | undefined;
}

export function sendArchive(
  request: IncomingMessage,
  response: ServerResponse,
  archive: Buffer,
  options: ArchiveResponseOptions = {},
): void {
  const etag = options.etag ?? '"v1"';
  const rangeHeader = request.headers["range"];
  const ifRange = request.headers["if-range"];
  let status = 200;
  let start = 0;
  if (options.honorRange !== false && typeof rangeHeader === "string") {
    const match = /^bytes=(\d+)-$/.exec(rangeHeader);
    if (match !== null) {
      const requested = Number(match[1] ?? "");
      if (options.ignoreIfRange === true || ifRange === undefined || ifRange === etag) {
        if (requested >= archive.length) {
          response.writeHead(416, { etag });
          response.end();
          return;
        }
        status = 206;
        start = requested;
      }
    }
  }
  const body = archive.subarray(start);
  const headers: Record<string, string> = {
    "content-type": "application/zip",
    "content-length": String(body.length),
    etag,
  };
  if (status === 206) {
    headers["content-range"] = options.contentRangeOverride ?? `bytes ${start}-${archive.length - 1}/${archive.length}`;
  }
  response.writeHead(status, headers);
  response.end(body);
}
