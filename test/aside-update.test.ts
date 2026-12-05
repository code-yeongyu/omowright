// The update-before-connect gate (#397): connectAside() keeps the Aside CLI on its newest release
// before it starts a REPL, and says so whenever it cannot. Public contract: the call order on the
// CLI, AsideReplError code `aside_update_failed`, `session.cliUpdate`, and connectBrowser()'s
// stated fallback when the gate refuses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AsideReplError, AsideSession, BskSession, connectAside, connectBrowser } from "../src/index.ts";
import { stubClient } from "./fixtures/bsk-stub-client.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-aside-repl.ts");
const OLD = "1.26.1107.24";
const NEW = "1.26.1126.1735";

function fakeCli(fake: Readonly<Record<string, string>> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "omow-aside-update-"));
  const log = path.join(dir, "calls.log");
  const versionFile = path.join(dir, "version");
  writeFileSync(versionFile, `${OLD}\n`);
  writeFileSync(log, "");
  return {
    options: {
      asideCommand: [process.execPath, FAKE] as const,
      env: { ...process.env, FAKE_ASIDE_LOG: log, FAKE_ASIDE_VERSION_FILE: versionFile, ...fake },
    },
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
  };
}

// A session start is any `repl` or `mcp` call that is not a `--help` probe.
const startsSession = (call: string) => /^(repl|mcp)\b/.test(call) && !call.includes("--help");

test("a newer announced release is installed with `update --yes` before the REPL starts", async () => {
  using cli = fakeCli({ FAKE_ASIDE_LATEST: NEW });
  const aside = await connectAside(cli.options);
  try {
    assert.deepEqual(aside.cliUpdate, { checked: true, current: NEW, latest: NEW, updatedFrom: OLD, note: null });
    const calls = cli.calls();
    const update = calls.indexOf("update --yes");
    assert.ok(update > calls.indexOf("guide") && calls.indexOf("guide") >= 0, calls.join(" | "));
    assert.ok(update < calls.findIndex(startsSession), calls.join(" | "));
    assert.equal(await aside.run("return 1"), 1);
  } finally {
    await aside.close();
  }
});

test("an up-to-date CLI connects without running update", async () => {
  using cli = fakeCli();
  const aside = await connectAside(cli.options);
  try {
    assert.deepEqual(aside.cliUpdate, { checked: true, current: OLD, latest: OLD, updatedFrom: null, note: null });
    assert.ok(!cli.calls().some((call) => call.startsWith("update")));
  } finally {
    await aside.close();
  }
});

// Only a hanging CLI tests the time limit; a CLI that exits gets a budget no runner's process
// start can use up, so the outcome under test never turns into a timeout (#437).
const HANG_BUDGET_MS = 300;
const EXIT_BUDGET_MS = 60_000;

for (const [name, fake, detail, updateTimeoutMs] of [
  ["exits non-zero", { FAKE_ASIDE_UPDATE: "fail" }, /could not download the release/, EXIT_BUDGET_MS],
  ["installs nothing", { FAKE_ASIDE_UPDATE: "noop" }, /still reports 1\.26\.1107\.24/, EXIT_BUDGET_MS],
  ["hangs past its time limit", { FAKE_ASIDE_UPDATE: "hang" }, /did not finish within 300 ms/, HANG_BUDGET_MS],
] as const) {
  test(`an update that ${name} refuses to connect with aside_update_failed`, async () => {
    using cli = fakeCli({ FAKE_ASIDE_LATEST: NEW, ...fake });
    await assert.rejects(connectAside({ ...cli.options, updateTimeoutMs }), (error) => {
      assert.ok(error instanceof AsideReplError);
      assert.equal(error.code, "aside_update_failed");
      assert.match(error.message, new RegExp(`${OLD.replaceAll(".", "\\.")}.*${NEW.replaceAll(".", "\\.")}`));
      assert.match(error.message, detail);
      assert.match(error.message, /aside update/);
      return true;
    });
    assert.ok(!cli.calls().some(startsSession), cli.calls().join(" | "));
  });
}

// A CLI that cannot report its latest release still connects, but never silently: the
// limitation travels on the session.
for (const [name, fake, updateCheckTimeoutMs] of [
  ["has no `guide` command", { FAKE_ASIDE_NO_GUIDE: "1" }, EXIT_BUDGET_MS],
  ["does not answer `guide` in time", { FAKE_ASIDE_GUIDE_HANG: "1" }, HANG_BUDGET_MS],
] as const) {
  test(`a CLI that ${name} connects and records why it was not checked`, async () => {
    using cli = fakeCli(fake);
    const aside = await connectAside({ ...cli.options, updateCheckTimeoutMs });
    try {
      assert.equal(aside.cliUpdate.checked, false);
      assert.equal(aside.cliUpdate.current, OLD);
      assert.match(aside.cliUpdate.note ?? "", /could not check for a newer Aside CLI/);
    } finally {
      await aside.close();
    }
  });
}

test("updateCli: false skips the check", async () => {
  using cli = fakeCli({ FAKE_ASIDE_LATEST: NEW });
  const aside = await connectAside({ ...cli.options, updateCli: false });
  try {
    assert.equal(aside.cliUpdate.checked, false);
    assert.match(aside.cliUpdate.note ?? "", /updateCli: false/);
    assert.ok(!cli.calls().some((call) => call === "guide" || call.startsWith("update")));
  } finally {
    await aside.close();
  }
});

// Engine order stays Aside > Ego > BrowserSkill > CloakBrowser: a refused Aside update is a
// recorded reason on the aside attempt, and the next engine in order connects.
test("connectBrowser falls back to BrowserSkill with the update failure as Aside's stated reason", async () => {
  using cli = fakeCli({ FAKE_ASIDE_LATEST: NEW, FAKE_ASIDE_UPDATE: "fail" });
  const { engine, handle, attempts } = await connectBrowser({
    allow: ["aside", "ego", "bsk"],
    aside: cli.options,
    bsk: {
      client: stubClient({
        "system.status": { browsers: [{ instance_id: "b1", browser_name: "chrome" }] },
        "session.start": { session_id: "s1", browser_instance_id: "b1" },
      }),
    },
  });
  assert.equal(engine, "bsk");
  assert.ok(handle instanceof BskSession);
  assert.deepEqual(
    attempts.map((a) => [a.engine, a.ok]),
    [
      ["aside", false],
      ["ego", false],
      ["bsk", true],
      ["cloak", false],
    ],
  );
  assert.match(attempts[0]?.reason ?? "", /^aside_update_failed: .*1\.26\.1126\.1735/);
});

test("connectBrowser names the CLI update in Aside's verified text", async () => {
  using cli = fakeCli({ FAKE_ASIDE_LATEST: NEW });
  const { handle, attempts } = await connectBrowser({ allow: ["aside"], aside: cli.options });
  try {
    assert.equal(
      attempts[0]?.verified,
      `aside repl evaluated a probe call; updated the Aside CLI from ${OLD} to ${NEW}`,
    );
  } finally {
    if (handle instanceof AsideSession) await handle.close();
  }
});
