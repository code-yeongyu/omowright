import type { LoadState } from "./core.ts";

const waitUntil = {
  type: "string",
  enum: ["commit", "domcontentloaded", "load", "networkidle", "interactive", "stable"] satisfies LoadState[],
};
const timeout = { type: "number", minimum: 0, description: "Timeout in milliseconds." };
const timeoutOptions = { type: "object", properties: { timeout } };

export const navigationToolSchemas = [
  {
    name: "listTargets",
    description: "List targets on this browser connection. Use the chosen tab's target ID with attachPage().",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "page.goto",
    description:
      "Navigate and return the document response, or null for same-document navigation. Defaults to interactive; use commit when only the navigation commit is needed.",
    parameters: {
      type: "object",
      properties: { url: { type: "string" }, options: { type: "object", properties: { waitUntil } } },
      required: ["url"],
    },
  },
  {
    name: "page.waitForLoadState",
    description: "Wait for a document load state (default: interactive). The commit state returns immediately.",
    parameters: { type: "object", properties: { state: waitUntil, options: timeoutOptions } },
  },
  {
    name: "page.waitForURL",
    description: "Wait for the current page URL to match. With waitUntil, also wait for that load state.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL glob. In the kernel, also accepts a live RegExp or URL predicate." },
        options: { type: "object", properties: { timeout, waitUntil } },
      },
      required: ["url"],
    },
  },
  {
    name: "page.waitForFunction",
    description:
      "Wait for a truthy page expression and return its value by value. Pass options third, after the optional page argument.",
    parameters: {
      type: "object",
      properties: {
        pageFunction: { type: "string", description: "Page expression, or a live function in the kernel." },
        arg: {
          type: ["null", "boolean", "number", "string", "array", "object"],
          description: "JSON argument passed to the page function.",
        },
        options: {
          type: "object",
          properties: {
            timeout: { ...timeout, description: "Milliseconds; zero waits indefinitely." },
            polling: { anyOf: [{ const: "raf" }, { type: "number", exclusiveMinimum: 0 }] },
          },
        },
      },
      required: ["pageFunction"],
    },
  },
  ...(["Request", "Response"] as const).map((kind) => ({
    name: `page.waitFor${kind}`,
    description: `Wait for the next matching ${kind.toLowerCase()}. Register the wait before the action that triggers it.`,
    parameters: {
      type: "object",
      properties: {
        urlOrPredicate: {
          type: "string",
          description: `URL glob. In the kernel, also accepts a live RegExp or a predicate over the ${kind.toLowerCase()}.`,
        },
        options: timeoutOptions,
      },
      required: ["urlOrPredicate"],
    },
  })),
];
