import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PipeCdpClient, connectPipe, hostAppBrowser, launchAppBrowser } from "../src/index.ts";
import { appReadinessTimeoutMs } from "../src/app-browser.ts";
import { pipePlatformCapability } from "../src/internal-capability.ts";
import { fakeBrowserWrapper, recordingBrowserWrapper } from "./fixtures/browser-wrapper.ts";
import { readEvents, waitFor } from "./fixtures/browser-lifecycle.ts";

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omowright-macos-app-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function pageServer(t: { after(fn: () => void | Promise<void>): void }): Promise<string> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>app-profile</title><p>made-up page</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  assert.ok(address !== null && typeof address === "object", "the test server listens on a TCP port");
  return `http://127.0.0.1:${address.port}/`;
}

const posixOnly = { skip: process.platform === "win32" && "needs a POSIX executable wrapper" };

test("connectPipe on macOS refuses caller-owned profiles and keychain switches", async () => {
  const missing = "/nonexistent/omowright-test-browser";
  const callers = [
    { profileDir: "/caller/profile" },
    { userDataDir: "/caller/profile" },
    { profileName: "work" },
    { browserArgs: ["--user-data-dir=/caller/profile"] },
    { browserArgs: ["--profile-directory=Default"] },
    { browserArgs: ["--profile=Default"] },
    { browserArgs: ["--use-mock-keychain"] },
    // Naming another system does not open the profile rule.
    { platform: "linux", browserArgs: ["--user-data-dir=/caller/profile"] },
  ];
  for (const caller of callers) {
    await assert.rejects(connectPipe({ browserPath: missing, [pipePlatformCapability]: "darwin", ...caller }), {
      name: "TypeError",
      message: "Managed Chromium owns its disposable profile and keychain switches",
    });
  }
});

test("an ordinary macOS pipe launch uses a removable 0700 throwaway profile", posixOnly, async (t) => {
  const root = tempDir(t);
  const logPath = path.join(root, "argv.log");
  const envLogPath = path.join(root, "env.log");
  const wrapper = fakeBrowserWrapper(root, logPath, envLogPath);
  const client = new PipeCdpClient({
    browserPath: wrapper,
    [pipePlatformCapability]: "darwin",
    browserArgs: ["--headless"],
    spawnOptions: { env: { ...process.env, FAKE_ON_CLOSE: "exit" } },
  });
  try {
    await client.ensureConnected();
    await waitFor(() => existsSync(logPath), 2_000);
    assert.equal(readFileSync(envLogPath, "utf8").trim(), "");
    const args = readFileSync(logPath, "utf8").trim().split("\n");
    const profileArg = args.find((arg) => arg.startsWith("--user-data-dir="));
    assert.ok(profileArg, "managed launch gave the browser a throwaway profile");
    const profile = profileArg.slice("--user-data-dir=".length);
    assert.equal(statSync(profile).mode & 0o777, 0o700);
    assert.equal(args.filter((arg) => arg.startsWith("--user-data-dir=")).length, 1);
    assert.equal(args.filter((arg) => arg === "--use-mock-keychain").length, 1);
    await client.close();
    await waitFor(() => !existsSync(profile), 3_000);
  } finally {
    await client.close();
  }
});

test(
  "macOS launchAppBrowser returns a page, adds one mock-keychain switch, and keeps a named profile",
  { skip: (!process.env["SHELL_BIN"] || process.platform === "win32") && "needs SHELL_BIN and a POSIX wrapper" },
  async (t) => {
    const bin = process.env["SHELL_BIN"];
    assert.ok(bin);
    const root = tempDir(t);
    const state = path.join(root, "state");
    const logPath = path.join(root, "argv.log");
    const envLogPath = path.join(root, "env.log");
    const browser = recordingBrowserWrapper(root, logPath, bin, envLogPath);
    const profile = path.join(state, "profiles", "mac", "profile");
    const crashpad = path.join(state, "profiles", "mac", "crashpad");
    const url = await pageServer(t);
    const open = () =>
      launchAppBrowser({
        dir: state,
        profileName: "mac",
        browserPath: browser,
        headless: true,
        platform: "darwin",
        url,
      });
    let app = await open();
    try {
      await waitFor(() => existsSync(logPath), 2_000);
      assert.equal(readFileSync(envLogPath, "utf8").trim(), crashpad);
      assert.equal(statSync(crashpad).mode & 0o777, 0o700);
      const args = readFileSync(logPath, "utf8").trim().split("\n");
      assert.equal(args.filter((arg) => arg === "--use-mock-keychain").length, 1);
      assert.ok(args.includes(`--user-data-dir=${profile}`));
      assert.equal(args.filter((arg) => arg.startsWith("--user-data-dir=")).length, 1);
      assert.equal(statSync(profile).mode & 0o777, 0o700);
      assert.equal(await app.page.title(), "app-profile");
      await app.page.evaluate(() => localStorage.setItem("profile-check", "kept"));
      writeFileSync(path.join(profile, "own-file"), "kept");
    } finally {
      await app.close();
    }
    app = await open();
    try {
      assert.equal(await app.page.title(), "app-profile");
      assert.equal(await app.page.evaluate(() => localStorage.getItem("profile-check")), "kept");
      assert.equal(readFileSync(path.join(profile, "own-file"), "utf8"), "kept");
    } finally {
      await app.close();
    }
    assert.ok(existsSync(profile));
  },
);

test(
  "macOS launchAppBrowser adds one mock-keychain switch in headed mode too",
  { skip: (!process.env["SHELL_BIN"] || process.platform === "win32") && "needs SHELL_BIN and a POSIX wrapper" },
  async (t) => {
    const bin = process.env["SHELL_BIN"];
    assert.ok(bin);
    const root = tempDir(t);
    const state = path.join(root, "state");
    const logPath = path.join(root, "argv.log");
    const envLogPath = path.join(root, "env.log");
    const browser = recordingBrowserWrapper(root, logPath, bin, envLogPath);
    const crashpad = path.join(state, "profiles", "mac-headed", "crashpad");
    const app = await launchAppBrowser({
      dir: state,
      profileName: "mac-headed",
      browserPath: browser,
      headless: false,
      browserArgs: ["--headless"],
      platform: "darwin",
      url: await pageServer(t),
    });
    try {
      await waitFor(() => existsSync(logPath), 2_000);
      assert.equal(readFileSync(envLogPath, "utf8").trim(), crashpad);
      const args = readFileSync(logPath, "utf8").trim().split("\n");
      assert.equal(args.filter((arg) => arg === "--use-mock-keychain").length, 1);
      assert.equal(args.filter((arg) => arg === "--headless").length, 1);
      assert.equal(await app.page.title(), "app-profile");
    } finally {
      await app.close();
    }
  },
);

test(
  "macOS hostAppBrowser adds --use-mock-keychain once, including a caller-supplied switch, headed and headless",
  posixOnly,
  async (t) => {
    for (const headless of [true, false]) {
      for (const browserArgs of [[], ["--use-mock-keychain"], ["--use-mock-keychain", "--use-mock-keychain"]]) {
        const root = tempDir(t);
        const logPath = path.join(root, "argv.log");
        const envLogPath = path.join(root, "env.log");
        const wrapper = fakeBrowserWrapper(root, logPath, envLogPath);
        const state = path.join(root, "state");
        const profile = path.join(state, "profiles", "mac", "profile");
        const crashpad = path.join(state, "profiles", "mac", "crashpad");
        const hosted = await hostAppBrowser({
          dir: state,
          profileName: "mac",
          browserPath: wrapper,
          platform: "darwin",
          headless,
          browserArgs,
          env: { ...process.env, FAKE_ON_CLOSE: "exit" },
        });
        try {
          await waitFor(() => existsSync(logPath), 2_000);
          const args = readFileSync(logPath, "utf8").trim().split("\n");
          assert.equal(args.filter((arg) => arg === "--use-mock-keychain").length, 1);
          assert.ok(args.includes(`--user-data-dir=${profile}`));
          assert.equal(args.filter((arg) => arg.startsWith("--user-data-dir=")).length, 1);
          assert.equal(statSync(profile).mode & 0o777, 0o700);
          assert.equal(readFileSync(envLogPath, "utf8").trim(), crashpad);
          assert.equal(statSync(crashpad).mode & 0o777, 0o700);
        } finally {
          await hosted.close();
        }
        assert.ok(existsSync(profile));
      }
    }
  },
);

test("non-macOS application profiles do not set the macOS crash dump location", posixOnly, async (t) => {
  for (const platform of ["linux", "win32"] as const) {
    const root = tempDir(t);
    const logPath = path.join(root, "argv.log");
    const envLogPath = path.join(root, "env.log");
    const wrapper = fakeBrowserWrapper(root, logPath, envLogPath);
    const state = path.join(root, "state");
    const hosted = await hostAppBrowser({
      dir: state,
      profileName: "other",
      browserPath: wrapper,
      platform,
      headless: true,
      env: { ...process.env, FAKE_ON_CLOSE: "exit" },
    });
    try {
      await waitFor(() => existsSync(logPath), 2_000);
      assert.equal(readFileSync(envLogPath, "utf8").trim(), "");
      assert.equal(existsSync(path.join(state, "profiles", "other", "crashpad")), false);
    } finally {
      await hosted.close();
    }
  }
});

test("hostAppBrowser close waits for Browser.close to exit before signaling", posixOnly, async (t) => {
  const root = tempDir(t);
  const logPath = path.join(root, "signals.log");
  const wrapper = fakeBrowserWrapper(root);
  const hosted = await hostAppBrowser({
    dir: path.join(root, "state"),
    profileName: "close",
    browserPath: wrapper,
    headless: true,
    env: {
      ...process.env,
      FAKE_SIGNAL_LOG: logPath,
      FAKE_ON_TERM: "ignore",
      FAKE_ON_CLOSE: "exit",
      FAKE_CLOSE_EXIT_MS: "500",
    },
  });
  try {
    await hosted.close();
    await hosted.exited;
    const events = readEvents(logPath);
    assert.ok(
      events.some((entry) => entry.event === "CLOSE"),
      "browser was asked to quit over its pipe",
    );
    assert.ok(
      !events.some((entry) => entry.event === "TERM"),
      "close() signaled a browser that was still exiting on Browser.close",
    );
  } finally {
    await hosted.close().catch(() => {});
  }
});

test(
  "an app launch on macOS allows 60 s for the first start, and a caller's own limit counts",
  posixOnly,
  async (t) => {
    assert.equal(appReadinessTimeoutMs("darwin"), 60_000);
    assert.equal(appReadinessTimeoutMs("linux"), undefined);
    const root = tempDir(t);
    const silent = path.join(root, "silent-browser");
    writeFileSync(silent, "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
    await assert.rejects(
      launchAppBrowser({ dir: root, headless: true, platform: "darwin", browserPath: silent, readinessTimeoutMs: 100 }),
      /did not become ready/,
    );
  },
);
