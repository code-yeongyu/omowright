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
// only, so there a cross-origin iframe is marked itself; no script reaches into a closed shadow
// root, so its host is marked; and a marked `display: contents` host with a closed root has no
// box for the filter to act on. A marked element that does not compute to the blank filter (an
// author's `!important` inline style outranks any stylesheet) fails the capture. The callers are
// the page's screenshots, PDFs and recordings (core.ts) and the screenshots of an attached session
// (bsk/screenshot.ts).

import { optionalProperty } from "./bsk/reply-fields.ts";

export const SENSITIVE_BLANK_STYLE_ID = "omowright-sensitive-blank";

// What every capture blanks: an element the page marks, and a field that asks for a password, a one-time code or a
// card, whatever its marker says. `autocomplete` is a token list ("section-pay billing cc-number").
const SECRET_AUTOCOMPLETE = [
  "current-password",
  "new-password",
  "one-time-code",
  "cc-number",
  "cc-csc",
  "cc-exp",
  "cc-exp-month",
  "cc-exp-year",
];
const SENSITIVE_BLANK_MARKER = `:is(${[
  `[data-sensitive]:not([data-sensitive="false"])`,
  `input[type="password" i]`,
  ...SECRET_AUTOCOMPLETE.map((token) => `[autocomplete~="${token}" i]`),
].join(", ")})`;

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
  `  transition: none !important;`,
  `  opacity: 1 !important;`,
  `  mix-blend-mode: normal !important;`,
  `}`,
  `${SENSITIVE_BLANK_MARKER} *,`,
  `${SENSITIVE_BLANK_MARKER}::before,`,
  `${SENSITIVE_BLANK_MARKER}::after {`,
  `  visibility: hidden !important;`,
  `  transition: none !important;`,
  `}`,
  `:host(${SENSITIVE_BLANK_MARKER}) * {`,
  `  visibility: hidden !important;`,
  `  transition: none !important;`,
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

// Every marked element computes to the blank filter. An element of a document that is not rendered computes to nothing.
const BLANKED = `
  const marker = ${JSON.stringify(SENSITIVE_BLANK_MARKER)};
  const blankIn = (root) => {
    const view = (root.nodeType === 9 ? root : root.ownerDocument).defaultView || window;
    return Array.from(root.querySelectorAll(marker)).every((element) => {
      const filter = view.getComputedStyle(element).filter;
      return filter === "" || filter.includes("brightness(0)");
    });
  };`;

// A style policy of the page can refuse the text of a style element. The element still carries the holders, and an
// adopted sheet, which no policy covers, carries the rules; its first rule names it for the removal.
const ADOPTED = `
  const isAdopted = (sheet) => sheet.cssRules.length > 0 && sheet.cssRules[0].selectorText === "#" + id;`;

// capture: a hold for one picture, not taken in a document without a marked element.
// recording: a hold for a video, taken even before any marker exists, since one may appear later.
//   Acquiring it again with the same token re-ensures the style in roots that appeared since.
export type SensitiveBlankMode = "capture" | "recording";

export interface SensitiveBlankInjectOptions {
  readonly mode?: SensitiveBlankMode;
  readonly scope?: SensitiveBlankScope;
  /** Drops the hold by itself after this time, for a page whose removal may never arrive. */
  readonly leaseMs?: number | undefined;
}

// Evaluates to { held, changed, document }, or to an "error: ..." string when the page threw or a marked element is not
// blank with the style in place. held: the token holds. changed: a root with a marked element got its style only now.
// document: tells one document from the next in the same frame. The holder list changes last.
export function sensitiveBlankInjectExpression(
  token: string,
  { mode = "capture", scope = "page", leaseMs }: SensitiveBlankInjectOptions = {},
): string {
  return `(() => { try {${rootWalk(scope)}${BLANKED}
  const id = ${JSON.stringify(styleId(scope))};${ADOPTED}
  const css = ${JSON.stringify(SENSITIVE_BLANK_CSS)};
  const answer = (held, changed) => ({ held, changed, document: performance.timeOrigin });
  if (${mode === "capture"} && !roots.some((root) => root.querySelector(marker))) return answer(false, false);
  let top = null;
  let changed = false;
  for (const root of roots) {
    let style = root.querySelector("#" + id);
    if (!style) {
      const owner = root.nodeType === 9 ? root : root.ownerDocument;
      style = owner.createElement("style");
      style.id = id;
      style.textContent = css;
      (root.head || root.documentElement || root).appendChild(style);
      if (!style.sheet || style.sheet.cssRules.length === 0) {
        const sheet = new (owner.defaultView || window).CSSStyleSheet();
        sheet.replaceSync("#" + id + " {}\\n" + css);
        root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
      }
      if (root.querySelector(marker)) changed = true;
    }
    if (root === document) top = style;
  }
  const holders = (top.getAttribute(${JSON.stringify(SENSITIVE_BLANK_HOLDERS)}) || "").split(" ").filter(Boolean);
  if (!holders.includes(${JSON.stringify(token)})) holders.push(${JSON.stringify(token)});
  top.setAttribute(${JSON.stringify(SENSITIVE_BLANK_HOLDERS)}, holders.join(" "));
  ${leaseMs === undefined ? "" : `setTimeout(() => ${sensitiveBlankRemoveExpression(token, scope)}, ${leaseMs});`}
  if (!roots.every(blankIn)) return "error: a marked element does not render blank";
  return answer(true, changed);
} catch (error) { return "error: " + String(error && error.message || error); } })()`;
}

// Drops the token's hold and evaluates to { covered, removed, document }. covered: every marked element was still blank
// before the removal. removed: the styles taken out, 0 while another holder holds or when the token held nothing.
export function sensitiveBlankRemoveExpression(token: string, scope: SensitiveBlankScope = "page"): string {
  return `(() => {${rootWalk(scope)}${BLANKED}
  const id = ${JSON.stringify(styleId(scope))};${ADOPTED}
  const covered = roots.every(blankIn);
  const answer = (removed) => ({ covered, removed, document: performance.timeOrigin });
  const top = document.querySelector("#" + id);
  if (top) {
    const holders = (top.getAttribute(${JSON.stringify(SENSITIVE_BLANK_HOLDERS)}) || "").split(" ").filter(Boolean);
    if (!holders.includes(${JSON.stringify(token)})) return answer(0);
    const rest = holders.filter((holder) => holder !== ${JSON.stringify(token)});
    if (rest.length > 0) {
      top.setAttribute(${JSON.stringify(SENSITIVE_BLANK_HOLDERS)}, rest.join(" "));
      return answer(0);
    }
  }
  let removed = 0;
  for (const root of roots) {
    const existing = root.querySelector("#" + id);
    if (!existing) continue;
    existing.remove();
    if (root.adoptedStyleSheets.some(isAdopted))
      root.adoptedStyleSheets = root.adoptedStyleSheets.filter((sheet) => !isAdopted(sheet));
    removed += 1;
  }
  return answer(removed);
})()`;
}

export type SensitiveBlankEvaluate = (expression: string) => Promise<unknown>;

/** What the evaluator of a frame answers once the frame is gone; a frame that is gone paints nothing. */
export const SENSITIVE_BLANK_GONE = "gone";

/** One document to blank. */
export interface SensitiveBlankDocument {
  /** Names the frame the document is in; the page's own is listed first. */
  readonly key: string;
  readonly scope: SensitiveBlankScope;
  readonly evaluate: SensitiveBlankEvaluate;
}

export type ListSensitiveBlankDocuments = () => Promise<readonly SensitiveBlankDocument[]>;

function flag(answer: unknown, name: string): boolean {
  const value = optionalProperty(answer, name);
  if (typeof value !== "boolean") throw new Error(`sensitive blanking: the page gave no definite answer (${name})`);
  return value;
}

function documentOf(answer: unknown): number {
  const value = optionalProperty(answer, "document");
  if (typeof value !== "number") throw new Error("sensitive blanking: the page did not name its document");
  return value;
}

interface Acquired {
  readonly target: SensitiveBlankDocument;
  readonly held: boolean;
  readonly changed: boolean;
  readonly document: number;
}

async function acquireOne(
  target: SensitiveBlankDocument,
  token: string,
  options: SensitiveBlankInjectOptions,
): Promise<Acquired | undefined> {
  const answer = await target.evaluate(sensitiveBlankInjectExpression(token, { ...options, scope: target.scope }));
  if (answer === SENSITIVE_BLANK_GONE) return undefined;
  if (typeof answer === "string") throw new Error(`sensitive blanking failed in the page: ${answer}`);
  return { target, held: flag(answer, "held"), changed: flag(answer, "changed"), document: documentOf(answer) };
}

// Blanks every document. One that cannot be blanked fails the whole acquire. The others' answers are awaited first, so
// nothing is still on its way when the caller releases.
async function acquireAll(
  documents: readonly SensitiveBlankDocument[],
  token: string,
  options: SensitiveBlankInjectOptions,
): Promise<Acquired[]> {
  const results = await Promise.allSettled(documents.map((target) => acquireOne(target, token, options)));
  return results.flatMap((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value ?? [];
  });
}

// Undoes a hold whose outcome nobody waits for. An injection that timed out on a busy page still runs later; this
// removal, queued behind it on the same session, undoes it in order.
function releaseInBackground(documents: readonly SensitiveBlankDocument[], token: string): void {
  for (const { evaluate, scope } of documents)
    void evaluate(sensitiveBlankRemoveExpression(token, scope)).catch(() => {});
}

// Restores the page after a picture and answers whether the picture is blank wherever it has to be: every document that
// was there before is the same one, and every marked element of every document now there was still blank.
async function settleCapture(
  documents: readonly SensitiveBlankDocument[],
  acquired: readonly Acquired[],
  token: string,
): Promise<boolean> {
  const answers = await Promise.allSettled(
    documents.map(async ({ key, evaluate, scope }) => {
      const answer = await evaluate(sensitiveBlankRemoveExpression(token, scope));
      if (answer === SENSITIVE_BLANK_GONE) return true;
      const before = acquired.find(({ target }) => target.key === key);
      return flag(answer, "covered") && (before === undefined || before.document === documentOf(answer));
    }),
  );
  const failure = answers.find((answer) => answer.status === "rejected");
  if (failure) {
    releaseInBackground(documents, token);
    throw new Error("no picture: the page could not be restored after it was captured", { cause: failure.reason });
  }
  return answers.every((answer) => answer.status === "fulfilled" && answer.value);
}

export interface SensitiveBlankCaptureOptions {
  /** Wait for the blanked page to paint, for a capture that may read an already composed frame. */
  readonly painted?: boolean;
  /** How often a page that keeps changing is captured before the capture fails. */
  readonly attempts?: number;
  readonly leaseMs?: number;
}

// Runs capture() with every reachable marked element blanked and restores the page exactly afterwards, also when the
// capture throws. A document with no marked element is only read. A capture that cannot blank fails instead of
// capturing, and one whose page changed under it is thrown away and taken again. Callers pass their own evaluators
// (bounded by their own timeout) so the helper owns no transport.
export async function withSensitiveBlanking<T>(
  listDocuments: ListSensitiveBlankDocuments,
  capture: () => Promise<T>,
  { painted = false, attempts = 3, leaseMs }: SensitiveBlankCaptureOptions = {},
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    const token = crypto.randomUUID();
    const documents = await listDocuments();
    let acquired: Acquired[];
    let captured: T;
    try {
      acquired = await acquireAll(documents, token, { leaseMs });
    } catch (error) {
      releaseInBackground(documents, token);
      throw error;
    }
    try {
      const held = acquired.filter((one) => one.held);
      if (painted && held.length > 0) await paintedAt(documents[0]);
      // The browser composes a new frame of the page for a picture, but takes a frame's own last one.
      await Promise.all(
        held.filter(({ target }) => target.scope === "frame").map(({ target }) => frameSettledAt(target)),
      );
      captured = await capture();
    } catch (error) {
      // The capture's own failure is the one to report; settling has already queued another removal when it fails too.
      await settleCapture(documents, acquired, token).catch(() => {});
      throw error;
    }
    if (await settleCapture(await listDocuments(), acquired, token)) return captured;
    if (attempt >= attempts) throw new Error("no picture: the page changed while it was captured");
  }
}

// Answers once two animation frames have run with the style in place (the first paints it, the second follows its
// commit), or after a second when the document runs none, with the page's clock at that time.
const SENSITIVE_BLANK_PAINTED = `new Promise((resolve) => {
  const timer = setTimeout(() => resolve({ painted: false, at: Date.now() }), 1000);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    clearTimeout(timer);
    resolve({ painted: true, at: Date.now() });
  }));
})`;

async function awaitPaint(target: SensitiveBlankDocument | undefined): Promise<{ painted: boolean; at: number }> {
  const answer = await target?.evaluate(SENSITIVE_BLANK_PAINTED);
  if (answer === SENSITIVE_BLANK_GONE) return { painted: true, at: 0 };
  const at = optionalProperty(answer, "at");
  if (typeof at !== "number") throw new Error("no picture: the page did not say when it was painted");
  return { painted: flag(answer, "painted"), at };
}

async function paintedAt(target: SensitiveBlankDocument | undefined): Promise<number> {
  const { painted, at } = await awaitPaint(target);
  if (!painted) throw new Error("no picture: the blanked page was not painted");
  return at;
}

// A frame out of view runs no animation frames, and paints with the style once it comes into view.
const frameSettledAt = async (target: SensitiveBlankDocument): Promise<number> => (await awaitPaint(target)).at;

export interface RecordedFrame {
  /** When the frame was composed, in seconds since the epoch. */
  readonly timestamp: number | undefined;
  write(): void;
  /** Writes a new picture of the page in its place: a page that does not change again streams no other frame. */
  retake(): Promise<void>;
}

export interface SensitiveBlankHold {
  /** Writes the frame if it is known to be blank, and retakes it otherwise. Frames keep their order. */
  admit(frame: RecordedFrame): Promise<void>;
  release(): Promise<void>;
}

// A video recording streams frames the compositor produces on its own schedule, so it cannot blank per frame: it holds
// the blanking for its whole lifetime, taken before the first frame. A marker added to a styled root is blank at once
// (the stylesheet is live). A new root, frame or document is not, so every frame is checked before it is written: the
// blanking is ensured again in every document listed now, and a frame passes only when that found nothing new and the
// frame was composed after the last blanking had been painted. Any other frame is replaced by a picture that checks
// itself, or by none while the page cannot be captured. Page.startScreencast opens with the last composed frame, which the same time bound drops.
export async function holdSensitiveBlanking(listDocuments: ListSensitiveBlankDocuments): Promise<SensitiveBlankHold> {
  const token = crypto.randomUUID();
  let known = new Map<string, number>();
  let blankSince: number | undefined;

  const ensure = async (): Promise<boolean> => {
    let current: Acquired[];
    try {
      current = await acquireAll(await listDocuments(), token, { mode: "recording" });
    } catch (error) {
      blankSince = undefined;
      throw error;
    }
    const fresh = current.filter(({ target, changed, document }) => changed || known.get(target.key) !== document);
    known = new Map(current.map(({ target, document }) => [target.key, document]));
    if (fresh.length > 0) blankSince = undefined;
    if (blankSince !== undefined) return true;
    const page = current[0];
    if (!page) return false;
    const frames = (fresh.length > 0 ? fresh : current).filter((one) => one !== page);
    const painted = await Promise.all([paintedAt(page.target), ...frames.map(({ target }) => frameSettledAt(target))]);
    blankSince = Math.max(...painted) / 1000;
    return false;
  };

  try {
    await ensure();
  } catch (error) {
    if (known.size === 0) {
      releaseInBackground(await listDocuments(), token);
      throw error;
    }
  }
  let queue: Promise<void> = Promise.resolve();
  return {
    admit({ timestamp, write, retake }) {
      queue = queue.then(async () => {
        const since = blankSince;
        const settled = await ensure().catch(() => false);
        if (settled && since !== undefined && timestamp !== undefined && timestamp >= since) write();
        // A page that cannot be captured now leaves the recording at its last frame.
        else await retake().catch(() => {});
      });
      return queue;
    },
    release: async () => {
      try {
        await queue;
      } finally {
        const documents = await listDocuments();
        await Promise.allSettled(
          documents.map(({ evaluate, scope }) => evaluate(sensitiveBlankRemoveExpression(token, scope))),
        );
      }
    },
  };
}
