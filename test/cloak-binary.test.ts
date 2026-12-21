import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { findCloakBrowserPath } from "../src/index.ts";
import { removeTreeSync } from "./fixtures/remove-tree.ts";

// Platform contract with CloakBrowser's own installer (its `get_binary_path`): where the executable sits
// inside `chromium-<version>/`. Stated here independently of the code under test (#462).
const INSTALLED_EXECUTABLE: Readonly<Record<string, readonly string[]>> = {
  darwin: ["Chromium.app", "Contents", "MacOS", "Chromium"],
  win32: ["chrome.exe"],
};
const executable = INSTALLED_EXECUTABLE[process.platform] ?? ["chrome"];

function withBrowserRoot(builds: readonly string[], run: (browserRoot: string) => void) {
  const browserRoot = mkdtempSync(path.join(tmpdir(), "omowright-cloak-root-"));
  try {
    for (const build of builds) {
      const binary = path.join(browserRoot, build, ...executable);
      mkdirSync(path.dirname(binary), { recursive: true });
      writeFileSync(binary, "");
    }
    run(browserRoot);
  } finally {
    removeTreeSync(browserRoot);
  }
}

test("findCloakBrowserPath finds the executable where CloakBrowser installs it on this platform", () => {
  withBrowserRoot(["chromium-146.0.7680.177.5"], (browserRoot) => {
    assert.equal(
      findCloakBrowserPath({ browserRoot }),
      path.join(browserRoot, "chromium-146.0.7680.177.5", ...executable),
    );
  });
});

test("findCloakBrowserPath picks the newest build by version number, not by text order", () => {
  withBrowserRoot(["chromium-146.0.7680.177.5", "chromium-146.0.7680.177.10"], (browserRoot) => {
    assert.equal(
      findCloakBrowserPath({ browserRoot }),
      path.join(browserRoot, "chromium-146.0.7680.177.10", ...executable),
    );
  });
});

test("findCloakBrowserPath skips a newer build directory that holds no executable", () => {
  withBrowserRoot(["chromium-145.0.7632.109.2"], (browserRoot) => {
    mkdirSync(path.join(browserRoot, "chromium-146.0.7680.177.5"));
    assert.equal(
      findCloakBrowserPath({ browserRoot }),
      path.join(browserRoot, "chromium-145.0.7632.109.2", ...executable),
    );
  });
});
