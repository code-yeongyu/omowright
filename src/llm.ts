import { annotatedScreenshotToolSchema } from "./annotated-screenshot.ts";
import { contextCookiesToolSchema } from "./context-tool-schemas.ts";
import { inputToolSchemas } from "./input-tool-schemas.ts";
import { navigationToolSchemas } from "./navigation-tool-schemas.ts";
import { routeToolSchemas } from "./route-tool-schemas.ts";
import {
  kernelHandle,
  networkMatch,
  pageHandle,
  pdfOptions,
  screenshotOptions,
  snapshotOptions,
  snapshotValue,
  untilCondition,
} from "./tool-arguments.ts";

const SNAPSHOT_PARSE_ERROR = "compactSnapshot expected a snapshot() result (JSON string or {tree, refs} object)";

export interface SnapshotDiff {
  added: Array<{ tree: string }>;
  changed: Array<{ tree: string }>;
  removed: string[];
  focused?: string | null;
}

/** A snapshot() result as an object; compactSnapshot also takes its JSON string. */
export interface SnapshotResult {
  tree?: unknown;
  full?: boolean;
  diff?: SnapshotDiff;
  find?: { query: string; matches: number };
  refs?: unknown;
}

// JSON boundary: any object (or function) is read as a SnapshotResult; the checks below reject
// one without a string tree, exactly as property reads on a primitive did.
function isSnapshotLike(value: unknown): value is SnapshotResult {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

/** Validates at runtime: anything that is not a snapshot() result throws a TypeError. */
export function compactSnapshot(snapshot: unknown): string {
  const parsed: unknown = typeof snapshot === "string" ? JSON.parse(snapshot) : snapshot;
  const obj = isSnapshotLike(parsed) ? parsed : undefined;
  if (obj?.full === false && obj.diff) {
    const { added, changed, removed, focused } = obj.diff;
    const lines = [...added.map((node) => `+ ${node.tree}`), ...changed.map((node) => `~ ${node.tree}`)];
    if (removed.length) lines.push(`- ${refRanges(removed)}`);
    lines.push(`@focused ${focused ?? "none"}`);
    return lines.join("\n");
  }
  if (!obj || typeof obj.tree !== "string") throw new TypeError(SNAPSHOT_PARSE_ERROR);
  if (obj.find) {
    const { query, matches } = obj.find;
    const header = `${matches} matching ${matches === 1 ? "line" : "lines"} for ${query}`;
    return obj.tree ? `${header}:\n${obj.tree}` : header;
  }
  return obj.tree;
}

function refRanges(refs: string[]) {
  const sorted = refs
    .map((ref) => {
      const match = /^((?:f\d+)?e)(\d+)$/.exec(ref);
      // A ref that does not parse threw this TypeError in the JS original (destructuring null).
      if (match === null) throw new TypeError(`Cannot destructure a malformed snapshot ref: ${ref}`);
      // Both groups always take part in a match.
      const [, prefix = "", number = ""] = match;
      return { prefix, number: Number(number) };
    })
    .toSorted((a, b) => a.prefix.localeCompare(b.prefix) || a.number - b.number);
  const ranges: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const first = sorted[i];
    if (first === undefined) break;
    let last = first;
    let next = sorted[i + 1];
    while (next?.prefix === first.prefix && next.number === last.number + 1) {
      last = next;
      i += 1;
      next = sorted[i + 1];
    }
    ranges.push(
      first === last ? `${first.prefix}${first.number}` : `${first.prefix}${first.number}-${last.prefix}${last.number}`,
    );
  }
  return ranges.join(", ");
}

export function snapshotTokens(snapshot: unknown) {
  const text = typeof snapshot === "string" ? snapshot : JSON.stringify(snapshot);
  return { bytes: Buffer.byteLength(text, "utf8"), estTokens: Math.ceil(Buffer.byteLength(text, "utf8") / 4) };
}

export const toolSchemas = [
  {
    name: "display",
    description:
      "Calling kernel only: render image bytes inline for the caller. Pass a PNG from page.screenshot(); this is not the operating-system display handle.",
    parameters: {
      type: "object",
      properties: {
        imageBytes: {
          not: {},
          description: "Kernel handle: a Buffer or Uint8Array containing image bytes, not a JSON string.",
        },
      },
      required: ["imageBytes"],
    },
  },
  {
    name: "workspace.path.join",
    description: "Join relative artifact path components inside the host-granted workspace.",
    parameters: {
      type: "object",
      properties: {
        parts: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "Spread these components as positional arguments.",
        },
      },
      required: ["parts"],
    },
  },
  {
    name: "workspace.fs.writeFile",
    description:
      "Write text or bytes under a host-granted artifact directory. Absolute paths, traversal and links are refused.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        data: { type: "string", description: "Text, or a live Uint8Array in the kernel." },
      },
      required: ["name", "data"],
    },
  },
  {
    name: "workspace.fs.readFile",
    description: "Read a regular artifact file as a Buffer. The name is relative to the host-granted workspace.",
    parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
  {
    name: "sleep",
    description:
      "Pause for an explicit elapsed-time requirement only, never page readiness. An aborted signal rejects the wait.",
    parameters: {
      type: "object",
      properties: {
        ms: { type: "integer", minimum: 0, maximum: 10000 },
        signal: { not: {}, description: "Optional live AbortSignal in the kernel." },
      },
      required: ["ms"],
    },
  },
  {
    name: "newTab",
    description: "Open a tab and return its page. Waits for interactivity.",
    parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
  },
  {
    name: "attachPage",
    description: "Attach to an existing tab by targetId from listTargets().",
    parameters: { type: "object", properties: { targetId: { type: "string" } }, required: ["targetId"] },
  },
  ...navigationToolSchemas,
  ...inputToolSchemas,
  {
    name: "page.snapshot",
    description:
      "PRIMARY page read. Snapshot once, act on refs, re-read with {diff:true} or {find} to search. data-sensitive text is redacted. Options: diff, find, context, maxDepth, maxChars, interactive, showHidden, selector, ref.",
    parameters: { type: "object", properties: { options: snapshotOptions } },
  },
  {
    name: "page.locator",
    description:
      "Resolve a ref id (e.g. 'e1') or CSS selector to a Locator: click, fill, press, hover, check, selectOption, dragTo, setInputFiles, textContent, isVisible, waitFor.",
    parameters: { type: "object", properties: { selectorOrRef: { type: "string" } }, required: ["selectorOrRef"] },
  },
  {
    name: "page.evaluate",
    description: "Run JS in the page and return the result.",
    parameters: { type: "object", properties: { expression: { type: "string" } }, required: ["expression"] },
  },
  {
    name: "page.screenshot",
    description: "Capture page image bytes (path, fullPage, clip, type, quality).",
    parameters: { type: "object", properties: { options: screenshotOptions } },
  },
  annotatedScreenshotToolSchema,
  {
    name: "page.pdf",
    description:
      "Print the page to PDF bytes, optionally specifying an output path, paper dimensions, margins and background printing.",
    parameters: { type: "object", properties: { options: pdfOptions } },
  },
  {
    name: "compactSnapshot",
    description:
      "Compact page.snapshot() before reading: full results become raw trees; diffs use +/~ lines and removed ref ranges. Refs resolve in-page.",
    parameters: { type: "object", properties: { snapshot: snapshotValue }, required: ["snapshot"] },
  },
  {
    name: "createCua",
    description:
      "Coordinate fallback for UI that refs cannot target: click/doubleClick/drag/move/scroll/type/keypress at viewport points, getVisibleScreenshot() as base64 PNG.",
    parameters: { type: "object", properties: { page: {} }, required: ["page"] },
  },
  {
    name: "createCaptcha",
    description:
      "Captcha helpers: click(bounds) hits the left-center checkbox, drag(from,to) eases a slider; both return the snapshot tree. readText(bounds?) OCRs a region (vision model via env, else macOS Vision, or custom ocr).",
    parameters: { type: "object", properties: { page: {}, options: { type: "object" } }, required: ["page"] },
  },
  {
    name: "createChromeApi",
    description:
      "Chrome MV3-shaped APIs: tabs.query/get, windows.*, bookmarks/history/topSites (read-only from profile files), downloads.search/download. Writes throw UnsupportedOperationError.",
    parameters: {
      type: "object",
      properties: {
        connection: kernelHandle("BrowserConnection"),
        options: { type: "object", properties: { profilePath: { type: "string" }, downloadDir: { type: "string" } } },
      },
      required: ["connection"],
    },
  },
  contextCookiesToolSchema,
  {
    name: "injectCookies",
    description:
      "Inject raw cookie exports into a page with CDP sanitization handled (negative expires dropped, __Host- forced secure+root path+url-scoped, SameSite=None dropped when not secure, name+domain deduped).",
    parameters: { type: "object", properties: { page: {}, cookies: { type: "array" } }, required: ["page", "cookies"] },
  },
  {
    name: "createNetworkSnoop",
    description:
      "Buffer a page's CDP network traffic and return {pop,peek,popJson,waitFor,summary,dispose}; match is a predicate or {url,method,mimeType,resourceType}.",
    parameters: {
      type: "object",
      properties: {
        page: pageHandle,
        match: networkMatch,
        bodies: { type: "boolean" },
        maxEntries: { type: "number" },
        maxBodyBytes: { type: "number" },
      },
      required: ["page"],
    },
  },
  {
    name: "snoop.waitFor",
    description:
      "Wait until a finished entry matches a predicate or {url,method,mimeType,resourceType}; timeoutMs defaults to 30000.",
    parameters: { type: "object", properties: { match: networkMatch, timeoutMs: { type: "number" } } },
  },
  {
    name: "snoop.popJson",
    description: "Drain the buffer and parse JSON bodies; skips non-JSON mime types and payloads that fail to parse.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "snoop.summary",
    description:
      "Return a compact text view of buffered entries (method, status, mimeType, size, url) capped by {max}.",
    parameters: { type: "object", properties: { max: { type: "number" } } },
  },
  {
    name: "collectWhileScrolling",
    description:
      "Async generator that scrolls the page, drains snoop.popJson(), and yields extracted items until minItems, maxScrolls, or noGrowth.",
    parameters: {
      type: "object",
      properties: {
        page: pageHandle,
        snoop: kernelHandle("network snoop"),
        minItems: { type: "number" },
        maxScrolls: { type: "number" },
        extract: kernelHandle("extraction callback"),
        scroll: { type: "string", enum: ["wheel", "end"] },
        settleMs: { type: "number" },
      },
      required: ["page", "snoop"],
    },
  },
  {
    name: "createTrace",
    description:
      "Start a page flight recorder that writes dir/trace.jsonl, dir/trace.har, dir/summary.json and screenshots; never sends Runtime.enable.",
    parameters: {
      type: "object",
      properties: {
        page: pageHandle,
        dir: { type: "string" },
        screenshots: { type: "boolean" },
        network: { type: "boolean" },
        console: { type: "boolean" },
        maxBodyBytes: { type: "number" },
        events: kernelHandle("download event source"),
      },
      required: ["page", "dir"],
    },
  },
  {
    name: "trace.step",
    description:
      "Run named fn as a traced step with optional before/after screenshots; records the error and rethrows on failure.",
    parameters: {
      type: "object",
      properties: { name: { type: "string" }, fn: kernelHandle("callback") },
      required: ["name", "fn"],
    },
  },
  {
    name: "trace.stop",
    description:
      "Flush listeners, write summary.json and trace.har, dispose the snoop, and return the summary for dir.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "reconcileFrames",
    description:
      "Adopt OOPIF iframe targets missing from FrameManager so later snapshots include them; returns the frames that were added.",
    parameters: { type: "object", properties: { page: pageHandle }, required: ["page"] },
  },
  {
    name: "snapshotWithFrames",
    description:
      "Reconcile missing OOPIF frames then snapshot; refs stay page-level: page.locator(ref), never frame.locator.",
    parameters: { type: "object", properties: { page: pageHandle, options: snapshotOptions }, required: ["page"] },
  },
  {
    name: "connectPipe.dialogPolicy",
    description:
      "Wire connectPipe({dialogPolicy}), connect(url, {dialogPolicy}) and setDialogPolicy to {accept,promptText} or (dialog)=>boolean|{accept,promptText}; a throwing policy accepts.",
    parameters: { type: "object", properties: { accept: { type: "boolean" }, promptText: { type: "string" } } },
  },
  {
    name: "requestHuman",
    description:
      "Pause for a human: inject a shadow-DOM Done banner, bringToFront first, and remove the banner on every path; until is {url}|{selector}|async predicate.",
    parameters: {
      type: "object",
      properties: {
        page: pageHandle,
        prompt: { type: "string" },
        until: untilCondition,
        timeoutMs: { type: "number" },
        pollMs: { type: "number" },
        signal: kernelHandle("AbortSignal"),
      },
      required: ["page"],
    },
  },
  {
    name: "describeLayers",
    description:
      "Sample a viewport grid and return {blocking,candidates,viewport} so overlay coverage and selectorHint are visible.",
    parameters: { type: "object", properties: { page: pageHandle, grid: { type: "number" } }, required: ["page"] },
  },
  {
    name: "snapshotWithLayers",
    description:
      "Prepend a @layers header to the snapshot tree and attach a layers field so overlays are visible before the a11y tree.",
    parameters: { type: "object", properties: { page: pageHandle, options: snapshotOptions }, required: ["page"] },
  },
  {
    name: "emulate",
    description:
      "Apply a DEVICE_PRESETS name, a custom metrics object, or null to restore the original UA captured on first call.",
    parameters: { type: "object", properties: { page: {}, preset: {} }, required: ["page", "preset"] },
  },
  {
    name: "createRoutes",
    description:
      "Install page request interception; Fetch.enable is sent only on the first route(); interception is fingerprintable, keep it off by default.",
    parameters: { type: "object", properties: { page: pageHandle }, required: ["page"] },
  },
  ...routeToolSchemas,
  {
    name: "app.fetch",
    description:
      "GET a host-granted resource in the current standard app browser origin. Cookies remain in the browser. Returns status, contentType and body bytes; redirects are refused.",
    parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
  },
];
