import path from "node:path";
import { readZipEntries, readZipEntryData, zipError } from "./pinned-browser-zip.ts";
import type { ZipEntry } from "./pinned-browser-zip.ts";

const MAX_LINK_TARGET_BYTES = 4096;

export interface ZipPlanEntry extends ZipEntry {
  readonly segments: readonly string[];
  readonly directory: boolean;
  readonly symlink: boolean;
  readonly linkTarget: string | null;
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateZipSegments(name: string): readonly string[] {
  if (
    name === "" ||
    name.startsWith("/") ||
    name.includes("\\") ||
    hasControlCharacter(name) ||
    /^[A-Za-z]:/.test(name)
  ) {
    throw zipError(`entry path leaves the target folder: ${JSON.stringify(name)}`);
  }
  const trimmed = name.endsWith("/") ? name.slice(0, -1) : name;
  if (trimmed === "") throw zipError(`empty entry path: ${JSON.stringify(name)}`);
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === ".." || segment.includes(":")) {
      throw zipError(`entry path leaves the target folder: ${JSON.stringify(name)}`);
    }
  }
  return segments;
}

function validateLinkTarget(entryName: string, target: string): string {
  if (
    target === "" ||
    target.startsWith("/") ||
    target.includes("\\") ||
    hasControlCharacter(target) ||
    /^[A-Za-z]:/.test(target)
  ) {
    throw zipError(`symlink ${JSON.stringify(entryName)} points outside the target folder`);
  }
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(entryName), target));
  if (resolved === ".." || resolved.startsWith("../") || path.posix.isAbsolute(resolved)) {
    throw zipError(`symlink ${JSON.stringify(entryName)} points outside the target folder`);
  }
  return target;
}

export async function planZipArchive(archivePath: string): Promise<ZipPlanEntry[]> {
  const entries = await readZipEntries(archivePath);
  const seen = new Set<string>();
  const symlinkPaths = new Set<string>();
  const firstPass: ZipPlanEntry[] = [];
  for (const entry of entries) {
    const segments = validateZipSegments(entry.name);
    const key = segments.join("/").toLowerCase();
    if (seen.has(key)) throw zipError(`duplicate entry ${JSON.stringify(entry.name)}`);
    seen.add(key);
    const fileType = entry.unixMode & 0o170000;
    const directory = fileType === 0o040000 || entry.name.endsWith("/");
    const symlink = fileType === 0o120000;
    if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000 && fileType !== 0o120000) {
      throw zipError(`unsupported entry type in ${JSON.stringify(entry.name)}`);
    }
    if (symlink && directory) throw zipError(`symlink ${JSON.stringify(entry.name)} ends with a slash`);
    if (directory && entry.uncompressedSize !== 0) {
      throw zipError(`directory ${JSON.stringify(entry.name)} carries data`);
    }
    if (symlink) symlinkPaths.add(key);
    firstPass.push({ ...entry, segments, directory, symlink, linkTarget: null });
  }
  const plan: ZipPlanEntry[] = [];
  for (const entry of firstPass) {
    for (let depth = 1; depth < entry.segments.length; depth += 1) {
      const ancestor = entry.segments.slice(0, depth).join("/").toLowerCase();
      if (symlinkPaths.has(ancestor)) {
        throw zipError(`entry ${JSON.stringify(entry.name)} would be written through a symlink`);
      }
    }
    let linkTarget: string | null = null;
    if (entry.symlink) {
      const data = await readZipEntryData(archivePath, entry, MAX_LINK_TARGET_BYTES);
      linkTarget = validateLinkTarget(entry.name, data.toString("utf8"));
    }
    plan.push({ ...entry, linkTarget });
  }
  return plan;
}
