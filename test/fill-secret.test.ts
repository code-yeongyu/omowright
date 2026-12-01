import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { SECRET_RESOLVER_HOOK } from "../src/index.ts";
import { decodePng, isColor, pixel } from "./fixtures/png.ts";
import {
  openSensitiveTab,
  type PipePage,
  PLACEHOLDER,
  releaseSensitiveBrowser,
  skipWithoutShell,
} from "./fixtures/sensitive-browser.ts";

// Test authoring gate: (1) contract — security and public API (#411): page.fillSecret(selector,
// { ref }) types a value the caller never holds into one editable field; the value comes from the
// host's realm resolver hook, which is asked with the origin of the field's own frame as the browser
// reports it (never a caller argument); the answer is only { filled, origin } or { filled: false,
// code }; a bad target is refused before the one-shot reference is spent; a refusal leaves the
// field untouched; afterwards every omowright read and capture of the field is sealed. (2)
// regression — resolving before the target check, taking the origin from the caller or the top page
// instead of the field's frame, returning the value, or leaving the filled field readable through
// inputValue / snapshot / content() / a screenshot. (3) existing coverage — the data-sensitive files
// own pages that seal themselves; nothing fills a value omowright resolved. (4) boundary — a real
// Chromium through the public API, with the hook installed exactly as a host installs it.

const SECRET = "493817";
const skip = skipWithoutShell;
after(releaseSensitiveBrowser);

type Answer = unknown;
interface HookCall {
  ref: string;
  origin: string;
}
const calls: HookCall[] = [];

function installHook(answer: (call: HookCall) => Answer | Promise<Answer>) {
  Reflect.set(globalThis, SECRET_RESOLVER_HOOK, async (call: HookCall) => {
    calls.push({ ref: call.ref, origin: call.origin });
    return await answer(call);
  });
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, SECRET_RESOLVER_HOOK);
  calls.length = 0;
});

const servers: Server[] = [];
after(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
});

function portOf(server: Server): number {
  const address: AddressInfo | string | null = server.address();
  assert.ok(address !== null && typeof address === "object", "the server is not listening on a port");
  return address.port;
}

async function serve(html: () => string): Promise<string> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(html());
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${portOf(server)}`;
}

const FORM = `<!doctype html><body style="margin:0">
  <input id="otp" style="display:block;width:300px;height:80px;font:48px sans-serif;color:#00ff00;background:#ff0000;border:0">
  <input id="hidden" type="hidden">
  <div id="plain">not a field</div>
  <label for="labelled">Code</label><input id="labelled">
</body>`;

let pageOrigin: string | undefined;
async function openForm(): Promise<{ page: PipePage; origin: string }> {
  pageOrigin ??= await serve(() => FORM);
  const page = await openSensitiveTab();
  await page.goto(`${pageOrigin}/`);
  return { page, origin: pageOrigin };
}

async function fieldValue(page: PipePage, id: string) {
  // The page's own view of the field: the delivery proof. This raw read is what the host scrubs (senpi).
  return await page.evaluate<string>(`document.getElementById(${JSON.stringify(id)}).value`);
}

// This test runs first, so it pays the cold chrome-headless-shell start (~5 s on windows-latest, past the
// default per-test limit; run 46604374365 timed out at 5027 ms in Target.createTarget). The launch is the one
// boundary with an explicit timeout, the allowance sensitive-redaction.test.ts grants its first test.
test(
  "fills the field with the resolved value, asked for the field's own origin, and answers only { filled, origin }",
  { skip, timeout: 30_000 },
  async () => {
    installHook(() => ({ ok: true, value: SECRET }));
    const { page, origin } = await openForm();
    const result = await page.fillSecret("#otp", { ref: "test://code/1" });
    assert.deepEqual(result, { filled: true, origin });
    assert.deepEqual(calls, [{ ref: "test://code/1", origin }]);
    assert.equal(await fieldValue(page, "otp"), SECRET);
  },
);

test("seals the filled field from every later read and capture", { skip }, async () => {
  installHook(() => ({ ok: true, value: SECRET }));
  const { page } = await openForm();
  await page.fillSecret("#otp", { ref: "test://code/1" });
  assert.equal(await page.locator("#otp").inputValue(), PLACEHOLDER);
  assert.ok(!(await page.content()).includes(SECRET), "content() carries the value");
  assert.ok(!JSON.stringify(await page.snapshot()).includes(SECRET), "the snapshot carries the value");
  const image = decodePng(await page.screenshot({ type: "png" }));
  const dpr = await page.evaluate<number>("window.devicePixelRatio");
  // The field is 300x80 at the origin; its inside renders as one blank block, not text on red.
  for (let y = Math.round(8 * dpr); y < Math.round(72 * dpr); y += 1)
    for (let x = Math.round(8 * dpr); x < Math.round(292 * dpr); x += 1)
      assert.ok(
        isColor(pixel(image, x, y), [0, 0, 0]),
        `field pixel (${x}, ${y}) is not blank: ${pixel(image, x, y).join(",")}`,
      );
});

test("a label resolves to its field like fill()", { skip }, async () => {
  installHook(() => ({ ok: true, value: SECRET }));
  const { page, origin } = await openForm();
  assert.deepEqual(await page.fillSecret("label[for=labelled]", { ref: "test://code/1" }), { filled: true, origin });
  assert.equal(await fieldValue(page, "labelled"), SECRET);
});

test("a target that is not an editable text field is refused before the reference is resolved", { skip }, async () => {
  installHook(() => ({ ok: true, value: SECRET }));
  const { page } = await openForm();
  assert.deepEqual(await page.fillSecret("#plain", { ref: "test://code/1" }), { filled: false, code: "not_a_field" });
  assert.deepEqual(await page.fillSecret("#hidden", { ref: "test://code/1" }), { filled: false, code: "not_a_field" });
  assert.deepEqual(calls, []);
});

test("without a resolver hook the answer is no_resolver and the field stays empty", { skip }, async () => {
  const { page } = await openForm();
  assert.deepEqual(await page.fillSecret("#otp", { ref: "unknown://x" }), { filled: false, code: "no_resolver" });
  assert.equal(await fieldValue(page, "otp"), "");
});

test("a resolver refusal is answered with its code and leaves the field untouched", { skip }, async () => {
  const { page } = await openForm();
  for (const code of [
    "origin_mismatch",
    "not_found",
    "unverified_sender",
    "not_allowed",
    "unavailable",
    "no_resolver",
  ]) {
    installHook(() => ({ ok: false, code }));
    assert.deepEqual(await page.fillSecret("#otp", { ref: "test://code/1" }), { filled: false, code });
    assert.equal(await fieldValue(page, "otp"), "");
    assert.equal(await page.locator("#otp").inputValue(), "", `a refused fill sealed the field (${code})`);
  }
});

test("a hook that throws or answers another shape fails closed as unavailable", { skip }, async () => {
  const { page } = await openForm();
  const answers: Array<() => Answer> = [
    () => {
      throw new Error(`boom ${SECRET}`);
    },
    () => ({ ok: true }),
    () => ({ ok: true, value: "" }),
    () => ({ ok: false, code: "no_grant" }),
    () => SECRET,
  ];
  for (const answer of answers) {
    installHook(answer);
    assert.deepEqual(await page.fillSecret("#otp", { ref: "test://code/1" }), { filled: false, code: "unavailable" });
    assert.equal(await fieldValue(page, "otp"), "");
  }
});

test(
  "a field inside a cross-origin frame is resolved for the frame's origin, not the top page's",
  { skip },
  async () => {
    installHook(() => ({ ok: true, value: SECRET }));
    const inner = await serve(() => `<!doctype html><input id="otp">`);
    const outer = await serve(
      () => `<!doctype html><iframe id="f" src="${inner.replace("127.0.0.1", "localhost")}/"></iframe>`,
    );
    const page = await openSensitiveTab();
    await page.goto(`${outer}/`);
    const frameOrigin = inner.replace("127.0.0.1", "localhost");
    const result = await page.frameLocator("#f").locator("#otp").fillSecret({ ref: "test://code/1" });
    assert.deepEqual(result, { filled: true, origin: frameOrigin });
    assert.deepEqual(calls, [{ ref: "test://code/1", origin: frameOrigin }]);
  },
);
