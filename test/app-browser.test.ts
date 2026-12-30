import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  WEB_SCHEMES,
  appBrowserPrerequisites,
  blockExternalApps,
  hostAppBrowser,
  launchAppBrowser,
} from "../src/index.ts";
import { startSnoopServer } from "./fixtures/snoop-server.ts";
import { verifyAppResource } from "./fixtures/app-resource.ts";

const skip = !process.env["SHELL_BIN"] && "SHELL_BIN is required";

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omowright-app-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const prefsOf = (profile: string): unknown =>
  JSON.parse(readFileSync(path.join(profile, "Default", "Preferences"), "utf8"));

// Profile contract: the block is merged into a used profile's Preferences and replaces unreadable ones.
test("blockExternalApps keeps a profile's own preferences and replaces unreadable ones", (t) => {
  const used = tempDir(t);
  mkdirSync(path.join(used, "Default"));
  writeFileSync(
    path.join(used, "Default", "Preferences"),
    JSON.stringify({ profile: { name: "kept" }, policy: { other: 1, url_allowlist: ["custom://*"] } }),
  );
  blockExternalApps(used);
  assert.deepEqual(prefsOf(used), {
    profile: { name: "kept" },
    policy: { other: 1, url_blocklist: ["*"], url_allowlist: WEB_SCHEMES },
  });

  const broken = tempDir(t);
  mkdirSync(path.join(broken, "Default"));
  writeFileSync(path.join(broken, "Default", "Preferences"), "{not json");
  blockExternalApps(broken);
  assert.deepEqual(prefsOf(broken), { policy: { url_blocklist: ["*"], url_allowlist: WEB_SCHEMES } });
});

test("appBrowserPrerequisites names a missing Linux display only for a headed browser", () => {
  const bare = { browserPath: "/opt/browser", platform: "linux" as const, env: { PATH: "" } };
  assert.deepEqual(appBrowserPrerequisites(bare), [
    "no DISPLAY or WAYLAND_DISPLAY is set; a virtual display needs Xvfb and xauth",
  ]);
  assert.deepEqual(appBrowserPrerequisites({ ...bare, headless: true }), []);
  assert.deepEqual(appBrowserPrerequisites({ ...bare, env: { DISPLAY: ":0" } }), []);
  assert.deepEqual(appBrowserPrerequisites({ ...bare, platform: "darwin" }), []);
  assert.deepEqual(appBrowserPrerequisites({ ...bare, platform: "win32" }), []);
});

// The launch pays the cold chrome-headless-shell start (past the default per-test limit on windows-latest, run
// 47364049568), the same allowance fill-secret.test.ts grants its first launch.
test(
  "default and named app browsers keep independent persistent profiles under dir",
  { skip, timeout: 30_000 },
  async (t) => {
    const dir = tempDir(t);
    await verifyAppResource(async (readableUrls) => {
      const app = await launchAppBrowser({ dir, browserPath: process.env["SHELL_BIN"], headless: true, readableUrls });
      try {
        assert.equal(app.page.url(), "about:blank");
        assert.ok(existsSync(path.join(dir, "profile", "Default", "Preferences")));
        await app.page.goto("data:text/html,<title>ok</title>");
        assert.equal(await app.page.title(), "ok");
        return app;
      } catch (error) {
        await app.close();
        throw error;
      }
    });
    const fixture = await startSnoopServer();
    const open = (profileName: string) =>
      launchAppBrowser({ dir, profileName, browserPath: process.env["SHELL_BIN"], headless: true, url: fixture.url });
    let first, second;
    try {
      first = await open("first");
      await first.page.evaluate(() => localStorage.setItem("profile-test", "first"));
      second = await open("second");
      assert.equal(await second.page.evaluate(() => localStorage.getItem("profile-test")), null);
      await assert.rejects(open("first"), /already open/);
      await second.page.evaluate(() => localStorage.setItem("profile-test", "second"));
      await first.close();
      first = await open("first");
      assert.equal(await first.page.evaluate(() => localStorage.getItem("profile-test")), "first");
      assert.equal(await second.page.evaluate(() => localStorage.getItem("profile-test")), "second");
    } finally {
      try {
        await Promise.all([first?.close(), second?.close()]);
      } finally {
        await fixture.close();
      }
    }
  },
);

test("invalid profile selection is refused before creating app state", async (t) => {
  const dir = path.join(tempDir(t), "unused");
  for (const profileName of ["../outside", "/absolute", "con", "folder\\other", "."]) {
    await assert.rejects(launchAppBrowser({ dir, profileName }), /profileName/);
  }
  await assert.rejects(
    launchAppBrowser({ dir, profileName: "valid", browserArgs: ["--user-data-dir=other"] }),
    /data directory/,
  );
  assert.equal(existsSync(dir), false);
});

// chrome-headless-shell ignores profile policies, so the block is proven on a full browser named by FULL_BROWSER_BIN.
const FULL_BIN = process.env["FULL_BROWSER_BIN"] || undefined;

test(
  "the profile policy blocks non-web schemes in a full browser",
  { skip: !FULL_BIN && "FULL_BROWSER_BIN is required" },
  async (t) => {
    const dir = tempDir(t);
    const app = await launchAppBrowser({ dir, browserPath: FULL_BIN, headless: true });
    try {
      const blocked = pathToFileURL(path.join(dir, "profile", "Default", "Preferences")).href;
      await assert.rejects(app.page.goto(blocked), /ERR_BLOCKED_BY_ADMINISTRATOR/);
      await app.page.goto("data:text/html,<title>web</title>");
      assert.equal(await app.page.title(), "web");
    } finally {
      await app.close();
    }
  },
);

const xvfb =
  process.platform === "linux" &&
  ["Xvfb", "xauth"].every((name) => {
    try {
      execFileSync("which", [name], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  });
const HEADED_BIN = xvfb ? FULL_BIN : undefined;

// Linux hosts without a display: a headed launch gets a private Xvfb, which close() stops.
test(
  "a headed app browser on a display-less Linux host draws on a private virtual display",
  {
    skip: (!xvfb || !HEADED_BIN) && "needs Linux with Xvfb, xauth and FULL_BROWSER_BIN",
  },
  async (t) => {
    const dir = tempDir(t);
    const env = { PATH: process.env["PATH"], HOME: process.env["HOME"] };
    const app = await launchAppBrowser({ dir, browserPath: HEADED_BIN, env });
    const display = app.display.env["DISPLAY"];
    assert.match(display ?? "", /^:\d+$/);
    assert.equal(app.display.env["XAUTHORITY"], path.join(dir, "Xauthority"));
    await app.page.goto("data:text/html,<title>headed</title>");
    assert.equal(await app.page.title(), "headed");
    await app.close();
    assert.equal(existsSync(`/tmp/.X${display?.slice(1)}-lock`), false, "close() stops the virtual display");
  },
);

// Public API contract (#441): a hosted app browser hands its caller the raw pipe of the same preset. A host drives CDP
// over it directly, close() quits the browser and releases the named profile, which can then be hosted again.
test("hostAppBrowser hands back the preset browser's raw DevTools pipe", { skip }, async (t) => {
  const dir = tempDir(t);
  const host = () =>
    hostAppBrowser({ dir, profileName: "hosted", browserPath: process.env["SHELL_BIN"], headless: true });
  const hosted = await host();
  try {
    await assert.rejects(host(), /already open/);
    let buffered = "";
    const answer = new Promise<Record<string, unknown>>((resolve) => {
      hosted.pipe.readStream.on("data", (chunk: Buffer) => {
        buffered += chunk.toString("utf8");
        for (const frame of buffered.split("\0").slice(0, -1)) {
          const message: unknown = JSON.parse(frame);
          if (typeof message !== "object" || message === null) continue;
          const result: unknown = Reflect.get(message, "result");
          if (Reflect.get(message, "id") === 1 && typeof result === "object" && result !== null)
            resolve(Object.fromEntries(Object.entries(result)));
        }
        buffered = buffered.slice(buffered.lastIndexOf("\0") + 1);
      });
    });
    hosted.pipe.writeStream.write(`${JSON.stringify({ id: 1, method: "Browser.getVersion" })}\0`);
    assert.match(String((await answer)["product"]), /Chrome/i);
    assert.ok(existsSync(path.join(dir, "profiles", "hosted", "profile")));
  } finally {
    await hosted.close();
  }
  await hosted.exited;
  const again = await host();
  await again.close();
});

// Process contract (#441 review): once the browser is spawned, a start that fails (here the pidfile write) quits it
// before rejecting, so no browser outlives a failed hostAppBrowser.
test(
  "a hosted browser whose start fails after spawn is quit, not left running",
  { skip: (skip || process.platform === "win32") && "needs SHELL_BIN and pgrep" },
  async (t) => {
    const dir = tempDir(t);
    mkdirSync(path.join(dir, "profile", "omowright-browser.pid"), { recursive: true });
    const marker = `--omowright-test-marker=${randomUUID()}`;
    const running = () => {
      try {
        execFileSync("pgrep", ["-f", "--", marker], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    };
    try {
      await assert.rejects(
        hostAppBrowser({ dir, browserPath: process.env["SHELL_BIN"], headless: true, browserArgs: [marker] }),
      );
      assert.equal(running(), false, "the spawned browser outlived the failed start");
    } finally {
      try {
        execFileSync("pkill", ["-KILL", "-f", "--", marker], { stdio: "ignore" });
      } catch {}
    }
  },
);

test(
  "an existing profile folder that is open, or a link, is refused and left as it is",
  { skip: process.platform === "win32" && "POSIX mode bits" },
  async (t) => {
    const open = tempDir(t);
    const profile = path.join(open, "profile");
    mkdirSync(profile);
    chmodSync(profile, 0o755);
    const start = (dir: string) => launchAppBrowser({ dir, headless: true, browserPath: path.join(dir, "missing") });
    await assert.rejects(start(open), /browser folder .* has mode 0755 instead of 0700/);
    assert.equal(statSync(profile).mode & 0o777, 0o755);

    const linked = tempDir(t);
    symlinkSync(tempDir(t), path.join(linked, "profile"));
    await assert.rejects(start(linked), /browser folder .* is not a real folder/);

    const crash = tempDir(t);
    const crashpad = path.join(crash, "crashpad");
    mkdirSync(crashpad);
    chmodSync(crashpad, 0o755);
    await assert.rejects(
      launchAppBrowser({ dir: crash, headless: true, platform: "darwin", browserPath: path.join(crash, "missing") }),
      /browser folder .*crashpad has mode 0755 instead of 0700/,
    );
  },
);
