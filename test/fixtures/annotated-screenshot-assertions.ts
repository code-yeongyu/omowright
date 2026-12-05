import assert from "node:assert/strict";
import type { OmOPage } from "../../src/index.ts";
import { OVERLAY_ATTR } from "../../src/annotated-screenshot-overlay.ts";
import { type DecodedPng, decodePng, pixel } from "./png.ts";

const OVERLAY_RED: readonly number[] = [225, 29, 72];

function hasOverlayRedInRegion(
  image: DecodedPng,
  box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  dpr: number,
  offsetX = 0,
  offsetY = 0,
): boolean {
  const minX = Math.max(0, Math.floor((box.x - offsetX) * dpr) - 2);
  const minY = Math.max(0, Math.floor((box.y - offsetY) * dpr) - 2);
  const maxX = Math.min(image.width - 1, Math.ceil((box.x - offsetX + box.width) * dpr) + 2);
  const maxY = Math.min(image.height - 1, Math.ceil((box.y - offsetY + box.height) * dpr) + 2);
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const rgb = pixel(image, x, y);
      const dr = Math.abs((rgb[0] ?? 0) - (OVERLAY_RED[0] ?? 0));
      const dg = Math.abs((rgb[1] ?? 0) - (OVERLAY_RED[1] ?? 0));
      const db = Math.abs((rgb[2] ?? 0) - (OVERLAY_RED[2] ?? 0));
      if (dr <= 15 && dg <= 15 && db <= 15) return true;
    }
  }
  return false;
}

export async function verifyAnnotatedScreenshot(page: OmOPage, fixtureUrl: string): Promise<void> {
  await page.setViewportSize({ width: 900, height: 600 });
  await page.goto(fixtureUrl, { waitUntil: "domcontentloaded" });

  const domBefore = await page.evaluate<string>("document.documentElement.outerHTML");
  const annotated = await page.annotatedScreenshot();
  const domAfter = await page.evaluate<string>("document.documentElement.outerHTML");
  const leftover = await page.evaluate(`document.querySelector('[${OVERLAY_ATTR}]')`);

  assert.equal(domAfter, domBefore, "DOM changed after page.annotatedScreenshot()");
  assert.equal(leftover, null, "overlay host remained in DOM");
  assert.ok(Buffer.isBuffer(annotated.png), "png must be a Buffer");

  const decoded = decodePng(annotated.png);
  const dpr = await page.evaluate<number>("window.devicePixelRatio");

  const snap = await page.snapshot();
  assert.ok("refs" in snap && snap.refs, "snapshot() returned no refs");
  const snapRefs = snap.refs;

  const expectedNames = ["Docs", "Pricing", "Save", "Cancel", "Delete", "Search"];
  assert.equal(
    annotated.refs.length,
    expectedNames.length,
    `expected ${expectedNames.length} interactive boxes, got ${JSON.stringify(annotated.refs)}`,
  );

  const seenRefs = new Set<string>();
  for (const entry of annotated.refs) {
    assert.ok(!seenRefs.has(entry.ref), `duplicate ref box: ${entry.ref}`);
    seenRefs.add(entry.ref);

    const fromSnapshot = snapRefs[entry.ref];
    assert.ok(fromSnapshot, `annotated ref ${entry.ref} missing from snapshot()`);
    assert.equal(entry.role, fromSnapshot["role"], `role mismatch for ${entry.ref}`);
    assert.equal(entry.name, fromSnapshot["name"], `name mismatch for ${entry.ref}`);

    assert.ok(Number.isFinite(entry.box.x) && Number.isFinite(entry.box.y), `non-finite position for ${entry.ref}`);
    assert.ok(entry.box.width > 0 && entry.box.height > 0, `non-positive size for ${entry.ref}`);
    assert.ok(
      hasOverlayRedInRegion(decoded, entry.box, dpr),
      `expected rendered overlay border/badge pixels for ${entry.ref} (${entry.name})`,
    );
  }

  assert.deepEqual(
    annotated.refs.map((entry) => entry.name),
    expectedNames,
  );
  const saveEntry = annotated.refs.find((entry) => entry.name === "Save");
  assert.ok(saveEntry, "Save button missing from annotated refs");
  assert.equal(await page.locator(saveEntry.ref).textContent(), "Save");

  const capped = await page.annotatedScreenshot({ maxElements: 2 });
  assert.equal(capped.refs.length, 2);
  assert.deepEqual(
    capped.refs.map((entry) => entry.name),
    ["Docs", "Pricing"],
  );
  decodePng(capped.png);
  assert.equal(await page.evaluate<string>("document.documentElement.outerHTML"), domBefore);

  const zero = await page.annotatedScreenshot({ maxElements: 0 });
  assert.equal(zero.refs.length, 0);
  decodePng(zero.png);
  assert.equal(await page.evaluate<string>("document.documentElement.outerHTML"), domBefore);

  await assert.rejects(() => page.annotatedScreenshot({ maxElements: -1 }), RangeError);

  const full = await page.annotatedScreenshot({ fullPage: true });
  assert.equal(await page.evaluate<string>("document.documentElement.outerHTML"), domBefore);
  const bottom = full.refs.find((entry) => entry.name === "Bottom Action");
  assert.ok(bottom, "fullPage capture must include off-screen Bottom Action button");
  assert.ok(bottom.box.y > 1000, `expected Bottom Action below fold, got y=${bottom.box.y}`);
  const fullDecoded = decodePng(full.png);
  assert.ok(hasOverlayRedInRegion(fullDecoded, bottom.box, dpr), "overlay missing on fullPage off-screen button");

  const docs = full.refs.find((entry) => entry.name === "Docs");
  assert.ok(docs, "Docs link missing");
  const clip = {
    x: Math.max(0, Math.floor(docs.box.x - 4)),
    y: Math.max(0, Math.floor(docs.box.y - 4)),
    width: Math.ceil(docs.box.width + 8),
    height: Math.ceil(docs.box.height + 8),
  };
  const clipped = await page.annotatedScreenshot({ clip });
  assert.equal(await page.evaluate<string>("document.documentElement.outerHTML"), domBefore);
  assert.deepEqual(
    clipped.refs.map((entry) => entry.name),
    ["Docs"],
  );
  const clipDecoded = decodePng(clipped.png);
  assert.equal(clipDecoded.width, Math.round(clip.width * dpr));
  assert.equal(clipDecoded.height, Math.round(clip.height * dpr));
  assert.ok(
    hasOverlayRedInRegion(clipDecoded, docs.box, dpr, clip.x, clip.y),
    "overlay missing inside clipped screenshot",
  );
}
