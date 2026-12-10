import { readFileSync } from "node:fs";

let loaded: string | undefined;

/**
 * The bundle injected into pages, read beside this module on first use (omowright#444), never at import: a program that
 * only launches or hosts a browser (e.g. compiled with `bun build --compile`, where the file is absent) never needs it.
 */
export function loadPageBundle(): string {
  loaded ??= readFileSync(new URL("./page-bundle.js", import.meta.url), "utf8");
  return loaded;
}
