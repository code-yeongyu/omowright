import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

type Env = Readonly<Record<string, string | undefined>>;

/** Where a headed browser draws: the environment to start it with, and how to stop a display started for it. */
export interface AppDisplay {
  readonly env: Readonly<Record<string, string>>;
  stop(): Promise<void>;
}

export class DisplayUnavailableError extends Error {
  override readonly name = "DisplayUnavailableError";
}

const NO_DISPLAY: AppDisplay = { env: {}, stop: async () => undefined };
const FIRST_DISPLAY = 99;
const TRIES = 20;
const READY_MS = 10_000;

const hasDisplay = (env: Env): boolean => Boolean(env["DISPLAY"] || env["WAYLAND_DISPLAY"]);

function onPath(name: string, env: Env): boolean {
  return (env["PATH"] ?? "").split(delimiter).some((dir) => dir !== "" && existsSync(join(dir, name)));
}

/** Why a headed Linux browser cannot get a display here, or null when it can. */
export function displayPrerequisite(env: Env): string | null {
  if (hasDisplay(env)) return null;
  const missing = ["Xvfb", "xauth"].filter((name) => !onPath(name, env));
  return missing.length === 0
    ? null
    : `no DISPLAY or WAYLAND_DISPLAY is set; a virtual display needs ${missing.join(" and ")}`;
}

const exited = (child: ChildProcess): Promise<number | null> =>
  child.exitCode !== null
    ? Promise.resolve(child.exitCode)
    : new Promise((done) => child.once("exit", (code) => done(code)));

async function run(command: string, args: readonly string[], env: Env): Promise<void> {
  const child = spawn(command, args, { stdio: "ignore", env });
  const failed = new Promise<never>((_, reject) => child.once("error", reject));
  const code = await Promise.race([exited(child), failed]);
  if (code !== 0) throw new DisplayUnavailableError(`${command} exited ${code}`);
}

/** Starts Xvfb on `:number` with the cookie in `auth`; resolves once it accepts clients, or null if it could not. */
function startXvfb(number: number, auth: string, env: Env): Promise<ChildProcess | null> {
  const args = [`:${number}`, "-auth", auth, "-nolisten", "tcp", "-screen", "0", "1280x800x24", "-displayfd", "3"];
  const child = spawn("Xvfb", args, { stdio: ["ignore", "ignore", "ignore", "pipe"], env });
  return new Promise((done) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done(null);
    }, READY_MS);
    const settle = (value: ChildProcess | null) => {
      clearTimeout(timer);
      done(value);
    };
    child.stdio[3]?.once("data", () => settle(child));
    child.once("error", () => settle(null));
    child.once("exit", () => settle(null));
  });
}

/**
 * The display a headed browser draws on. macOS and Windows draw a normal window, and Linux uses the display the
 * environment already names. A Linux host without one (a server, a VM) gets a private virtual display: Xvfb with no
 * TCP listener and an MIT cookie written 0600 under `dir`, so no other user's process can watch or drive it.
 */
export async function startDisplay(options: {
  readonly platform: NodeJS.Platform;
  readonly env: Env;
  readonly dir: string;
}): Promise<AppDisplay> {
  if (options.platform !== "linux" || hasDisplay(options.env)) return NO_DISPLAY;
  const missing = displayPrerequisite(options.env);
  if (missing !== null) throw new DisplayUnavailableError(missing);
  const auth = join(options.dir, "Xauthority");
  writeFileSync(auth, "", { mode: 0o600 });
  const cookie = randomBytes(16).toString("hex");
  for (let number = FIRST_DISPLAY; number < FIRST_DISPLAY + TRIES; number += 1) {
    if (existsSync(`/tmp/.X${number}-lock`)) continue;
    await run("xauth", ["-f", auth, "add", `:${number}`, ".", cookie], options.env).catch((error: unknown) => {
      const why = error instanceof Error ? error.message : String(error);
      throw new DisplayUnavailableError(`xauth is needed for a virtual display: ${why}`);
    });
    const server = await startXvfb(number, auth, options.env);
    if (server === null) continue;
    return {
      env: { DISPLAY: `:${number}`, XAUTHORITY: auth },
      stop: async () => {
        if (server.exitCode !== null) return;
        server.kill("SIGTERM");
        await exited(server);
      },
    };
  }
  throw new DisplayUnavailableError("no virtual display could start (is Xvfb installed?)");
}
