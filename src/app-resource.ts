import type { BrowserConnection } from "./connection.ts";

type Page = Awaited<ReturnType<BrowserConnection["newTab"]>>;
const MAX_BYTES = 8 * 1024 * 1024;

export interface AppResource {
  readonly status: number;
  readonly contentType: string | null;
  readonly body: Buffer;
}

function webUrl(value: string, base?: string): URL {
  const url = new URL(value, base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash)
    throw new TypeError("App resources require an HTTP(S) URL without userinfo or fragment");
  return url;
}

/** Exact URLs are granted by the host, never learned from a document. */
export function appResourceReader(urls: readonly string[]) {
  const allowed = new Set(urls.map((url) => webUrl(url).href));
  return async (page: Page, resource: string): Promise<AppResource> => {
    const target = webUrl(resource, page.url());
    if (!allowed.has(target.href)) throw new Error("App resource was not granted by the host");
    const response = await page.evaluate(
      async ({ url, origin, limit }) => {
        if (location.origin !== origin) throw new Error("App resource must belong to the current document origin");
        const res = await fetch(url, {
          method: "GET",
          mode: "same-origin",
          credentials: "same-origin",
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
        const reader = res.body?.getReader();
        const chunks: string[] = [];
        let size = 0;
        if (reader) {
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              size += value.byteLength;
              if (size > limit) {
                await reader.cancel();
                throw new RangeError("App resource exceeds the byte limit");
              }
              for (let i = 0; i < value.length; i += 8192)
                chunks.push(String.fromCharCode(...value.subarray(i, i + 8192)));
            }
          } finally {
            reader.releaseLock();
          }
        }
        return { status: res.status, contentType: res.headers.get("content-type"), body: btoa(chunks.join("")) };
      },
      { url: target.href, origin: target.origin, limit: MAX_BYTES },
    );
    return { status: response.status, contentType: response.contentType, body: Buffer.from(response.body, "base64") };
  };
}
