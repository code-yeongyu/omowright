import { PinnedBrowserError } from "./pinned-browser-errors.ts";

export type PinnedBrowserPlatform = "mac-arm64" | "mac-x64" | "linux64" | "win64";

export interface PinnedBrowserTarget {
  readonly platform: PinnedBrowserPlatform;
  readonly version: string;
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly unpackedBytes: number;
  readonly executable: string;
}

const PINNED_BROWSER_VERSION = "159.0.8154.112";
const PINNED_BROWSER_BASE_URL = `https://storage.googleapis.com/chrome-for-testing-public/${PINNED_BROWSER_VERSION}/`;
const SUPPORTED_PLATFORMS = "mac-arm64, mac-x64, linux64, win64";

type TargetSpec = Omit<PinnedBrowserTarget, "platform" | "version">;

const TARGETS: Readonly<Record<PinnedBrowserPlatform, TargetSpec>> = {
  "mac-arm64": {
    url: `${PINNED_BROWSER_BASE_URL}mac-arm64/chrome-mac-arm64.zip`,
    bytes: 201_509_367,
    sha256: "5e17989f49537c43cc79c976d395f59fdae24d3e5c819922fd7ead662d9ad743",
    unpackedBytes: 395_011_977,
    executable: "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  },
  "mac-x64": {
    url: `${PINNED_BROWSER_BASE_URL}mac-x64/chrome-mac-x64.zip`,
    bytes: 213_195_981,
    sha256: "01d22a50096e9d46979845ec0b71ae54c2bc13334a474575ef7c7bd3f6c3a2dd",
    unpackedBytes: 405_720_593,
    executable: "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  },
  linux64: {
    url: `${PINNED_BROWSER_BASE_URL}linux64/chrome-linux64.zip`,
    bytes: 209_036_698,
    sha256: "6b10f4a9d82f26bff4c2ad4884f3ff955245de7cd8c9ec0745eee485fdd2f4eb",
    unpackedBytes: 432_772_500,
    executable: "chrome-linux64/chrome",
  },
  win64: {
    url: `${PINNED_BROWSER_BASE_URL}win64/chrome-win64.zip`,
    bytes: 218_390_088,
    sha256: "15213afbf51b58d415731ad42d53fac7e2151b534c4325c2b14c5899e9ca9f31",
    unpackedBytes: 476_170_167,
    executable: "chrome-win64/chrome.exe",
  },
};

function platformKey(platform: NodeJS.Platform, arch: string): PinnedBrowserPlatform | null {
  if (platform === "darwin" && arch === "arm64") return "mac-arm64";
  if (platform === "darwin" && arch === "x64") return "mac-x64";
  if (platform === "linux" && arch === "x64") return "linux64";
  if (platform === "win32" && arch === "x64") return "win64";
  return null;
}

export function resolvePinnedBrowserTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PinnedBrowserTarget {
  const key = platformKey(platform, arch);
  if (key === null) {
    throw new PinnedBrowserError(
      "unsupported-platform",
      `Chrome for Testing ${PINNED_BROWSER_VERSION} has no pinned build for ${platform}-${arch}; supported platforms are ${SUPPORTED_PLATFORMS}`,
    );
  }
  return { platform: key, version: PINNED_BROWSER_VERSION, ...TARGETS[key] };
}
