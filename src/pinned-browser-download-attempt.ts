import { open, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { PinnedBrowserError, abortReason, errorMessage, throwIfAborted } from "./pinned-browser-errors.ts";
import { removeFiles } from "./pinned-browser-fs.ts";

export class RetryableFailure extends Error {
  override readonly name = "RetryableFailure";
}

export class RestartFailure extends Error {
  override readonly name = "RestartFailure";
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface AttemptParams {
  readonly url: string;
  readonly bytes: number;
  readonly partPath: string;
  readonly etagPath: string;
  readonly offset: number;
  readonly etag: string | null;
  readonly fetchImpl: FetchLike;
  readonly stallTimeoutMs: number;
  readonly signal: AbortSignal | undefined;
  readonly onBytes: ((received: number, resumed: boolean) => void) | undefined;
  readonly onAdded: (bytes: number) => void;
}

interface ContentRange {
  readonly start: number;
  readonly end: number;
  readonly total: number;
}

interface ResponseReader {
  read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
  cancel(): Promise<void>;
}

function parseContentRange(value: string | null): ContentRange | null {
  if (value === null) return null;
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value.trim());
  if (match === null) return null;
  const start = Number(match[1] ?? "");
  const end = Number(match[2] ?? "");
  const total = Number(match[3] ?? "");
  if (![start, end, total].every((number) => Number.isSafeInteger(number))) return null;
  return { start, end, total };
}

async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let remaining = chunk;
  while (remaining.byteLength > 0) {
    const { bytesWritten } = await handle.write(remaining);
    if (bytesWritten <= 0) throw new Error("Failed to write downloaded archive bytes");
    remaining = remaining.subarray(bytesWritten);
  }
}

function isStallAbort(error: unknown, stalled: boolean): boolean {
  if (stalled) return true;
  return error instanceof Error && error.message === "Download stalled";
}

export async function runAttempt(params: AttemptParams): Promise<{ resumed: boolean }> {
  const controller = new AbortController();
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let handle: FileHandle | undefined;
  let reader: ResponseReader | undefined;
  const abortFromOuter = () => {
    controller.abort(params.signal?.reason);
  };
  if (params.signal?.aborted) throw abortReason(params.signal);
  params.signal?.addEventListener("abort", abortFromOuter, { once: true });
  const resetStallTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      controller.abort(new PinnedBrowserError("download-failed", "Download stalled"));
    }, params.stallTimeoutMs);
  };
  const retryableRead = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (error) {
      if (params.signal?.aborted) throw abortReason(params.signal, error);
      if (isStallAbort(error, stalled)) {
        throw new RetryableFailure(`the download stalled for ${params.stallTimeoutMs} ms`, { cause: error });
      }
      throw new RetryableFailure(`network error while reading the archive: ${errorMessage(error)}`, { cause: error });
    }
  };
  try {
    resetStallTimer();
    const headers: Record<string, string> = { "accept-encoding": "identity" };
    const requestedRange = params.offset > 0 && params.etag !== null;
    if (requestedRange && params.etag !== null) {
      headers["range"] = `bytes=${params.offset}-`;
      headers["if-range"] = params.etag;
    }
    let response: Response;
    try {
      response = await params.fetchImpl(params.url, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (error) {
      if (params.signal?.aborted) throw abortReason(params.signal, error);
      if (isStallAbort(error, stalled)) {
        throw new RetryableFailure(`the download stalled for ${params.stallTimeoutMs} ms`, { cause: error });
      }
      throw new RetryableFailure(`network error: ${errorMessage(error)}`, { cause: error });
    }
    resetStallTimer();
    const status = response.status;
    if (status >= 300 && status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new PinnedBrowserError(
        "redirect-refused",
        `Refusing an HTTP ${status} redirect while downloading the pinned browser from its fixed address`,
      );
    }
    if (status === 416) {
      await response.body?.cancel().catch(() => undefined);
      throw new RestartFailure("The server rejected the resume range with HTTP 416");
    }
    if (status !== 200 && status !== 206) {
      await response.body?.cancel().catch(() => undefined);
      if (status === 408 || status === 429 || status >= 500) throw new RetryableFailure(`HTTP ${status}`);
      throw new PinnedBrowserError("download-failed", `Downloading the pinned browser failed with HTTP ${status}`);
    }
    let startOffset: number;
    let expectedBytes: number;
    let resumed: boolean;
    if (status === 200) {
      if (params.offset > 0) {
        await removeFiles([params.partPath, params.etagPath]);
        params.onBytes?.(0, false);
      }
      startOffset = 0;
      expectedBytes = params.bytes;
      resumed = false;
      handle = await open(params.partPath, "w", 0o600);
      const etag = response.headers.get("etag");
      if (etag !== null && etag !== "") await writeFile(params.etagPath, etag, { mode: 0o600 });
      else await removeFiles([params.etagPath]);
    } else {
      if (!requestedRange || params.etag === null) {
        await response.body?.cancel().catch(() => undefined);
        throw new PinnedBrowserError(
          "download-failed",
          "The server answered HTTP 206 to a request that did not ask for a range",
        );
      }
      const range = parseContentRange(response.headers.get("content-range"));
      const responseEtag = response.headers.get("etag");
      if (
        range === null ||
        range.start !== params.offset ||
        range.total !== params.bytes ||
        range.end < range.start ||
        range.end >= range.total ||
        responseEtag !== params.etag
      ) {
        await response.body?.cancel().catch(() => undefined);
        throw new RestartFailure("The server's partial response did not match the saved range or ETag");
      }
      startOffset = params.offset;
      expectedBytes = range.end - range.start + 1;
      resumed = true;
      handle = await open(params.partPath, "a", 0o600);
      const opened = await handle.stat();
      if (opened.size !== params.offset) {
        await handle.close();
        handle = undefined;
        throw new RestartFailure("The partial file changed while resuming");
      }
    }
    const body = response.body;
    if (body === null) throw new RetryableFailure("The response had no body");
    reader = body.getReader();
    let written = 0;
    for (;;) {
      throwIfAborted(params.signal);
      resetStallTimer();
      const result = await retryableRead(() => {
        if (reader === undefined) throw new Error("The response reader is closed");
        return reader.read();
      });
      if (result.done) break;
      const chunk = result.value;
      if (chunk === undefined) throw new RetryableFailure("The response body ended without data");
      if (startOffset + written + chunk.byteLength > params.bytes) {
        await reader.cancel().catch(() => undefined);
        reader = undefined;
        if (handle !== undefined) {
          await handle.close();
          handle = undefined;
        }
        await removeFiles([params.partPath, params.etagPath]);
        throw new PinnedBrowserError(
          "verification-failed",
          `The downloaded archive is larger than the expected ${params.bytes} bytes; the archive was removed.`,
        );
      }
      if (handle === undefined) throw new Error("The download file handle is closed");
      await writeAll(handle, chunk);
      written += chunk.byteLength;
      params.onAdded(chunk.byteLength);
      params.onBytes?.(startOffset + written, resumed);
      throwIfAborted(params.signal);
    }
    if (written < expectedBytes) {
      throw new RetryableFailure(`The connection closed after ${startOffset + written} of ${params.bytes} bytes`);
    }
    return { resumed };
  } catch (error) {
    if (params.signal?.aborted) throw abortReason(params.signal, error);
    if (stalled) throw new RetryableFailure(`the download stalled for ${params.stallTimeoutMs} ms`, { cause: error });
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    params.signal?.removeEventListener("abort", abortFromOuter);
    if (reader !== undefined) await reader.cancel().catch(() => undefined);
    if (handle !== undefined) await handle.close().catch(() => undefined);
  }
}
