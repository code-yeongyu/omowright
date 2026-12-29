import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureBackupExcluded } from "../src/app-profile-backup.ts";
import type { BackupExclusionCommand } from "../src/app-profile-backup.ts";
import { backupExclusionRunnerCapability } from "../src/internal-capability.ts";
import { hostAppBrowser, launchAppBrowser } from "../src/index.ts";
import { fakeBrowserWrapper } from "./fixtures/browser-wrapper.ts";

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omowright-backup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function profileDir(root: string): string {
  const profile = path.join(root, "profile");
  mkdirSync(profile);
  return profile;
}

async function captureWarnings<T>(run: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    return { result: await run(), warnings };
  } finally {
    console.warn = original;
  }
}

test("backup exclusion marks the profile with tmutil addexclusion and reads it back", async (t) => {
  const root = tempDir(t);
  const profile = profileDir(root);
  const input = path.relative(process.cwd(), profile);
  const calls: BackupExclusionCommand[] = [];
  let marked = false;
  const run = async (command: BackupExclusionCommand): Promise<{ stdout: string }> => {
    calls.push(command);
    if (command.args[0] === "isexcluded") {
      return { stdout: `${marked ? "[Excluded]" : "[Included]"} ${profile}\n` };
    }
    if (command.args[0] === "addexclusion") {
      marked = true;
      return { stdout: "" };
    }
    throw new Error("unexpected command");
  };
  await ensureBackupExcluded(root, [input], {
    platform: "darwin",
    run,
    warn: () => assert.fail("unexpected warning"),
  });
  assert.deepEqual(
    calls.map(({ file, args }) => ({ file, args })),
    [
      { file: "/usr/bin/tmutil", args: ["isexcluded", profile] },
      { file: "/usr/bin/tmutil", args: ["addexclusion", profile] },
      { file: "/usr/bin/tmutil", args: ["isexcluded", profile] },
    ],
  );
  for (const call of calls) assert.ok(call.timeoutMs > 0 && call.timeoutMs <= 5_000);
  assert.deepEqual(readdirSync(root), ["profile"]);
});

for (const platform of ["linux", "win32"] as const) {
  test(`backup exclusion does nothing on ${platform}`, async (t) => {
    const root = tempDir(t);
    const profile = profileDir(root);
    let calls = 0;
    await ensureBackupExcluded(root, [profile], {
      platform,
      run: async () => {
        calls += 1;
        return { stdout: "" };
      },
      warn: () => assert.fail("unexpected warning"),
    });
    assert.equal(calls, 0);
  });
}

test("a failed backup exclusion retries each start and warns once per folder", async (t) => {
  const root = tempDir(t);
  const profile = profileDir(root);
  const warnings: string[] = [];
  let checks = 0;
  let marks = 0;
  const run = async (command: BackupExclusionCommand): Promise<{ stdout: string }> => {
    if (command.args[0] === "isexcluded") {
      checks += 1;
      return { stdout: `[Included] ${profile}\n` };
    }
    marks += 1;
    throw new Error("tmutil failed");
  };
  const options = {
    platform: "darwin" as const,
    run,
    warn: (line: string) => warnings.push(line),
  };
  await ensureBackupExcluded(root, [profile], options);
  await ensureBackupExcluded(root, [profile], options);
  assert.equal(checks, 2);
  assert.equal(marks, 2);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]?.includes(profile), warnings[0]);
  assert.ok(warnings[0]?.includes("may be included in backups"), warnings[0]);
  const extra = readdirSync(root).filter((name) => name !== "profile");
  assert.equal(extra.length, 1, "one marker beside the profile");
  const markerName = extra[0];
  assert.ok(markerName);
  assert.equal(statSync(path.join(root, markerName)).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(profile), []);
});

test("a later exclusion success clears the warning marker and a third start does not mark again", async (t) => {
  const root = tempDir(t);
  const profile = profileDir(root);
  const warnings: string[] = [];
  let marks = 0;
  let failing = true;
  let excluded = false;
  const run = async (command: BackupExclusionCommand): Promise<{ stdout: string }> => {
    if (command.args[0] === "isexcluded") return { stdout: `${excluded ? "[Excluded]" : "[Included]"} ${profile}\n` };
    marks += 1;
    if (failing) throw new Error("tmutil failed");
    excluded = true;
    return { stdout: "" };
  };
  const options = {
    platform: "darwin" as const,
    run,
    warn: (line: string) => warnings.push(line),
  };
  await ensureBackupExcluded(root, [profile], options);
  failing = false;
  await ensureBackupExcluded(root, [profile], options);
  assert.equal(marks, 2);
  assert.equal(excluded, true);
  assert.deepEqual(readdirSync(root), ["profile"]);
  await ensureBackupExcluded(root, [profile], options);
  assert.equal(marks, 2);
  assert.equal(warnings.length, 1);
});

test("an already excluded profile runs no marking command", async (t) => {
  const root = tempDir(t);
  const profile = profileDir(root);
  const calls: string[] = [];
  const run = async (command: BackupExclusionCommand): Promise<{ stdout: string }> => {
    calls.push(command.args[0] ?? "");
    return { stdout: `[Excluded] ${profile}\n` };
  };
  await ensureBackupExcluded(root, [profile], {
    platform: "darwin",
    run,
    warn: () => assert.fail("unexpected warning"),
  });
  assert.deepEqual(calls, ["isexcluded"]);
});

test(
  "a failing backup exclusion still starts launchAppBrowser twice and warns once",
  { skip: (!process.env["SHELL_BIN"] || process.platform === "win32") && "needs SHELL_BIN and a POSIX environment" },
  async (t) => {
    const bin = process.env["SHELL_BIN"];
    assert.ok(bin);
    const dir = tempDir(t);
    let checks = 0;
    let marks = 0;
    const run = async (command: BackupExclusionCommand): Promise<{ stdout: string }> => {
      if (command.args[0] === "isexcluded") {
        checks += 1;
        return { stdout: `[Included] ${command.args[1] ?? ""}\n` };
      }
      marks += 1;
      throw new Error("tmutil failed");
    };
    const { warnings } = await captureWarnings(async () => {
      for (let start = 0; start < 2; start += 1) {
        const app = await launchAppBrowser({
          dir,
          profileName: "backup",
          platform: "darwin",
          browserPath: bin,
          headless: true,
          [backupExclusionRunnerCapability]: run,
        });
        try {
          await app.page.goto("data:text/html,<title>started</title>");
          assert.equal(await app.page.title(), "started");
        } finally {
          await app.close();
        }
      }
    });
    assert.equal(checks, 2);
    assert.equal(marks, 2);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0]?.includes("may be included in backups"), warnings[0]);
  },
);

test(
  "a failing backup exclusion still starts hostAppBrowser twice",
  { skip: process.platform === "win32" && "needs a POSIX executable wrapper" },
  async (t) => {
    const directory = tempDir(t);
    const state = path.join(directory, "state");
    const wrapper = fakeBrowserWrapper(directory);
    let checks = 0;
    let marks = 0;
    const run = async (command: BackupExclusionCommand): Promise<{ stdout: string }> => {
      if (command.args[0] === "isexcluded") {
        checks += 1;
        return { stdout: `[Included] ${command.args[1] ?? ""}\n` };
      }
      marks += 1;
      throw new Error("tmutil failed");
    };
    const { warnings } = await captureWarnings(async () => {
      for (let start = 0; start < 2; start += 1) {
        const hosted = await hostAppBrowser({
          dir: state,
          profileName: "backup",
          platform: "darwin",
          browserPath: wrapper,
          headless: true,
          env: { ...process.env, FAKE_ON_CLOSE: "exit" },
          [backupExclusionRunnerCapability]: run,
        });
        await hosted.close();
      }
    });
    assert.equal(checks, 2);
    assert.equal(marks, 2);
    assert.equal(warnings.length, 1);
  },
);

test("every folder is excluded, and the warning names only the one that is not", async (t) => {
  const root = tempDir(t);
  const profile = profileDir(root);
  const crashpad = path.join(root, "crashpad");
  mkdirSync(crashpad);
  const marked = new Set<string>();
  const warnings: string[] = [];
  await ensureBackupExcluded(root, [profile, crashpad], {
    platform: "darwin",
    run: async ({ args }) => {
      const [verb, folder = ""] = args;
      if (verb === "addexclusion" && folder === profile) marked.add(folder);
      return { stdout: `${marked.has(folder) ? "[Excluded]" : "[Included]"} ${folder}\n` };
    },
    warn: (line) => warnings.push(line),
  });
  assert.deepEqual([...marked], [profile]);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]?.includes(crashpad) && !warnings[0].includes(profile), warnings[0]);
});
