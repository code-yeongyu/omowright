/**
 * Fill by secret reference (#411). The host (an agent runtime such as senpi) installs one resolver on
 * this realm under `SECRET_RESOLVER_HOOK`; `fillSecret` asks it for the value of a reference with the
 * origin the browser reports for the field's frame, types the value and seals the field. The caller
 * only ever sees `{ filled, origin }` or a refusal code.
 */
export const SECRET_RESOLVER_HOOK = Symbol.for("omowright/secret-resolver/v1");

const RESOLVER_CODES = [
  "not_found",
  "origin_mismatch",
  "unverified_sender",
  "not_allowed",
  "unavailable",
  "no_resolver",
] as const;

export type SecretResolverCode = (typeof RESOLVER_CODES)[number];
export type FillSecretCode = SecretResolverCode | "not_a_field";
export type FillSecretResult = { filled: true; origin: string } | { filled: false; code: FillSecretCode };
export interface FillSecretOptions {
  ref: string;
  boxes?: string;
}
export interface SecretResolveRequest {
  ref: string;
  origin: string;
}
export type SecretResolution = { ok: true; value: string } | { ok: false; code: SecretResolverCode };
export type SecretResolverHook = (request: SecretResolveRequest) => Promise<unknown>;

/** The attribute value omowright seals a filled field with; any data-sensitive value but "false" seals. */
export const FILL_SECRET_SEAL = "omowright-fill-secret";

export function fillSecretRef(options: FillSecretOptions): string {
  const ref: unknown = options?.ref;
  if (typeof ref !== "string" || ref.length === 0) throw new TypeError("fillSecret needs { ref: <non-empty string> }");
  return ref;
}

export function fillSecretBoxes(options: FillSecretOptions): string | undefined {
  const boxes: unknown = options?.boxes;
  if (boxes === undefined) return undefined;
  if (typeof boxes !== "string" || boxes.length === 0)
    throw new TypeError("fillSecret boxes must be a non-empty selector string");
  return boxes;
}

/** Splits a resolved secret across `count` one-character boxes, stripping separators (e.g. ABC-123) when needed. */
export function splitSecretForBoxes(value: string, count: number): readonly string[] | null {
  const whole = [...value];
  if (whole.length === count) return whole;
  const bare = whole.filter((ch) => /[\p{L}\p{N}]/u.test(ch));
  return bare.length === count ? bare : null;
}

function isResolverCode(code: unknown): code is SecretResolverCode {
  return RESOLVER_CODES.some((known) => known === code);
}

/** Anything but a well-formed answer fails closed as `unavailable`; a hook's error never surfaces (it may quote the value). */
function parseResolution(answer: unknown): SecretResolution {
  if (typeof answer !== "object" || answer === null) return { ok: false, code: "unavailable" };
  const ok: unknown = Reflect.get(answer, "ok");
  if (ok === true) {
    const value: unknown = Reflect.get(answer, "value");
    return typeof value === "string" && value.length > 0 ? { ok: true, value } : { ok: false, code: "unavailable" };
  }
  const code: unknown = Reflect.get(answer, "code");
  return ok === false && isResolverCode(code) ? { ok: false, code } : { ok: false, code: "unavailable" };
}

export async function resolveSecret(request: SecretResolveRequest): Promise<SecretResolution> {
  const hook: unknown = Reflect.get(globalThis, SECRET_RESOLVER_HOOK);
  if (typeof hook !== "function") return { ok: false, code: "no_resolver" };
  try {
    return parseResolution(await hook({ ref: request.ref, origin: request.origin }));
  } catch {
    return { ok: false, code: "unavailable" };
  }
}
