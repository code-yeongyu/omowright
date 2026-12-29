import { readFileSync } from "node:fs";
import { installPinnedBrowser } from "../../src/pinned-browser-install.ts";
import type { PinnedBrowserTarget } from "../../src/pinned-browser-manifest.ts";

interface ChildConfig {
  readonly dir: string;
  readonly target: PinnedBrowserTarget;
  readonly progressIntervalMs?: number | undefined;
}

function stringField(value: object, key: string): string {
  const field = Reflect.get(value, key);
  if (typeof field !== "string") throw new Error(`invalid config field ${key}`);
  return field;
}

function numberField(value: object, key: string): number {
  const field = Reflect.get(value, key);
  if (typeof field !== "number") throw new Error(`invalid config field ${key}`);
  return field;
}

function readTarget(value: unknown): PinnedBrowserTarget {
  if (typeof value !== "object" || value === null) throw new Error("invalid target");
  const platform = Reflect.get(value, "platform");
  if (platform !== "mac-arm64" && platform !== "mac-x64" && platform !== "linux64" && platform !== "win64") {
    throw new Error("invalid target platform");
  }
  return {
    platform,
    version: stringField(value, "version"),
    url: stringField(value, "url"),
    bytes: numberField(value, "bytes"),
    sha256: stringField(value, "sha256"),
    unpackedBytes: numberField(value, "unpackedBytes"),
    executable: stringField(value, "executable"),
  };
}

function readConfig(configPath: string): ChildConfig {
  const raw: unknown = JSON.parse(readFileSync(configPath, "utf8"));
  if (typeof raw !== "object" || raw === null) throw new Error("invalid config");
  const progressIntervalMs = Reflect.get(raw, "progressIntervalMs");
  return {
    dir: stringField(raw, "dir"),
    target: readTarget(Reflect.get(raw, "target")),
    ...(typeof progressIntervalMs === "number" ? { progressIntervalMs } : {}),
  };
}

const configPath = process.argv[2];
if (configPath === undefined) throw new Error("missing config path");
const config = readConfig(configPath);
process.stdout.write("START\n");
try {
  const result = await installPinnedBrowser(
    {
      dir: config.dir,
      onProgress: (progress) => {
        process.stdout.write(`PROGRESS ${JSON.stringify(progress)}\n`);
      },
    },
    {
      target: config.target,
      ...(config.progressIntervalMs === undefined ? {} : { progressIntervalMs: config.progressIntervalMs }),
    },
  );
  process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
} catch (error) {
  process.stderr.write(`ERROR ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
