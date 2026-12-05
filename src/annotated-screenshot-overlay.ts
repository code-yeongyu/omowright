import * as z from "zod";

export const DEFAULT_MAX_ELEMENTS = 200;
export const OVERLAY_ATTR = "data-omowright-annotated-overlay";

export interface OverlayBoxItem {
  readonly ref: string;
  readonly vx: number;
  readonly vy: number;
  readonly width: number;
  readonly height: number;
}

export const MeasuredItemSchema = z.object({
  ref: z.string(),
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});

export const FrameMeasureSchema = z.object({
  items: z.array(MeasuredItemSchema),
  scrollX: z.number(),
  scrollY: z.number(),
  viewportWidth: z.number(),
  viewportHeight: z.number(),
});

export const FrameOwnerSchema = z.object({
  backendNodeId: z.number(),
});

export const FrameOffsetSchema = z.object({
  x: z.number().refine(Number.isFinite),
  y: z.number().refine(Number.isFinite),
});

export const annotatedScreenshotToolSchema = {
  name: "page.annotatedScreenshot",
  description:
    "Capture a PNG with numbered boxes over interactive elements matching page.snapshot() refs. Returns {png, refs:[{ref,role,name,box}]}.",
  parameters: {
    type: "object",
    properties: {
      options: {
        type: "object",
        properties: {
          fullPage: { type: "boolean", description: "Capture the full scrollable page." },
          clip: {
            type: "object",
            description: "Region to capture in CSS pixels.",
            properties: {
              x: { type: "number" },
              y: { type: "number" },
              width: { type: "number", exclusiveMinimum: 0 },
              height: { type: "number", exclusiveMinimum: 0 },
            },
            required: ["x", "y", "width", "height"],
          },
          maxElements: {
            type: "integer",
            minimum: 0,
            default: DEFAULT_MAX_ELEMENTS,
            description: "Maximum number of interactive elements to annotate.",
          },
        },
      },
    },
  },
};

export const MEASURE_REFS_FN = `function(entries) {
  const interactiveRoles = new Set([
    "button", "link", "textbox", "checkbox", "radio", "combobox", "listbox",
    "menuitem", "menuitemcheckbox", "menuitemradio", "option", "searchbox",
    "slider", "spinbutton", "switch", "tab", "treeitem"
  ]);
  const interactiveTags = new Set(["a", "button", "input", "select", "textarea", "details", "summary"]);
  const registry = globalThis.__omowright && globalThis.__omowright.elementRegistry;
  const items = [];
  if (registry) {
    for (const entry of entries) {
      const el = registry.get(entry.ref);
      if (!el || !el.isConnected) continue;
      const tag = el.tagName ? el.tagName.toLowerCase() : "";
      const roleLower = typeof entry.role === "string" ? entry.role.toLowerCase() : "";
      const tabIndex = el.getAttribute("tabindex");
      const hasTabIndex = tabIndex !== null && tabIndex !== "-1";
      const hasOnClick = el.hasAttribute("onclick");
      const isContentEditable = el.getAttribute("contenteditable") === "true";
      const cursor = window.getComputedStyle(el).cursor === "pointer";
      let hasPointer = cursor;
      if (cursor && !hasOnClick && !hasTabIndex && el.parentElement) {
        if (window.getComputedStyle(el.parentElement).cursor === "pointer") hasPointer = false;
      }
      const interactive =
        interactiveRoles.has(roleLower) ||
        interactiveTags.has(tag) ||
        hasOnClick ||
        hasTabIndex ||
        isContentEditable ||
        hasPointer;
      if (!interactive) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      items.push({ ref: entry.ref, x: rect.left, y: rect.top, width: rect.width, height: rect.height });
    }
  }
  return {
    items,
    scrollX: window.scrollX || 0,
    scrollY: window.scrollY || 0,
    viewportWidth: window.innerWidth || 0,
    viewportHeight: window.innerHeight || 0,
  };
}`;

export const FRAME_OWNER_OFFSET_FN = `function() {
  const rect = this.getBoundingClientRect();
  const cs = window.getComputedStyle(this);
  const bl = Number.parseFloat(cs.borderLeftWidth || "0") || 0;
  const bt = Number.parseFloat(cs.borderTopWidth || "0") || 0;
  const pl = Number.parseFloat(cs.paddingLeft || "0") || 0;
  const pt = Number.parseFloat(cs.paddingTop || "0") || 0;
  return { x: rect.left + bl + pl, y: rect.top + bt + pt };
}`;

export function buildInjectOverlayExpression(
  token: string,
  fullPage: boolean,
  items: readonly OverlayBoxItem[],
): string {
  const position = fullPage ? "absolute" : "fixed";
  return `(() => {
    const host = document.createElement("div");
    host.setAttribute(${JSON.stringify(OVERLAY_ATTR)}, ${JSON.stringify(token)});
    host.style.cssText =
      "all:initial;position:${position};top:0;left:0;width:0;height:0;overflow:visible;pointer-events:none;z-index:2147483647;";
    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent =
      ".box{position:absolute;box-sizing:border-box;border:2px solid #e11d48;background:rgba(225,29,72,0.08);pointer-events:none;}" +
      ".tag{position:absolute;top:-2px;left:-2px;padding:1px 4px;background:#e11d48;color:#ffffff;font:700 11px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;border-radius:2px;white-space:nowrap;pointer-events:none;}";
    root.appendChild(style);
    (document.documentElement || document.body).appendChild(host);
    const origin = host.getBoundingClientRect();
    const items = ${JSON.stringify(items)};
    for (const item of items) {
      const box = document.createElement("div");
      box.className = "box";
      box.style.left = (item.vx - origin.left) + "px";
      box.style.top = (item.vy - origin.top) + "px";
      box.style.width = item.width + "px";
      box.style.height = item.height + "px";
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = item.ref;
      box.appendChild(tag);
      root.appendChild(box);
    }
    return items.length;
  })()`;
}

export function buildRemoveOverlayExpression(token: string): string {
  return `(() => {
    const nodes = document.querySelectorAll('[${OVERLAY_ATTR}=' + ${JSON.stringify(JSON.stringify(token))} + ']');
    for (const node of nodes) node.remove();
    return nodes.length;
  })()`;
}
