import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as api from "../src/index.ts";
import { compactSnapshot, snapshotTokens, toolSchemas } from "../src/llm.ts";

const GITHUB_LIKE = JSON.stringify({
  tree: '- heading "Example Domain" [level=1]\n- text: "sample"\n- paragraph:\n  - link "Learn more" [ref=e1]',
  refs: { e1: { role: "link", name: "Learn more", tagName: "A", nthAmongSameSignature: 0 } },
});

test("compactSnapshot returns the raw tree from a JSON string", () => {
  const tree = compactSnapshot(GITHUB_LIKE);
  assert.equal(
    tree,
    '- heading "Example Domain" [level=1]\n- text: "sample"\n- paragraph:\n  - link "Learn more" [ref=e1]',
  );
});

test("compactSnapshot accepts an already-parsed object", () => {
  const tree = compactSnapshot(JSON.parse(GITHUB_LIKE));
  assert.ok(tree.includes("[ref=e1]"));
  assert.ok(!tree.includes("nthAmongSameSignature"));
});

test("compactSnapshot drops the refs-map bytes", () => {
  const full = Buffer.byteLength(GITHUB_LIKE, "utf8");
  const compact = Buffer.byteLength(compactSnapshot(GITHUB_LIKE), "utf8");
  assert.ok(compact < full * 0.75, `expected >25% saving, got full=${full} compact=${compact}`);
});

test("compactSnapshot rejects malformed input", () => {
  assert.throws(() => compactSnapshot('{"nope":1}'), TypeError);
  assert.throws(() => compactSnapshot(42), TypeError);
});

test("compactSnapshot renders delta entries and frame-local removed ranges", () => {
  const snapshot = {
    full: false,
    diff: {
      added: [{ ref: "e8", tree: 'textbox "Extra" [ref=e8]' }],
      changed: [{ ref: "e1", tree: 'textbox "Name" [ref=e1]: "Ada"' }],
      removed: ["e2", "e3", "e4", "e7", "f1e2", "f1e3", "f2e1"],
      focused: "e1",
    },
  };
  assert.equal(
    compactSnapshot(snapshot),
    [
      '+ textbox "Extra" [ref=e8]',
      '~ textbox "Name" [ref=e1]: "Ada"',
      "- e2-e4, e7, f1e2-f1e3, f2e1",
      "@focused e1",
    ].join("\n"),
  );
  assert.equal(compactSnapshot(JSON.stringify(snapshot)), compactSnapshot(snapshot));
});

// Protects the public compactSnapshot rendering of a snapshot({ find }) result: without the
// header a model cannot tell a filtered view (or an empty search) from a whole page.
test("compactSnapshot labels find results with their match count", () => {
  const found = {
    tree: '- button "Pay" [ref=e4]\n...\n- link "Pay later" [ref=e9]',
    refs: {},
    find: { query: "pay", matches: 2 },
  };
  assert.equal(compactSnapshot(found), `2 matching lines for pay:\n${found.tree}`);
  assert.equal(compactSnapshot(JSON.stringify(found)), compactSnapshot(found));
  assert.equal(
    compactSnapshot({ tree: "", refs: {}, find: { query: "/zzz/i", matches: 0 } }),
    "0 matching lines for /zzz/i",
  );
});

test("snapshotTokens reports bytes and token estimate", () => {
  const { bytes, estTokens } = snapshotTokens(GITHUB_LIKE);
  assert.equal(bytes, Buffer.byteLength(GITHUB_LIKE, "utf8"));
  assert.equal(estTokens, Math.ceil(bytes / 4));
});

// A schema-driven caller must be able to select commit for a content-free page (#420).
test("the navigation catalog offers commit without promising a goto timeout", () => {
  const goto = toolSchemas.find(({ name }) => name === "page.goto");
  assert.ok(goto);
  const options = Reflect.get(goto.parameters.properties, "options");
  assert.ok(options && "properties" in options);
  const states = Reflect.get(options.properties, "waitUntil");
  assert.ok(states?.enum.includes("commit"));
  assert.ok(!Object.hasOwn(options.properties, "timeout"));
});

test("page.annotatedScreenshot schema exposes fullPage, clip, and maxElements", () => {
  const schema = toolSchemas.find(({ name }) => name === "page.annotatedScreenshot");
  assert.ok(schema);
  assert.ok(schema.description.length <= 220);
  const options = Reflect.get(schema.parameters.properties, "options");
  assert.ok(options && "properties" in options);
  assert.equal(Reflect.get(options.properties, "fullPage")?.type, "boolean");
  const clip = Reflect.get(options.properties, "clip");
  assert.equal(clip?.type, "object");
  assert.deepEqual(clip?.required, ["x", "y", "width", "height"]);
  const maxElements = Reflect.get(options.properties, "maxElements");
  assert.equal(maxElements?.type, "integer");
  assert.equal(maxElements?.default, 200);
});

test("context.cookies schema documents optional urls and HttpOnly session cookie values", () => {
  const schema = toolSchemas.find(({ name }) => name === "context.cookies");
  assert.ok(schema);
  assert.ok(schema.description.length <= 220);
  assert.ok(schema.description.includes("values include HttpOnly session cookies"));
  for (const field of ["name", "value", "domain", "path", "expires", "httpOnly", "secure", "sameSite"]) {
    assert.ok(schema.description.includes(field), `description missing returned field ${field}`);
  }
  const urls = Reflect.get(schema.parameters.properties, "urls");
  assert.ok(urls && "anyOf" in urls);
  assert.deepEqual(urls.anyOf, [{ type: "string" }, { type: "array", items: { type: "string" } }]);
  assert.equal("required" in schema.parameters, false);
});

test("toolSchemas are complete and lean", () => {
  assert.ok(Array.isArray(toolSchemas));
  assert.ok(toolSchemas.length >= 8);
  for (const schema of toolSchemas) {
    assert.ok(schema.name && typeof schema.name === "string");
    assert.ok(schema.description && typeof schema.description === "string");
    assert.ok(schema.description.length <= 220, `${schema.name} description too long: ${schema.description.length}`);
    assert.equal(typeof schema.parameters, "object");
    assert.equal(schema.parameters.type, "object", `${schema.name} parameters.type`);
  }
});

test("the documented kernel catalog and exported tool names agree in both directions", async () => {
  const doc = await readFile(new URL("../TOOLS.md", import.meta.url), "utf8");
  const section = /^### Kernel tool catalog\n([\s\S]*?)(?=^#{1,3} |$(?![\s\S]))/m.exec(doc)?.[1];
  assert.ok(section, "missing kernel tool catalog");
  const names = section
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .flatMap((line) => Array.from((line.split("|")[2] ?? "").matchAll(/`([^`]+)`/g), (match) => match[1]));
  const actual = toolSchemas.map((tool) => tool.name);
  assert.equal(new Set(actual).size, actual.length, "duplicate exported tool");
  assert.deepEqual(names.toSorted(), actual.toSorted());
});

test("tool description calls resolve to tools, exported functions or the factory's return type", () => {
  // These unqualified calls describe the object returned by the named factory.
  // Type checking proves the member still exists independently of its spelling in the description.
  const members = new Map<string, readonly string[]>([
    ["createCua", ["getVisibleScreenshot"] satisfies (keyof ReturnType<typeof api.createCua>)[]],
    [
      "createCaptcha",
      ["click", "drag", "capture", "readText"] satisfies (keyof ReturnType<typeof api.createCaptcha>)[],
    ],
    ["createRoutes", ["route"] satisfies (keyof ReturnType<typeof api.createRoutes>)[]],
  ]);
  const names = new Set(toolSchemas.map((tool) => tool.name));
  for (const tool of toolSchemas) {
    for (const [, name] of tool.description.matchAll(/\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\(/g)) {
      assert.ok(name);
      assert.ok(
        names.has(name) || typeof Reflect.get(api, name) === "function" || members.get(tool.name)?.includes(name),
        `${tool.name}: unresolved reference ${name}`,
      );
    }
  }
});
