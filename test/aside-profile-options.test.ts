import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn as spawnChild } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectAside } from "../src/index.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-aside-repl.ts");
const asideCommand = [process.execPath, FAKE];

const TRANSPORTS = [
  { name: "line", env: {} },
  { name: "mcp", env: { FAKE_ASIDE_CLI: "1.26.1107.24" } },
] as const;

// Contract: `profile` and `incognito` select an Aside browser profile and window through the real
// CLI arguments of both transports, and the session reports the selection it was given.
for (const transport of TRANSPORTS) {
  test(`connectAside passes --profile and --incognito on the ${transport.name} transport`, async () => {
    const spawned: string[][] = [];
    const aside = await connectAside({
      asideCommand,
      env: { ...process.env, ...transport.env },
      profile: "profile-1",
      incognito: true,
      spawn: (command, args, options) => {
        spawned.push(args);
        return spawnChild(command, args, options);
      },
    });
    try {
      assert.deepEqual(await aside.run("return cliOptions"), { profile: "profile-1", incognito: true });
      assert.equal(aside.profile, "profile-1");
      assert.equal(aside.incognito, true);
      assert.ok(
        spawned.some(
          (args) =>
            args.includes("--profile") &&
            args[args.indexOf("--profile") + 1] === "profile-1" &&
            args.includes("--incognito"),
        ),
        "the spawned Aside command carries --profile profile-1 --incognito",
      );
    } finally {
      await aside.close();
    }
  });

  test(`connectAside leaves profile flags off when not requested on the ${transport.name} transport`, async () => {
    const spawned: string[][] = [];
    const aside = await connectAside({
      asideCommand,
      env: { ...process.env, ...transport.env },
      spawn: (command, args, options) => {
        spawned.push(args);
        return spawnChild(command, args, options);
      },
    });
    try {
      assert.deepEqual(await aside.run("return cliOptions"), { profile: null, incognito: false });
      assert.equal(aside.profile, null);
      assert.equal(aside.incognito, false);
      assert.ok(
        spawned.every((args) => !args.includes("--profile") && !args.includes("--incognito")),
        "no spawned Aside command carries profile flags",
      );
    } finally {
      await aside.close();
    }
  });
}

test("connectAside says in one line which profile it connected to", async (t) => {
  const lines: unknown[] = [];
  t.mock.method(console, "warn", (line: unknown) => lines.push(line));
  for (const options of [{ profile: "profile-1", incognito: true }, { profile: "profile-1" }, {}])
    await (await connectAside({ asideCommand, ...options })).close();
  assert.deepEqual(
    lines.filter((line) => String(line).startsWith("[aside] connected")),
    [
      '[aside] connected to profile "profile-1", incognito window',
      '[aside] connected to profile "profile-1"',
      "[aside] connected to Aside's default profile",
    ],
  );
});

test("connectAside refuses a profile id that is empty or could be read as a flag, before it starts the CLI", async () => {
  for (const profile of ["", "-x", "--host=other", "a\nb", "\u0000"]) {
    let started = false;
    await assert.rejects(
      connectAside({
        asideCommand,
        profile,
        spawn: (command, args, options) => {
          started = true;
          return spawnChild(command, args, options);
        },
      }),
      /profile must be an Aside profile id/,
    );
    assert.equal(started, false, JSON.stringify(profile));
  }
});
