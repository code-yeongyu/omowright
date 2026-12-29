import { installPinnedBrowser } from "./pinned-browser-install.ts";
import { resolvePinnedBrowserTarget } from "./pinned-browser-manifest.ts";
import type { EnsurePinnedBrowserOptions, PinnedBrowser } from "./pinned-browser-types.ts";

export type {
  EnsurePinnedBrowserOptions,
  PinnedBrowser,
  PinnedBrowserPhase,
  PinnedBrowserProgress,
} from "./pinned-browser-types.ts";

/**
 * Installs or reuses the package's pinned Chrome for Testing build under `dir` and returns its executable path
 * and version. An existing complete install returns without network access. Partial downloads resume with HTTP
 * Range and ETag validation, and the archive's size and SHA-256 are verified before it is unpacked.
 */
export async function ensurePinnedBrowser(options: EnsurePinnedBrowserOptions): Promise<PinnedBrowser> {
  return installPinnedBrowser(options, { target: resolvePinnedBrowserTarget() });
}
