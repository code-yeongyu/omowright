// One run() as a job inside the Aside REPL. Aside ends any single REPL evaluation after 120 s: it
// answers with "Could not connect to Aside at http://127.0.0.1:21420" and starts a new REPL
// session, so globals and `page` are gone (measured on Aside CLI 1.26.1126, #313). The first
// evaluation therefore only starts the code as a job kept on globalThis and waits for it for a
// slice below that limit; later evaluations wait on the same job, slice by slice, until it settles
// or the caller's own timeout runs out. Each evaluation prints one tagged report line.
import { readProperty } from "../read-property.ts";

const JOBS = "globalThis.__omowJobs";

export type JobReport =
  | { kind: "value"; value: unknown }
  | { kind: "error"; error: string }
  | { kind: "unserializable" }
  | { kind: "pending" }
  // The REPL no longer holds the job (or, on a start, the jobs of earlier calls): Aside reset it.
  | { kind: "lost"; ran: boolean };

// Waits up to waitMs for the job, then prints the tagged report. Block-scoped names only: a
// line-protocol REPL keeps top-level `const` bindings for the life of the process.
function reportLine(id: string, tag: string, waitMs: number): string {
  const key = JSON.stringify(id);
  return `{ const omowJob = ${JOBS}?.get(${key}); let omowReport = '{"lost":true,"ran":true}'; if (omowJob) { if (!omowJob.settled) { let omowTimer; await Promise.race([omowJob.promise, new Promise((omowWake) => { omowTimer = setTimeout(omowWake, ${waitMs}); })]); clearTimeout(omowTimer); } if (!omowJob.settled) omowReport = '{"pending":true}'; else { ${JOBS}.delete(${key}); try { if ("error" in omowJob) omowReport = JSON.stringify({ error: omowJob.error }); else { const omowJson = JSON.stringify(omowJob.value ?? null); omowReport = omowJson === undefined ? '{"unserializable":true}' : '{"value":' + omowJson + '}'; } } catch (omowError) { omowReport = JSON.stringify({ error: String(omowError?.stack ?? omowError) }); } } } console.log(${JSON.stringify(tag)} + omowReport); }`;
}

// Starts the code as a job. `expectState` says this REPL already ran a call for the session: if its
// job table is gone, the REPL was reset since, and the code must not run against a blank state.
export function startJobLine(code: string, { id, tag, waitMs, expectState }: JobLineOptions): string {
  // A direct eval runs the source in the REPL's scope, so `page`, tabs and snapshot are in reach.
  const body = JSON.stringify(`(async () => {\n${code}\n})()`);
  const key = JSON.stringify(id);
  const start = `{ const omowJob = { settled: false }; (${JOBS} ??= new Map()).set(${key}, omowJob); try { omowJob.promise = eval(${body}).then((omowValue) => { omowJob.value = omowValue; omowJob.settled = true; }, (omowError) => { omowJob.error = String(omowError?.stack ?? omowError); omowJob.settled = true; }); } catch (omowError) { omowJob.error = String(omowError?.stack ?? omowError); omowJob.settled = true; omowJob.promise = Promise.resolve(); } }`;
  const reset = `console.log(${JSON.stringify(tag)} + '{"lost":true,"ran":false}');`;
  return expectState
    ? `if (${JOBS} === undefined) { ${reset} } else { ${start} ${reportLine(id, tag, waitMs)} }`
    : `${start} ${reportLine(id, tag, waitMs)}`;
}

export function pollJobLine(id: string, tag: string, waitMs: number): string {
  return reportLine(id, tag, waitMs);
}

// After the CLI failed an evaluation itself: does the REPL still hold the job, or its job table at all?
export function probeJobLine(id: string, tag: string): string {
  return `console.log(${JSON.stringify(tag)} + JSON.stringify({ table: ${JOBS} !== undefined, job: ${JOBS}?.has(${JSON.stringify(id)}) === true }));`;
}

export function parseJobProbe(text: string): { table: boolean; job: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { table: false, job: false };
  }
  if (typeof parsed !== "object" || parsed === null) return { table: false, job: false };
  return { table: readProperty(parsed, "table") === true, job: readProperty(parsed, "job") === true };
}

export interface JobLineOptions {
  id: string;
  tag: string;
  waitMs: number;
  expectState: boolean;
}

export function parseJobReport(text: string): JobReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "unserializable" };
  }
  if (typeof parsed !== "object" || parsed === null) return { kind: "unserializable" };
  const field = (key: string) => (key in parsed ? readProperty(parsed, key) : undefined);
  if (field("lost")) return { kind: "lost", ran: field("ran") === true };
  if (field("pending")) return { kind: "pending" };
  if (field("error") !== undefined) return { kind: "error", error: String(field("error")) };
  if (field("unserializable")) return { kind: "unserializable" };
  return { kind: "value", value: field("value") };
}
