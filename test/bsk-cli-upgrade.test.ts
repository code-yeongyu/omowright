import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { connectBrowserSkill } from "../src/bsk/connect.ts";
import { releaseStep, upgradeBskCli } from "../src/bsk/cli-upgrade.ts";
import type { CliUpgrade } from "../src/bsk/cli-upgrade.ts";
import { BSK_CLI_VERSION, BSK_LEGACY_CLI_VERSION } from "../src/bsk/install-cli.ts";
import { bskDoctor, bskOnboard } from "../src/bsk/onboard.ts";
import { stubClient } from "./fixtures/bsk-stub-client.ts";
import { field } from "./fixtures/read-field.ts";

// Release contract: BrowserSkill protocol majors do not interoperate (a 0.5.x daemon speaks 1.x, 0.6.0 only 2.0) and
// the extension updates on the browser's schedule, so the CLI is moved to exactly the release the extension needs.
for (const [installed, target, reinstalls] of [
  ["bsk 0.5.0", BSK_CLI_VERSION, true],
  [null, BSK_CLI_VERSION, true],
  [`bsk ${BSK_CLI_VERSION}`, BSK_CLI_VERSION, false],
  [`bsk ${BSK_CLI_VERSION}`, BSK_LEGACY_CLI_VERSION, true],
  [`bsk ${BSK_LEGACY_CLI_VERSION}`, BSK_LEGACY_CLI_VERSION, false],
] as const) {
  test(`upgradeBskCli from ${installed ?? "no CLI"} to ${target} ${reinstalls ? "installs it" : "keeps the CLI"} and stops the old daemon`, async () => {
    const installs: Array<[string | undefined, string | undefined]> = [];
    const stops: Array<string | undefined> = [];
    let current: string | null = installed;
    const result = await upgradeBskCli({
      version: target,
      env: { HOME: tmpdir() },
      bskBin: "/opt/tools/bsk",
      platform: "linux",
      cliVersion: async () => current,
      installCli: async ({ installDir, version }) => {
        installs.push([installDir, version]);
        current = `bsk ${version}`;
        return { installed: true, bskBin: "/opt/tools/bsk" };
      },
      stopDaemon: async ({ bskBin }) => {
        stops.push(bskBin);
      },
    });
    assert.deepEqual(installs, reinstalls ? [["/opt/tools", target]] : []);
    assert.deepEqual(stops, ["/opt/tools/bsk"]);
    assert.equal(result.reinstalled, reinstalls);
    assert.equal(result.to, target);
  });
}

test("upgradeBskCli fails with a coded error and stops nothing when the installer fails", async () => {
  let stopped = false;
  await assert.rejects(
    upgradeBskCli({
      env: { HOME: tmpdir() },
      bskBin: "/opt/tools/bsk",
      cliVersion: async () => "bsk 0.5.0",
      installCli: async () => ({ installed: false, bskBin: null }),
      stopDaemon: async () => {
        stopped = true;
      },
    }),
    (err) => field(err, "code") === "cli_upgrade_failed",
  );
  assert.equal(stopped, false);
});

// A bsk home whose daemon log carries the refusals bsk writes when an extension on another major keeps retrying.
type Kick = { peer: string; local: string; agoMs: number };

function bskHomeWithKicks(
  kicks: Kick[],
  home: string = mkdtempSync(path.join(tmpdir(), "omowright-bsk-home-")),
): string {
  mkdirSync(home, { recursive: true });
  const now = Date.now();
  const lines = kicks.map(({ peer, local, agoMs }) =>
    JSON.stringify({
      timestamp: new Date(now - agoMs).toISOString(),
      level: "WARN",
      fields: {
        message: "ws connection error",
        error: `kicked: protocol major mismatch (peer=${peer}, local=${local})`,
      },
      target: "bsk::daemon::ws",
    }),
  );
  writeFileSync(path.join(home, `daemon.log.${new Date(now).toISOString().slice(0, 10)}`), `${lines.join("\n")}\n`);
  return home;
}

interface DaemonState {
  protocol: string;
  browsers: readonly unknown[];
}

// A daemon that becomes `after` once the CLI is moved; `moves` records the release each move asked for.
function daemon(before: DaemonState, after: DaemonState = before) {
  let state = before;
  const moves: string[] = [];
  const client = stubClient({
    "system.status": () => ({ protocol_version: state.protocol, browsers: state.browsers, sessions: [] }),
    "session.start": { session_id: "s1", browser_instance_id: "inst-1" },
  });
  const upgradeCli = async (release: string): Promise<CliUpgrade> => {
    moves.push(release);
    state = after;
    return { from: "x", to: release, reinstalled: true, notice: `omowright: moved to ${release}` };
  };
  return { client, moves, upgradeCli };
}

const v1Browser = { instance_id: "inst-1", extension_protocol_version: "1.3" };
const v2Browser = { instance_id: "inst-1", extension_protocol_version: "2.0" };

test("connectBrowserSkill keeps a 1.x daemon that serves a 1.x extension and starts the session (#405)", async (t) => {
  const bskHome = bskHomeWithKicks([]);
  t.after(() => rmSync(bskHome, { recursive: true, force: true }));
  const { client, moves, upgradeCli } = daemon({ protocol: "1.9", browsers: [v1Browser] });
  const session = await connectBrowserSkill({ client, home: bskHome, upgradeCli, onNotice: () => {} });
  assert.deepEqual(moves, []);
  assert.equal(session.sessionId, "s1");
});

for (const [label, kick, before, after, release] of [
  [
    "moves a 2.0 daemon refusing a 1.x extension back to the last 1.x release (#405)",
    { peer: "1.3", local: "2.0", agoMs: 1_000 },
    { protocol: "2.0", browsers: [] },
    { protocol: "1.9", browsers: [v1Browser] },
    BSK_LEGACY_CLI_VERSION,
  ],
  [
    "moves a 1.9 daemon refusing a 2.0 extension to the pin (#403)",
    { peer: "2.0", local: "1.9", agoMs: 1_000 },
    { protocol: "1.9", browsers: [] },
    { protocol: "2.0", browsers: [v2Browser] },
    BSK_CLI_VERSION,
  ],
] as const) {
  test(`connectBrowserSkill ${label}`, async (t) => {
    const bskHome = bskHomeWithKicks([kick]);
    t.after(() => rmSync(bskHome, { recursive: true, force: true }));
    const notices: string[] = [];
    const { client, moves, upgradeCli } = daemon(before, after);
    const session = await connectBrowserSkill({
      client,
      home: bskHome,
      upgradeCli,
      onNotice: (line) => notices.push(line),
      waitForBrowserMs: 10,
    });
    assert.deepEqual(moves, [release]);
    assert.deepEqual(notices, [`omowright: moved to ${release}`]);
    assert.equal(session.sessionId, "s1");
  });
}

for (const [label, kicks, protocols, withUpgrade, code, remedy] of [
  [
    "a refusal older than a minute",
    [{ peer: "1.3", local: "2.0", agoMs: 300_000 }],
    ["2.0"],
    true,
    "no_browser_connected",
    /no browser extension is connected/,
  ],
  [
    "a refusal logged by the daemon it replaced",
    [{ peer: "2.0", local: "1.9", agoMs: 1_000 }],
    ["2.0"],
    true,
    "no_browser_connected",
    /no browser extension is connected/,
  ],
  [
    "a caller transport refusing a 1.x extension",
    [{ peer: "1.3", local: "2.0", agoMs: 1_000 }],
    ["2.0"],
    false,
    "protocol_mismatch",
    /bsk 0\.5\.0/,
  ],
  ["a daemon newer than the pin", [], ["3.0"], true, "protocol_mismatch", /update omowright/],
] as const) {
  test(`connectBrowserSkill moves nothing for ${label} and starts no session`, async (t) => {
    const bskHome = bskHomeWithKicks([...kicks]);
    t.after(() => rmSync(bskHome, { recursive: true, force: true }));
    const { client, moves, upgradeCli } = daemon({ protocol: protocols[0], browsers: [] });
    await assert.rejects(
      connectBrowserSkill({
        client,
        home: bskHome,
        upgradeCli: withUpgrade ? upgradeCli : undefined,
        waitForBrowserMs: 10,
      }),
      (err) => {
        assert.equal(field(err, "code"), code);
        assert.match(String(field(err, "message")), remedy);
        return true;
      },
    );
    assert.deepEqual(moves, []);
    assert.equal(
      client.calls.some((c) => c.method === "session.start"),
      false,
    );
  });
}

const quiet = { defaultBrowser: null, running: [], lastUsed: {} };

// bskDoctor and bskOnboard take the user's home; the bsk home is its .bsk directory.
function userHomeWithKicks(kicks: Kick[]): string {
  const home = mkdtempSync(path.join(tmpdir(), "omowright-user-home-"));
  bskHomeWithKicks(kicks, path.join(home, ".bsk"));
  return home;
}

const doctorBase = { platform: "linux", bskBin: "/opt/tools/bsk", exists: () => false, signals: quiet } as const;

test("bskDoctor is ready on bsk 0.5.0 serving a 1.x extension (#405)", async (t) => {
  const home = userHomeWithKicks([]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const report = await bskDoctor({
    ...doctorBase,
    home,
    env: { HOME: home },
    client: stubClient({ "system.status": { protocol_version: "1.9", browsers: [v1Browser], sessions: [] } }),
    cliVersion: async () => "bsk 0.5.0",
  });
  assert.equal(report.ready, true);
  assert.equal(report.nextStep, null);
});

test("bskDoctor names the release a refused extension needs as its next step", async (t) => {
  const home = userHomeWithKicks([{ peer: "1.3", local: "2.0", agoMs: 1_000 }]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const report = await bskDoctor({
    ...doctorBase,
    home,
    env: { HOME: home },
    client: stubClient({ "system.status": { protocol_version: "2.0", browsers: [], sessions: [] } }),
    cliVersion: async () => `bsk ${BSK_CLI_VERSION}`,
  });
  assert.equal(report.ready, false);
  assert.equal(report.nextStep, releaseStep(BSK_LEGACY_CLI_VERSION));
});

test("bskOnboard moves a daemon refusing a 1.x extension to bsk 0.5.0 and reports it ready", async (t) => {
  const home = userHomeWithKicks([{ peer: "1.3", local: "2.0", agoMs: 1_000 }]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { client, moves, upgradeCli } = daemon(
    { protocol: "2.0", browsers: [] },
    { protocol: "1.9", browsers: [v1Browser] },
  );
  const report = await bskOnboard({
    ...doctorBase,
    home,
    env: { HOME: home },
    client,
    cliVersion: async () => `bsk ${moves.at(-1) ?? BSK_CLI_VERSION}`,
    waitTotalMs: 0,
    upgradeCli,
    onNotice: () => {},
  });
  assert.deepEqual(moves, [BSK_LEGACY_CLI_VERSION]);
  assert.equal(report.upgrade?.to, BSK_LEGACY_CLI_VERSION);
  assert.equal(report.cli.version, BSK_LEGACY_CLI_VERSION);
  assert.equal(report.ready, true);
});
