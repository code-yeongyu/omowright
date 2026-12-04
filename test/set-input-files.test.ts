import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileInputError, launchAppBrowser, type AppBrowser } from "../src/index.ts";

// Public API contract: locator.setInputFiles hands local paths and in-memory payloads to a real
// <input type="file">, and refuses a missing path, a directory and a non-file target with FileInputError.
const skip = !process.env["SHELL_BIN"] && "SHELL_BIN is required";
const FORM = `data:text/html,<form><label id="pick">Photo<input id="f" type="file" multiple></label></form><p id="p">text</p>`;
const READ_FILES = `Promise.all([...document.getElementById("f").files].map(async (f) => [f.name, f.type, await f.text()]))`;

let root = "";
let app: AppBrowser | undefined;

// The launch pays the cold chrome-headless-shell start (past the default per-test limit on windows-latest, run
// 47364049568), the same allowance fill-secret.test.ts grants its first launch.
before(
  async () => {
    if (skip) return;
    root = await mkdtemp(path.join(tmpdir(), "omowright-upload-"));
    app = await launchAppBrowser({ dir: root, browserPath: process.env["SHELL_BIN"], headless: true, url: FORM });
  },
  { timeout: 30_000 },
);
after(async () => {
  await app?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const page = () => {
  if (app === undefined) throw new Error("no browser");
  return app.page;
};

test("local paths reach the input with their names and bytes, through its label too", { skip }, async () => {
  const one = path.join(root, "one.txt");
  const two = path.join(root, "two.txt");
  await writeFile(one, "first");
  await writeFile(two, "second");
  await page().locator("#pick").setInputFiles([one, two]);
  assert.deepEqual(await page().evaluate(READ_FILES), [
    ["one.txt", "text/plain", "first"],
    ["two.txt", "text/plain", "second"],
  ]);
});

test("one in-memory payload is accepted without wrapping it in an array", { skip }, async () => {
  await page()
    .locator("#f")
    .setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: new TextEncoder().encode("png-bytes") });
  assert.deepEqual(await page().evaluate(READ_FILES), [["photo.png", "image/png", "png-bytes"]]);
});

test("null clears the selection and tells the page", { skip }, async () => {
  await page().evaluate(`document.getElementById("f").onchange = () => (window.changed = true)`);
  await page().locator("#f").setInputFiles(null);
  assert.deepEqual(await page().evaluate(READ_FILES), []);
  assert.equal(await page().evaluate("window.changed"), true);
});

test("a missing path is refused before the page sees an empty file", { skip }, async () => {
  const missing = path.join(root, "absent-dir", "absent.txt");
  await assert.rejects(page().locator("#f").setInputFiles(missing), (error: unknown) => {
    assert.ok(error instanceof FileInputError);
    assert.equal(error.code, "missing_file");
    assert.equal(error.path, missing);
    return true;
  });
  assert.equal(existsSync(path.dirname(missing)), false, "a read path must not create directories");
  assert.deepEqual(await page().evaluate(READ_FILES), []);
});

test("a directory is refused as not a file", { skip }, async () => {
  const dir = path.join(root, "folder");
  await mkdir(dir);
  await assert.rejects(page().locator("#f").setInputFiles([dir]), { name: "FileInputError", code: "not_a_file" });
});

test("a target with no file input is refused as not_file_input", { skip }, async () => {
  await page().goto("data:text/html,<p id=p>no file input here</p>");
  await assert.rejects(
    page()
      .locator("#p")
      .setInputFiles({ name: "a.txt", buffer: new Uint8Array([97]) }),
    {
      name: "FileInputError",
      code: "not_file_input",
    },
  );
});
