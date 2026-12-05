const string = { type: "string" };
const boolean = { type: "boolean" };
const number = { type: "number" };
const length = { type: ["number", "string"] };

export const kernelHandle = (kind: string) => ({
  not: {},
  description: `Kernel handle: a live ${kind}; not a JSON object or a string of code.`,
});
export const pageHandle = kernelHandle("Page");
export const snapshotOptions = {
  type: "object",
  properties: {
    diff: boolean,
    find: { ...string, description: "Search text; a live RegExp is accepted in the kernel. Cannot be used with diff." },
    context: { type: "integer", minimum: 0, maximum: 10 },
    maxDepth: number,
    maxChars: number,
    interactive: boolean,
    showHidden: boolean,
    ref: string,
    selector: string,
  },
};
export const screenshotOptions = {
  type: "object",
  properties: {
    path: string,
    fullPage: boolean,
    timeout: number,
    type: { type: "string", enum: ["png", "jpeg", "webp"] },
    quality: { type: "integer", minimum: 0, maximum: 100 },
    clip: {
      type: "object",
      properties: { x: number, y: number, width: number, height: number },
      required: ["x", "y", "width", "height"],
    },
  },
};
export const pdfOptions = {
  type: "object",
  properties: {
    path: string,
    width: length,
    height: length,
    printBackground: boolean,
    margin: { type: "object", properties: { top: length, right: length, bottom: length, left: length } },
  },
};
export const snapshotValue = {
  anyOf: [
    { type: "string", description: "Serialized snapshot result." },
    { type: "object", properties: { tree: string }, required: ["tree"] },
    { type: "object", properties: { full: { const: false }, diff: { type: "object" } }, required: ["full", "diff"] },
  ],
};
export const untilCondition = {
  anyOf: [
    { type: "object", properties: { url: string }, required: ["url"] },
    { type: "object", properties: { selector: string }, required: ["selector"] },
    { type: "null" },
  ],
  description: "In the kernel, url may be a live RegExp, or the whole condition may be a live page predicate.",
};
export const networkMatch = {
  type: ["object", "null"],
  properties: { url: string, method: string, mimeType: string, resourceType: string },
  description: "Field filter. In the kernel, url and mimeType can also be RegExps, or match can be a live predicate.",
};
