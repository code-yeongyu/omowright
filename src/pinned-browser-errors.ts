export type PinnedBrowserErrorCode =
  | "unsupported-platform"
  | "insufficient-space"
  | "download-failed"
  | "redirect-refused"
  | "verification-failed"
  | "unsafe-archive"
  | "unpack-failed"
  | "incomplete-install";

export class PinnedBrowserError extends Error {
  override readonly name = "PinnedBrowserError";
  readonly code: PinnedBrowserErrorCode;

  constructor(code: PinnedBrowserErrorCode, message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function abortReason(signal: AbortSignal | undefined, fallback?: unknown): unknown {
  if (signal?.reason !== undefined) return signal.reason;
  return fallback ?? new DOMException("The operation was aborted.", "AbortError");
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortReason(signal);
}
