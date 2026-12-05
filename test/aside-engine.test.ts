import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn as spawnChild } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AsideReplError, connectAside, findAsideBinary } from "../src/index.ts";
import type { ConnectAsideOptions } from "../src/aside/session-types.ts";
import { field } from "./fixtures/read-field.ts";
import { replTransportFor } from "../src/aside/cli-contract.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-aside-repl.ts");
const asideCommand = [process.execPath, FAKE];
const cliEnv = (fake: Readonly<Record<string, string>>) => ({ ...process.env, ...fake });

// Every engine contract below must hold on both `aside repl` contracts the CLI has shipped (#255):
// 1.26.916 evaluates each piped stdin line, 1.26.1107 runs piped stdin as one script at EOF and
// keeps its long-lived REPL session behind `aside mcp`.
const CLIS: { name: string; env: Readonly<Record<string, string>> }[] = [
  { name: "CLI 1.26.916, one eval per stdin line", env: {} },
  { name: "CLI 1.26.1107, piped stdin runs at EOF", env: { FAKE_ASIDE_CLI: "1.26.1107.24" } },
];

for (const cli of CLIS) {
  const connect = (options: ConnectAsideOptions = {}) =>
    connectAside({ asideCommand, env: cliEnv(cli.env), ...options });

  // The Aside engine's public contract over the REPL protocol: one child keeps state across
  // calls, multi-line source runs as one call, results come back as JSON values separate
  // from console output, and the session names the account.
  test(`[${cli.name}] connectAside keeps one REPL session and returns each call's value apart from its logs`, async () => {
    const aside = await connect({ account: "u1" });
    try {
      assert.equal(aside.engine, "aside");
      assert.equal(aside.account, "u1");
      assert.equal(await aside.run("globalThis.omowCount = 41;\nreturn null;"), null);
      const { value, logs } = await aside.runWithLogs(
        'console.log("from the page");\nreturn { next: globalThis.omowCount + 1 };',
      );
      assert.deepEqual(value, { next: 42 });
      assert.deepEqual(logs, ["from the page"]);
    } finally {
      await aside.close();
    }
  });

  // The REPL's [error] marker is the only failure signal; a call that throws must reject with
  // the REPL's own message, and the session must stay usable for the next call.
  test(`[${cli.name}] a failing call rejects with AsideReplError and the session keeps working`, async () => {
    const aside = await connect();
    try {
      await assert.rejects(aside.run('throw new Error("no such tab")'), (error) => {
        assert.ok(error instanceof AsideReplError);
        assert.equal(error.code, "repl_error");
        assert.match(error.message, /no such tab/);
        return true;
      });
      assert.equal(await aside.run("return 7"), 7);
      await assert.rejects(
        aside.run("return () => 1"),
        (error) => error instanceof AsideReplError && error.code === "repl_unserializable",
      );
      assert.equal(await aside.run("return 8"), 8);
    } finally {
      await aside.close();
    }
  });

  // open() makes the tab the REPL's current page, and snapshot({ find }) applies omowright's
  // search to Aside's tree, so the agent reads only the matching lines.
  test(`[${cli.name}] open and snapshot with find narrow Aside's tree to the matching lines`, async () => {
    const aside = await connect();
    try {
      await assert.rejects(aside.snapshot(), /no current page/);
      assert.deepEqual(await aside.open("https://example.com/"), {
        url: "https://example.com/",
        title: "Title of https://example.com/",
      });
      const full = await aside.snapshot();
      assert.equal(String(field(full, "tree")).split("\n").length, 4);
      assert.equal(field(full, "diff"), "");
      assert.deepEqual(await aside.snapshot({ find: "pay", context: 0 }), {
        tree: '- link "Pay later" [ref=e1]\n...\n- button "Pay now" [ref=e2]',
        find: { query: "pay", matches: 2 },
      });
      await assert.rejects(aside.snapshot({ context: 1 }), TypeError);
    } finally {
      await aside.close();
    }
  });

  // #313: Aside ends one evaluation after 120 s and resets its REPL; a CLI can also die or freeze.
  // Each way of losing the REPL ends the call with repl_reset and stateLost, the interrupted code
  // is not replayed, and the session's next call runs on a fresh REPL instead of a closed session.
  for (const [cause, code, evalLimit] of [
    ["the call runs into the CLI's evaluation limit", "await new Promise((wake) => setTimeout(wake, 1_500));", "300"],
    ["the call outlives its own callTimeoutMs", "await new Promise(() => {});", undefined],
    ["the CLI exits mid-call", "exitCli(3);", undefined],
    ["the CLI stops answering", "freeze();", undefined],
  ] as const) {
    test(`[${cli.name}] ${cause}: repl_reset with stateLost, then the session works again`, async () => {
      const aside = await connectAside({
        asideCommand,
        env: cliEnv({ ...cli.env, ...(evalLimit ? { FAKE_ASIDE_EVAL_LIMIT_MS: evalLimit } : {}) }),
        callTimeoutMs: 2_000,
      });
      try {
        await aside.run("globalThis.omowKept = 5;\nreturn null;");
        await assert.rejects(aside.run(`${code}\nreturn 1;`), (error) => {
          assert.ok(error instanceof AsideReplError);
          assert.equal(error.code, "repl_reset");
          assert.equal(error.stateLost, true);
          return true;
        });
        assert.equal(await aside.run("return globalThis.omowKept ?? null"), null);
        assert.equal(await aside.run("return 7"), 7);
      } finally {
        await aside.close();
      }
    });
  }

  // A REPL reset between calls is caught before the next call runs: running it on a blank REPL
  // would act on the page without the state the caller set up.
  test(`[${cli.name}] a REPL reset between calls fails the next call before it runs, then the session works`, async () => {
    const aside = await connect();
    try {
      await aside.run("globalThis.omowKept = 5;\nreturn null;");
      assert.equal(await aside.run("resetRepl();\nreturn 1;"), 1);
      await assert.rejects(aside.run("globalThis.omowRan = true;\nreturn 2;"), (error) => {
        assert.ok(error instanceof AsideReplError);
        assert.equal(error.code, "repl_reset");
        assert.equal(error.stateLost, true);
        assert.match(error.message, /did not run/);
        return true;
      });
      assert.deepEqual(await aside.run("return [globalThis.omowKept ?? null, globalThis.omowRan ?? null]"), [
        null,
        null,
      ]);
    } finally {
      await aside.close();
    }
  });

  // #313 review: when the CLI itself fails an evaluation, one probe decides stateLost. A probe that
  // fails too must not leave the answer unknown: the call keeps the CLI's error, with stateLost true.
  if (cli.env["FAKE_ASIDE_CLI"])
    for (const [label, failures, stateLost] of [
      ["the REPL kept its state", 1, false],
      ["the state probe fails too", 2, true],
    ] as const) {
      test(`[${cli.name}] the CLI fails an evaluation and ${label}: repl_error with stateLost ${stateLost}`, async () => {
        const aside = await connect();
        try {
          await aside.run("globalThis.omowKept = 5;\nreturn null;");
          await assert.rejects(aside.run(`cliDown(${failures});\nreturn 1;`), (error) => {
            assert.ok(error instanceof AsideReplError);
            assert.equal(error.code, "repl_error");
            assert.equal(error.stateLost, stateLost);
            assert.match(error.message, /Could not connect to Aside/);
            return true;
          });
          assert.equal(await aside.run("return globalThis.omowKept"), 5);
        } finally {
          await aside.close();
        }
      });
    }

  // #313: a human step outlasts the CLI's evaluation limit. waitFor() checks in short calls until
  // the check passes, so the page and globals stay; when it gives up, the session is still usable.
  test(`[${cli.name}] waitFor outlasts the CLI's evaluation limit, keeps globals and times out cleanly`, async () => {
    const aside = await connectAside({
      asideCommand,
      env: cliEnv({ ...cli.env, FAKE_ASIDE_EVAL_LIMIT_MS: "300" }),
      callTimeoutMs: 2_000,
    });
    try {
      await aside.run("globalThis.omowKept = 5;\nglobalThis.omowChecks = 0;\nreturn null;");
      const code = await aside.waitFor(
        "globalThis.omowChecks += 1;\nreturn globalThis.omowChecks >= 8 ? 'code-' + globalThis.omowKept : null;",
        { timeoutMs: 10_000, intervalMs: 100 },
      );
      assert.equal(code, "code-5");
      await assert.rejects(aside.waitFor("return 1;", { intervalMs: Number.NaN }), RangeError);
      await assert.rejects(aside.waitFor("return 1;", { timeoutMs: Number.POSITIVE_INFINITY }), RangeError);
      await assert.rejects(aside.waitFor("return false;", { timeoutMs: 400, intervalMs: 100 }), (error) => {
        assert.ok(error instanceof AsideReplError);
        assert.equal(error.code, "repl_timeout");
        assert.equal(error.stateLost, false);
        return true;
      });
      assert.equal(await aside.run("return globalThis.omowChecks"), 8);
    } finally {
      await aside.close();
    }
  });
}

// Page output can contain the prompt text, and the pipe can split right after it; the call
// must still end at its own [ok] marker, and the next call must read its own answer.
test("output that contains the prompt text and arrives split keeps calls in step", async () => {
  const aside = await connectAside({ asideCommand });
  try {
    const { value, logs } = await aside.runWithLogs('await splitWrite("tricky repl > ", "tail\\n");\nreturn 5;');
    assert.equal(value, 5);
    assert.deepEqual(logs, ["tricky repl > tail"]);
    assert.equal(await aside.run("return 6"), 6);
    const fake = await aside.runWithLogs('await splitWrite("[ok | 3ms]\\nrepl > ", "after\\n");\nreturn 9;');
    assert.equal(fake.value, 9);
    assert.equal(await aside.run("return 10"), 10);
    const fakeError = await aside.runWithLogs('await splitWrite("[error | 3ms]\\nrepl > ", "after\\n");\nreturn 11;');
    assert.equal(fakeError.value, 11);
    assert.equal(await aside.run("return 12"), 12);
  } finally {
    await aside.close();
  }
});

// A CLI that keeps no session omowright can drive must fail fast with a typed error naming its
// version, never an empty 15 s start timeout (#255).
test("a CLI with no usable REPL protocol fails with a typed error naming its version", async () => {
  await assert.rejects(
    connectAside({ asideCommand, env: cliEnv({ FAKE_ASIDE_CLI: "1.26.1107.24", FAKE_ASIDE_MCP_TOOLS: "none" }) }),
    (error) => {
      assert.ok(error instanceof AsideReplError);
      assert.equal(error.code, "repl_unsupported_cli");
      assert.match(error.message, /1\.26\.1107\.24/);
      return true;
    },
  );
  await assert.rejects(
    connectAside({ asideCommand, env: cliEnv({ FAKE_ASIDE_SILENT: "1" }), startTimeoutMs: 500 }),
    (error) => {
      assert.ok(error instanceof AsideReplError);
      assert.equal(error.code, "repl_start_timeout");
      assert.match(error.message, /1\.26\.916\.1741/);
      return true;
    },
  );
});

// JSON-RPC protocol contract: `aside mcp` may send requests of its own, and its id space is its own,
// so a server `ping` can carry the id of the pending call. Only a response settles a call; a ping
// gets an empty result and any other server request gets method-not-found.
test("aside mcp server requests are answered and never settle the pending call", async () => {
  const aside = await connectAside({
    asideCommand,
    env: cliEnv({ FAKE_ASIDE_CLI: "1.26.1107.24", FAKE_ASIDE_MCP_SERVER_REQUESTS: "1" }),
  });
  try {
    assert.equal(await aside.run("return 3"), 3);
    assert.equal(await aside.run("return 4"), 4);
  } finally {
    await aside.close();
  }
});

// close() must not leave an `aside mcp` running, even one that ignores SIGTERM after a call timed out.
// #313 review: when no fresh CLI can be started, the call says the session is closed and state lost;
// close() during a reconnect leaves no CLI behind and the call reports repl_closed, not a reset.
test("a reconnect that cannot start the CLI fails the call with repl_closed and stateLost", async () => {
  let spawns = 0;
  const aside = await connectAside({
    asideCommand,
    env: cliEnv({ FAKE_ASIDE_CLI: "1.26.1107.24" }),
    spawn: (command, args, options) => {
      if (args.at(-1) === "mcp" && ++spawns > 1)
        return spawnChild(path.join(path.dirname(FAKE), "no-such-aside"), args, options);
      return spawnChild(command, args, options);
    },
  });
  try {
    await assert.rejects(aside.run("exitCli(3);\nreturn 1;"), (error) => {
      assert.ok(error instanceof AsideReplError);
      assert.equal(error.code, "repl_closed");
      assert.equal(error.stateLost, true);
      assert.match(error.message, /reconnecting to Aside failed/);
      return true;
    });
  } finally {
    await aside.close();
  }
});

test("close() during a reconnect reports repl_closed and leaves no CLI running", async () => {
  const children: ChildProcess[] = [];
  let closing: Promise<void> | undefined;
  let aside: Awaited<ReturnType<typeof connectAside>> | undefined;
  aside = await connectAside({
    asideCommand,
    env: cliEnv({ FAKE_ASIDE_CLI: "1.26.1107.24" }),
    spawn: (command, args, options) => {
      const child = spawnChild(command, args, options);
      if (args.at(-1) === "mcp") {
        children.push(child);
        if (children.length === 2) closing = aside?.close();
      }
      return child;
    },
  });
  try {
    await assert.rejects(aside.run("exitCli(3);\nreturn 1;"), (error) => {
      assert.ok(error instanceof AsideReplError);
      assert.equal(error.code, "repl_closed");
      assert.equal(error.stateLost, true);
      return true;
    });
    await closing;
    assert.equal(children.length, 2);
    for (const { pid } of children) {
      assert.ok(pid !== undefined);
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

test("close() after a call timeout ends an aside mcp that ignores SIGTERM", { timeout: 15_000 }, async () => {
  const children: ChildProcess[] = [];
  const aside = await connectAside({
    asideCommand,
    env: cliEnv({ FAKE_ASIDE_CLI: "1.26.1107.24", FAKE_ASIDE_STUBBORN: "1" }),
    callTimeoutMs: 300,
    spawn: (command, args, options) => {
      const child = spawnChild(command, args, options);
      if (args.at(-1) === "mcp") children.push(child);
      return child;
    },
  });
  const [child] = children;
  assert.ok(child, "connectAside spawned an aside mcp child");
  try {
    await assert.rejects(
      aside.run("await new Promise(() => {});\nreturn 1;"),
      (error) => error instanceof AsideReplError && error.code === "repl_reset",
    );
    await aside.close();
    assert.equal(children.length, 2, "the timed-out child was replaced by a fresh one");
    for (const { pid } of children) {
      assert.ok(pid !== undefined);
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
  } finally {
    for (const spawned of children)
      if (spawned.exitCode === null && spawned.signalCode === null) spawned.kill("SIGKILL");
  }
});

// The `aside repl --help` probe has its own short budget, so a CLI whose help never answers costs a
// few seconds, not the whole start budget twice. On a probe timeout the transport is `aside mcp` when
// `aside mcp --help` lists a repl tool, else the line protocol.
test(
  "a hung help probe falls back within its own budget, to mcp only when aside mcp lists a repl tool",
  { timeout: 15_000 },
  async () => {
    const started = Date.now();
    const connections = await Promise.allSettled([
      connectAside({
        asideCommand,
        env: cliEnv({ FAKE_ASIDE_CLI: "1.26.1107.24", FAKE_ASIDE_HELP_HANG: "1" }),
        startTimeoutMs: 30_000,
      }),
      connectAside({ asideCommand, env: cliEnv({ FAKE_ASIDE_HELP_HANG: "1" }), startTimeoutMs: 30_000 }),
    ]);
    const sessions = connections.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    try {
      for (const result of connections) if (result.status === "rejected") throw result.reason;
      const [mcp, line] = sessions;
      assert.ok(mcp && line);
      assert.ok(Date.now() - started < 12_000);
      assert.equal(await mcp.run("globalThis.omowKept = 5;\nreturn 1;"), 1);
      assert.equal(await mcp.run("return globalThis.omowKept"), 5);
      assert.equal(await line.run("return 6"), 6);
      assert.equal(line.sessionDir, "~/.aside/u/0/sessions/fake");
    } finally {
      await Promise.all(sessions.map((session) => session.close()));
    }
  },
);

// The CLI help contract lists a tool name followed by whitespace, not a word boundary:
// repl-foo must never opt a CLI into the MCP transport. Existing coverage only listed repl.
test("MCP help fallback requires the exact repl tool name", { timeout: 15_000 }, async () => {
  const protocols = await Promise.all(
    ["repl", "repl-foo"].map((tool) =>
      replTransportFor({
        spawn: spawnChild,
        command: [process.execPath, FAKE],
        env: cliEnv({ FAKE_ASIDE_CLI: "1.26.1107.24", FAKE_ASIDE_HELP_HANG: "1", FAKE_ASIDE_MCP_HELP_TOOL: tool }),
        // Use the production CLI probe budget: a real interpreter needs time to start
        // under load before its help response can distinguish repl from repl-foo.
        timeoutMs: 5_000,
      }),
    ),
  );
  assert.deepEqual(protocols, ["mcp", "line"]);
});

test("connectAside names the missing CLI instead of failing to spawn", async () => {
  await assert.rejects(
    connectAside({ autoSetup: false, env: { PATH: "" }, home: "/nonexistent" }),
    (error) => error instanceof AsideReplError && error.code === "aside_not_found",
  );
});

// Platform contract: Aside's Windows installer puts the CLI under %LOCALAPPDATA%\Aside\CLI\current,
// which is not on PATH after `install.ps1 -SkipPathUpdate` (#255).
test("findAsideBinary finds the Windows installer's CLI off PATH", { skip: process.platform !== "win32" }, () => {
  const expected = path.join("C:\\Users\\someone\\AppData\\Local", "Aside", "CLI", "current", "aside.exe");
  assert.equal(
    findAsideBinary({
      env: { PATH: "", LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local" },
      home: "C:\\nonexistent",
      exists: (candidate) => candidate === expected,
    }),
    expected,
  );
});
