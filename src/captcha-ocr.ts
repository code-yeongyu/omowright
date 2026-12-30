import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export type CaptchaOcrEngine = (png: Buffer) => Promise<string | null>;

export interface VisionOcrConfig {
  apiKey: string;
  model: string;
  baseUrl?: string | undefined;
  timeoutMs?: number | undefined;
}

export class VisionOcrError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = "VisionOcrError";
    this.status = status;
  }
}

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_TIMEOUT_MS = 30000;

const VISION_OCR_INSTRUCTION =
  "You transcribe the text in captcha images. The characters may be distorted, rotated, overlapping or drawn over noise. " +
  "Read them from left to right and answer with only those characters in order: no quotes, no spaces you cannot see, no explanation.";

const VISION_OCR_REQUEST = "Read the text in this image.";

/** The key and the picture travel to this address, so only a server on this computer may go without TLS. */
function isPrivateTransport(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const { protocol, hostname } = new URL(address);
  if (protocol === "https:") return true;
  return protocol === "http:" && /^(localhost|127(\.\d+){3}|\[::1\])$/.test(hostname);
}

function answerText(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || !("choices" in body) || !Array.isArray(body.choices))
    return undefined;
  const choice: unknown = body.choices[0];
  if (typeof choice !== "object" || choice === null || !("message" in choice)) return undefined;
  const message: unknown = choice.message;
  if (typeof message !== "object" || message === null || !("content" in message)) return undefined;
  return typeof message.content === "string" ? message.content : undefined;
}

export function createVisionOcr(config: VisionOcrConfig): CaptchaOcrEngine {
  const url = `${config.baseUrl ?? DEFAULT_BASE_URL}/chat/completions`;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async (png) => {
    if (!isPrivateTransport(url)) {
      throw new VisionOcrError("vision OCR needs an https address; plain http works only for this computer");
    }
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify({
          model: config.model,
          max_tokens: 64,
          messages: [
            { role: "system", content: VISION_OCR_INSTRUCTION },
            {
              role: "user",
              content: [
                { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } },
                { type: "text", text: VISION_OCR_REQUEST },
              ],
            },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new VisionOcrError(
        timedOut ? `vision OCR timed out after ${timeoutMs} ms` : "vision OCR request failed",
        undefined,
        {
          cause: error,
        },
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new VisionOcrError(`vision OCR request failed with HTTP ${response.status}`, response.status);
    }
    let text: string | undefined;
    try {
      text = answerText(await response.json());
    } catch {
      text = undefined;
    }
    if (text === undefined) {
      throw new VisionOcrError("vision OCR response is not a chat completion with text content", response.status);
    }
    const trimmed = text.trim();
    return trimmed.length > 0 ? trimmed : null;
  };
}

export function defaultCaptchaOcr(env: Record<string, string | undefined>): CaptchaOcrEngine {
  const apiKey = env["OMOWRIGHT_OCR_API_KEY"];
  const model = env["OMOWRIGHT_OCR_MODEL"];
  if (apiKey && model) {
    return createVisionOcr({ apiKey, model, baseUrl: env["OMOWRIGHT_OCR_BASE_URL"] || undefined });
  }
  return macOSVisionOcr;
}

const MACOS_VISION_OCR_SWIFT = `
import Vision
import AppKit
let path = CommandLine.arguments[1]
guard let nsImage = NSImage(contentsOfFile: path),
      let cgImage = nsImage.cgImage(forProposedRect: nil, context: nil, hints: nil) else { exit(2) }
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false
let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
do { try handler.perform([request]) } catch { exit(3) }
let text = (request.results ?? [])
  .compactMap { $0.topCandidates(1).first?.string }
  .joined(separator: " ")
print(text)
`;

export async function macOSVisionOcr(pngBuffer: string | NodeJS.ArrayBufferView): Promise<string | null> {
  if (process.platform !== "darwin") {
    throw new Error(
      "macOSVisionOcr is only available on macOS; set OMOWRIGHT_OCR_API_KEY and OMOWRIGHT_OCR_MODEL to use a vision model, or pass a custom ocr(buffer) instead",
    );
  }
  const dir = mkdtempSync(path.join(tmpdir(), "omowright-ocr-"));
  try {
    const imagePath = path.join(dir, "region.png");
    const scriptPath = path.join(dir, "ocr.swift");
    writeFileSync(imagePath, pngBuffer);
    writeFileSync(scriptPath, MACOS_VISION_OCR_SWIFT);
    return await new Promise<string | null>((resolve, reject) => {
      const child = spawn("swift", [scriptPath, imagePath], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) {
          const text = stdout.trim();
          resolve(text.length > 0 ? text : null);
        } else {
          reject(new Error(`Vision OCR failed (exit ${code}): ${stderr.trim()}`));
        }
      });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
