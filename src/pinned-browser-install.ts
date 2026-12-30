import { randomUUID } from "node:crypto";
import { mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleepTimer } from "node:timers/promises";
import { withLock } from "./instance-lock.ts";
import { restrictToOwner } from "./owner-only.ts";
import { DEFAULT_RETRY_POLICY, downloadArchive } from "./pinned-browser-download.ts";
import type { RetryPolicy } from "./pinned-browser-download.ts";
import type { FetchLike } from "./pinned-browser-download-attempt.ts";
import { PinnedBrowserError, throwIfAborted } from "./pinned-browser-errors.ts";
import { existsAsFile, pathExists, removeFiles, removeTree, statOrNull } from "./pinned-browser-fs.ts";
import type { PinnedBrowserTarget } from "./pinned-browser-manifest.ts";
import { PROGRESS_INTERVAL_MS, createProgressEmitter } from "./pinned-browser-progress.ts";
import type { ProgressEmitter } from "./pinned-browser-progress.ts";
import {
  checkDiskSpace,
  defaultFreeSpace,
  pinnedBrowserLayout,
  prepareDirectories,
  removeArchiveFiles,
  verifyArchive,
} from "./pinned-browser-storage.ts";
import type { PinnedBrowserLayout } from "./pinned-browser-storage.ts";
import type { EnsurePinnedBrowserOptions, PinnedBrowser } from "./pinned-browser-types.ts";
import { unpackPinnedBrowserArchive } from "./pinned-browser-unpack.ts";
import type { CommandRunner } from "./pinned-browser-unpack.ts";

export interface PinnedBrowserRuntime {
  readonly target: PinnedBrowserTarget;
  readonly platform?: NodeJS.Platform | undefined;
  readonly freeSpace?: ((dir: string) => Promise<number | undefined>) | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly fetch?: FetchLike | undefined;
  readonly retry?: Partial<RetryPolicy> | undefined;
  readonly stallTimeoutMs?: number | undefined;
  readonly progressIntervalMs?: number | undefined;
  readonly run?: CommandRunner | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly lockTimeoutMs?: number | undefined;
}

interface InstallParams {
  readonly options: EnsurePinnedBrowserOptions;
  readonly runtime: PinnedBrowserRuntime;
  readonly target: PinnedBrowserTarget;
  readonly platform: NodeJS.Platform;
  readonly layout: PinnedBrowserLayout;
  readonly progress: ProgressEmitter;
  readonly retry: RetryPolicy;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    throwIfAborted(signal);
    return Promise.resolve();
  }
  return sleepTimer(ms, undefined, signal === undefined ? {} : { signal });
}

function incompleteInstallError(layout: PinnedBrowserLayout): PinnedBrowserError {
  return new PinnedBrowserError(
    "incomplete-install",
    `The pinned browser directory exists but its executable is missing: ${layout.finalDir}; remove it and try again`,
  );
}

async function installLocked(params: InstallParams): Promise<PinnedBrowser> {
  const { options, runtime, target, platform, layout, progress, retry, sleep } = params;
  const signal = options.signal;
  throwIfAborted(signal);
  if ((await pathExists(layout.finalDir)) && !(await existsAsFile(layout.executablePath))) {
    throw incompleteInstallError(layout);
  }
  await checkDiskSpace(layout, target, runtime.freeSpace ?? defaultFreeSpace);
  let resumed: boolean;
  const partial = await statOrNull(layout.partPath);
  if (partial !== null && partial.size === target.bytes) {
    resumed = true;
    progress.phase("checking", target.bytes, resumed);
    await verifyArchive(layout, target, signal);
  } else {
    const downloaded = await downloadArchive({
      url: target.url,
      bytes: target.bytes,
      partPath: layout.partPath,
      etagPath: layout.etagPath,
      signal,
      onBytes: (received, isResumed) => progress.downloading(received, isResumed),
      fetch: runtime.fetch,
      sleep,
      stallTimeoutMs: runtime.stallTimeoutMs,
      retry,
    });
    resumed = downloaded.resumed;
    progress.phase("checking", target.bytes, resumed);
    await verifyArchive(layout, target, signal);
  }
  throwIfAborted(signal);
  progress.phase("unpacking", target.bytes, resumed);
  const stagingDir = `${layout.stagingPrefix}${randomUUID()}`;
  await mkdir(stagingDir, { mode: 0o700 });
  let renamed = false;
  try {
    await restrictToOwner(stagingDir, "directory");
    await unpackPinnedBrowserArchive({
      archivePath: layout.partPath,
      targetDir: stagingDir,
      platform,
      env: runtime.env,
      signal,
      run: runtime.run,
    });
    throwIfAborted(signal);
    const stagedExecutable = path.join(stagingDir, ...target.executable.split("/"));
    if (!(await existsAsFile(stagedExecutable))) {
      throw new PinnedBrowserError(
        "unpack-failed",
        `The archive did not contain the pinned browser executable at ${target.executable}`,
      );
    }
    await restrictToOwner(stagingDir, "directory");
    if (await pathExists(layout.finalDir)) {
      if (!(await existsAsFile(layout.executablePath))) throw incompleteInstallError(layout);
    } else {
      await rename(stagingDir, layout.finalDir);
      renamed = true;
    }
  } catch (error) {
    if (!renamed) await removeTree(stagingDir);
    throw error;
  }
  if (!renamed) await removeTree(stagingDir);
  await removeArchiveFiles(layout);
  progress.phase("done", target.bytes, resumed);
  return { path: layout.executablePath, version: target.version };
}

export async function installPinnedBrowser(
  options: EnsurePinnedBrowserOptions,
  runtime: PinnedBrowserRuntime,
): Promise<PinnedBrowser> {
  const { target } = runtime;
  const platform = runtime.platform ?? process.platform;
  const layout = pinnedBrowserLayout(options.dir, target);
  const now = runtime.now ?? (() => performance.now());
  const progress = createProgressEmitter(options.onProgress, {
    version: target.version,
    total: target.bytes,
    now,
    intervalMs: runtime.progressIntervalMs ?? PROGRESS_INTERVAL_MS,
  });
  const signal = options.signal;
  const retry: RetryPolicy = {
    maxAttempts: runtime.retry?.maxAttempts ?? DEFAULT_RETRY_POLICY.maxAttempts,
    maxTotalAttempts: runtime.retry?.maxTotalAttempts ?? DEFAULT_RETRY_POLICY.maxTotalAttempts,
    baseDelayMs: runtime.retry?.baseDelayMs ?? DEFAULT_RETRY_POLICY.baseDelayMs,
    maxDelayMs: runtime.retry?.maxDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs,
  };
  const sleep = runtime.sleep ?? defaultSleep;
  const installed = async (): Promise<PinnedBrowser> => {
    await removeFiles([layout.partPath, layout.etagPath]).catch(() => undefined);
    progress.phase("done", target.bytes, false);
    return { path: layout.executablePath, version: target.version };
  };
  throwIfAborted(signal);
  if (await existsAsFile(layout.executablePath)) return await installed();
  await prepareDirectories(layout);
  const lockTimeoutMs = runtime.lockTimeoutMs ?? 200;
  for (;;) {
    throwIfAborted(signal);
    if (await existsAsFile(layout.executablePath)) return await installed();
    try {
      return await withLock(layout.lockPath, { timeoutMs: lockTimeoutMs }, async () => {
        throwIfAborted(signal);
        if (await existsAsFile(layout.executablePath)) return installed();
        return await installLocked({ options, runtime, target, platform, layout, progress, retry, sleep });
      });
    } catch (error) {
      if (error instanceof Error && error.message === `timed out waiting for instance lock ${layout.lockPath}`) {
        continue;
      }
      throw error;
    }
  }
}
