import { test } from "node:test";
import assert from "node:assert/strict";
import { createCaptcha } from "../src/captcha.ts";

const bounds = { x: 20, y: 40, width: 300, height: 80 };

type FakeMouse = {
  position?: { x: number; y: number };
  move(x: number, y: number, options?: unknown): Promise<unknown>;
  down(): Promise<unknown>;
  up(): Promise<unknown>;
};
type FakePage = {
  mouse: FakeMouse;
  snapshot(): Promise<{ tree: string; refs: Record<string, unknown> }>;
  screenshot(options: unknown): Promise<Buffer>;
};

// Malformed or partial inputs reach the production guards untyped; method parameters are bivariant, so the real captcha fits.
type UntypedCaptcha = {
  click(bounds: unknown, options: unknown): Promise<unknown>;
  waitFor(options: unknown): Promise<unknown>;
};

function fixture() {
  const events: unknown[][] = [];
  const page: FakePage = {
    mouse: {
      move: async (x, y, options) => events.push(["move", x, y, options]),
      down: async () => events.push(["down"]),
      up: async () => events.push(["up"]),
    },
    snapshot: async () => ({ tree: "observed page", refs: {} }),
    screenshot: async (options) => {
      events.push(["screenshot", options]);
      return Buffer.from("image");
    },
  };
  return { page, events, captcha: createCaptcha(page, { ocr: async (png: Buffer) => png.toString() }) };
}

test("default click lands on the left-center checkbox and returns the snapshot string", async () => {
  // Default contract: 30 px from the left is inside the checkbox reCAPTCHA (13-41) and hCaptcha (17-45) draw.
  const { captcha, events } = fixture();
  assert.equal(await captcha.click(bounds, { settleMs: 0 }), "observed page");
  await captcha.click({ x: 20, y: 40, width: 24, height: 24 }, { settleMs: 0 });
  assert.deepEqual(events, [
    ["move", 50, 80, undefined],
    ["down"],
    ["up"],
    ["move", 32, 52, undefined],
    ["down"],
    ["up"],
  ]);
});

test("explicit point wins over the default target", async () => {
  const { captcha, events } = fixture();
  await captcha.click(bounds, { point: { x: 170, y: 80 }, approachSteps: 12, settleMs: 0 });
  assert.deepEqual(events, [["move", 170, 80, { steps: 12 }], ["down"], ["up"]]);
});

test("a press travels from the pointer to the exact point and holds the button", async () => {
  const { captcha, page, events } = fixture();
  page.mouse.position = { x: 400, y: 300 };
  const times: number[] = [];
  for (const name of ["down", "up"] as const) {
    page.mouse[name] = async () => times.push(performance.now());
  }
  await captcha.click(bounds, { point: { x: 170, y: 80 }, settleMs: 0 });
  assert.ok(events.length > 20, `${events.length} moves`);
  const [, firstX, firstY] = events[0] ?? [];
  assert.ok(Math.hypot(Number(firstX) - 400, Number(firstY) - 300) < 5, "the first move starts slowly at the pointer");
  assert.deepEqual(events.at(-1), ["move", 170, 80, undefined]);
  assert.equal(times.length, 2);
  assert.ok(Number(times[1]) - Number(times[0]) >= 60, "the button is held");
});

test("drag presses, moves in rounded steps and releases", async () => {
  const { captcha, events } = fixture();
  assert.equal(
    await captcha.drag({ x: 0, y: 0 }, { x: 10, y: 5 }, { steps: 4, holdMs: 0, settleMs: 0 }),
    "observed page",
  );
  assert.deepEqual(events, [
    ["move", 0, 0, undefined],
    ["down"],
    ["move", 3, 1, undefined],
    ["move", 5, 3, undefined],
    ["move", 8, 4, undefined],
    ["move", 10, 5, undefined],
    ["up"],
  ]);
});

test("drag releases the mouse when a move fails after the press", async () => {
  const { captcha, page, events } = fixture();
  const failure = new Error("movement failed");
  let moves = 0;
  page.mouse.move = async (x, y) => {
    events.push(["move", x, y]);
    if (++moves === 2) throw failure;
  };
  await assert.rejects(
    captcha.drag({ x: 1, y: 2 }, { x: 3, y: 4 }, { holdMs: 0, settleMs: 0 }),
    (error) => error === failure,
  );
  assert.deepEqual(events, [["move", 1, 2], ["down"], ["move", 1, 2], ["up"]]);
});

test("OCR receives the requested image crop", async () => {
  const { captcha, events } = fixture();
  assert.equal(await captcha.readText(bounds), "image");
  assert.deepEqual(events, [["screenshot", { type: "png", clip: bounds }]]);
});

test("invalid click geometry and options reject before dispatching input", async () => {
  const cases: [typeof bounds, Record<string, unknown>][] = [
    [{ ...bounds, x: NaN }, {}],
    [{ ...bounds, width: 0 }, {}],
    [{ ...bounds, height: -1 }, {}],
    [{ ...bounds, x: Number.MAX_VALUE, width: Number.MAX_VALUE }, {}],
    [bounds, { point: { x: 320, y: 80 } }],
    [bounds, { point: { x: 35, y: 120 } }],
    [bounds, { point: { x: "35", y: 80 } }],
    [bounds, { point: { x: 19, y: 80 } }],
    [bounds, { approachSteps: 0 }],
    [bounds, { approachSteps: 1.5 }],
    [bounds, { settleMs: -1 }],
    [bounds, { settleMs: Infinity }],
  ];
  for (const [rectangle, options] of cases) {
    const { captcha, events } = fixture();
    // Malformed geometry and options on purpose: the runtime validation is the boundary under test.
    const untyped: UntypedCaptcha = captcha;
    await assert.rejects(untyped.click(rectangle, { settleMs: 0, ...options }));
    assert.deepEqual(events, []);
  }
});

test("invalid drag endpoints and steps reject before dispatching input", async () => {
  for (const options of [
    { steps: 0 },
    { steps: 1.5 },
    { steps: Infinity },
    { settleMs: -1 },
    { holdMs: -1 },
    { holdMs: NaN },
  ]) {
    const { captcha, events } = fixture();
    await assert.rejects(captcha.drag({ x: 1, y: 2 }, { x: 3, y: 4 }, { settleMs: 0, holdMs: 0, ...options }));
    assert.deepEqual(events, []);
  }
  const { captcha, events } = fixture();
  await assert.rejects(captcha.drag({ x: NaN, y: 2 }, { x: 3, y: 4 }, { settleMs: 0 }));
  assert.deepEqual(events, []);
});

test("waitFor matches strict application acceptance without input or snapshots", async () => {
  const { captcha, page, events } = fixture();
  page.snapshot = () => {
    throw Error("waitFor must not snapshot");
  };
  let operationSignal: AbortSignal | undefined;
  assert.equal(typeof captcha.waitFor, "function", "captcha must support explicit completion waiting");
  const result = await captcha.waitFor({
    until: (actualPage: FakePage, { signal }: { signal: AbortSignal }) => {
      assert.equal(actualPage, page);
      operationSignal = signal;
      return true;
    },
  });
  assert.deepEqual(Object.keys(result).toSorted(), ["elapsedMs", "outcome"]);
  assert.equal(result.outcome, "matched");
  assert.ok(result.elapsedMs >= 0);
  assert.equal(operationSignal?.aborted, true);
  assert.deepEqual(events, []);
});

test("waitFor rejects truthy non-boolean acceptance", async () => {
  const { captcha } = fixture();
  for (const value of ["true", {}, 1]) {
    const result = await captcha.waitFor({ until: () => value, timeoutMs: 5, pollMs: 1 });
    assert.equal(result.outcome, "timed_out");
  }
});

test("waitFor pre-abort takes priority over zero timeout without invoking a predicate", async () => {
  const { captcha } = fixture();
  const controller = new AbortController();
  controller.abort();
  const until = () => {
    throw Error("must not run");
  };
  assert.equal((await captcha.waitFor({ until, signal: controller.signal, timeoutMs: 0 })).outcome, "cancelled");
  assert.equal((await captcha.waitFor({ until, timeoutMs: 0 })).outcome, "timed_out");
});

test("waitFor validates options before invoking a predicate", async () => {
  const { captcha } = fixture();
  const untyped: UntypedCaptcha = captcha;
  let called = false;
  const until = () => {
    called = true;
    return true;
  };
  for (const options of [
    { until: "not a predicate" },
    { timeoutMs: -1 },
    { timeoutMs: Infinity },
    { timeoutMs: 2147483648 },
    { timeoutMs: "10" },
    { pollMs: 0 },
    { pollMs: NaN },
    { pollMs: 2147483648 },
    { signal: {} },
  ]) {
    await assert.rejects(untyped.waitFor({ until, ...options }));
  }
  assert.equal(called, false);
});

test("waitFor bounds a never-settling predicate and aborts its operation signal", async () => {
  const { captcha } = fixture();
  let signal: AbortSignal | undefined;
  let calls = 0;
  const pending = captcha.waitFor({
    until: (_page: FakePage, context: { signal: AbortSignal }) => {
      signal = context.signal;
      calls++;
      return new Promise(() => {});
    },
    timeoutMs: 10,
    pollMs: 1,
  });
  // A loaded host can stall past the whole budget before the first evaluation
  // is scheduled; block synchronously to make that stall deterministic.
  const stallStart = performance.now();
  while (performance.now() - stallStart < 15);
  const result = await pending;
  assert.equal(result.outcome, "timed_out");
  assert.equal(calls, 1);
  assert.equal(signal?.aborted, true);
});

test("waitFor cancels pending work and observes its late rejection", async () => {
  const { captcha } = fixture();
  const controller = new AbortController();
  let entered = () => {};
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let rejectPredicate: (reason: unknown) => void = () => {};
  const predicate = new Promise((_resolve, reject) => {
    rejectPredicate = reject;
  });
  const pending = captcha.waitFor({
    signal: controller.signal,
    until: () => {
      entered();
      return predicate;
    },
  });
  await started;
  controller.abort();
  assert.equal((await pending).outcome, "cancelled");
  rejectPredicate(Error("late rejection"));
  // One event-loop turn delivers unhandled rejections if the wait abandoned one.
  await new Promise(setImmediate);
});

test("waitFor propagates predicate errors and cleans its abort listener", async () => {
  const { captcha } = fixture();
  const controller = new AbortController();
  const listeners = new Set<EventListener>();
  const signal = {
    get aborted() {
      return controller.signal.aborted;
    },
    addEventListener(type: string, fn: EventListener, options?: AddEventListenerOptions) {
      listeners.add(fn);
      controller.signal.addEventListener(type, fn, options);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.delete(fn);
      controller.signal.removeEventListener(type, fn);
    },
  };
  // A partial AbortSignal on purpose: the AbortSignal-compatible guard admits it and the test observes listener bookkeeping.
  const untyped: UntypedCaptcha = captcha;
  const failure = Error("application check failed");
  let operationSignal: AbortSignal | undefined;
  await assert.rejects(
    untyped.waitFor({
      signal,
      until: (_page: FakePage, context: { signal: AbortSignal }) => {
        operationSignal = context.signal;
        throw failure;
      },
    }),
    (error) => error === failure,
  );
  assert.equal(listeners.size, 0);
  assert.equal(operationSignal?.aborted, true);
});

test("waitFor cancellation wins over a same-turn successful predicate", async () => {
  const { captcha } = fixture();
  const controller = new AbortController();
  const result = await captcha.waitFor({
    signal: controller.signal,
    until: () => {
      controller.abort();
      return true;
    },
  });
  assert.equal(result.outcome, "cancelled");
});

test("waitFor keeps checks serial until an application gate permits acceptance", async () => {
  const { captcha } = fixture();
  let enter = () => {};
  let release = () => {};
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let active = 0;
  let calls = 0;
  const pending = captcha.waitFor({
    pollMs: 1,
    until: async () => {
      assert.equal(active++, 0, "predicates must never overlap");
      calls++;
      if (calls === 1) {
        enter();
        await gate;
      }
      active--;
      return calls > 1;
    },
  });
  await entered;
  assert.equal(calls, 1);
  release();
  assert.equal((await pending).outcome, "matched");
  assert.equal(calls, 2);
});
