export type PinnedBrowserPhase = "downloading" | "checking" | "unpacking" | "done";

export interface PinnedBrowserProgress {
  /** The fixed product this package installs. */
  readonly product: "chrome-for-testing";
  readonly version: string;
  readonly phase: PinnedBrowserPhase;
  /** Bytes of the archive on disk so far; equals `total` once downloading has finished. */
  readonly received: number;
  readonly total: number;
  /** True while bytes from a saved partial download are being reused. */
  readonly resumed: boolean;
}

export interface EnsurePinnedBrowserOptions {
  /** Private directory for the pinned browser and its resumable download state. Created with mode 0700. */
  readonly dir: string;
  readonly onProgress?: ((progress: PinnedBrowserProgress) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface PinnedBrowser {
  /** Executable to pass as `browserPath` to `launchAppBrowser` or `hostAppBrowser`. */
  readonly path: string;
  readonly version: string;
}
