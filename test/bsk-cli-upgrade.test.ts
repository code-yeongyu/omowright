import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { connectBrowserSkill } from "../src/bsk/connect.ts";
import { UPGRADE_STEP, upgradeBskCli } from "../src/bsk/cli-upgrade.ts";
import type { CliUpgrade } from "../src/bsk/cli-upgrade.ts";
import { BSK_CLI_VERSION, BSK_PROTOCOL_VERSION } from "../src/bsk/install-cli.ts";
import { bskDoctor, bskOnboard } from "../src/bsk/onboard.ts";
import { stubClient } from "./fixtures/bsk-stub-client.ts";
import { field } from "./fixtures/read-field.ts";

// Release contract: BrowserSkill protocol majors do not interoperate (a 0.5.x daemon speaks 1.x, extension 0.6.0
// only 2.0), and the daemon's own update check is pinned, so a pin bump that leaves older CLIs in place strands every
// existing install with an extension it can never connect to.
for (const [installed, reinstalls] of [
  ["bsk 0.5.0", true],
  ["bsk 0.4.2", true],
  [null, true],
  [`bsk ${BSK_CLI_VERSION}`, false],
  ["bsk 0.7.1", false],
  ["bsk dev-build", false],
] as const) {
  test(`upgradeBskCli with ${installed ?? "no CLI"} ${reinstalls ? "installs the pin" : "keeps the CLI"} and stops the old daemon`, async () => {
    const installs: Array<string | undefined> = [];
    const stops: Array<string | undefined> = [];
    let current: string | null = installed;
    const result = await upgradeBskCli({
      env: { HOME: tmpdir() },
      bskBin: "/opt/tools/bsk",
      platform: "linux",
      cliVersion: async () => current,
      installCli: async ({ installDir }) => {
        installs.push(installDir);
        current = `bsk ${BSK_CLI_VERSION}`;
        return { installed: true, bskBin: "/opt/tools/bsk" };
      },
      stopDaemon: async ({ bskBin }) => {
        stops.push(bskBin);
      },
    });
    assert.deepEqual(installs, reinstalls ? ["/opt/tools"] : []);
    assert.deepEqual(stops, ["/opt/tools/bsk"]);
    assert.equal(result.reinstalled, reinstalls);
    assert.match(result.notice, /^omowright: /);
    if (reinstalls) assert.ok(result.notice.includes(`-> ${BSK_CLI_VERSION}`), result.notice);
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

const upgraded: CliUpgrade = { from: "0.5.0", to: BSK_CLI_VERSION, reinstalled: true, notice: "omowright: upgraded" };

function daemonOn(protocols: string[]) {
  let reads = 0;
  return stubClient({
    "system.status": () => ({
      protocol_version: protocols[Math.min(reads++, protocols.length - 1)],
      browsers: [{ instance_id: "inst-1" }],
    }),
    "session.start": { session_id: "s1", browser_instance_id: "inst-1" },
  });
}

test("connectBrowserSkill upgrades a daemon on an older protocol major once, says so, then starts the session", async () => {
  const client = daemonOn(["1.9", BSK_PROTOCOL_VERSION]);
  const notices: string[] = [];
  let upgrades = 0;
  const session = await connectBrowserSkill({
    client,
    upgradeCli: async () => {
      upgrades += 1;
      return upgraded;
    },
    onNotice: (line) => notices.push(line),
  });
  assert.equal(upgrades, 1);
  assert.deepEqual(notices, ["omowright: upgraded"]);
  assert.equal(session.sessionId, "s1");
});

for (const [label, protocols, upgradeCli, remedy] of [
  ["a caller transport on protocol 1.9", ["1.9"], undefined, /bskOnboard\(\)/],
  ["a daemon newer than the pin", ["3.0"], async () => upgraded, /update omowright/],
  ["a daemon still on 1.9 after the upgrade", ["1.9", "1.9"], async () => upgraded, /bsk daemon restart/],
] as const) {
  test(`connectBrowserSkill refuses ${label} with protocol_mismatch and starts no session`, async () => {
    const client = daemonOn([...protocols]);
    await assert.rejects(connectBrowserSkill({ client, upgradeCli, onNotice: () => {} }), (err) => {
      assert.equal(field(err, "code"), "protocol_mismatch");
      assert.match(String(field(err, "message")), remedy);
      return true;
    });
    assert.equal(
      client.calls.some((c) => c.method === "session.start"),
      false,
    );
  });
}

const quiet = { defaultBrowser: null, running: [], lastUsed: {} };

test("bskDoctor is not ready on a CLI below the pin, even with a browser connected, and names the upgrade", async () => {
  const report = await bskDoctor({
    client: stubClient({
      "system.status": { protocol_version: "1.9", browsers: [{ instance_id: "a" }], sessions: [] },
    }),
    platform: "linux",
    home: tmpdir(),
    bskBin: "/opt/tools/bsk",
    cliVersion: async () => "bsk 0.5.0",
    exists: () => false,
    signals: quiet,
  });
  assert.equal(report.ready, false);
  assert.equal(report.nextStep, UPGRADE_STEP);
});

test("bskOnboard moves a CLI below the pin before it reads the daemon and reports the upgrade", async () => {
  const order: string[] = [];
  const notices: string[] = [];
  let version = "bsk 0.5.0";
  const client = stubClient({
    "system.status": () => {
      order.push("status");
      return { protocol_version: BSK_PROTOCOL_VERSION, browsers: [{ instance_id: "a" }], sessions: [] };
    },
  });
  const report = await bskOnboard({
    client,
    platform: "linux",
    home: tmpdir(),
    bskBin: "/opt/tools/bsk",
    cliVersion: async () => version,
    exists: () => false,
    signals: quiet,
    waitTotalMs: 0,
    upgradeCli: async () => {
      order.push("upgrade");
      version = `bsk ${BSK_CLI_VERSION}`;
      return upgraded;
    },
    onNotice: (line) => notices.push(line),
  });
  assert.equal(order[0], "upgrade");
  assert.deepEqual(report.upgrade, upgraded);
  assert.equal(report.cli.version, BSK_CLI_VERSION);
  assert.deepEqual(notices, ["omowright: upgraded"]);
  assert.equal(report.ready, true);
});
