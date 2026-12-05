import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { BrowserContext, ContextCookie } from "../../src/browser-context.ts";

interface CookieFixturePage {
  goto(url: string): Promise<unknown>;
  evaluate<T = unknown>(expression: string): Promise<T>;
}

const byName = (a: ContextCookie, b: ContextCookie) => a.name.localeCompare(b.name);

export async function verifyContextCookiesHttpOnlyContract(
  page: CookieFixturePage,
  context: BrowserContext,
): Promise<void> {
  const server = createServer((req, res) => {
    const pathname = req.url ?? "/";
    const headers: Record<string, string | string[]> = { "content-type": "text/html; charset=utf-8" };
    if (pathname === "/issue") {
      headers["set-cookie"] = [
        "visible_cookie=public-value; Path=/; SameSite=Lax",
        "session_cookie=http-only-secret; Path=/; HttpOnly; SameSite=Strict",
      ];
    }
    res.writeHead(200, headers);
    res.end("<main>Context cookie verification fixture with visible content.</main>");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object", "fixture server did not bind a port");
    const origin = `http://127.0.0.1:${address.port}`;

    await page.goto(`${origin}/issue`);

    const documentCookie = await page.evaluate<string>("document.cookie");
    assert.match(documentCookie, /visible_cookie=public-value/);
    assert.doesNotMatch(documentCookie, /session_cookie|http-only-secret/);

    const expected: readonly ContextCookie[] = [
      {
        name: "session_cookie",
        value: "http-only-secret",
        domain: "127.0.0.1",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: false,
        sameSite: "Strict",
      },
      {
        name: "visible_cookie",
        value: "public-value",
        domain: "127.0.0.1",
        path: "/",
        expires: -1,
        httpOnly: false,
        secure: false,
        sameSite: "Lax",
      },
    ];

    const allCookies = (await context.cookies()).toSorted(byName);
    assert.deepEqual(allCookies, expected);

    const bySingleUrl = (await context.cookies(`${origin}/sub/page`)).toSorted(byName);
    assert.deepEqual(bySingleUrl, expected);

    const byUrlArray = (await context.cookies([`${origin}/another`])).toSorted(byName);
    assert.deepEqual(byUrlArray, expected);

    const unmatched = await context.cookies("https://unmatched.example/path");
    assert.deepEqual(unmatched, []);
  } finally {
    try {
      await context.clearCookies();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}
