---
name: captcha
description: Solve checkbox, slider, text and image-grid CAPTCHAs in an authorized automation flow with createCaptcha, on a page you launched or in the user's own signed-in browser, reading the returned tree to see whether the challenge cleared.
---

# Captcha

`const captcha = createCaptcha(target)` takes either engine: a `page` this library
drives, or the `session` from `connectBrowserSkill()`, the user's own browser. The
calls below are the same on both.

A challenge reaching this skill means the user is not looking at the screen.
The agent is their hands: read every returned tree, keep working the
challenge, and hand over only a step that needs the user.

|Challenge|Do|
|---|---|
|Checkbox|`captcha.click(widget)`|
|Slider, puzzle|`captcha.drag(handleCenter, targetCenter)`|
|Text, numbers, a question about a picture|look at `captcha.capture(image)` yourself, or `captcha.readText(image)`, then fill the input|
|Image grid|look at `captcha.capture(widget)`, `captcha.click(cell)` for each match, then the verify button, until no new round appears|
|Icons or characters pressed in an order|`captcha.click(target, { settleMs: 300 })` for each one, in one cell; read the verdict after the last|
|A button or arrows inside a large frame (Arkose)|`captcha.click(button)` with the button's own rectangle, read off `captcha.capture(frame)`|

Rectangles are `{x, y, width, height}` in top-level viewport CSS pixels. Measure
them right before each call, with the whole widget in view, and again after a
scroll, a resize or a new round.

A panel that opens on hover closes when the pointer leaves it. Open it, wait until
its picture stands still and press in the same cell; presses on a closed panel are
lost without an answer being counted.

## Measuring

```js
// given: page, captcha (createCaptcha(page))
const widget = await page.locator('iframe[title="reCAPTCHA"]').boundingBox();
const tree = await captcha.click(widget);
```

|Widget|Element to measure|
|---|---|
|reCAPTCHA|`iframe[title="reCAPTCHA"]`|
|hCaptcha|`iframe[title^="Widget containing checkbox"]`|
|Turnstile|`.cf-turnstile`: its frame is in a closed shadow root|

A click can open a second frame with an image challenge. Read `tree` for the
checked state or for that frame, and measure the new frame.

An attached session has no `locator`: measure with `evaluate`, with a fresh context
each time. `unverified` keeps other changes on the page from refusing the read.

```js
// given: session (connectBrowserSkill())
const { createCaptcha } = await import("omowright");
const captcha = createCaptcha(session);
const { context_id: context } = await session.cooperate("sync");
const { value: widget } = await session.evaluate(
  `(() => { const r = document.querySelector('iframe[title="reCAPTCHA"]').getBoundingClientRect();
     return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`,
  { context, unverified: true },
);
const tree = await captcha.click(widget);
```

There, `@eN` refs from `session.observe()` also reach inside the widget's frame. Use
them to fill an input, and when a press is refused as "covered", which is what a
frame from the page's own site answers.

## Looking at the challenge

`capture(bounds?)` returns a PNG `Buffer`. Show it to yourself and answer from
what you see; `readText` is for a run whose model cannot look at images. For a
slider, the distance is the gap's center minus the handle's center in that image,
divided by the image's pixels per CSS pixel. A failed slider usually draws a new
puzzle, so capture it again instead of adjusting the old distance.

## Methods

- `click(bounds, opts?)` - `bounds` is `{x, y, width, height}` with positive
  finite size. Options:
  - `point` - an explicit `{x, y}` inside the bounds. The default is 30 px from
    the left edge, where checkbox widgets draw the box, or the center of anything
    narrower than 60 px; vertically it is the middle.
  - `approachSteps` - positive integer; a straight approach through that many
    pointer events. Default on a page: a curved move from where the pointer is,
    a short look, and a held press, about a second in all. A session moves by
    itself and refuses the option.
  - `settleMs` - wait before the snapshot, default 3000, 0 allowed.
- `drag(from, to, opts?)` - two finite points. Options:
  - `steps` - positive integer number of moves between the points, default 20.
  - `holdMs` - pause before the press, after the press and before the release,
    default 200, 0 allowed. A session waits only after the press, at most 5000.
  - `settleMs` - wait after the release before the snapshot, default 2000,
    0 allowed.
- `capture(bounds?)` - a PNG of the region, or of the whole viewport.
- `readText(bounds?)` - runs OCR on that PNG and returns the text or `null`.
- `waitFor({ until, timeoutMs?, pollMs?, signal? })` - see below.

Invalid bounds, points, step counts or delays throw before any input is sent. A
session also sends nothing when the point is on an element that is partly out of
view, or when the widget frame's `src` changed after the measurement: measure again.
When the page itself keeps changing, it presses again by itself, and only while no
input went out.

## OCR engine

`createCaptcha` picks the engine once, when it is created:

1. `createCaptcha(page, { ocr })` - your own `async (pngBuffer) => string | null`.
2. Otherwise, when `OMOWRIGHT_OCR_API_KEY` and `OMOWRIGHT_OCR_MODEL` are both
   set, a vision model through an OpenAI-compatible chat completions endpoint.
   `OMOWRIGHT_OCR_BASE_URL` changes the endpoint (default
   `https://api.openai.com/v1`). It must be `https`; plain `http` works only
   for this computer.
3. Otherwise macOS Vision (`macOSVisionOcr`), which throws on other platforms.

`createVisionOcr({ apiKey, model, baseUrl?, timeoutMs? })` builds the same
vision engine for explicit use; it rejects with `VisionOcrError` (carrying the
HTTP status when there is one) on a failed request, a malformed response or a
timeout (default 30000 ms).

## Waiting on an application condition

This step is optional. When the application exposes a signal that it accepted
the challenge, wait on it instead of re-reading trees:

```js
await captcha.click(widget, { settleMs: 0 });
const result = await captcha.waitFor({
  until: (page) => page.evaluate(`document.querySelector("#status")?.dataset.accepted === "true"`),
  timeoutMs: 10000,
});
```

On a session, read the signal with `session.read()`, which needs no context.
`evaluate` is refused while the page is changing, which is exactly when a
challenge clears. A hidden input reads as empty, so read what the page shows:

```js
// given: session, captcha (createCaptcha(session))
await captcha.waitFor({
  until: async () => (await session.read("#status")).items[0]?.values.text === "Accepted",
});
```

`waitFor` returns `{ outcome: "matched" | "timed_out" | "cancelled", elapsedMs }`.
Only a literal `true` from `until` matches; defaults are `timeoutMs` 10000 and
`pollMs` 100. It sends no input and takes no snapshot.

## Coordinates that drift

On a page you launched, pin the viewport with
`repinViewport(page, DEFAULT_AGENT_VIEWPORT)` and measure again.
