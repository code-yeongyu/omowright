import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createVisionOcr, defaultCaptchaOcr, macOSVisionOcr, VisionOcrError } from "../src/captcha-ocr.ts";

const apiKey = "test-key-not-a-secret";
const png = Buffer.from("png-bytes");

type Seen = { method: string | undefined; url: string | undefined; authorization: string | undefined; body: unknown };

async function withServer(reply: (res: ServerResponse) => void, run: (baseUrl: string, seen: Seen[]) => Promise<void>) {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body: JSON.parse(raw) });
      reply(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    await run(`http://127.0.0.1:${address.port}/v1`, seen);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function answer(content: string) {
  return (res: ServerResponse) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
  };
}

test("vision OCR posts an OpenAI-compatible request and returns the trimmed answer", async () => {
  // Protocol contract: the request shape any OpenAI-compatible endpoint accepts.
  await withServer(answer("  x7Kq2 \n"), async (baseUrl, seen) => {
    assert.equal(await createVisionOcr({ apiKey, model: "vision-test", baseUrl })(png), "x7Kq2");
    assert.equal(seen.length, 1);
    const [request] = seen;
    assert.equal(request?.method, "POST");
    assert.equal(request?.url, "/v1/chat/completions");
    assert.equal(request?.authorization, `Bearer ${apiKey}`);
    const body = request?.body;
    assert.ok(body && typeof body === "object" && "messages" in body && Array.isArray(body.messages));
    assert.equal(Reflect.get(body, "model"), "vision-test");
    assert.equal(Reflect.get(body, "max_tokens"), 64);
    assert.equal(body.messages[0].role, "system");
    assert.equal(body.messages[1].role, "user");
    const image = body.messages[1].content.find((part: { type: string }) => part.type === "image_url");
    assert.equal(image.image_url.url, `data:image/png;base64,${png.toString("base64")}`);
  });
});

test("vision OCR maps a blank answer to null", async () => {
  await withServer(answer("   "), async (baseUrl) => {
    assert.equal(await createVisionOcr({ apiKey, model: "m", baseUrl })(png), null);
  });
});

test("vision OCR rejects a non-2xx status with a typed error that omits the key", async () => {
  // Security contract: the API key never reaches an error message.
  const reply = (res: ServerResponse) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `bad key ${apiKey}` } }));
  };
  await withServer(reply, async (baseUrl) => {
    await assert.rejects(createVisionOcr({ apiKey, model: "m", baseUrl })(png), (error) => {
      assert.ok(error instanceof VisionOcrError);
      assert.equal(error.status, 401);
      assert.ok(!String(error.message).includes(apiKey));
      assert.ok(!String(error.stack).includes(apiKey));
      return true;
    });
  });
});

test("vision OCR rejects a timeout with a typed error that has no status and omits the key", async () => {
  // Contract: a request that never answers rejects through the AbortSignal timeout.
  const pending: ServerResponse[] = [];
  await withServer(
    (res) => pending.push(res),
    async (baseUrl) => {
      try {
        await assert.rejects(createVisionOcr({ apiKey, model: "m", baseUrl, timeoutMs: 50 })(png), (error) => {
          assert.ok(error instanceof VisionOcrError);
          assert.equal(error.status, undefined);
          assert.ok(!String(error.message).includes(apiKey));
          return true;
        });
      } finally {
        for (const res of pending) res.destroy();
      }
    },
  );
});

test("vision OCR sends nothing over plain http to an address that is not loopback", async () => {
  // Security contract: 0.0.0.0 reaches the same server, so a request that is sent anyway shows up here.
  await withServer(answer("leaked"), async (baseUrl, seen) => {
    const open = baseUrl.replace("127.0.0.1", "0.0.0.0");
    await assert.rejects(createVisionOcr({ apiKey, model: "m", baseUrl: open })(png), VisionOcrError);
    assert.equal(seen.length, 0);
  });
});

test("vision OCR rejects a response that is not a chat completion", async () => {
  const reply = (res: ServerResponse) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [] }));
  };
  await withServer(reply, async (baseUrl) => {
    await assert.rejects(createVisionOcr({ apiKey, model: "m", baseUrl })(png), VisionOcrError);
  });
});

test("default OCR engine selection reads the env record", async () => {
  // Default contract: both variables select the vision model, otherwise macOS Vision.
  assert.equal(defaultCaptchaOcr({}), macOSVisionOcr);
  assert.equal(defaultCaptchaOcr({ OMOWRIGHT_OCR_API_KEY: apiKey, OMOWRIGHT_OCR_MODEL: "" }), macOSVisionOcr);
  assert.equal(defaultCaptchaOcr({ OMOWRIGHT_OCR_MODEL: "m" }), macOSVisionOcr);
  await withServer(answer("env-path"), async (baseUrl, seen) => {
    const ocr = defaultCaptchaOcr({
      OMOWRIGHT_OCR_API_KEY: apiKey,
      OMOWRIGHT_OCR_MODEL: "env-model",
      OMOWRIGHT_OCR_BASE_URL: baseUrl,
    });
    assert.equal(await ocr(png), "env-path");
    assert.equal(Reflect.get(Object(seen[0]?.body), "model"), "env-model");
  });
});
