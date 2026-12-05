import { randomUUID } from "node:crypto";
import type { CdpTransport } from "./cdp-protocol.ts";
import {
  buildInjectOverlayExpression,
  buildRemoveOverlayExpression,
  DEFAULT_MAX_ELEMENTS,
  FRAME_OWNER_OFFSET_FN,
  FrameMeasureSchema,
  FrameOffsetSchema,
  FrameOwnerSchema,
  MEASURE_REFS_FN,
  type OverlayBoxItem,
} from "./annotated-screenshot-overlay.ts";

export { annotatedScreenshotToolSchema } from "./annotated-screenshot-overlay.ts";

const REF_PREFIX_PATTERN = /^(f\d+)?e\d+$/;

export interface AnnotatedScreenshotClip {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly scale?: number;
}

export interface AnnotatedScreenshotOptions {
  readonly fullPage?: boolean | undefined;
  readonly clip?: AnnotatedScreenshotClip | undefined;
  readonly maxElements?: number | undefined;
}

export interface AnnotatedElementBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface AnnotatedElementRef {
  readonly ref: string;
  readonly role: string;
  readonly name: string;
  readonly box: AnnotatedElementBox;
}

export interface AnnotatedScreenshotResult {
  readonly png: Buffer;
  readonly refs: readonly AnnotatedElementRef[];
}

export interface AnnotatedScreenshotFrameRecord {
  readonly sessionId: string;
  readonly parentFrameId?: string | null | undefined;
  readonly isolatedContextId?: number | null | undefined;
}

export interface AnnotatedScreenshotPage {
  readonly cdp: Pick<CdpTransport, "send">;
  readonly frameManager: {
    readonly mainFrameId: string | null;
    resolveFrameIdForSnapshotPrefix(prefix: string): string | null;
    getFrame(frameId: string | null): AnnotatedScreenshotFrameRecord | null;
  };
  snapshot(): Promise<
    | { readonly refs?: Readonly<Record<string, Readonly<Record<string, unknown>>>> | null | undefined }
    | { readonly full: boolean }
  >;
  screenshot(options?: {
    readonly fullPage?: boolean;
    readonly clip?: AnnotatedScreenshotClip;
    readonly type?: "png";
  }): Promise<Buffer>;
  resolveSessionId(sessionId?: string): Promise<string>;
}

function normalizeMaxElements(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_ELEMENTS;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new RangeError("page.annotatedScreenshot: maxElements must be a non-negative integer");
  }
  return value;
}

function refPrefix(ref: string): string {
  return REF_PREFIX_PATTERN.exec(ref)?.[1] ?? "";
}

function stringField(record: Readonly<Record<string, unknown>>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

function rectsOverlap(a: AnnotatedElementBox, b: AnnotatedElementBox): boolean {
  return a.x + a.width > b.x && a.y + a.height > b.y && a.x < b.x + b.width && a.y < b.y + b.height;
}

async function resolveFrameViewportOffset(
  page: AnnotatedScreenshotPage,
  frameId: string,
): Promise<{ readonly x: number; readonly y: number } | null> {
  let offsetX = 0;
  let offsetY = 0;
  let currentId: string | null | undefined = frameId;
  while (currentId && currentId !== page.frameManager.mainFrameId) {
    const frame = page.frameManager.getFrame(currentId);
    const parentId = frame?.parentFrameId;
    if (!parentId) return null;
    const parentFrame = page.frameManager.getFrame(parentId);
    if (!parentFrame) return null;
    try {
      const sessionId = await page.resolveSessionId(parentFrame.sessionId);
      const owner = FrameOwnerSchema.safeParse(
        await page.cdp.send("DOM.getFrameOwner", { frameId: currentId }, sessionId),
      );
      if (!owner.success) return null;
      const { object } = await page.cdp.send("DOM.resolveNode", { backendNodeId: owner.data.backendNodeId }, sessionId);
      if (!object.objectId) return null;
      try {
        const res = await page.cdp.send(
          "Runtime.callFunctionOn",
          { objectId: object.objectId, functionDeclaration: FRAME_OWNER_OFFSET_FN, returnByValue: true },
          sessionId,
        );
        const parsed = FrameOffsetSchema.safeParse(res.result.value);
        if (!parsed.success) return null;
        offsetX += parsed.data.x;
        offsetY += parsed.data.y;
      } finally {
        await page.cdp.send("Runtime.releaseObject", { objectId: object.objectId }, sessionId).catch(() => {});
      }
    } catch (error) {
      if (error instanceof Error) return null;
      throw error;
    }
    currentId = parentId;
  }
  return { x: offsetX, y: offsetY };
}

export async function annotatedScreenshot(
  page: AnnotatedScreenshotPage,
  options: AnnotatedScreenshotOptions = {},
): Promise<AnnotatedScreenshotResult> {
  const maxElements = normalizeMaxElements(options.maxElements);
  const fullPage = options.fullPage === true;
  const clip = options.clip;
  const snapshot = await page.snapshot();
  const refMap = "refs" in snapshot && snapshot.refs ? snapshot.refs : {};
  const entriesByPrefix = new Map<string, Array<{ readonly ref: string; readonly role: string }>>();
  entriesByPrefix.set("", []);
  for (const [ref, meta] of Object.entries(refMap)) {
    const prefix = refPrefix(ref);
    const list = entriesByPrefix.get(prefix) ?? [];
    list.push({ ref, role: stringField(meta, "role") });
    entriesByPrefix.set(prefix, list);
  }

  let scrollX = 0;
  let scrollY = 0;
  let viewportWidth = 0;
  let viewportHeight = 0;
  const measuredByRef = new Map<string, OverlayBoxItem>();

  for (const [prefix, entries] of entriesByPrefix) {
    const frameId = page.frameManager.resolveFrameIdForSnapshotPrefix(prefix);
    const frame = page.frameManager.getFrame(frameId);
    if (!frameId || !frame?.isolatedContextId) continue;
    const offset = prefix === "" ? { x: 0, y: 0 } : await resolveFrameViewportOffset(page, frameId);
    if (!offset) continue;
    const sessionId = await page.resolveSessionId(frame.sessionId);
    const response = await page.cdp.send(
      "Runtime.callFunctionOn",
      {
        functionDeclaration: MEASURE_REFS_FN,
        arguments: [{ value: entries }],
        executionContextId: frame.isolatedContextId,
        returnByValue: true,
        awaitPromise: false,
        userGesture: false,
      },
      sessionId,
    );
    const parsed = FrameMeasureSchema.safeParse(response.result.value);
    if (!parsed.success) continue;
    if (prefix === "") ({ scrollX, scrollY, viewportWidth, viewportHeight } = parsed.data);
    for (const item of parsed.data.items) {
      measuredByRef.set(item.ref, {
        ref: item.ref,
        vx: item.x + offset.x,
        vy: item.y + offset.y,
        width: item.width,
        height: item.height,
      });
    }
  }

  const viewportBounds: AnnotatedElementBox = { x: 0, y: 0, width: viewportWidth, height: viewportHeight };
  const refs: AnnotatedElementRef[] = [];
  const overlayItems: OverlayBoxItem[] = [];
  for (const [ref, meta] of Object.entries(refMap)) {
    if (refs.length >= maxElements) break;
    const item = measuredByRef.get(ref);
    if (!item) continue;
    const box: AnnotatedElementBox = fullPage
      ? { x: item.vx + scrollX, y: item.vy + scrollY, width: item.width, height: item.height }
      : { x: item.vx, y: item.vy, width: item.width, height: item.height };
    if (clip) {
      if (!rectsOverlap(box, clip)) continue;
    } else if (fullPage) {
      if (box.x + box.width <= 0 || box.y + box.height <= 0) continue;
    } else if (!rectsOverlap(box, viewportBounds)) {
      continue;
    }
    refs.push({ ref, role: stringField(meta, "role"), name: stringField(meta, "name"), box });
    overlayItems.push(item);
  }

  const screenshotOptions = {
    type: "png" as const,
    ...(fullPage ? { fullPage: true } : {}),
    ...(clip ? { clip } : {}),
  };
  if (overlayItems.length === 0) return { png: await page.screenshot(screenshotOptions), refs };

  const token = randomUUID();
  const mainSessionId = await page.resolveSessionId();
  await page.cdp.send(
    "Runtime.evaluate",
    { expression: buildInjectOverlayExpression(token, fullPage, overlayItems), returnByValue: true },
    mainSessionId,
  );
  let result: AnnotatedScreenshotResult | undefined;
  let captureError: unknown;
  let cleanupError: unknown;
  try {
    result = { png: await page.screenshot(screenshotOptions), refs };
  } catch (error) {
    captureError = error;
  } finally {
    try {
      await page.cdp.send(
        "Runtime.evaluate",
        { expression: buildRemoveOverlayExpression(token), returnByValue: true },
        mainSessionId,
      );
    } catch (error) {
      cleanupError = error;
    }
  }
  if (captureError !== undefined) throw captureError;
  if (
    cleanupError !== undefined &&
    !(cleanupError instanceof Error && cleanupError.name === "CdpSessionDetachedError")
  ) {
    throw cleanupError;
  }
  if (result === undefined) throw new Error("page.annotatedScreenshot: capture produced no result");
  return result;
}
