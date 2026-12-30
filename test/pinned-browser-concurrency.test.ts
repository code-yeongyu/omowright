import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { installPinnedBrowser } from "../src/pinned-browser-install.ts";
import { pinnedBrowserLayout } from "../src/pinned-browser-storage.ts";
import type { PinnedBrowserTarget } from "../src/pinned-browser-manifest.ts";
import {
  headerValue,
  requestAt,
  sampleArchive,
  sendArchive,
  startTestServer,
  targetFor,
  tempDir,
} from "./fixtures/pinned-browser.ts";

const childScript = fileURLToPath(new URL("./fixtures/pinned-browser-child.ts", import.meta.url));

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(OMO_|SENPI_|PI_)/.test(key)) env[key] = value;
  }
  return env;
}

function spawnWorker(configPath: string, t: { after(fn: () => void): void }) {
  const child = spawn(process.execPath, [childScript, configPath], {
    stdio: ["ignore", "pipe", "pipe"],
    env: childEnv(),
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const lines: string[] = [];
  const listeners = new Set<(line: string) => void>();
  const reader = createInterface({ input: child.stdout });
  reader.on("line", (line) => {
    lines.push(line);
    for (const listener of listeners) listener(line);
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code));
  });
  const waitForLine = (predicate: (line: string) => boolean): Promise<string> => {
    const found = lines.find(predicate);
    if (found !== undefined) return Promise.resolve(found);
    return new Promise((resolve) => {
      const listener = (line: string) => {
        if (!predicate(line)) return;
        listeners.delete(listener);
        resolve(line);
      };
      listeners.add(listener);
    });
  };
  return { child, exited, waitForLine, stderr: () => stderr };
}

function jsonAfter(line: string, prefix: string): unknown {
  assert.ok(line.startsWith(prefix), `line does not start with ${prefix}`);
  return JSON.parse(line.slice(prefix.length));
}

async function writeConfig(root: string, target: PinnedBrowserTarget): Promise<string> {
  const file = path.join(root, `worker-${randomUUID()}.json`);
  await writeFile(file, JSON.stringify({ dir: path.join(root, "store"), target, progressIntervalMs: 0 }));
  return file;
}

test("two callers in one process wait for one download and get the same result", async (t) => {
  const dir = await tempDir(t);
  const archive = sampleArchive();
  let requestCount = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrived = () => {};
  const firstRequest = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const server = await startTestServer(async (request, response) => {
    requestCount += 1;
    if (requestCount === 1) {
      arrived();
      await gate;
    }
    sendArchive(request, response, archive);
  });
  t.after(() => server.close());
  const target = targetFor(archive, { url: server.url });
  const first = installPinnedBrowser({ dir }, { target });
  await firstRequest;
  const secondStates: string[] = [];
  const second = installPinnedBrowser({ dir, onProgress: (state) => secondStates.push(state.phase) }, { target });
  release();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.deepEqual(secondResult, firstResult);
  assert.equal(server.requests.length, 1);
  assert.deepEqual(secondStates, ["done"]);
  assert.equal(existsSync(pinnedBrowserLayout(dir, target).executablePath), true);
});

test("two processes calling at once share one download and result", async (t) => {
  const root = await tempDir(t);
  const archive = sampleArchive();
  let requestCount = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrived = () => {};
  const firstRequest = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const server = await startTestServer(async (request, response) => {
    requestCount += 1;
    if (requestCount === 1) {
      arrived();
      await gate;
    }
    sendArchive(request, response, archive);
  });
  t.after(() => server.close());
  const target = targetFor(archive, { url: server.url });
  const config = await writeConfig(root, target);
  const first = spawnWorker(config, t);
  const second = spawnWorker(config, t);
  await Promise.all([first.waitForLine((line) => line === "START"), second.waitForLine((line) => line === "START")]);
  await firstRequest;
  release();
  const resultLines = await Promise.all([
    first.waitForLine((line) => line.startsWith("RESULT ")),
    second.waitForLine((line) => line.startsWith("RESULT ")),
  ]);
  assert.deepEqual(jsonAfter(resultLines[0] ?? "", "RESULT "), jsonAfter(resultLines[1] ?? "", "RESULT "));
  assert.equal(await first.exited, 0, first.stderr());
  assert.equal(await second.exited, 0, second.stderr());
  assert.equal(server.requests.length, 1);
  assert.equal(existsSync(pinnedBrowserLayout(path.join(root, "store"), target).executablePath), true);
});

test("a caller takes over and resumes after the first caller is killed", async (t) => {
  const root = await tempDir(t);
  const archive = sampleArchive();
  let requestCount = 0;
  const server = await startTestServer((request, response) => {
    requestCount += 1;
    if (requestCount === 1) {
      response.writeHead(200, { etag: '"v1"', "content-length": String(archive.length) });
      response.write(archive.subarray(0, 30));
      return;
    }
    sendArchive(request, response, archive, { etag: '"v1"' });
  });
  t.after(() => server.close());
  const target = targetFor(archive, { url: server.url });
  const dir = path.join(root, "store");
  const layout = pinnedBrowserLayout(dir, target);
  const config = await writeConfig(root, target);
  const worker = spawnWorker(config, t);
  const progressLine = await worker.waitForLine((line) => {
    if (!line.startsWith("PROGRESS ")) return false;
    const progress: unknown = JSON.parse(line.slice("PROGRESS ".length));
    return typeof progress === "object" && progress !== null && Reflect.get(progress, "received") > 0;
  });
  assert.ok(progressLine.length > 0);
  worker.child.kill("SIGKILL");
  await worker.exited;
  const partialSize = (await stat(layout.partPath)).size;
  assert.ok(partialSize > 0 && partialSize < archive.length);
  const result = await installPinnedBrowser({ dir }, { target, lockTimeoutMs: 50 });
  assert.equal(result.path, layout.executablePath);
  assert.equal(server.requests.length, 2);
  assert.equal(headerValue(requestAt(server, 1), "range"), `bytes=${partialSize}-`);
  assert.equal(headerValue(requestAt(server, 1), "if-range"), '"v1"');
  assert.equal(await readFile(layout.executablePath, "utf8"), "#!/bin/sh\necho pinned-browser\n");
  assert.equal(existsSync(layout.partPath), false);
});
