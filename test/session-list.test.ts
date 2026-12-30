import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AsideReplError, connectAside, listProfiles, listSessions } from "../src/index.ts";
import { stubClient } from "./fixtures/bsk-stub-client.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-aside-repl.ts");
const asideCommand = [process.execPath, FAKE];
const tempDir = (prefix: string) => mkdtempSync(path.join(tmpdir(), prefix));

// Contract: Aside sub-profiles are connection-scoped sessions, listed only through their live
// session, carrying owner/expiry/Aside account where available, and never reported as permanent
// profiles by listProfiles().
test("listSessions shows Aside sub-profiles as temporary and listProfiles omits them", async () => {
  const aside = await connectAside({
    asideCommand,
    env: { ...process.env, FAKE_ASIDE_PROFILES_JSON: JSON.stringify([]) },
    account: "u1",
  });
  try {
    await aside.run('await subProfiles.create("temp-a");\nreturn null;');
    const result = await listSessions({ engines: ["aside"], aside: { session: aside } });
    assert.deepEqual(result.engines, [{ engine: "aside", ok: true, count: 1 }]);
    assert.equal(result.sessions.length, 1);
    const session = result.sessions[0];
    assert.ok(session);
    assert.equal(session.kind, "subProfile");
    assert.equal(session.engine, "aside");
    assert.equal(session.temporary, true);
    assert.equal(session.id, "temp-a");
    assert.equal(session.label, "temp-a");
    if (session.kind !== "subProfile") throw new TypeError("expected an Aside sub-profile");
    assert.equal(session.status, "active");
    assert.equal(session.tabs, 0);
    assert.equal(session.noteCount, 0);
    assert.equal("notes" in session, false);
    assert.ok(typeof aside.connectionId === "string" && aside.connectionId.length > 0);
    assert.equal(session.ownerConnection, `aside:${aside.connectionId}`);
    assert.equal(session.asideAccount, aside.account);
    assert.ok(typeof session.createdAt === "string" && !Number.isNaN(Date.parse(session.createdAt)));
    assert.ok(typeof session.lastUsedAt === "string" && !Number.isNaN(Date.parse(session.lastUsedAt)));
    assert.equal(session.expiresAt, new Date(Date.parse(session.lastUsedAt) + 60 * 60 * 1000).toISOString());

    const profiles = await listProfiles({
      engines: ["aside"],
      aside: { asideCommand, env: { ...process.env, FAKE_ASIDE_PROFILES_JSON: "[]" } },
    });
    assert.deepEqual(profiles.profiles, []);
  } finally {
    await aside.close();
  }
});

// Contract: two live Aside MCP connections on the same account have distinct ownerConnection
// identities even when sessionDir is null, so cleanup ownership can never be confused.
test("listSessions gives two MCP connections on the same account distinct owner connections", async () => {
  const env = { ...process.env, FAKE_ASIDE_CLI: "1.26.1107.24" };
  const first = await connectAside({ asideCommand, env, account: "u0" });
  const second = await connectAside({ asideCommand, env, account: "u0" });
  try {
    assert.equal(first.sessionDir, null);
    assert.equal(second.sessionDir, null);
    assert.equal(first.account, "u0");
    assert.equal(second.account, "u0");
    await first.run('await subProfiles.create("first-a");\nreturn null;');
    await second.run('await subProfiles.create("second-a");\nreturn null;');
    const firstSessions = await listSessions({ engines: ["aside"], aside: { session: first } });
    const secondSessions = await listSessions({ engines: ["aside"], aside: { session: second } });
    const firstOwner = firstSessions.sessions[0]?.ownerConnection;
    const secondOwner = secondSessions.sessions[0]?.ownerConnection;
    assert.ok(typeof firstOwner === "string" && firstOwner.length > 0, "first ownerConnection is non-empty");
    assert.ok(typeof secondOwner === "string" && secondOwner.length > 0, "second ownerConnection is non-empty");
    assert.equal(firstOwner, `aside:${first.connectionId}`);
    assert.equal(secondOwner, `aside:${second.connectionId}`);
    assert.notEqual(firstOwner, secondOwner);
  } finally {
    await first.close();
    await second.close();
  }
});

// Contract: a respawned Aside CLI is a new connection: connectionId and ownerConnection change,
// and sub-profiles from the dead CLI are not listed on the new connection.
test("respawn gives Aside a new connection identity and drops old sub-profiles", async () => {
  const env = { ...process.env, FAKE_ASIDE_CLI: "1.26.1107.24" };
  const aside = await connectAside({ asideCommand, env, account: "u0" });
  try {
    const initialId = aside.connectionId;
    await aside.run('await subProfiles.create("old-a");\nreturn null;');
    await assert.rejects(
      aside.run("exitCli(3);\nreturn 1;"),
      (error) => error instanceof AsideReplError && error.code === "repl_reset",
    );
    assert.equal(await aside.run("return 7"), 7);
    assert.notEqual(aside.connectionId, initialId);
    await aside.run('await subProfiles.create("new-a");\nreturn null;');
    const result = await listSessions({ engines: ["aside"], aside: { session: aside } });
    assert.deepEqual(
      result.sessions.map((session) => session.id),
      ["new-a"],
    );
    assert.equal(result.sessions[0]?.ownerConnection, `aside:${aside.connectionId}`);
  } finally {
    await aside.close();
  }
});

// Contract: BSK live sessions join the daemon's session snapshot to browser labels and controller
// identity, are temporary, and listing uses one read-only status call (no session.start/stop).
test("listSessions lists BSK live sessions with browser label and controller", async () => {
  const bsk = stubClient({
    "system.status": {
      browsers: [
        {
          instance_id: "b1",
          browser_name: "chrome",
          label: "Chrome Work",
          browser_version: "130.0",
          session_count: 1,
          connected_at_ms: 1730000000000,
        },
      ],
      sessions: [
        {
          session_id: "s1",
          browser_instance_id: "b1",
          created_at_ms: 1730000000000,
          agent_window_id: 7,
          controller: { name: "planner", project: "ops" },
        },
      ],
    },
  });
  const result = await listSessions({ engines: ["bsk"], bsk: { client: bsk } });
  assert.deepEqual(result.engines, [{ engine: "bsk", ok: true, count: 1 }]);
  assert.deepEqual(result.sessions, [
    {
      kind: "session",
      engine: "bsk",
      id: "s1",
      label: "planner",
      temporary: true,
      ownerConnection: "Chrome Work",
      browserId: "b1",
      browserLabel: "Chrome Work",
      controller: { name: "planner", project: "ops" },
      createdAt: new Date(1730000000000).toISOString(),
      agentWindowId: 7,
    },
  ]);
  assert.deepEqual(
    bsk.calls.map((call) => call.method),
    ["system.status"],
  );
});

// Contract: Cloak named instances are listed as live/connection-scoped session records with pid,
// profile dir, and health, not as permanent profiles.
test("listSessions lists Cloak named instances with liveness state", async () => {
  const home = tempDir("omow-cloak-sessions-");
  try {
    const profileDir = path.join(home, "cloak-profile");
    mkdirSync(profileDir, { recursive: true });
    const registry = path.join(home, ".local", "share", "omowright", "instances");
    mkdirSync(registry, { recursive: true });
    writeFileSync(
      path.join(registry, "cloak-main.json"),
      JSON.stringify({
        version: 2,
        name: "cloak-main",
        pid: process.pid,
        endpoint: "http://127.0.0.1:1",
        webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/fake",
        profileDir,
        browserPath: "cloak-browser",
        startedAt: "2026-01-02T03:04:05.000Z",
      }),
    );
    const result = await listSessions({
      engines: ["cloak"],
      cloak: { home, registryRoot: registry, probeTimeoutMs: 25 },
    });
    assert.deepEqual(result.engines, [{ engine: "cloak", ok: true, count: 1 }]);
    assert.deepEqual(result.sessions, [
      {
        kind: "instance",
        engine: "cloak",
        id: "cloak-main",
        label: "cloak-main",
        temporary: true,
        pid: process.pid,
        profileDir,
        alive: true,
        responsive: false,
        startedAt: "2026-01-02T03:04:05.000Z",
      },
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the notes of an Aside sub-profile are counted, and returned only on request", async () => {
  const session = {
    account: null,
    sessionDir: null,
    run: async () => [{ name: "research", status: "active", tabs: 1, notes: ["first note", "second note"] }],
  };
  const counted = await listSessions({ engines: ["aside"], aside: { session } });
  assert.deepEqual(
    counted.sessions.map((entry) => ("noteCount" in entry ? [entry.noteCount, "notes" in entry] : null)),
    [[2, false]],
  );
  assert.equal(JSON.stringify(counted).includes("first note"), false);
  const full = await listSessions({ engines: ["aside"], aside: { session, includeNotes: true } });
  assert.deepEqual(
    full.sessions.map((entry) => ("notes" in entry ? entry.notes : null)),
    [["first note", "second note"]],
  );
});
