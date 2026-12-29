// #380: pixels are not text. A page seals a subtree with data-sensitive (any value except the
// exact string "false", the marker #379 introduced); the text surfaces replace it with a
// placeholder, and here the pixel surfaces do their part: before every capture the page gets a
// temporary style element that renders each marked element as an opaque black block of its own
// box, the capture runs, and the style is removed in a finally so the page is exactly restored
// even when the capture fails. A marked element gets a black background and filter:
// brightness(0), which turns every pixel it paints black: its text, input values, children,
// pseudo-element content, the content of a replaced element (img, canvas, video, a frame of any
// origin) and the rendered shadow tree of a marked host (open or closed). Descendants are also
// hidden so nothing overflowing the box shows. The style is injected into the document, every
// open shadow root and every same-origin iframe document, because a light-DOM stylesheet
// reaches none of those; a shadow root's copy blanks content under a marked host through
// :host(). A capture on a page without a marked element mutates nothing. A page
// passes one evaluator per frame besides its own, so a marker inside a frame of any origin is
// covered. The limits are stated in TOOLS.md: an attached session evaluates in the top document
// only, so there a cross-origin iframe is marked itself; a marked `display: contents` host with
// a closed shadow root generates no box for the filter to act on and its closed root cannot be
// styled, so its shadow content paints in clear; and an author `!important` inline style on a
// marked element outranks any stylesheet, so a page can defeat the blanking by fighting its own
// marker. The callers are the page's screenshots, PDFs and recordings (core.ts) and the
// screenshots of an attached session (bsk/screenshot.ts).

export const SENSITIVE_BLANK_STYLE_ID = "omowright-sensitive-blank";

const SENSITIVE_BLANK_MARKER = `[data-sensitive]:not([data-sensitive="false"])`;

const SENSITIVE_BLANK_CSS = [
  `${SENSITIVE_BLANK_MARKER} {`,
  `  color: transparent !important;`,
  `  -webkit-text-fill-color: transparent !important;`,
  `  caret-color: transparent !important;`,
  `  text-shadow: none !important;`,
  `  background: #000 !important;`,
  `  border-color: #000 !important;`,
  `  outline-color: #000 !important;`,
  `  box-shadow: none !important;`,
  `  filter: brightness(0) !important;`,
  `  opacity: 1 !important;`,
  `  mix-blend-mode: normal !important;`,
  `}`,
  `${SENSITIVE_BLANK_MARKER} *,`,
  `${SENSITIVE_BLANK_MARKER}::before,`,
  `${SENSITIVE_BLANK_MARKER}::after {`,
  `  visibility: hidden !important;`,
  `}`,
  `:host(${SENSITIVE_BLANK_MARKER}) * {`,
  `  visibility: hidden !important;`,
  `}`,
].join("\n");

// One holder list for the whole page, kept on the top document's style element, so
// overlapping holders share one blanking: every acquire ensures the style in every root that
// exists at that moment (roots appearing between captures included) and adds its own token,
// and a release drops only its own token, removing the style from every root once no holder is
// left. A release whose acquire never took a hold (a capture that found no marker) is a no-op.
const SENSITIVE_BLANK_HOLDERS = "data-omowright-holders";

// Where an expression runs. "page" is the top document, whose walk also enters same-origin
// iframe documents; "frame" is one frame's own document, blanked by itself under its own style
// id, so its hold and a hold the page's walk takes on the same document never share a style.
export type SensitiveBlankScope = "page" | "frame";

const styleId = (scope: SensitiveBlankScope) =>
  scope === "page" ? SENSITIVE_BLANK_STYLE_ID : `${SENSITIVE_BLANK_STYLE_ID}-frame`;

// Collects every root a light-DOM stylesheet cannot reach: the document, open shadow roots
// and, for the page, same-origin iframe documents, recursively.
const rootWalk = (scope: SensitiveBlankScope) => `
  const roots = [];
  const visit = (root) => {
    roots.push(root);
    const elements = root.querySelectorAll("*");
    for (let i = 0; i < elements.length; i += 1) {
      const element = elements[i];
      if (element.shadowRoot) visit(element.shadowRoot);
      if (${scope === "page"} && (element.tagName === "IFRAME" || element.tagName === "FRAME")) {
        let inner = null;
        try { inner = element.contentDocument; } catch (error) { inner = null; }
        if (inner) visit(inner);
      }
    }
  };
  visit(document);`;

// capture: a screenshot's hold, skipped on a page with no marked element.
// recording: a video's hold, taken even before any marker exists, since one may appear later.
//   Acquiring it again with the same token is how a recording refreshes: it re-ensures the
//   style in roots that appeared since (or after a navigation) without taking a second hold.
export type SensitiveBlankMode = "capture" | "recording";

// Evaluates to true when the page is blanked and the token holds, false when a capture found
// nothing to blank (nothing mutated), or an "error: ..." string when the page threw, so a page
// fault is told apart from a transport failure. The holder list changes last, after every
// style is in place.
export function sensitiveBlankInjectExpression(
  token: string,
  mode: SensitiveBlankMode = "capture",
  scope: SensitiveBlankScope = "page",
): string {
  return `(() => { try {${rootWalk(scope)}
  const id = ${JSON.stringify(styleId(scope))};
  const css = ${JSON.stringify(SENSITIVE_BLANK_CSS)};
  if (${mode === "capture"} && !roots.some((root) => root.querySelector(${JSON.stringify(SENSITIVE_BLANK_MARKER)}))) return false;
  let top = null;
  for (const root of roots) {
    let style = root.querySelector("#" + id);
    if (!style) {
      const owner = root.nodeType === 9 ? root : (root.host && root.host.ownerDocument) || document;
      style = owner.createElement("style");
      style.id = id;
      style.textContent = css;
      (root.head || root.documentElement || root).appendChild(style);
    }
    if (root === document) top = style;
  }
  const holders = (top.getAttribute(${JSON.stringify(SENSITIVE_BLANK_HOLDERS)}) || "").split(" ").filter(Boolean);
  if (!holders.includes(${JSON.stringify(token)})) holders.push(${JSON.stringify(token)});
  top.setAttribute(${JSON.stringify(SENSITIVE_BLANK_HOLDERS)}, holders.join(" "));
  return true;
} catch (error) { return "error: " + String(error && error.message || error); } })()`;
}

// Evaluates to the number of style elements removed: 0 while another holder still holds or
// when the token never held.
export function sensitiveBlankRemoveExpression(token: string, scope: SensitiveBlankScope = "page"): string {
  return `(() => {${rootWalk(scope)}
  const id = ${JSON.stringify(styleId(scope))};
  const top = document.querySelector("#" + id);
  if (top) {
    const holders = (top.getAttribute(${JSON.stringify(SENSITIVE_BLANK_HOLDERS)}) || "").split(" ").filter(Boolean);
    if (!holders.includes(${JSON.stringify(token)})) return 0;
    const rest = holders.filter((holder) => holder !== ${JSON.stringify(token)});
    if (rest.length > 0) {
      top.setAttribute(${JSON.stringify(SENSITIVE_BLANK_HOLDERS)}, rest.join(" "));
      return 0;
    }
  }
  let removed = 0;
  for (const root of roots) {
    const existing = root.querySelector("#" + id);
    if (!existing) continue;
    existing.remove();
    removed += 1;
  }
  return removed;
})()`;
}

export type SensitiveBlankEvaluate = (expression: string) => Promise<unknown>;

/** One document to blank; an evaluator of a frame that is gone answers false. */
export interface SensitiveBlankDocument {
  readonly scope: SensitiveBlankScope;
  readonly evaluate: SensitiveBlankEvaluate;
}

async function acquireOne({ evaluate, scope }: SensitiveBlankDocument, token: string, mode: SensitiveBlankMode) {
  let result: unknown;
  try {
    result = await evaluate(sensitiveBlankInjectExpression(token, mode, scope));
  } catch (error) {
    // A transport failure (a timeout on a busy renderer) does not stop the injection from
    // running later; a release queued behind it on the same session undoes it in order, so a
    // late injection never stays in the page, and one that took no hold releases nothing. It is
    // not awaited: the caller's budget is spent.
    void evaluate(sensitiveBlankRemoveExpression(token, scope)).catch(() => {});
    throw error;
  }
  if (typeof result === "string") throw new Error(`sensitive blanking failed in the page: ${result}`);
  return result === true;
}

// Answers the documents that took a hold. One document that cannot be blanked fails the whole
// acquire, after the holds the others took are released.
async function acquireSensitiveBlanking(
  documents: readonly SensitiveBlankDocument[],
  token: string,
  mode: SensitiveBlankMode,
): Promise<SensitiveBlankDocument[]> {
  const results = await Promise.allSettled(documents.map((document) => acquireOne(document, token, mode)));
  const held = documents.filter((_, index) => {
    const result = results[index];
    return result?.status === "fulfilled" && result.value;
  });
  const failure = results.find((result) => result.status === "rejected");
  if (failure) {
    await releaseSensitiveBlanking(held, token);
    throw failure.reason;
  }
  return held;
}

async function releaseSensitiveBlanking(documents: readonly SensitiveBlankDocument[], token: string) {
  // A removal that fails means the page (and the style with it) is already gone, or the page is
  // busy and the queued removal still runs; this is the same dead-target cleanup readCapture
  // performs for screenshot_release.
  await Promise.all(
    documents.map(({ evaluate, scope }) => evaluate(sensitiveBlankRemoveExpression(token, scope)).catch(() => {})),
  );
}

export interface SensitiveBlankCaptureOptions {
  /** Wait for the blanked page to paint, for a capture that may read an already composed frame. */
  readonly painted?: boolean;
}

// Runs capture() with every reachable data-sensitive element blanked, restoring the page
// exactly afterwards, also when the capture throws. A document with no marked element pays one
// read-only evaluate and no mutation; a capture that cannot blank fails instead of capturing.
// Callers pass their own evaluators (bounded by their own timeout) so the helper owns no
// transport. The first document is the page's own.
export async function withSensitiveBlanking<T>(
  documents: readonly SensitiveBlankDocument[],
  capture: () => Promise<T>,
  { painted = false }: SensitiveBlankCaptureOptions = {},
): Promise<T> {
  const token = crypto.randomUUID();
  const held = await acquireSensitiveBlanking(documents, token, "capture");
  try {
    if (painted && held.length > 0) await documents[0]?.evaluate(SENSITIVE_BLANK_PAINTED);
    return await capture();
  } finally {
    await releaseSensitiveBlanking(held, token);
  }
}

export interface SensitiveBlankHold {
  // Call on every streamed frame; one refresh runs at a time and a frame arriving while one is
  // in flight is covered by the next.
  refresh(): void;
  release(): Promise<void>;
}

// A video recording streams frames the compositor produces on its own schedule, so it cannot
// blank per frame: it holds the blanking for its whole lifetime, taken before the first frame.
// Markers added to an existing root are blanked at once (the stylesheet is live); a shadow root
// or same-origin frame created during the recording, or a new document after a navigation, is
// blanked by the refresh its next frame triggers (TOOLS.md states that window).
// Page.startScreencast opens with the last frame the compositor produced, which predates the
// injected style until the page paints again, so the hold resolves only after two animation
// frames have run with the style in place (the first paints it, the second follows its commit).
// A page whose animation frames never run (a hidden tab) streams no frames either; the timer
// keeps the start from hanging there.
const SENSITIVE_BLANK_PAINTED = `new Promise((resolve) => {
  const timer = setTimeout(() => resolve(false), 1000);
  requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(true); }));
})`;

// The documents are listed again on every refresh, so a frame that appeared since is held too.
export async function holdSensitiveBlanking(
  listDocuments: () => readonly SensitiveBlankDocument[],
): Promise<SensitiveBlankHold> {
  const token = crypto.randomUUID();
  const documents = listDocuments();
  await acquireSensitiveBlanking(documents, token, "recording");
  try {
    await documents[0]?.evaluate(SENSITIVE_BLANK_PAINTED);
  } catch (error) {
    await releaseSensitiveBlanking(documents, token);
    throw error;
  }
  let refreshing: Promise<unknown> | undefined;
  return {
    refresh() {
      refreshing ??= Promise.allSettled(
        listDocuments().map(({ evaluate, scope }) =>
          evaluate(sensitiveBlankInjectExpression(token, "recording", scope)),
        ),
      ).finally(() => {
        refreshing = undefined;
      });
    },
    // A refresh in flight could take a hold after the release passed its document.
    release: async () => {
      await refreshing;
      await releaseSensitiveBlanking(listDocuments(), token);
    },
  };
}
