---
name: captcha
description: Get past checkbox, slider, text and image-grid challenge widgets in an authorized automation flow with createCaptcha click, drag and readText, reading the returned snapshot tree to see whether the challenge cleared.
---

# Captcha

`const captcha = createCaptcha(page)` gives three methods. `click(bounds)` clicks
inside a widget rectangle, `drag(from, to)` drags a slider or puzzle piece, and
`readText(bounds?)` reads the text in a screenshot region. `click` and `drag`
wait for the page to settle and then return the compact snapshot tree, so the
caller reads that tree to see whether the challenge cleared and decides what to
do next. `readText` returns the recognized text or `null`.

A challenge reaching this skill means the user is not looking at the screen.
The agent is their hands: read every returned tree, keep working the
challenge, and hand over only a step that needs the user.

Pin the viewport with `repinViewport(page, DEFAULT_AGENT_VIEWPORT)` before you
measure anything (see Tips). Every coordinate is in
top-level viewport CSS pixels.

## Checkbox widgets

reCAPTCHA, Turnstile and hCaptcha draw their checkbox at the left of the widget
frame. Measure the widget or its iframe rectangle and pass it as is: the default
click lands at the left-center of the bounds, which is the checkbox.

```js
// given: page, captcha (createCaptcha(page))
const frame = await page.locator('iframe[title*="challenge"]').boundingBox();
const tree = await captcha.click(frame);
```

Read `tree` for the checked or verified state, or for a follow-up challenge.
When you know the exact target, pass `point`, which must lie inside the bounds:

```js
await captcha.click(frame, { point: { x: frame.x + 28, y: frame.y + frame.height / 2 } });
```

## Slider and puzzle drags

Measure the handle and the target (for a puzzle, the gap the piece must fill)
and drag between their centers:

```js
const tree = await captcha.drag({ x: 412, y: 530 }, { x: 640, y: 530 });
```

The drag moves to the start, holds, presses, holds, moves in `steps` evenly
spaced rounded points, holds, releases, then settles. The mouse is released
even when a move fails. Read the returned tree to see whether the piece locked
in; if it overshot, re-measure and drag again with the corrected target.

## Text and number captchas

Read the challenge image, then type the answer into its input:

```js
const imageBox = await page.locator("img.captcha").boundingBox();
const text = await captcha.readText(imageBox);
if (text) await page.locator("input[name=captcha]").fill(text);
```

## Image-grid challenges

Take `page.annotatedScreenshot()`, decide which cells match the prompt, and
click each with `createCua(page).click({ x, y })`. Then click the verify button and
check the next annotated screenshot for a new round or the solved state.

## Methods

- `click(bounds, opts?)` - `bounds` is `{x, y, width, height}` with positive
  finite size. Options:
  - `point` - an explicit `{x, y}` inside the bounds; default is
    `{ x: bounds.x + bounds.width * 0.15, y: bounds.y + bounds.height / 2 }`.
  - `approachSteps` - positive integer; moves to the point through that many
    intermediate pointer events before clicking. Default: no approach move.
  - `settleMs` - wait before the snapshot, default 3000, 0 allowed.
- `drag(from, to, opts?)` - two finite points. Options:
  - `steps` - positive integer number of moves between the points, default 20.
  - `holdMs` - pause before the press, after the press and before the release,
    default 200, 0 allowed.
  - `settleMs` - wait after the release before the snapshot, default 2000,
    0 allowed.
- `readText(bounds?)` - screenshots the region (the whole viewport when no
  bounds are given) as PNG and returns the engine's text or `null`.
- `waitFor({ until, timeoutMs?, pollMs?, signal? })` - see below.

Invalid bounds, points, step counts or delays throw before any input is sent.

## OCR engine

`createCaptcha` picks the engine once, when it is created:

1. `createCaptcha(page, { ocr })` - your own `async (pngBuffer) => string | null`.
2. Otherwise, when `OMOWRIGHT_OCR_API_KEY` and `OMOWRIGHT_OCR_MODEL` are both
   set, a vision model through an OpenAI-compatible chat completions endpoint.
   `OMOWRIGHT_OCR_BASE_URL` changes the endpoint (default
   `https://api.openai.com/v1`).
3. Otherwise macOS Vision (`macOSVisionOcr`), which throws on other platforms.

`createVisionOcr({ apiKey, model, baseUrl?, timeoutMs? })` builds the same
vision engine for explicit use; it rejects with `VisionOcrError` (carrying the
HTTP status when there is one) on a failed request, a malformed response or a
timeout (default 30000 ms).

## Waiting on an application condition

This step is optional. When the application exposes a signal that it accepted
the challenge, wait on it instead of re-reading trees:

```js
await captcha.click(frame, { settleMs: 0 });
const result = await captcha.waitFor({
  until: (page) => page.evaluate(`document.querySelector("#status")?.dataset.accepted === "true"`),
  timeoutMs: 10000,
});
```

`waitFor` returns `{ outcome: "matched" | "timed_out" | "cancelled", elapsedMs }`.
Only a literal `true` from `until` matches; defaults are `timeoutMs` 10000 and
`pollMs` 100. It sends no input and takes no snapshot.

## Tips

- Widgets inside cross-origin iframes are reached by viewport coordinates: measure
  the iframe element's rectangle from the top-level page and click into it.
- Use `page.annotatedScreenshot()` to see the current state when a tree is not
  enough (image grids, puzzle positions, error banners).
- If coordinates drift between measuring and clicking, pin the viewport with
  `repinViewport(page, DEFAULT_AGENT_VIEWPORT)` and
  re-measure after any scroll, resize or reflow.
