import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listProfiles, listSessions } from "../src/index.ts";
import { stubClient } from "./fixtures/bsk-stub-client.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-aside-repl.ts");
const asideCommand = [process.execPath, FAKE];
const tempDir = (prefix: string) => mkdtempSync(path.join(tmpdir(), prefix));

function writeCloakProfile(home: string, relative: string, seed?: number) {
  const dir = path.join(home, relative);
  mkdirSync(dir, { recursive: true });
  if (seed !== undefined)
    writeFileSync(path.join(dir, ".omowright-cloak.json"), JSON.stringify({ fingerprintSeed: seed }));
  return dir;
}

function writeCloakRecord(home: string, name: string, profileDir: string) {
  const registry = path.join(home, ".local", "share", "omowright", "instances");
  mkdirSync(registry, { recursive: true });
  writeFileSync(
    path.join(registry, `${name}.json`),
    JSON.stringify({
      version: 2,
      name,
      pid: process.pid,
      endpoint: "http://127.0.0.1:1",
      webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/fake",
      profileDir,
      browserPath: "cloak-browser",
      startedAt: "2026-01-02T03:04:05.000Z",
    }),
  );
}

// Contract: one read-only inventory surfaces permanent profiles across the three engines:
// Aside profile ids/labels/host, BrowserSkill labels (not just browser names), and Cloak stored
// profile directories with their identity state and named-instance use.
test("listProfiles returns Aside ids, BSK labels, and Cloak stored profiles with engine status", async () => {
  const home = tempDir("omow-profile-list-");
  try {
    const cloakDefault = writeCloakProfile(home, ".local/share/omowright-cloak", 63498);
    writeCloakRecord(home, "cloak-main", cloakDefault);
    const cloakExtra = writeCloakProfile(home, "extra-cloak");
    const bsk = stubClient({
      "system.status": {
        browsers: [
          {
            instance_id: "b1",
            browser_name: "chrome",
            label: "Chrome Work",
            browser_version: "130.0",
            session_count: 2,
            connected_at_ms: 1730000000000,
          },
          { instance_id: "b2", browser_name: "brave", label: "", session_count: 0 },
        ],
        sessions: [],
      },
    });
    const asideEnv = {
      ...process.env,
      FAKE_ASIDE_PROFILES_JSON: JSON.stringify([
        { profileId: "p-work", label: "Work", connected: true },
        { profileId: "p-ops", label: "Ops", connected: false },
      ]),
    };
    const result = await listProfiles({
      aside: { asideCommand, env: asideEnv },
      bsk: { client: bsk },
      cloak: { home, profileDirs: [cloakExtra], probeTimeoutMs: 25 },
    });

    assert.deepEqual(result.engines, [
      { engine: "aside", ok: true, count: 2 },
      { engine: "bsk", ok: true, count: 2 },
      { engine: "cloak", ok: true, count: 2 },
    ]);
    assert.deepEqual(
      result.profiles.filter((profile) => profile.engine === "aside"),
      [
        { kind: "permanent", engine: "aside", id: "p-work", label: "Work", host: "local", connected: true },
        { kind: "permanent", engine: "aside", id: "p-ops", label: "Ops", host: "local", connected: false },
      ],
    );
    assert.deepEqual(
      result.profiles.filter((profile) => profile.engine === "bsk"),
      [
        {
          kind: "permanent",
          engine: "bsk",
          id: "b1",
          label: "Chrome Work",
          browserName: "chrome",
          browserVersion: "130.0",
          sessionCount: 2,
          onlineSince: new Date(1730000000000).toISOString(),
        },
        { kind: "permanent", engine: "bsk", id: "b2", label: "brave", browserName: "brave", sessionCount: 0 },
      ],
    );
    assert.deepEqual(
      result.profiles.filter((profile) => profile.engine === "cloak"),
      [
        {
          kind: "permanent",
          engine: "cloak",
          id: cloakDefault,
          label: "cloak-main",
          path: cloakDefault,
          hasStoredIdentity: true,
          inUse: true,
          instanceName: "cloak-main",
        },
        {
          kind: "permanent",
          engine: "cloak",
          id: cloakExtra,
          label: "extra-cloak",
          path: cloakExtra,
          hasStoredIdentity: false,
          inUse: false,
        },
      ],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Contract: unavailable backends are reported per engine and never throw, and a read-only listing
// creates no daemon/socket/registry/profile directory.
test("listProfiles and listSessions stay safe and write nothing when backends are absent", async () => {
  const home = tempDir("omow-profile-absent-");
  try {
    const options = {
      aside: { home, env: { PATH: "", HOME: home } },
      bsk: { home, env: { PATH: "", HOME: home } },
      cloak: { home, env: { HOME: home } },
    };
    const profiles = await listProfiles(options);
    assert.deepEqual(profiles.profiles, []);
    assert.equal(profiles.engines.length, 3);
    assert.deepEqual(
      profiles.engines.map((entry) => [entry.engine, entry.ok, entry.count]),
      [
        ["aside", false, 0],
        ["bsk", false, 0],
        ["cloak", true, 0],
      ],
    );
    assert.match(profiles.engines[0]?.reason ?? "", /aside_not_found/);
    assert.match(profiles.engines[1]?.reason ?? "", /no_daemon/);

    const sessions = await listSessions(options);
    assert.deepEqual(sessions.sessions, []);
    assert.deepEqual(
      sessions.engines.map((entry) => [entry.engine, entry.ok, entry.count]),
      [
        ["aside", true, 0],
        ["bsk", false, 0],
        ["cloak", true, 0],
      ],
    );
    assert.match(sessions.engines[0]?.note ?? "", /aside\.session/);
    assert.equal(existsSync(path.join(home, ".local", "share", "omowright", "instances")), false);
    assert.equal(existsSync(path.join(home, ".local", "share", "omowright-cloak")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Contract: a failing Aside CLI is a per-engine reason in the listing, not a thrown error that
// hides the other engines' profiles.
test("listProfiles reports a failing Aside profiles command instead of throwing", async () => {
  const result = await listProfiles({
    engines: ["aside"],
    aside: { asideCommand, env: { ...process.env, FAKE_ASIDE_PROFILES_FAIL: "1" } },
  });
  assert.deepEqual(result.profiles, []);
  assert.equal(result.engines.length, 1);
  assert.equal(result.engines[0]?.engine, "aside");
  assert.equal(result.engines[0]?.ok, false);
  assert.equal(result.engines[0]?.count, 0);
  assert.match(result.engines[0]?.reason ?? "", /aside_profiles_failed/);
});

test(
  "listing Cloak profiles and sessions changes no mode and creates nothing",
  { skip: process.platform === "win32" && "POSIX mode bits" },
  async () => {
    const home = tempDir("omow-profile-readonly-");
    try {
      const profile = writeCloakProfile(home, "shared-cloak", 63498);
      writeCloakRecord(home, "cloak-main", profile);
      const registry = path.join(home, ".local", "share", "omowright", "instances");
      const watched = [
        registry,
        path.join(registry, "cloak-main.json"),
        profile,
        path.join(profile, ".omowright-cloak.json"),
      ];
      for (const entry of watched) chmodSync(entry, statSync(entry).isDirectory() ? 0o755 : 0o644);
      const modes = () => watched.map((entry) => (statSync(entry).mode & 0o777).toString(8));
      const before = modes();
      const cloak = { home, registryRoot: registry, profileDirs: [profile], probeTimeoutMs: 25 };
      const listed = await listProfiles({ engines: ["cloak"], cloak });
      const sessions = await listSessions({ engines: ["cloak"], cloak });
      assert.equal(listed.profiles.length, 1);
      assert.equal(sessions.sessions.length, 1);
      assert.deepEqual(modes(), before);

      const missing = path.join(home, "missing", "instances");
      await listProfiles({ engines: ["cloak"], cloak: { home, registryRoot: missing } });
      await listSessions({ engines: ["cloak"], cloak: { home, registryRoot: missing } });
      assert.equal(existsSync(missing), false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test("an Aside profile is listed with its known fields only", async () => {
  const home = tempDir("omow-profile-fields-");
  try {
    const cli = path.join(home, "aside.mjs");
    const extra = { email: "person@example.com", path: "/private/profile", cookies: 3 };
    const answer = {
      host: "this-mac",
      profiles: [{ profileId: "p1", label: "Work", connected: true, ...extra }],
      ...extra,
    };
    writeFileSync(cli, `console.log(${JSON.stringify(JSON.stringify(answer))})`);
    const { profiles } = await listProfiles({ engines: ["aside"], aside: { asideCommand: [process.execPath, cli] } });
    assert.deepEqual(profiles, [
      { kind: "permanent", engine: "aside", id: "p1", label: "Work", connected: true, host: "this-mac" },
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
