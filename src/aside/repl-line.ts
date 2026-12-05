// The one REPL evaluation behind each run(). Aside ends any single evaluation after 120 s with a
// misleading "Could not connect to Aside at http://127.0.0.1:21420" error and starts a new REPL
// session, so globals and `page` are gone; it also cancels every timer an evaluation started once
// that evaluation ends, so no work can outlive it (both measured on Aside CLI 1.26.1126, #313).
// A marker on globalThis tells whether the REPL behind the session is still the one that ran the
// session's earlier calls. Block-scoped names only: the REPL keeps one top-level scope for good.
import { readProperty } from "../read-property.ts";

const MARKER = "globalThis.__omowSession";

export type CallReport =
  | { kind: "value"; value: unknown }
  | { kind: "error"; error: string }
  | { kind: "unserializable" }
  // The REPL lost the session's earlier state before this call: the code did not run.
  | { kind: "lost" };

// `expectState`: this REPL already ran a call for the session, so the marker must be there.
export function callLine(code: string, { session, tag, expectState }: CallLineOptions): string {
  // A direct eval runs the source in the REPL's scope, so `page`, tabs and snapshot are in reach.
  const body = JSON.stringify(`(async () => {\n${code}\n})()`);
  const out = (report: string) => `console.log(${JSON.stringify(tag)} + ${report});`;
  const run = `${MARKER} = ${JSON.stringify(session)}; try { const omowValue = await eval(${body}); const omowJson = JSON.stringify(omowValue ?? null); ${out(`(omowJson === undefined ? '{"unserializable":true}' : '{"value":' + omowJson + '}')`)} } catch (omowError) { ${out("JSON.stringify({ error: String(omowError?.stack ?? omowError) })")} }`;
  return expectState
    ? `if (${MARKER} !== ${JSON.stringify(session)}) { ${out(`'{"lost":true}'`)} } else { ${run} }`
    : `{ ${run} }`;
}

export interface CallLineOptions {
  session: string;
  tag: string;
  expectState: boolean;
}

// After the CLI failed an evaluation itself: is the session's REPL state still there?
export function stateProbeLine(session: string, tag: string): string {
  return `console.log(${JSON.stringify(tag)} + (${MARKER} === ${JSON.stringify(session)} ? "kept" : "lost"));`;
}

export function parseCallReport(text: string): CallReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "unserializable" };
  }
  if (typeof parsed !== "object" || parsed === null) return { kind: "unserializable" };
  const field = (key: string) => (key in parsed ? readProperty(parsed, key) : undefined);
  if (field("lost")) return { kind: "lost" };
  if (field("error") !== undefined) return { kind: "error", error: String(field("error")) };
  if (field("unserializable")) return { kind: "unserializable" };
  return { kind: "value", value: field("value") };
}
