import { lstat, rm, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { readProperty } from "./read-property.ts";

export function isMissing(error: unknown): boolean {
  return error instanceof Error && readProperty(error, "code") === "ENOENT";
}

export async function statOrNull(target: string): Promise<Stats | null> {
  try {
    return await stat(target);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

export async function existsAsFile(target: string): Promise<boolean> {
  try {
    return (await lstat(target)).isFile();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

export async function removeTree(target: string): Promise<void> {
  await rm(target, { recursive: true, force: true }).catch(() => undefined);
}

export async function removeFiles(targets: readonly string[]): Promise<void> {
  for (const target of targets) await rm(target, { force: true });
}
