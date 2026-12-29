export interface CaptchaPoint {
  x: number;
  y: number;
}

export interface CaptchaBounds extends CaptchaPoint {
  width: number;
  height: number;
}

/** What `createCaptcha` needs from a browser. Points are top-level viewport CSS pixels, already validated. */
export interface CaptchaDriver {
  press(point: CaptchaPoint, approachSteps: number | undefined): Promise<void>;
  slide(from: CaptchaPoint, to: CaptchaPoint, options: { steps: number; holdMs: number }): Promise<void>;
  /** A PNG of the bounds, or of the whole viewport. */
  capture(bounds?: CaptchaBounds): Promise<Buffer>;
  /** The page as text, for the caller to see whether the challenge cleared. */
  read(): Promise<string>;
}
