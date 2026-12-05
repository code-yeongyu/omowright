export const contextCookiesToolSchema = {
  name: "context.cookies",
  description:
    "Read browser context cookies, all or filtered by urls. Returns [{name,value,domain,path,expires,httpOnly,secure,sameSite,partitionKey?}]; values include HttpOnly session cookies.",
  parameters: {
    type: "object",
    properties: {
      urls: {
        anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
        description: "Optional URL or list of URLs to filter cookies by; omit for all cookies in the context.",
      },
    },
  },
};
