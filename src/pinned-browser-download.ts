import { readFile } from "node:fs/promises";
import { setTimeout as sleepTimer } from "node:timers/promises";
import { RestartFailure, RetryableFailure, runAttempt } from "./pinned-browser-download-attempt.ts";
import type { FetchLike } from "./pinned-browser-download-attempt.ts";
import { PinnedBrowserError, abortReason, throwIfAborted } from "./pinned-browser-errors.ts";
import { isMissing, removeFiles, statOrNull } from "./pinned-browser-fs.ts";

export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly maxTotalAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 5,
  maxTotalAttempts: 100,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
};

const DEFAULT_STALL_TIMEOUT_MS = 45_000;
const MAX_RESTARTS = 3;

export interface DownloadArchiveOptions {
  readonly url: string;
  readonly bytes: number;
  readonly partPath: string;
  readonly etagPath: string;
  readonly signal?: AbortSignal | undefined;
  readonly onBytes?: ((received: number, resumed: boolean) => void) | undefined;
  readonly fetch?: FetchLike | undefined;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly stallTimeoutMs?: number | undefined;
  readonly retry?: Partial<RetryPolicy> | undefined;
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    throwIfAborted(signal);
    return;
  }
  await sleepTimer(ms, undefined, signal === undefined ? {} : { signal });
}

async function readStoredEtag(etagPath: string): Promise<string | null> {
  try {
    const text = await readFile(etagPath, "utf8");
    return text === "" ? null : text;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function inspectPartial(
  partPath: string,
  etagPath: string,
  bytes: number,
): Promise<{ offset: number; etag: string | null }> {
  const info = await statOrNull(partPath);
  if (info === null || info.size === 0) return { offset: 0, etag: null };
  if (info.size > bytes) {
    await removeFiles([partPath, etagPath]);
    return { offset: 0, etag: null };
  }
  const etag = await readStoredEtag(etagPath);
  if (etag === null) {
    await removeFiles([partPath, etagPath]);
    return { offset: 0, etag: null };
  }
  return { offset: info.size, etag };
}

export async function downloadArchive(options: DownloadArchiveOptions): Promise<{ resumed: boolean }> {
  const { url, bytes, partPath, etagPath, signal, onBytes } = options;
  const fetchImpl = options.fetch ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  const retry: RetryPolicy = {
    maxAttempts: options.retry?.maxAttempts ?? DEFAULT_RETRY_POLICY.maxAttempts,
    maxTotalAttempts: options.retry?.maxTotalAttempts ?? DEFAULT_RETRY_POLICY.maxTotalAttempts,
    baseDelayMs: options.retry?.baseDelayMs ?? DEFAULT_RETRY_POLICY.baseDelayMs,
    maxDelayMs: options.retry?.maxDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs,
  };
  const complete = await statOrNull(partPath);
  if (complete !== null && complete.size === bytes) return { resumed: true };
  if (complete !== null && complete.size > bytes) await removeFiles([partPath, etagPath]);
  const initial = await inspectPartial(partPath, etagPath, bytes);
  onBytes?.(initial.offset, initial.offset > 0);
  let restarts = 0;
  let totalAttempts = 0;
  let consecutiveFailures = 0;
  let lastResumed = false;
  for (;;) {
    throwIfAborted(signal);
    const partial = await inspectPartial(partPath, etagPath, bytes);
    if (partial.offset === bytes) return { resumed: lastResumed || partial.offset > 0 };
    if (totalAttempts >= retry.maxTotalAttempts) {
      throw new PinnedBrowserError(
        "download-failed",
        `Downloading the pinned browser failed after ${totalAttempts} attempts`,
      );
    }
    totalAttempts += 1;
    let added = 0;
    try {
      const result = await runAttempt({
        url,
        bytes,
        partPath,
        etagPath,
        offset: partial.offset,
        etag: partial.etag,
        fetchImpl,
        stallTimeoutMs,
        signal,
        onBytes,
        onAdded: (count) => {
          added += count;
        },
      });
      lastResumed = result.resumed;
      const after = await statOrNull(partPath);
      if (after !== null && after.size === bytes) return { resumed: result.resumed };
      if (after !== null && after.size > bytes) {
        await removeFiles([partPath, etagPath]);
        throw new PinnedBrowserError(
          "verification-failed",
          `The downloaded archive is larger than the expected ${bytes} bytes; the archive was removed.`,
        );
      }
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal, error);
      if (error instanceof RestartFailure) {
        restarts += 1;
        await removeFiles([partPath, etagPath]);
        onBytes?.(0, false);
        if (restarts > MAX_RESTARTS) {
          throw new PinnedBrowserError(
            "download-failed",
            `The archive kept changing while downloading (${error.message}); stopped after ${restarts} restarts`,
            { cause: error },
          );
        }
        continue;
      }
      if (error instanceof RetryableFailure) {
        if (added > 0) consecutiveFailures = 0;
        else consecutiveFailures += 1;
        if (consecutiveFailures >= retry.maxAttempts || totalAttempts >= retry.maxTotalAttempts) {
          throw new PinnedBrowserError(
            "download-failed",
            `Downloading the pinned browser failed after ${totalAttempts} attempts: ${error.message}`,
            { cause: error },
          );
        }
        const exponent = added > 0 ? 0 : Math.max(0, consecutiveFailures - 1);
        const delay = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** exponent);
        await sleep(delay, signal);
        continue;
      }
      throw error;
    }
  }
}
