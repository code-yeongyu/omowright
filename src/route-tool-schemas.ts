const url = { type: "string", description: "URL glob. A live RegExp or URL predicate can be used in the JS kernel." };
const handler = {
  not: {},
  description: "Kernel handle: a live (route, request) callback, not JSON or a string of code.",
};
const headers = {
  anyOf: [
    { type: "object", additionalProperties: { type: "string" } },
    {
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string" }, value: { type: "string" } },
        required: ["name"],
      },
    },
  ],
};
const body = { type: "string", description: "Text, or a live Buffer or Uint8Array in the JS kernel." };

export const routeToolSchemas = [
  {
    name: "page.route",
    description:
      "Register a page request handler. Newer matches run first; route.fallback() passes the request to the next match.",
    parameters: {
      type: "object",
      properties: {
        url,
        handler,
        options: { type: "object", properties: { times: { type: "integer", minimum: 1 } } },
      },
      required: ["url", "handler"],
    },
  },
  {
    name: "page.unroute",
    description: "Remove matching registrations, optionally only those using the given handler.",
    parameters: { type: "object", properties: { url, handler }, required: ["url"] },
  },
  {
    name: "page.unrouteAll",
    description: "Remove every request handler on this page, including legacy registrations.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "route.request",
    description: "Return the live request received by the page.route() callback.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "route.fallback",
    description: "Pass this request to the next matching handler, or to the network when none remain.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "route.continue",
    description: "Send the request to the network with optional overrides, without running the remaining handlers.",
    parameters: {
      type: "object",
      properties: { url: { type: "string" }, method: { type: "string" }, headers, postData: body },
    },
  },
  {
    name: "route.fulfill",
    description:
      "Return a fixture response. json takes precedence over path, then body. With json, the default content type is application/json.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "integer", default: 200 },
        headers,
        contentType: { type: "string" },
        body,
        json: { type: ["null", "boolean", "number", "string", "array", "object"] },
        path: { type: "string", description: "Trusted host fixture file; never accept this path from page content." },
      },
    },
  },
  {
    name: "route.abort",
    description: "Abort the request with a page route error code such as failed or timedout.",
    parameters: { type: "object", properties: { errorCode: { type: "string", default: "failed" } } },
  },
];
