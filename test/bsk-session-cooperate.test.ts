import { test } from "node:test";
import assert from "node:assert/strict";
import { BskSession } from "../src/bsk/session.ts";
import { bskSnapshot } from "../src/bsk/snapshot.ts";
import { BskRpcError } from "../src/bsk/ipc-client.ts";
import { lastCall, stubClient } from "./fixtures/bsk-stub-client.ts";
import type { StubParams, StubReply } from "./fixtures/bsk-stub-client.ts";
import { field } from "./fixtures/read-field.ts";

// Protocol contract (BrowserSkill 0.4 shared-tab control): the extension refuses every page
// action with permission_denied / cooperation_sync_required unless the request carries the
// context_id of the latest tool.cooperate sync, and the daemon forwards only what the caller sends.
// This stub models that refusal, so the test fails on a session that cannot send the context.
// BrowserSkill ext-v0.4.0 controller: reads bypass cooperation unless probe_hover is set.
// https://github.com/Tencent/BrowserSkill/blob/7e300ff6a35b326ac9abd03f315f30769ad01861/apps/extension/src/cooperation/controller.ts#L87-L98
const READS = new Set([
  "snapshot",
  "observe",
  "get_html",
  "screenshot",
  "console",
  "network",
  "extract",
  "wait_for_element",
  "wait_for_navigation",
  "record_start",
]);
const GATED = new Set([
  "navigate",
  "navigate_back",
  "navigate_forward",
  "reload",
  "observe",
  "click",
  "hover",
  "focus",
  "blur",
  "fill",
  "press",
  "select",
  "scroll_to",
  "wheel",
  "evaluate",
  "screenshot_full_page",
  "tab_close",
  "window_resize",
  "emulate",
]);

function sharedTabClient(replies: Record<string, StubReply> = {}) {
  let latest: string | null = null;
  let syncs = 0;
  return stubClient(
    new Proxy(replies, {
      get(target, property) {
        const method = String(property);
        const name = method.replace(/^tool\./, "");
        if (name === "cooperate")
          return (params: StubParams) => {
            if (params["action"] !== "sync") return {};
            syncs += 1;
            latest = `ctx-${syncs}`;
            return { context_id: latest, tab_id: 7, kind: "baseline" };
          };
        if (READS.has(name) && name !== "observe") return target[method];
        if (!GATED.has(name) && name !== "observe") return target[method];
        return (params: StubParams, n: number) => {
          if (
            (name !== "observe" || params["probe_hover"]) &&
            (params["context_id"] === undefined || params["context_id"] !== latest)
          ) {
            throw new BskRpcError(
              "permission_denied",
              "This action requires the context returned by the latest cooperate sync",
              { reason: "cooperation_sync_required", effect_state: "none" },
            );
          }
          const reply = target[method];
          return typeof reply === "function" ? reply(params, n) : (reply ?? {});
        };
      },
    }),
  );
}

// The sync reply is the daemon's own JSON; the context it carries is a string.
function contextIdOf(reply: unknown): string {
  const contextId = field(reply, "context_id");
  assert.ok(typeof contextId === "string", `sync reply carries no context_id: ${JSON.stringify(reply)}`);
  return contextId;
}

const refusedForSync = (error: unknown) =>
  error instanceof BskRpcError &&
  error.code === "permission_denied" &&
  field(error.data, "reason") === "cooperation_sync_required";

test("a cooperate sync's context and dependencies reach every action the extension gates", async () => {
  const client = sharedTabClient({
    "tool.evaluate": {
      ok: true,
      value: { tree: "", refs: {}, css: {}, held: false, changed: false, covered: true, document: 1 },
    },
    "tool.screenshot_full_page": { capture_id: "cap-full", width: 1, height: 1, format: "png", byte_size: 0 },
    "tool.screenshot_read": { data_base64: "", next_offset: 0, eof: true },
  });
  const session = new BskSession(client, { sessionId: "abcd" });

  // Before a sync, a gated action is refused, which is all a 0.3-era caller could ever get.
  await assert.rejects(session.evaluate("document.title", { returnByValue: true }), refusedForSync);

  const synced = await session.cooperate("sync", { maxTokens: 100 });
  assert.deepEqual(lastCall(client), {
    method: "tool.cooperate",
    params: { session_id: "abcd", action: "sync", max_tokens: 100 },
    options: { idPrefix: "cooperate" },
  });
  await session.cooperate("wait", { timeoutMs: 25_000, tabId: 7 });
  assert.deepEqual(lastCall(client).params, { session_id: "abcd", action: "wait", tab_id: 7, timeout_ms: 25_000 });

  const expect = [{ target: "#total", field: "text", equals: "3" }] as const;
  const shared = { context: contextIdOf(synced), observation: "obs-1", expect, dependsOn: ["@e2"] };
  const bound = { context_id: "ctx-1", observation_id: "obs-1", expect, depends_on: ["@e2"] };
  const actions: Array<[string, () => unknown]> = [
    ["tool.navigate", () => session.navigate("https://example.com", shared)],
    ["tool.navigate_back", () => session.back(shared)],
    ["tool.navigate_forward", () => session.forward(shared)],
    ["tool.reload", () => session.reload(shared)],
    ["tool.observe", () => session.observe({ probeHover: true, ...shared })],
    ["tool.click", () => session.click("@e3", shared)],
    ["tool.hover", () => session.hover("@e3", shared)],
    ["tool.focus", () => session.focus("@e3", shared)],
    ["tool.blur", () => session.blur("@e3", shared)],
    ["tool.fill", () => session.fill("@e3", "x", shared)],
    ["tool.press", () => session.press("Enter", shared)],
    ["tool.select", () => session.select("@e3", "a", shared)],
    ["tool.scroll_to", () => session.scrollTo("@e3", shared)],
    ["tool.wheel", () => session.wheel({ deltaY: 10, ...shared })],
    ["tool.evaluate", () => session.evaluate("1", shared)],
    ["tool.evaluate", () => bskSnapshot(session, shared)],
    ["tool.tab_close", () => session.tabClose(7, shared)],
    ["tool.window_resize", () => session.resize(800, 600, shared)],
    ["tool.emulate", () => session.emulate({ off: true, ...shared })],
    ["tool.drag", () => session.drag({ selector: "#a" }, { target: { selector: "#b" }, ...shared })],
    // A screenshot starts and ends with a script. The first carries the caller's metadata; the steps after it sync by
    // themselves, which supersedes the caller's context, so this stays last.
    ["tool.evaluate", () => session.screenshot({ fullPage: true, ...shared })],
  ];
  for (const [method, act] of actions) {
    const before = client.calls.length;
    await act();
    const sent = client.calls[before];
    assert.equal(lastCall(client).method, method);
    const metadata = Object.fromEntries(Object.keys(bound).map((key) => [key, sent?.params[key]]));
    assert.deepEqual(metadata, bound, method);
  }

  // A newer sync supersedes the old context: reusing it is refused, the new one is accepted.
  const next = contextIdOf(await session.cooperate("sync"));
  await assert.rejects(session.click("@e3", { context: contextIdOf(synced) }), refusedForSync);
  await assert.rejects(session.screenshot({ fullPage: true, context: contextIdOf(synced) }), refusedForSync);
  await session.click("@e3", { context: next });
  assert.deepEqual(lastCall(client).params, { session_id: "abcd", ref: "@e3", context_id: next });
});

// API contract: a misspelt shared-tab option must not silently send an action with no context.
test("a gated action throws on an option it does not know instead of dropping it", async () => {
  const client = stubClient();
  const session = new BskSession(client, { sessionId: "abcd" });
  // Misspelt options on purpose: the runtime option check is the boundary under test.
  const untyped: { click(ref: string, options: object): unknown; tabClose(tabId: number, options: object): unknown } =
    session;
  assert.throws(() => untyped.click("@e3", { contextId: "ctx-1" }), {
    name: "TypeError",
    message: /unknown option "contextId"/,
  });
  assert.throws(() => untyped.tabClose(7, { context: "ctx-1", depends: ["@e2"] }), {
    name: "TypeError",
    message: /unknown option "depends"/,
  });
  assert.equal(client.calls.length, 0);
});

// Protocol contract: skills/omowright/references/browserskill.md promises these reads need no
// cooperate sync, so each must reach only BrowserSkill read tools and send no context_id.
test("documented reads need no cooperation context", async () => {
  const names = ["snapshot", "getHtml"] as const;
  const client = sharedTabClient();
  const session = new BskSession(client, { sessionId: "abcd" });
  for (const name of names) {
    assert.equal(typeof session[name], "function", `unknown documented read: ${name}`);
    const before = client.calls.length;
    await session[name]();
    const calls = client.calls.slice(before);
    assert.ok(calls.length > 0, `${name} made no tool call`);
    for (const call of calls) {
      assert.ok(READS.has(call.method.replace(/^tool\./, "")), `${name} calls gated ${call.method}`);
      assert.equal(Object.hasOwn(call.params, "context_id"), false, name);
    }
  }
});

// Measured on a connected BrowserSkill 0.3.2 extension: tool.cooperate answers unknown_method, and gated
// actions run without a context (a given one is ignored). The documented sync-then-act loop must run unchanged
// there, so cooperate degrades to "no context, ready" for exactly that answer and sends no context_id.
test("cooperate degrades on an extension without tool.cooperate, and every other error still rejects", async () => {
  const notImplemented = new BskRpcError("unknown_method", "tool.cooperate not implemented in extension");
  const old = stubClient({ "tool.cooperate": notImplemented, "tool.click": {} });
  const legacy = new BskSession(old, { sessionId: "abcd" });
  const synced = await legacy.cooperate("sync");
  assert.equal(field(synced, "supported"), false);
  assert.equal(Reflect.get(Object(synced), "context_id"), undefined);
  await legacy.click("@e3", { context: contextOf(synced) });
  assert.deepEqual(lastCall(old).params, { session_id: "abcd", ref: "@e3" }, "no context_id goes on the wire");
  assert.equal(field(await legacy.cooperate("wait", { timeoutMs: 1000 }), "ready"), true);

  const current = sharedTabClient({ "tool.click": {} });
  const session = new BskSession(current, { sessionId: "abcd" });
  await session.click("@e3", { context: contextOf(await session.cooperate("sync")) });
  assert.equal(lastCall(current).params["context_id"], "ctx-1", "a current extension's context is still sent");

  for (const code of ["timeout", "no_daemon", "permission_denied"]) {
    const failing = new BskSession(stubClient({ "tool.cooperate": new BskRpcError(code, "refused") }), {
      sessionId: "abcd",
    });
    await assert.rejects(failing.cooperate("sync"), (error) => error instanceof BskRpcError && error.code === code);
  }
});

// Measured on a connected BrowserSkill 0.5.0 extension: a target-policy sync answers the observation id actions
// accept at the top level and a different legacy token under observation.observation_id; a strict sync sends only
// the nested one. Callers read one field either way, and the policy they ask for reaches the wire.
test("cooperate sends the control policy and exposes the observation id from either place the daemon puts it", async () => {
  const replies = [
    { context_id: "ctx-t", control_policy: "target", observation_id: "top", observation: { observation_id: "legacy" } },
    { context_id: "ctx-s", control_policy: "strict", observation: { observation_id: "nested" } },
    { context_id: "ctx-n", control_policy: "strict" },
  ];
  const client = stubClient({ "tool.cooperate": (_params, count) => replies[count - 1] });
  const session = new BskSession(client, { sessionId: "abcd" });

  const target = await session.cooperate("sync", { controlPolicy: "target" });
  assert.deepEqual(lastCall(client).params, { session_id: "abcd", action: "sync", control_policy: "target" });
  assert.equal(field(target, "observation_id"), "top");
  assert.equal(field(target, "context_id"), "ctx-t");
  assert.equal(field(await session.cooperate("sync"), "observation_id"), "nested");
  assert.equal(field(await session.cooperate("sync"), "observation_id"), undefined);
});

// The context a sync returned, as the documented loop reads it: absent on an extension without shared control.
function contextOf(reply: unknown): string | undefined {
  const contextId: unknown = Reflect.get(Object(reply), "context_id");
  return typeof contextId === "string" ? contextId : undefined;
}
