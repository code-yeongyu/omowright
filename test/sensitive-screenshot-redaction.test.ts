import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { BskRpcError } from "../src/bsk/ipc-client.ts";
import { BskSession } from "../src/bsk/session.ts";
import { createBrowserWorkspace } from "../src/browser-workspace.ts";
import { stubClient } from "./fixtures/bsk-stub-client.ts";
import { type DecodedPng, decodePng, isColor, pixel } from "./fixtures/png.ts";
import {
  holdSensitiveBlanking,
  sensitiveBlankInjectExpression,
  sensitiveBlankRemoveExpression,
} from "../src/sensitive-blank.ts";
import {
  openSensitiveTab,
  type PipePage,
  releaseSensitiveBrowser,
  skipWithoutShell,
} from "./fixtures/sensitive-browser.ts";

// Test authoring gate: (1) contract — security (#380): the pixels of an element the page seals
// with data-sensitive (any value except the exact string "false", the marker #379 introduced)
// never reach a capture omowright returns: every marked element renders as an opaque black
// block of its own box — its text, input values, children, images and pseudo-element content
// all invisible — including inside open shadow roots; elements outside marked subtrees render
// unchanged, including inert data-sensitive="false" blocks; and the page's DOM and computed
// styles are exactly restored once the capture returns. (2) regression — dropping the blanking
// from the capture path, or a restore that leaves the blanking style in the page after a
// failed or successful capture. (3) existing coverage — sensitive-redaction.test.ts owns the
// text surfaces of the same marker; nothing decodes pixels. (4) boundary — a real Chromium via
// connectPipe through the public API: page.screenshot (viewport and fullPage) and locator
// screenshots, PNG bytes decoded by a local decoder over node:zlib, because the package is
// ws+zod-only and this contract must not add an image dependency. The secret words are
// synthetic NATO filler standing in for a 24-word recovery phrase.

const BLANK: readonly number[] = [0, 0, 0];
const PUBLIC_BACKGROUND: readonly number[] = [0, 0, 255];
const INERT_BACKGROUND: readonly number[] = [0, 128, 0];
const BLANK_STYLE_ID = "omowright-sensitive-blank";
const INSET_DEVICE_PX = 4;

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function deviceRegion(image: DecodedPng, rect: Rect, dpr: number, inset: number): Rect {
  return {
    x: Math.round(rect.x * dpr) + inset,
    y: Math.round(rect.y * dpr) + inset,
    width: Math.round(rect.width * dpr) - 2 * inset,
    height: Math.round(rect.height * dpr) - 2 * inset,
  };
}

function assertRegionInside(image: DecodedPng, region: Rect, what: string) {
  assert.ok(
    region.x >= 0 && region.y >= 0 && region.width > 0 && region.height > 0,
    `${what} region degenerate: ${JSON.stringify(region)}`,
  );
  assert.ok(
    region.x + region.width <= image.width && region.y + region.height <= image.height,
    `${what} region ${JSON.stringify(region)} falls outside the captured ${image.width}x${image.height} image (full-page viewport fallback?)`,
  );
}

function assertRegionBlank(image: DecodedPng, rect: Rect, dpr: number, what: string) {
  const region = deviceRegion(image, rect, dpr, INSET_DEVICE_PX);
  assertRegionInside(image, region, what);
  for (let y = region.y; y < region.y + region.height; y += 1) {
    for (let x = region.x; x < region.x + region.width; x += 1) {
      const actual = pixel(image, x, y);
      if (!isColor(actual, BLANK)) {
        assert.fail(`${what} is not a uniform blank block: rgb(${actual.join(", ")}) at (${x}, ${y})`);
      }
    }
  }
}

// Unchanged means the block still shows its background with its text on top, which any
// over-blanking (a selector too broad, a style that never came off) would destroy.
function assertRegionUnchanged(
  image: DecodedPng,
  rect: Rect,
  dpr: number,
  background: readonly number[],
  what: string,
) {
  const region = deviceRegion(image, rect, dpr, INSET_DEVICE_PX);
  assertRegionInside(image, region, what);
  const total = region.width * region.height;
  let backgroundPixels = 0;
  let textPixels = 0;
  for (let y = region.y; y < region.y + region.height; y += 1) {
    for (let x = region.x; x < region.x + region.width; x += 1) {
      const actual = pixel(image, x, y);
      if (isColor(actual, background)) backgroundPixels += 1;
      else if (!isColor(actual, BLANK)) textPixels += 1;
    }
  }
  assert.ok(
    backgroundPixels >= total / 2,
    `${what} lost its background: ${backgroundPixels}/${total} pixels match rgb(${background.join(", ")})`,
  );
  assert.ok(textPixels >= 1, `${what} lost its text: no pixel differs from background or blank`);
}

// One browser serves the whole file: the shared data-sensitive fixture (sensitive-browser.ts)
// starts it lazily from the first test that runs and releases it in after(). That first test
// pays the cold chrome-headless-shell start, which alone takes the whole default per-test limit
// on windows-latest, so it carries the one explicit 30 s allowance; the rest run warm.
const skip = skipWithoutShell;
const openTab = openSensitiveTab;
after(releaseSensitiveBrowser);

async function rectOf(page: PipePage, expression: string): Promise<Rect> {
  const serialized = await page.evaluate(
    `(() => { const r = ${expression}.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(String).join(","); })()`,
  );
  assert.ok(typeof serialized === "string", `${expression} returned no rect`);
  const fields = serialized.split(",").map(Number);
  assert.equal(fields.length, 4, `${expression} rect fields: ${serialized}`);
  for (const value of fields)
    assert.ok(Number.isFinite(value), `${expression} rect field is not a number: ${serialized}`);
  return { x: fields[0] ?? 0, y: fields[1] ?? 0, width: fields[2] ?? 0, height: fields[3] ?? 0 };
}

async function dprOf(page: PipePage): Promise<number> {
  const dpr = await page.evaluate<number>("window.devicePixelRatio");
  assert.ok(typeof dpr === "number" && dpr > 0, "window.devicePixelRatio is not a positive number");
  return dpr;
}

async function domSnapshot(page: PipePage): Promise<string> {
  return await page.evaluate<string>("document.documentElement.outerHTML");
}

async function assertPageRestored(page: PipePage, before: string) {
  assert.equal(await domSnapshot(page), before, "the DOM changed across the capture");
  assert.equal(
    await page.evaluate(`document.querySelector("#${BLANK_STYLE_ID}")`),
    null,
    "the blanking style stayed in the document",
  );
  assert.equal(
    (await page.evaluate(`document.querySelector("#shadow-host")?.shadowRoot?.querySelector("#${BLANK_STYLE_ID}")`)) ??
      null,
    null,
    "the blanking style stayed in the shadow root",
  );
  assert.equal(
    await page.evaluate(`getComputedStyle(document.getElementById("secret")).backgroundColor`),
    "rgb(255, 0, 0)",
    "the marked block's computed style changed",
  );
}

async function setBlocks(page: PipePage) {
  await page.evaluate(() => {
    document.body.style.margin = "0";
    document.body.innerHTML =
      '<div id="secret" data-sensitive style="width:300px;height:120px;background:#ff0000;color:#00ff00;font:48px bold sans-serif">alpha bravo</div>' +
      '<div id="public" style="width:300px;height:120px;background:#0000ff;color:#ffff00;font:48px bold sans-serif">delta echo</div>' +
      '<div id="inert" data-sensitive="false" style="width:300px;height:120px;background:#008000;color:#ffffff;font:48px bold sans-serif">foxtrot golf</div>' +
      '<div id="shadow-host"></div>';
    const host = document.getElementById("shadow-host");
    if (!host) throw new Error("shadow host missing");
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML =
      '<div data-sensitive style="width:300px;height:120px;background:#ff00ff;color:#000000;font:48px bold sans-serif">hotel india</div>';
  });
}

async function setTallPage(page: PipePage) {
  await page.evaluate(() => {
    document.body.style.margin = "0";
    document.body.innerHTML =
      '<div id="secret" data-sensitive style="width:300px;height:120px;background:#ff0000;color:#00ff00;font:48px bold sans-serif">alpha bravo</div>' +
      '<div id="public" style="width:300px;height:120px;background:#0000ff;color:#ffff00;font:48px bold sans-serif">delta echo</div>' +
      '<div style="height:700px"></div>' +
      '<div id="below" data-sensitive style="width:300px;height:120px;background:#ff0000;color:#00ff00;font:48px bold sans-serif">juliet kilo</div>';
  });
}

// The tests after the first three extend the same contract (#383 review): a marked replaced
// element or shadow host blanks what it paints, a page.video recording streams blanked frames,
// overlapping captures share one page-level hold, and a capture that cannot even blank the page
// fails within the caller's timeout with the capture timeout's own wording instead of hanging
// past the caller's budget. (2) regression — the review's five
// findings: replaced elements carrying the marker (img, canvas, video, iframe paint above the
// black background), a marked shadow host (a light-DOM stylesheet and the shadow copy's own
// selectors never reach the host from inside), screencast frames during a page.video recording,
// per-root reference counts that remove early when roots change between overlapping captures,
// and unbounded blanking evaluates that outlive the screenshot timeout.

test(
  "viewport screenshots blank data-sensitive pixels and restore the page exactly (security contract #380)",
  { skip, timeout: 30_000 },
  async () => {
    const page = await openTab();
    try {
      await setBlocks(page);
      const dpr = await dprOf(page);
      const secret = await rectOf(page, `document.getElementById("secret")`);
      const publicBlock = await rectOf(page, `document.getElementById("public")`);
      const inert = await rectOf(page, `document.getElementById("inert")`);
      const shadow = await rectOf(page, `document.getElementById("shadow-host").shadowRoot.querySelector("div")`);
      const before = await domSnapshot(page);

      const image = decodePng(await page.screenshot());

      assertRegionBlank(image, secret, dpr, "the marked block");
      assertRegionUnchanged(image, publicBlock, dpr, PUBLIC_BACKGROUND, "the unmarked block");
      assertRegionUnchanged(image, inert, dpr, INERT_BACKGROUND, 'the data-sensitive="false" block');
      assertRegionBlank(image, shadow, dpr, "the marked block inside the open shadow root");
      await assertPageRestored(page, before);
    } finally {
      await page.close();
    }
  },
);

test(
  "locator screenshots return only the blanked box for a marked element (security contract #380)",
  { skip },
  async () => {
    const page = await openTab();
    try {
      await setBlocks(page);
      const dpr = await dprOf(page);
      const secret = await rectOf(page, `document.getElementById("secret")`);
      const publicBlock = await rectOf(page, `document.getElementById("public")`);
      const before = await domSnapshot(page);

      // locator.screenshot defaults to webp with a surrounding margin; png + margin 0 makes
      // the returned image exactly the element's box, so every pixel must be blank.
      const secretImage = decodePng(await page.locator("#secret").screenshot({ type: "png", margin: 0 }));
      assertRegionBlank(secretImage, { ...secret, x: 0, y: 0 }, dpr, "the element capture of the marked block");

      const publicImage = decodePng(await page.locator("#public").screenshot({ type: "png", margin: 0 }));
      assertRegionUnchanged(
        publicImage,
        { ...publicBlock, x: 0, y: 0 },
        dpr,
        PUBLIC_BACKGROUND,
        "the element capture of the unmarked block",
      );
      await assertPageRestored(page, before);
    } finally {
      await page.close();
    }
  },
);

test("full-page screenshots blank below-the-fold marked content (security contract #380)", { skip }, async () => {
  const page = await openTab();
  try {
    await setTallPage(page);
    const dpr = await dprOf(page);
    const secret = await rectOf(page, `document.getElementById("secret")`);
    const publicBlock = await rectOf(page, `document.getElementById("public")`);
    const below = await rectOf(page, `document.getElementById("below")`);
    const before = await domSnapshot(page);

    const image = decodePng(await page.screenshot({ fullPage: true }));

    assert.ok(
      image.height >= Math.round((below.y + below.height) * dpr),
      `full-page capture is only ${image.height} device px tall; the below-fold block starts at ${Math.round(below.y * dpr)}`,
    );
    assertRegionBlank(image, secret, dpr, "the above-fold marked block");
    assertRegionUnchanged(image, publicBlock, dpr, PUBLIC_BACKGROUND, "the above-fold unmarked block");
    assertRegionBlank(image, below, dpr, "the below-fold marked block");
    await assertPageRestored(page, before);
  } finally {
    await page.close();
  }
});

// ffmpeg resolution for the video-recording test, the same capability check the page-video tests
// in integration.test.ts use: the encoder needs libvpx and the null muxer.
function findFfmpeg() {
  const binary = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const candidates = (process.env["PATH"] ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((dir) => path.join(dir, binary));
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const { status, stdout } = spawnSync(candidate, ["-hide_banner", "-encoders"], {
      encoding: "utf8",
      timeout: 5000,
    });
    if (status !== 0 || !/^\s*V\S*\s+libvpx\s/m.test(stdout)) continue;
    const muxers = spawnSync(candidate, ["-hide_banner", "-muxers"], { encoding: "utf8", timeout: 5000 });
    if (muxers.status === 0 && /^\s*E\s+null\s/m.test(muxers.stdout)) return candidate;
  }
  return null;
}

const FFMPEG = findFfmpeg();
// A recorded frame went through JPEG and VP8, which turn pure black into near-black; the
// unblanked frame reads rgb(250, 0, 2), far outside this bound.
const CODEC_BLANK_TOLERANCE = 16;

function assertRegionNearBlank(image: DecodedPng, rect: Rect, what: string) {
  const region = deviceRegion(image, rect, 1, INSET_DEVICE_PX);
  assertRegionInside(image, region, what);
  for (let y = region.y; y < region.y + region.height; y += 1) {
    for (let x = region.x; x < region.x + region.width; x += 1) {
      const actual = pixel(image, x, y);
      if (actual.some((channel) => channel > CODEC_BLANK_TOLERANCE)) {
        assert.fail(`${what} is not blank: rgb(${actual.join(", ")}) at (${x}, ${y})`);
      }
    }
  }
}

const skipVideo = skip || (!FFMPEG && "no ffmpeg on PATH with the libvpx encoder and null muxer");

// A replaced element carrying the marker paints its own content above the black background and
// has no element children for the visibility rule to hide (H1).
async function setReplacedElementsPage(page: PipePage) {
  await page.evaluate(() => {
    document.body.style.margin = "0";
    const red =
      "data:image/svg+xml;charset=utf-8," +
      encodeURIComponent(
        "<svg xmlns='http://www.w3.org/2000/svg' width='300' height='120'><rect width='300' height='120' fill='#ff0000'/></svg>",
      );
    document.body.innerHTML =
      `<img data-sensitive id="marked-img" src="${red}" style="width:300px;height:120px;display:block">` +
      `<canvas data-sensitive id="marked-canvas" width="300" height="120" style="width:300px;height:120px;display:block"></canvas>` +
      `<video data-sensitive id="marked-video" poster="${red}" style="width:300px;height:120px;display:block"></video>` +
      `<iframe data-sensitive id="marked-frame" style="width:300px;height:120px;display:block;border:0"></iframe>`;
    const canvas = document.getElementById("marked-canvas");
    if (!(canvas instanceof HTMLCanvasElement)) throw new Error("canvas missing");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("canvas 2d context unavailable");
    context.fillStyle = "#00ff00";
    context.fillRect(0, 0, 300, 120);
    context.fillStyle = "#ff0000";
    context.font = "48px bold sans-serif";
    context.fillText("alpha bravo", 10, 80);
    const frame = document.getElementById("marked-frame");
    if (!(frame instanceof HTMLIFrameElement)) throw new Error("iframe missing");
    frame.srcdoc =
      '<div style="width:300px;height:120px;background:#ff0000;color:#0000ff;font:48px bold sans-serif">hotel india</div>';
  });
  await page.evaluate(
    `new Promise((resolve) => {
      const frame = document.getElementById("marked-frame");
      if (!frame || (frame.contentDocument && frame.contentDocument.readyState === "complete")) { resolve(1); return; }
      frame.addEventListener("load", () => resolve(1), { once: true });
    })`,
  );
}

test(
  "marked replaced elements blank: img, canvas, video poster, iframe (security contract #380)",
  { skip },
  async () => {
    const page = await openTab();
    try {
      await setReplacedElementsPage(page);
      const dpr = await dprOf(page);
      const image = decodePng(await page.screenshot());
      for (const id of ["marked-img", "marked-canvas", "marked-video", "marked-frame"]) {
        const rect = await rectOf(page, `document.getElementById("${id}")`);
        assertRegionBlank(image, rect, dpr, `the marked element #${id}`);
      }
    } finally {
      await page.close();
    }
  },
);

// A frame of another origin is a separate document the parent's stylesheet cannot enter, so only
// the marked owner's own painting can blank it.
test("a marked cross-origin iframe blanks its content (security contract #380)", { skip }, async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(
      '<body style="margin:0"><div style="width:300px;height:120px;background:#ff0000;color:#0000ff;font:48px bold sans-serif">hotel india</div></body>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const page = await openTab();
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object", "the frame server has no port");
    await page.evaluate(
      `new Promise((resolve) => {
        document.body.style.margin = "0";
        const frame = document.createElement("iframe");
        frame.id = "foreign-frame";
        frame.setAttribute("data-sensitive", "");
        frame.style.cssText = "width:300px;height:120px;display:block;border:0";
        frame.addEventListener("load", () => resolve(1), { once: true });
        frame.src = "http://127.0.0.1:${address.port}/";
        document.body.append(frame);
      })`,
    );
    assert.equal(
      await page.evaluate(`document.getElementById("foreign-frame").contentDocument`),
      null,
      "the frame is not cross-origin to the page, so this would not test the cross-origin case",
    );
    const dpr = await dprOf(page);
    const rect = await rectOf(page, `document.getElementById("foreign-frame")`);
    const image = decodePng(await page.screenshot());
    assertRegionBlank(image, rect, dpr, "the marked cross-origin iframe");
  } finally {
    await page.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

// #385 seals the frame a sealed owner hosts (<iframe>, <frame>, <object>, <embed>; marked, or
// inside a marked element) and every frame below it; each of those shapes must stay blank in
// pixels too, here with cross-origin content the parent's stylesheet cannot enter. The parent is
// an http page because chrome-headless-shell paints nothing for a cross-origin <object>/<embed>
// under about:blank, and every region must first show its content under an inert attribute, so
// a shape that never painted cannot pass as blank.
async function listen(
  body: string,
  headers: Record<string, string> = {},
): Promise<{ url: string; close: () => Promise<unknown> }> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html", ...headers });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object", "the server has no port");
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: async () => await new Promise((resolve) => server.close(resolve)),
  };
}

const SEALED_FRAME_CONTENT_BACKGROUND: readonly number[] = [255, 0, 0];

test(
  "every frame the text outputs seal (#385) stays blank in screenshots (security contract #380)",
  { skip },
  async () => {
    const parent = await listen('<body style="margin:0"></body>');
    const content = await listen(
      '<body style="margin:0"><div style="width:300px;height:120px;background:#ff0000;color:#0000ff;font:48px bold sans-serif">hotel india</div></body>',
    );
    const page = await openTab();
    try {
      await page.goto(parent.url);
      const url = content.url;
      const box = "width:300px;height:120px;display:block;border:0";
      // data-mark stands where data-sensitive goes; it is switched over after the first capture.
      const owners: ReadonlyArray<readonly [string, string]> = [
        [
          "in-wrapper",
          `<div data-mark id="in-wrapper" style="width:300px;height:120px"><iframe src="${url}" style="${box}"></iframe></div>`,
        ],
        [
          "nested",
          `<iframe data-mark id="nested" style="${box}" srcdoc="<body style='margin:0'><iframe src='${url}' style='${box}'></iframe></body>"></iframe>`,
        ],
        ["object", `<object data-mark id="object" type="text/html" data="${url}" style="${box}"></object>`],
        ["embed", `<embed data-mark id="embed" type="text/html" src="${url}" style="${box}">`],
        [
          "frameset",
          `<iframe id="frameset" style="${box}" srcdoc="<frameset rows='*'><frame data-mark src='${url}'></frameset>"></iframe>`,
        ],
      ];
      await page.evaluate(
        `new Promise((resolve) => {
        document.body.innerHTML = ${JSON.stringify(owners.map(([, html]) => html).join(""))};
        const loading = ${JSON.stringify(owners.map(([id]) => id))}.map((id) => {
          const owner = document.getElementById(id);
          const element = owner.tagName === "DIV" ? owner.firstElementChild : owner;
          return new Promise((done) => element.addEventListener("load", done, { once: true }));
        });
        Promise.all(loading).then(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve(1))));
      })`,
      );
      const dpr = await dprOf(page);
      const rects = new Map<string, Rect>();
      for (const [id] of owners) rects.set(id, await rectOf(page, `document.getElementById("${id}")`));

      const shown = decodePng(await page.screenshot());
      for (const [id, rect] of rects)
        assertRegionUnchanged(shown, rect, dpr, SEALED_FRAME_CONTENT_BACKGROUND, `the unsealed frame shape "${id}"`);

      await page.evaluate(`(() => {
        const marks = [...document.querySelectorAll("[data-mark]"),
          ...document.getElementById("frameset").contentDocument.querySelectorAll("[data-mark]")];
        for (const element of marks) {
          element.removeAttribute("data-mark");
          element.setAttribute("data-sensitive", "");
        }
        return marks.length;
      })()`);
      const sealed = decodePng(await page.screenshot());
      for (const [id, rect] of rects) assertRegionBlank(sealed, rect, dpr, `the sealed frame shape "${id}"`);
    } finally {
      await page.close();
      await content.close();
      await parent.close();
    }
  },
);

test("a marked shadow host blanks its shadow content (security contract #380)", { skip }, async () => {
  const page = await openTab();
  try {
    await page.evaluate(() => {
      document.body.style.margin = "0";
      document.body.innerHTML = '<div id="host" data-sensitive></div><div id="closed-host" data-sensitive></div>';
      for (const [id, mode] of [
        ["host", "open"],
        ["closed-host", "closed"],
      ] as const) {
        const host = document.getElementById(id);
        if (!host) throw new Error(`${id} missing`);
        const shadow = host.attachShadow({ mode });
        shadow.innerHTML =
          '<div style="width:300px;height:120px;background:#ff00ff;color:#000000;font:48px bold sans-serif">hotel india</div>';
      }
    });
    const dpr = await dprOf(page);
    const host = await rectOf(page, `document.getElementById("host")`);
    const closedHost = await rectOf(page, `document.getElementById("closed-host")`);
    const image = decodePng(await page.screenshot());
    assertRegionBlank(image, host, dpr, "the shadow content of the marked open host");
    assertRegionBlank(image, closedHost, dpr, "the shadow content of the marked closed host");
  } finally {
    await page.close();
  }
});

test(
  "video recording frames blank a marked page mid-recording (security contract #380)",
  { skip: skipVideo },
  async () => {
    assert.ok(FFMPEG, "no ffmpeg on PATH with the libvpx encoder and null muxer");
    const page = await openTab();
    const originalPath = process.env["PATH"];
    try {
      process.env["PATH"] = `${path.dirname(FFMPEG)}${path.delimiter}${originalPath ?? ""}`;
      await setBlocks(page);
      const sessionId = await page.resolveSessionId();
      let frames = 0;
      const firstFrame = Promise.withResolvers<void>();
      const unsubscribe = page.cdp.on("Page.screencastFrame", (_frame, meta) => {
        if (meta.sessionId !== sessionId) return;
        frames += 1;
        firstFrame.resolve();
      });
      try {
        const viewport = await page.refreshViewportSize();
        const video = page.video();
        await video.start({ path: "marked/raw.webm", size: { width: viewport.width, height: viewport.height } });
        await page.evaluate(() => {
          document.body.style.background = "#ffffff";
        });
        // A screencast frame must land before stopScreencast cancels the stream; the test's own
        // limit bounds the wait.
        await firstFrame.promise;
        await video.stop({ path: "marked/finished.webm" });
        assert.ok(frames >= 1, "no screencast frame arrived during the recording");
        const clip = await video.path();
        const frame0 = path.join(path.dirname(clip), "frame0.png");
        execFileSync(FFMPEG, ["-y", "-v", "error", "-i", clip, "-vframes", "1", frame0], { stdio: "pipe" });
        const image = decodePng(readFileSync(frame0));
        assert.ok(
          image.width === viewport.width && image.height === viewport.height,
          `the recorded frame is ${image.width}x${image.height}, not the viewport ${viewport.width}x${viewport.height}`,
        );
        const secret = await rectOf(page, `document.getElementById("secret")`);
        assertRegionNearBlank(image, secret, "the marked block in a mid-recording screencast frame");
      } finally {
        unsubscribe();
      }
    } finally {
      if (originalPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = originalPath;
      await page.close();
    }
  },
);

test(
  "overlapping blank holders never remove early, never release another's hold, and leave no style (security contract #380)",
  { skip },
  async () => {
    const page = await openTab();
    try {
      await setBlocks(page);
      assert.equal((await page.evaluate<{ held: boolean }>(sensitiveBlankInjectExpression("a"))).held, true);
      assert.equal((await page.evaluate<{ held: boolean }>(sensitiveBlankInjectExpression("b"))).held, true);
      await page.evaluate(() => {
        const host = document.createElement("div");
        host.id = "late-host";
        document.body.append(host);
        const shadow = host.attachShadow({ mode: "open" });
        shadow.innerHTML = '<div data-sensitive style="width:50px;height:50px;background:#ff0000">late</div>';
      });
      assert.equal((await page.evaluate<{ held: boolean }>(sensitiveBlankInjectExpression("c"))).held, true);
      assert.equal(
        (await page.evaluate<{ removed: number }>(sensitiveBlankRemoveExpression("a"))).removed,
        0,
        "a release while other captures hold the blank removed styles",
      );
      assert.equal(
        await page.evaluate(
          `document.querySelector("#late-host")?.shadowRoot?.querySelector("#${BLANK_STYLE_ID}") !== null`,
        ),
        true,
        "the late shadow root lost its blanking while a capture still held it",
      );
      assert.equal((await page.evaluate<{ removed: number }>(sensitiveBlankRemoveExpression("b"))).removed, 0);
      const removed = (await page.evaluate<{ removed: number }>(sensitiveBlankRemoveExpression("c"))).removed;
      assert.ok(typeof removed === "number" && removed >= 1, "the final release did not remove the injected styles");
      assert.equal(await page.evaluate(`document.querySelector("#${BLANK_STYLE_ID}")`), null);
      assert.equal(
        await page.evaluate(`document.querySelector("#shadow-host")?.shadowRoot?.querySelector("#${BLANK_STYLE_ID}")`),
        null,
      );
      assert.equal(
        await page.evaluate(`document.querySelector("#late-host")?.shadowRoot?.querySelector("#${BLANK_STYLE_ID}")`),
        null,
      );

      // A recording holds even a page with no marker yet; a capture that found nothing to blank
      // took no hold, so its compensating release (the one queued after a timed-out inject) must
      // leave the recording's blanking in place.
      await page.evaluate(() => {
        document.body.innerHTML = "";
      });
      assert.equal(
        (await page.evaluate<{ held: boolean }>(sensitiveBlankInjectExpression("recording", { mode: "recording" })))
          .held,
        true,
      );
      assert.equal((await page.evaluate<{ held: boolean }>(sensitiveBlankInjectExpression("capture"))).held, false);
      assert.equal((await page.evaluate<{ removed: number }>(sensitiveBlankRemoveExpression("capture"))).removed, 0);
      assert.notEqual(
        await page.evaluate(`document.querySelector("#${BLANK_STYLE_ID}")`),
        null,
        "a capture that took no hold released the recording's blanking",
      );
      assert.equal((await page.evaluate<{ removed: number }>(sensitiveBlankRemoveExpression("recording"))).removed, 1);
    } finally {
      await page.close();
    }
  },
);

test(
  "a hung page fails the blanking within the screenshot timeout, reported like a capture timeout (security contract #380)",
  { skip },
  async () => {
    const page = await openTab();
    try {
      await setBlocks(page);
      await page.evaluate("setTimeout(() => { const until = Date.now() + 1500; while (Date.now() < until); }, 0)");
      const started = Date.now();
      await assert.rejects(
        page.screenshot({ timeout: 400 }),
        /page\.screenshot: browser CDP command timed out while capturing sensitive blanking/,
      );
      assert.ok(Date.now() - started < 1500, "the blanking hang did not fail within its timeout");
      // The timed-out inject still runs once the page is free; the release queued behind it on
      // the same session runs next, so this read, queued after both, sees the page restored.
      assert.equal(
        await page.evaluate(`document.querySelector("#${BLANK_STYLE_ID}")`),
        null,
        "the late inject of a timed-out capture stayed in the page",
      );
    } finally {
      await page.close();
    }
  },
);

// The same contract on an attached session's screenshots. The BrowserSkill daemon is the boundary: scripts and captures
// run in the real page, and a gated tool is refused unless it carries the context of the latest sync, which serves one
// action (strict policy).
interface AttachedOptions {
  /** Numbers of the syncs the extension refuses because a person is using the tab. */
  readonly refusedSyncs?: (sync: number) => boolean;
  readonly captureFails?: boolean;
  /** Replaces the daemon's reply to a script, which has run in the page by then. */
  readonly reply?: (reply: { ok: boolean; tab_id: number; value?: unknown }, script: number) => unknown;
  /** The page of tab 8, and the tab in front for a call that names none, by the number of scripts run so far. */
  readonly other?: PipePage;
  readonly front?: (scripts: number) => 7 | 8;
}

function attachedSession(
  page: PipePage,
  {
    refusedSyncs = () => false,
    captureFails = false,
    reply = (sent) => sent,
    other,
    front = () => 7,
  }: AttachedOptions = {},
) {
  let scripts = 0;
  const tab = (named: number | undefined) => {
    const id = named ?? front(scripts);
    return { id, target: id === 8 && other ? other : page };
  };
  let syncs = 0;
  let live: string | undefined;
  let exported = Buffer.alloc(0);
  const refuse = (message: string) =>
    new BskRpcError("permission_denied", message, { reason: "cooperation_sync_required", effect_state: "none" });
  const gate = (context: unknown) => {
    if (context === undefined || context !== live) throw refuse("This action requires the latest context");
    live = undefined;
  };
  const pixels = async (target: PipePage, params: object) => {
    if (captureFails) throw new BskRpcError("cdp_failed", "capture failed");
    const { data } = await target._sendToTarget("Page.captureScreenshot", { format: "png", ...params });
    return data;
  };
  const client = stubClient({
    "tool.cooperate": ({ action }: { action: string }) => {
      if (action !== "sync") return { ready: true };
      syncs += 1;
      if (refusedSyncs(syncs)) throw refuse("A person is using the tab");
      live = "ctx-" + syncs;
      return { context_id: live };
    },
    "tool.evaluate": async (params: { expression: string; context_id?: string; tab_id?: number }) => {
      gate(params.context_id);
      const { id, target } = tab(params.tab_id);
      scripts += 1;
      return reply({ ok: true, tab_id: id, value: await target.evaluate(params.expression) }, scripts);
    },
    "tool.screenshot": async (params: { tab_id?: number }) => {
      const { id, target } = tab(params.tab_id);
      return { image_base64: await pixels(target, {}), format: "png", tab_id: id };
    },
    "tool.screenshot_full_page": async ({ context_id }: { context_id?: string }) => {
      gate(context_id);
      const height = await page.evaluate<number>("document.documentElement.scrollHeight");
      const width = await page.evaluate<number>("innerWidth");
      const clip = { x: 0, y: 0, width, height, scale: 1 };
      exported = Buffer.from(await pixels(page, { captureBeyondViewport: true, clip }), "base64");
      return { capture_id: "cap", byte_size: exported.length, format: "png", tab_id: 7 };
    },
    "tool.screenshot_read": () => ({
      data_base64: exported.toString("base64"),
      next_offset: exported.length,
      eof: true,
    }),
  });
  return { session: new BskSession(client, { sessionId: "abcd" }), client };
}

test("an attached session's screenshots blank marked elements (security contract #380)", { skip }, async () => {
  const page = await openTab();
  try {
    const { session } = attachedSession(page);
    await setBlocks(page);
    const before = await domSnapshot(page);
    const dpr = await dprOf(page);
    const viewport = decodePng((await session.screenshot()).buffer);
    assertRegionBlank(viewport, await rectOf(page, 'document.getElementById("secret")'), dpr, "the marked block");
    assertRegionBlank(
      viewport,
      await rectOf(page, 'document.getElementById("shadow-host").shadowRoot.firstElementChild'),
      dpr,
      "the marked block in a shadow root",
    );
    const publicRect = await rectOf(page, 'document.getElementById("public")');
    assertRegionUnchanged(viewport, publicRect, dpr, PUBLIC_BACKGROUND, "the public block");
    await assertPageRestored(page, before);

    await setTallPage(page);
    const tall = await domSnapshot(page);
    const context = (await session.cooperate("sync")).context_id;
    const full = decodePng((await session.screenshot({ fullPage: true, context })).buffer);
    for (const id of ["secret", "below"])
      assertRegionBlank(full, await rectOf(page, 'document.getElementById("' + id + '")'), dpr, "the marked #" + id);
    await assertPageRestored(page, tall);
  } finally {
    await page.close();
  }
});

test("an attached session's page is restored after a failed capture and a busy moment", { skip }, async () => {
  const page = await openTab();
  try {
    await setBlocks(page);
    const before = await domSnapshot(page);
    await assert.rejects(attachedSession(page, { captureFails: true }).session.screenshot(), /capture failed/);
    await assertPageRestored(page, before);

    // Syncs 1 and 2 blank the page and wait for its paint; the person takes the tab at the third, the removal.
    await attachedSession(page, { refusedSyncs: (sync) => sync === 3 }).session.screenshot();
    await assertPageRestored(page, before);
    // A person who keeps the tab past every attempt is reported instead of leaving the page blanked unnoticed.
    await assert.rejects(
      attachedSession(page, { refusedSyncs: (sync) => sync >= 3 }).session.screenshot(),
      /page could not be restored/,
    );
  } finally {
    await page.close();
  }
});

test("an attached session takes no picture when the page cannot be blanked", { skip }, async () => {
  const page = await openTab();
  try {
    await setBlocks(page);
    const { session, client } = attachedSession(page, { refusedSyncs: () => true });
    await assert.rejects(session.screenshot(), { code: "permission_denied" });
    assert.equal(
      client.calls.some(({ method }) => method === "tool.screenshot"),
      false,
    );
  } finally {
    await page.close();
  }
});

// The drawing operators of a PDF, from its inflated streams: Chrome writes a fill color as "r g b rg" and text as Tj.
function pdfOperators(pdf: Buffer): string {
  const source = pdf.toString("latin1");
  const parts: string[] = [];
  for (const match of source.matchAll(/\/FlateDecode[^>]*>>\s*stream\r?\n/g)) {
    const start = match.index + match[0].length;
    const inflated = inflateSync(pdf.subarray(start, source.indexOf("endstream", start))).toString("latin1");
    if (/ (?:rg|Tj|cm)\b/.test(inflated)) parts.push(inflated);
  }
  return parts.join("\n");
}

test("page.pdf() blanks marked elements and restores the page (security contract #380)", { skip }, async () => {
  const page = await openTab();
  try {
    await setTallPage(page);
    await page.evaluate("document.getElementById('public').remove()");
    const before = await domSnapshot(page);
    for (const printBackground of [true, false]) {
      const operators = pdfOperators(await page.pdf({ printBackground }));
      assert.ok(operators.length > 0, "the PDF has no readable drawing operators");
      assert.doesNotMatch(operators, /\bTj\b/, "the PDF draws the text of a marked element");
      assert.doesNotMatch(operators, /\b1 0 0 rg\b/, "the PDF draws a marked element's own background");
    }
    await assertPageRestored(page, before);
    await page.evaluate(
      "document.querySelectorAll('[data-sensitive]').forEach((e) => { e.dataset.sensitive = 'false'; })",
    );
    const shown = pdfOperators(await page.pdf());
    assert.match(shown, /\bTj\b/, "an inert marker removed the text from the PDF");
    assert.match(shown, /\b1 0 0 rg\b/, "an inert marker removed the background from the PDF");
  } finally {
    await page.close();
  }
});

// A page whose cross-origin frame shows a marked field above a public block.
async function withMarkedFrame(run: (page: PipePage, frame: ReturnType<PipePage["frames"]>[number]) => Promise<void>) {
  const parent = await listen('<body style="margin:0"></body>');
  const content = await listen(
    '<body style="margin:0"><input id="field" data-sensitive value="hotel india" style="display:block;box-sizing:border-box;width:300px;height:60px;border:0;background:#ff0000;color:#0000ff;font:40px sans-serif">' +
      '<div style="width:300px;height:60px;background:#0000ff;color:#ffff00;font:40px sans-serif">delta echo</div></body>',
  );
  const page = await openTab();
  try {
    await page.goto(parent.url);
    await page.evaluate(
      `new Promise((resolve) => {
        const frame = document.createElement("iframe");
        frame.style.cssText = "width:300px;height:120px;display:block;border:0";
        frame.addEventListener("load", () => resolve(1), { once: true });
        frame.src = ${JSON.stringify(content.url)};
        document.body.append(frame);
      })`,
    );
    const frame = page.frames().find((candidate) => candidate.url() === content.url);
    assert.ok(frame, "the cross-origin frame is not listed");
    await run(page, frame);
  } finally {
    await page.close();
    await content.close();
    await parent.close();
  }
}

const FRAME_FIELD = { x: 0, y: 0, width: 300, height: 60 };
const FRAME_PUBLIC = { x: 0, y: 60, width: 300, height: 60 };
const FRAME_HTML = "document.documentElement.outerHTML";

test("a marked field in a cross-origin frame is blank in screenshots and PDFs (security contract #380)", { skip }, () =>
  withMarkedFrame(async (page, frame) => {
    const before = await frame.evaluate(FRAME_HTML);
    const dpr = await dprOf(page);
    const image = decodePng(await page.screenshot());
    assertRegionBlank(image, FRAME_FIELD, dpr, "the marked field in the frame");
    assertRegionUnchanged(image, FRAME_PUBLIC, dpr, PUBLIC_BACKGROUND, "the public block in the frame");
    const operators = pdfOperators(await page.pdf());
    assert.match(operators, /\b0 0 1 rg\b/, "the PDF does not draw the frame");
    assert.doesNotMatch(operators, /\b1 0 0 rg\b/, "the PDF draws the marked field");
    assert.equal(await frame.evaluate(FRAME_HTML), before, "the frame was not restored");
  }),
);

test(
  "a marked field in a cross-origin frame stays blank while a video records (security contract #380)",
  { skip: skipVideo },
  () =>
    withMarkedFrame(async (page, frame) => {
      assert.ok(FFMPEG, "no ffmpeg on PATH with the libvpx encoder and null muxer");
      const originalPath = process.env["PATH"];
      const before = await frame.evaluate(FRAME_HTML);
      try {
        process.env["PATH"] = path.dirname(FFMPEG) + path.delimiter + (originalPath ?? "");
        const video = page.video();
        await video.start({ path: "frame/raw.webm" });
        // What the compositor streams to the recording, read without the screenshot's own blanking.
        const { data } = await page._sendToTarget("Page.captureScreenshot", { format: "png" });
        await video.stop();
        const image = decodePng(Buffer.from(data, "base64"));
        assertRegionBlank(image, FRAME_FIELD, await dprOf(page), "the marked field in the recorded page");
      } finally {
        if (originalPath === undefined) delete process.env["PATH"];
        else process.env["PATH"] = originalPath;
      }
      assert.equal(await frame.evaluate(FRAME_HTML), before, "the frame was not restored");
    }),
);

const FIELD =
  "display:block;box-sizing:border-box;width:300px;height:40px;border:0;margin:0;background:#ff0000;color:#0000ff;font:30px sans-serif";
const MARKED_PAGE = '<body style="margin:0"><div data-sensitive style="' + FIELD + '">alpha bravo</div></body>';
const FIRST_FIELD = { x: 0, y: 0, width: 300, height: 40 };

test("marked elements are blank on a page with a strict style policy (security contract #380)", { skip }, async () => {
  const server = await listen('<body><div data-sensitive id="secret">alpha bravo</div></body>', {
    "content-security-policy": "style-src 'self'",
  });
  const page = await openTab();
  try {
    await page.goto(server.url);
    await page.evaluate(
      "document.body.style.margin = '0'; document.getElementById('secret').style.cssText = '" + FIELD + "'",
    );
    const before = await domSnapshot(page);
    const dpr = await dprOf(page);
    assertRegionBlank(decodePng(await page.screenshot()), FIRST_FIELD, dpr, "the marked element");
    const { buffer } = await attachedSession(page).session.screenshot();
    assertRegionBlank(decodePng(buffer), FIRST_FIELD, dpr, "the marked element in a session");
    assert.doesNotMatch(pdfOperators(await page.pdf()), /\bTj\b/, "the PDF draws the text of a marked element");
    assert.equal(await domSnapshot(page), before);
    assert.equal(await page.evaluate("document.adoptedStyleSheets.length"), 0);
  } finally {
    await page.close();
    await server.close();
  }
});

test("fields for passwords, one-time codes and cards are blank without a marker", { skip }, async () => {
  const page = await openTab();
  try {
    const fields = [
      '<input type="password" value="alpha">',
      '<input type="password" data-sensitive="false" value="alpha">',
      ...["one-time-code", "current-password", "new-password", "cc-number", "cc-csc", "cc-exp", "cc-exp-month"].map(
        (token) => '<input autocomplete="' + token + '" value="alpha">',
      ),
      '<input autocomplete="section-pay billing CC-Number" value="alpha">',
      '<select autocomplete="cc-exp-year"><option>2030</option></select>',
      '<input autocomplete="cc-csc" style="transition:all 5s" value="alpha">',
    ];
    await page.setContent('<body style="margin:0">' + fields.join("") + '<input value="alpha"></body>');
    await page.evaluate(
      "document.querySelectorAll('input,select').forEach((e) => { e.style.cssText += ';" + FIELD + "'; })",
    );
    const before = await domSnapshot(page);
    const dpr = await dprOf(page);
    const image = decodePng(await page.screenshot());
    for (const [index, field] of fields.entries())
      assertRegionBlank(image, { ...FIRST_FIELD, y: index * 40 }, dpr, field);
    assertRegionUnchanged(image, { ...FIRST_FIELD, y: fields.length * 40 }, dpr, [255, 0, 0], "a plain field");
    assert.equal(await domSnapshot(page), before);
  } finally {
    await page.close();
  }
});

test("a page that changes while it is captured is captured again (security contract #380)", { skip }, async () => {
  const next = await listen(MARKED_PAGE);
  const page = await openTab();
  const send = page.cdp.send;
  // The change lands after the page was blanked and before the browser takes the picture.
  const beforeCapture = (change: (capture: number) => Promise<unknown>) => {
    let captures = 0;
    page.cdp.send = async (method: string, ...rest: unknown[]) => {
      if (method === "Page.captureScreenshot") await change((captures += 1));
      return await Reflect.apply(send, page.cdp, [method, ...rest]);
    };
  };
  try {
    const dpr = await dprOf(page);
    beforeCapture(async (capture) => (capture === 1 ? await page.goto(next.url) : undefined));
    assertRegionBlank(decodePng(await page.screenshot()), FIRST_FIELD, dpr, "the marked element of the new document");

    await page.setContent('<body style="margin:0"></body>');
    const addFrame =
      "new Promise((resolve) => { const frame = document.createElement('iframe'); frame.style.cssText = 'border:0;display:block';" +
      "frame.onload = () => resolve(1); frame.src = " +
      JSON.stringify(next.url) +
      "; document.body.append(frame); })";
    beforeCapture(async (capture) => (capture === 1 ? await page.evaluate(addFrame) : undefined));
    assertRegionBlank(decodePng(await page.screenshot()), FIRST_FIELD, dpr, "the marked element of the added frame");

    const addField =
      "{ const host = document.createElement('div'); document.body.append(host);" +
      "host.attachShadow({ mode: 'open' }).innerHTML = '<p data-sensitive>alpha</p>'; }";
    beforeCapture(async () => await page.evaluate(addField));
    await assert.rejects(page.screenshot(), /changed while it was captured/);
    assert.equal(await page.evaluate("document.querySelector('#" + BLANK_STYLE_ID + "')"), null);
  } finally {
    page.cdp.send = send;
    await page.close();
    await next.close();
  }
});

test("no picture is taken when one frame cannot be blanked (security contract #380)", { skip }, () =>
  withMarkedFrame(async (page, frame) => {
    const send = page.cdp.send;
    let captures = 0;
    page.cdp.send = async (method: string, params?: object, ...rest: unknown[]) => {
      if (method === "Page.captureScreenshot" || method === "Page.printToPDF") captures += 1;
      if (method === "Page.createIsolatedWorld" && Reflect.get(params ?? {}, "frameId") === frame.frameId)
        throw new Error("the frame does not answer");
      return await Reflect.apply(send, page.cdp, [method, params, ...rest]);
    };
    try {
      await assert.rejects(page.screenshot(), /does not answer/);
      await assert.rejects(page.pdf(), /does not answer/);
      assert.equal(captures, 0);
    } finally {
      page.cdp.send = send;
    }
  }),
);

test("a session's capture needs a definite answer from every script", { skip }, async () => {
  const page = await openTab();
  try {
    await setBlocks(page);
    // Script 1 blanks the page, script 2 waits for its paint.
    const answers: Array<[string, NonNullable<AttachedOptions["reply"]>]> = [
      ["no value", ({ ok, tab_id, value }, script) => (script === 1 ? { ok, tab_id } : { ok, tab_id, value })],
      ["a failed script", (sent, script) => (script === 1 ? { ...sent, ok: false, error: { text: "failed" } } : sent)],
      ["no paint", (sent, script) => (script === 2 ? { ...sent, value: { painted: false, at: 1 } } : sent)],
    ];
    for (const [name, reply] of answers) {
      const { session, client } = attachedSession(page, { reply });
      await assert.rejects(session.screenshot(), Error, name);
      assert.ok(!client.calls.some(({ method }) => method === "tool.screenshot"), name + ": a picture was taken");
      await page.waitForFunction("!document.querySelector('#" + BLANK_STYLE_ID + "')");
    }
  } finally {
    await page.close();
  }
});

test("a session captures the tab it blanked when another tab comes to the front", { skip }, async () => {
  const page = await openTab();
  const other = await openTab();
  try {
    await setBlocks(page);
    await setTallPage(other);
    const { session, client } = attachedSession(page, { other, front: (scripts) => (scripts < 2 ? 7 : 8) });
    const shot = await session.screenshot();
    assert.equal(shot.tabId, 7);
    const secret = await rectOf(page, 'document.getElementById("secret")');
    assertRegionBlank(decodePng(shot.buffer), secret, await dprOf(page), "the marked block");

    const call = client.call.bind(client);
    client.call = async (method, params, options) => {
      const reply = await call(method, params, options);
      return method === "tool.screenshot" ? { ...Object(reply), tab_id: 9 } : reply;
    };
    await assert.rejects(session.screenshot(), /another tab/);
  } finally {
    await page.close();
    await other.close();
  }
});

test("a session withholds the picture of a page it could not restore", { skip }, async () => {
  const page = await openTab();
  try {
    await setBlocks(page);
    const { session, client } = attachedSession(page);
    const call = client.call.bind(client);
    let refused = 0;
    client.call = async (method, params, options) => {
      if (
        method === "tool.evaluate" &&
        client.calls.some((made) => made.method === "tool.screenshot") &&
        refused === 0
      ) {
        refused += 1;
        throw new BskRpcError("timeout", "the page did not answer");
      }
      return await call(method, params, options);
    };
    await assert.rejects(session.screenshot(), /could not be restored/);
    // The removal is sent once more on its own.
    await page.waitForFunction("!document.querySelector('#" + BLANK_STYLE_ID + "')");
    // And a hold taken with a lease ends by itself.
    await page.evaluate(sensitiveBlankInjectExpression("lease", { leaseMs: 50 }));
    await page.waitForFunction("!document.querySelector('#" + BLANK_STYLE_ID + "')");
  } finally {
    await page.close();
  }
});

test("a recording keeps only the frames it can show to be blank", async () => {
  const clean = { held: true, changed: false, document: 1 };
  const answers: unknown[] = [];
  const hold = await holdSensitiveBlanking(async () => [
    {
      key: "page",
      scope: "page",
      evaluate: async (expression) =>
        expression.includes("requestAnimationFrame")
          ? { painted: true, at: 100_000 }
          : answers.length > 0
            ? answers.shift()
            : clean,
    },
  ]);
  const kept: string[] = [];
  const retaken: string[] = [];
  const frame = async (name: string, timestamp: number | undefined, answer: unknown = clean) => {
    answers.push(answer);
    await hold.admit({
      timestamp,
      write: () => kept.push(name),
      retake: async () => {
        retaken.push(name);
      },
    });
  };
  await frame("before the first paint", 99);
  await frame("first", 101);
  await frame("failed script", 101, "error: failed");
  await frame("no answer", 101, null);
  await frame("after a failure", 101);
  await frame("second", 101);
  await frame("new element", 101, { ...clean, changed: true });
  await frame("third", 101);
  await frame("new document", 101, { ...clean, document: 2 });
  await frame("fourth", 101, { ...clean, document: 2 });
  await frame("no time", undefined, { ...clean, document: 2 });
  assert.deepEqual(kept, ["first", "second", "third", "fourth"]);
  const unproven = [
    "before the first paint",
    "failed script",
    "no answer",
    "after a failure",
    "new element",
    "new document",
  ];
  assert.deepEqual(retaken, [...unproven, "no time"]);
  await hold.release();
});

test("a recording shows a page it navigates to, with the marked element blank", { skip: skipVideo }, async () => {
  assert.ok(FFMPEG, "no ffmpeg on PATH with the libvpx encoder and null muxer");
  const next = await listen(
    MARKED_PAGE.replace("</body>", '<div style="width:300px;height:200px;background:#0000ff"></div></body>'),
  );
  const page = await openTab();
  const originalPath = process.env["PATH"];
  const painted = "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))";
  try {
    process.env["PATH"] = path.dirname(FFMPEG) + path.delimiter + (originalPath ?? "");
    const video = page.video();
    await video.start({ path: "navigation/raw.webm", size: { width: 640, height: 480 } });
    // The page never changes again after it loaded, so no later frame would show it.
    await page.goto(next.url);
    await page.evaluate(painted);
    await video.stop();
    const args = ["-v", "error", "-i", await video.path(), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"];
    const raw = execFileSync(FFMPEG, args, { maxBuffer: 1 << 30 });
    assert.ok(raw.length > 0, "the recording has no frame");
    let red = 0;
    let blue = 0;
    for (let i = 0; i + 2 < raw.length; i += 3) {
      const [r, g, b] = [raw.readUInt8(i), raw.readUInt8(i + 1), raw.readUInt8(i + 2)];
      if (r > 150 && g < 90 && b < 90) red += 1;
      if (b > 150 && r < 90 && g < 90) blue += 1;
    }
    assert.equal(red, 0, "pixels of the marked element were recorded");
    assert.ok(blue > 0, "the page was not recorded");
  } finally {
    if (originalPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = originalPath;
    await page.close();
    await next.close();
  }
});

test("marked fields in out-of-process and nested frames are blank", { skip }, async () => {
  const frameTag = (url: string, height: number) =>
    '<iframe src="' + url + '" style="display:block;border:0;width:320px;height:' + height + 'px"></iframe></body>';
  const inner = await listen(MARKED_PAGE);
  const child = await listen(MARKED_PAGE.replace("</body>", frameTag(inner.url, 100)));
  const parent = await listen('<body style="margin:0">' + frameTag(child.url, 200));
  const page = await openTab();
  const send = page.cdp.send;
  try {
    const dpr = await dprOf(page);
    // The picture is asked for while the out-of-process frame has not reported the frame below it yet.
    const own = await page.resolveSessionId();
    const known = Promise.withResolvers<void>();
    page.cdp.send = async (method: string, params?: object, sessionId?: string, ...rest: unknown[]) => {
      if (method === "Page.getFrameTree" && sessionId !== own) await known.promise;
      return await Reflect.apply(send, page.cdp, [method, params, sessionId, ...rest]);
    };
    await page.goto(parent.url.replace("127.0.0.1", "localhost"), { waitUntil: "load" });
    const shot = page.screenshot();
    const trips = async () => {
      for (let trip = 0; trip < 500; trip += 1) await page.evaluate("1");
    };
    await Promise.race([shot, trips()]);
    known.resolve();
    const image = decodePng(await shot);
    page.cdp.send = send;
    const outer = page.frames().find((frame) => frame.url() === child.url);
    assert.ok(outer, "the child frame is not listed");
    const session = page.frameManager.getFrame(outer.frameId)?.sessionId;
    assert.notEqual(session, own, "the child frame is not out of process");
    assertRegionBlank(image, FIRST_FIELD, dpr, "the marked field in the out-of-process frame");
    assertRegionBlank(image, { ...FIRST_FIELD, y: 40 }, dpr, "the marked field in the nested frame");
    const nested = page.frames().find((frame) => frame.url() === inner.url);
    assert.ok(nested, "the nested frame is not listed");
    assert.equal(await nested.evaluate("document.querySelectorAll('[id^=" + BLANK_STYLE_ID + "]').length"), 0);

    // The frame moves into the page's own process, and is still found there.
    const sameSite = child.url.replace("127.0.0.1", "localhost");
    await page.evaluate(
      "new Promise((resolve) => { const frame = document.querySelector('iframe'); frame.onload = () => resolve(1); frame.src = " +
        JSON.stringify(sameSite) +
        "; })",
    );
    assertRegionBlank(decodePng(await page.screenshot()), FIRST_FIELD, dpr, "the marked field in the moved frame");
  } finally {
    page.cdp.send = send;
    await page.close();
    await parent.close();
    await child.close();
    await inner.close();
  }
});

test("a workspace delivers the browser's PNG bytes intact to the calling kernel", { skip }, async () => {
  const page = await openTab();
  const dir = await mkdtemp(path.join(tmpdir(), "browser-png-"));
  try {
    const ws = await createBrowserWorkspace(dir);
    await page.setContent("<main>Workspace screenshot</main>");
    await page.setViewportSize({ width: 320, height: 120 });
    const png = await page.screenshot({ type: "png" });
    await ws.fs.writeFile("page.png", png);
    const image = await ws.fs.readFile("page.png");
    assert.deepEqual(image, png);
    assert.equal(image.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [320, 120]);
  } finally {
    try {
      await page.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
