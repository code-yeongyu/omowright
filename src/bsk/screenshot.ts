import { readProperty } from "../read-property.ts";
import { type SensitiveBlankEvaluate, withSensitiveBlanking } from "../sensitive-blank.ts";
import { BskRpcError } from "./ipc-client.ts";
import type { ScreenshotScope } from "./protocol/params.generated.ts";
import { optionalProperty } from "./reply-fields.ts";
import type { BskSession, EvaluateOptions } from "./session.ts";
import { sharedTab } from "./shared-tab.ts";
import type { SharedTabOptions, ToolSession as TypedToolSession } from "./shared-tab.ts";

export type ToolSession = TypedToolSession<
  "screenshot" | "screenshot_full_page" | "screenshot_read" | "screenshot_release"
> &
  Pick<BskSession, "cooperate" | "evaluate">;

export interface ScreenshotOptions extends SharedTabOptions {
  ref?: string;
  tabId?: number;
  fullPage?: boolean;
  scope?: ScreenshotScope;
  timeoutMs?: number;
}

export interface Screenshot {
  buffer: Buffer;
  width: unknown;
  height: unknown;
  format: unknown;
  captureId: unknown;
  captureUnavailable?: unknown;
  scope?: unknown;
  tabId: unknown;
  dialogs: unknown;
}

// Buffer.from rejected a non-string field with a TypeError; only base64 text is decoded.
function fromBase64(value: unknown, field: string): Buffer {
  if (typeof value !== "string") throw new TypeError(`${field} is not base64 text`);
  return Buffer.from(value, "base64");
}

const ATTEMPTS = 5;
const SETTLE_TIMEOUT_MS = 2000;

const sentNothing = (error: unknown): error is BskRpcError =>
  error instanceof BskRpcError &&
  (optionalProperty(error.data, "effect_state") === "none" || optionalProperty(error.data, "dispatched") === false);

// The extension refuses a gated action while a person uses the tab or the page changes.
const isRefusedForSync = (error: unknown): error is BskRpcError =>
  sentNothing(error) && optionalProperty(error.data, "reason") === "cooperation_sync_required";

// Runs a gated action under a context of its own, again after the tab settles when the extension refused it.
async function withContext<T>(
  session: ToolSession,
  tabId: number | undefined,
  act: (synced: Awaited<ReturnType<ToolSession["cooperate"]>>) => Promise<T>,
): Promise<T> {
  const tab = tabId === undefined ? {} : { tabId };
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await act(await session.cooperate("sync", tab));
    } catch (error) {
      if (!isRefusedForSync(error) || attempt === ATTEMPTS) throw error;
      await session.cooperate("wait", { ...tab, timeoutMs: SETTLE_TIMEOUT_MS });
    }
  }
}

function pageValue(reply: unknown): unknown {
  if (optionalProperty(reply, "ok") !== true) {
    const text = optionalProperty(optionalProperty(reply, "error"), "text");
    throw new Error(
      `the page could not be prepared for a screenshot: ${typeof text === "string" ? text : "unknown error"}`,
    );
  }
  return optionalProperty(reply, "value");
}

// How long a blanked page stays so when its removal never arrives (the daemon is gone, the person keeps the tab).
const LEASE_MS = 30_000;
// The daemon's own deadline for a full-page capture.
const FULL_PAGE_TIMEOUT_MS = 120_000;

// A screenshot blanks the page's marked elements and secret fields, which takes scripts, and the extension gates each
// script. The caller's own metadata guards the first one, so a capture the caller bound to a context is still refused
// when it is stale, and is not taken again on a changed page; every later step syncs by itself. `unverified` compares
// nothing about the page, so a page that keeps changing does not refuse the script, while a person using the tab still
// does. The first answer names the tab, and every later step is bound to it: the person can bring another one forward.
export async function captureScreenshot(session: ToolSession, options: ScreenshotOptions = {}): Promise<Screenshot> {
  const { tabId, fullPage = false, ref: _ref, scope: _scope, timeoutMs, ...shared } = options;
  sharedTab(shared);
  let tab = tabId;
  let answeredTab: unknown;
  const run = async (expression: string, metadata: EvaluateOptions) => {
    const reply = await session.evaluate(expression, { ...(tab === undefined ? {} : { tabId: tab }), ...metadata });
    answeredTab = optionalProperty(reply, "tab_id");
    if (typeof answeredTab === "number") tab ??= answeredTab;
    return pageValue(reply);
  };
  const guarded = fullPage && shared.context !== undefined;
  let first = true;
  let refusedUpFront = false;
  const evaluate: SensitiveBlankEvaluate = async (expression) => {
    // Nothing reached the page, so there is nothing to remove, and a sync now would supersede the caller's next context.
    if (refusedUpFront) return undefined;
    const isFirst = first;
    first = false;
    try {
      return await (isFirst && guarded
        ? run(expression, shared)
        : withContext(session, tab, ({ context_id: context }) =>
            run(expression, context === undefined ? {} : { context, unverified: true }),
          ));
    } catch (error) {
      if (isFirst) refusedUpFront = sentNothing(error);
      throw error;
    }
  };
  return await withSensitiveBlanking(
    async () => [{ key: "page", scope: "page", evaluate }],
    async () => {
      const shot = await capture(session, tab === undefined ? options : { ...options, tabId: tab });
      if (shot.tabId !== answeredTab)
        throw new Error("no picture: the screenshot shows another tab than the one blanked");
      return shot;
    },
    {
      painted: true,
      attempts: guarded ? 1 : 3,
      leaseMs: LEASE_MS + (fullPage ? (timeoutMs ?? FULL_PAGE_TIMEOUT_MS) : 0),
    },
  );
}

async function capture(
  session: ToolSession,
  { ref, tabId, fullPage = false, scope, timeoutMs, expect }: ScreenshotOptions,
): Promise<Screenshot> {
  if (!fullPage) {
    const result = await session.tool("screenshot", { ref, tab_id: tabId });
    return {
      buffer: fromBase64(readProperty(result, "image_base64"), "image_base64"),
      width: readProperty(result, "width"),
      height: readProperty(result, "height"),
      format: readProperty(result, "format"),
      captureId: readProperty(result, "capture_id") ?? null,
      captureUnavailable: readProperty(result, "capture_unavailable") ?? null,
      tabId: readProperty(result, "tab_id"),
      dialogs: readProperty(result, "dialogs") ?? [],
    };
  }
  const started = await withContext(session, tabId, ({ context_id: context, observation_id: observation }) =>
    session.tool("screenshot_full_page", {
      scope,
      tab_id: tabId,
      timeout_ms: timeoutMs,
      ...sharedTab({ context, observation, expect }),
    }),
  );
  const captureId = readProperty(started, "capture_id");
  if (typeof captureId !== "string") throw new TypeError("screenshot_full_page returned no capture_id");
  const buffer = await readCapture(session, captureId, readProperty(started, "byte_size"));
  return {
    buffer,
    width: readProperty(started, "width"),
    height: readProperty(started, "height"),
    format: readProperty(started, "format"),
    captureId,
    scope: readProperty(started, "scope") ?? scope ?? null,
    tabId: readProperty(started, "tab_id"),
    dialogs: readProperty(started, "dialogs") ?? [],
  };
}

async function readCapture(session: ToolSession, captureId: string, byteSize: unknown): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let offset = 0;
  try {
    for (;;) {
      const chunk = await session.tool("screenshot_read", { capture_id: captureId, offset });
      const bytes = fromBase64(readProperty(chunk, "data_base64") ?? "", "data_base64");
      chunks.push(bytes);
      if (readProperty(chunk, "eof") || bytes.length === 0) break;
      const nextOffset = readProperty(chunk, "next_offset");
      if (typeof nextOffset !== "number" || nextOffset <= offset)
        throw new Error(`screenshot_read did not advance past offset ${offset}`);
      offset = nextOffset;
    }
  } finally {
    await session.tool("screenshot_release", { capture_id: captureId }).catch(() => {});
  }
  const buffer = Buffer.concat(chunks);
  if (typeof byteSize === "number" && buffer.length !== byteSize) {
    throw new Error(`screenshot capture ${captureId}: expected ${byteSize} bytes, assembled ${buffer.length}`);
  }
  return buffer;
}
