import { execFile } from "node:child_process";
import { PinnedBrowserError, abortReason, errorMessage } from "./pinned-browser-errors.ts";
import { windowsSystemTool } from "./owner-only.ts";
import { extractZipPlan } from "./pinned-browser-zip-extract.ts";
import { planZipArchive } from "./pinned-browser-zip-plan.ts";

export type CommandRunner = (
  file: string,
  args: readonly string[],
  options: { readonly signal?: AbortSignal | undefined; readonly windowsHide: boolean },
) => Promise<void>;

export interface UnpackArchiveOptions {
  readonly archivePath: string;
  readonly targetDir: string;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly run?: CommandRunner | undefined;
}

function defaultRunCommand(
  file: string,
  args: readonly string[],
  options: { readonly signal?: AbortSignal | undefined; readonly windowsHide: boolean },
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        windowsHide: options.windowsHide,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
      (error, stdout, stderr) => {
        void stdout;
        if (error === null) {
          resolve();
          return;
        }
        if (options.signal?.aborted) {
          reject(abortReason(options.signal, error));
          return;
        }
        const detail = typeof stderr === "string" && stderr.trim() !== "" ? stderr.trim() : error.message;
        reject(new Error(detail, { cause: error }));
      },
    );
  });
}

async function runUnpackCommand(
  run: CommandRunner,
  file: string,
  args: readonly string[],
  options: UnpackArchiveOptions,
): Promise<void> {
  try {
    await run(file, args, {
      windowsHide: true,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (options.signal?.aborted) throw abortReason(options.signal, error);
    if (error instanceof PinnedBrowserError) throw error;
    throw new PinnedBrowserError(
      "unpack-failed",
      `Unpacking the pinned browser failed with ${file}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

export async function unpackPinnedBrowserArchive(options: UnpackArchiveOptions): Promise<void> {
  const platform = options.platform ?? process.platform;
  const plan = await planZipArchive(options.archivePath);
  if (platform === "darwin") {
    await runUnpackCommand(
      options.run ?? defaultRunCommand,
      "/usr/bin/ditto",
      ["-x", "-k", options.archivePath, options.targetDir],
      options,
    );
    return;
  }
  if (platform === "win32") {
    const env = options.env ?? process.env;
    await runUnpackCommand(
      options.run ?? defaultRunCommand,
      windowsSystemTool("tar.exe", env),
      ["-xf", options.archivePath, "-C", options.targetDir],
      options,
    );
    return;
  }
  await extractZipPlan(
    options.archivePath,
    options.targetDir,
    plan,
    options.signal === undefined ? {} : { signal: options.signal },
  );
}
