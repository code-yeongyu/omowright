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
  if (optionalProperty(reply, "ok") === false) {
    const text = optionalProperty(optionalProperty(reply, "error"), "text");
    throw new Error(
      `the page could not be prepared for a screenshot: ${typeof text === "string" ? text : "unknown error"}`,
    );
  }
  return optionalProperty(reply, "value");
}

// A screenshot blanks what the page marks data-sensitive, which takes scripts, and the extension gates each script. The
// caller's own metadata guards the first one, so a capture the caller bound to a context is still refused when it is
// stale; every later step syncs by itself. `unverified` compares nothing about the page, so a page that keeps changing
// does not refuse the script, while a person using the tab still does.
export async function captureScreenshot(session: ToolSession, options: ScreenshotOptions = {}): Promise<Screenshot> {
  const { tabId, fullPage = false, ref: _ref, scope: _scope, timeoutMs: _timeoutMs, ...shared } = options;
  sharedTab(shared);
  const run = async (expression: string, metadata: EvaluateOptions) =>
    pageValue(await session.evaluate(expression, { ...(tabId === undefined ? {} : { tabId }), ...metadata }));
  const runSynced = (expression: string) =>
    withContext(session, tabId, ({ context_id: context }) =>
      run(expression, context === undefined ? {} : { context, unverified: true }),
    );
  let first = true;
  let refusedUpFront = false;
  let removalRefusal: unknown;
  const evaluate: SensitiveBlankEvaluate = async (expression) => {
    // Nothing reached the page, so there is nothing to remove, and a sync now would supersede the caller's next context.
    if (refusedUpFront) return 0;
    const isFirst = first;
    first = false;
    removalRefusal = undefined;
    try {
      return await (isFirst && fullPage && shared.context !== undefined
        ? run(expression, shared)
        : runSynced(expression));
    } catch (error) {
      if (isFirst) refusedUpFront = sentNothing(error);
      else if (isRefusedForSync(error)) removalRefusal = error;
      throw error;
    }
  };
  const shot = await withSensitiveBlanking([{ scope: "page", evaluate }], async () => await capture(session, options), {
    painted: true,
  });
  // The last script was the removal: refused, it leaves a live page blanked, which the caller must know.
  if (removalRefusal !== undefined) {
    throw new Error("the screenshot was taken, but the page could not be restored while the tab is in use", {
      cause: removalRefusal,
    });
  }
  return shot;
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
