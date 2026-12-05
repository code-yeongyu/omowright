import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

function segments(input: string): string[] {
  const parts = input.split("/");
  if (
    !input ||
    isAbsolute(input) ||
    parts.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        /[\\:<>|"*?]/.test(part) ||
        Array.from(part).some((char) => char.charCodeAt(0) < 32) ||
        /[. ]$/.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
    )
  )
    throw new TypeError("Expected a relative workspace artifact path");
  return parts;
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** The host grants an existing private artifact directory, separate from the browser profile.
 * The host must control that directory and its parents while the workspace is in use. */
export async function createBrowserWorkspace(directory: string) {
  const root = await realpath(directory);
  if (!(await lstat(root)).isDirectory()) throw new TypeError("Expected a workspace directory");
  async function filePath(input: string, createParents: boolean) {
    const parts = segments(input);
    const leaf = parts.pop();
    if (!leaf) throw new TypeError("Expected an artifact filename");
    let parent = root;
    for (const part of parts) {
      parent = join(parent, part);
      if (createParents) await mkdir(parent, { recursive: true, mode: 0o700 });
      if (!(await lstat(parent)).isDirectory()) throw new TypeError("Workspace path is not a plain directory");
    }
    const file = join(parent, leaf);
    const stat = await lstat(file).catch((error: unknown) => {
      if (missing(error)) return undefined;
      throw error;
    });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new TypeError("Workspace artifact is not a plain file");
    return file;
  }
  return {
    path: {
      join(...parts: string[]) {
        return segments(parts.join("/")).join("/");
      },
    },
    fs: {
      async readFile(name: string): Promise<Buffer> {
        return readFile(await filePath(name, false));
      },
      async writeFile(name: string, data: string | Uint8Array): Promise<void> {
        const file = await filePath(name, true);
        const temp = join(dirname(file), `.artifact-${randomUUID()}`);
        const handle = await open(temp, "wx", 0o600);
        try {
          try {
            await handle.writeFile(data);
          } finally {
            await handle.close();
          }
          await rename(temp, file);
        } finally {
          await unlink(temp).catch((error: unknown) => {
            if (!missing(error)) throw error;
          });
        }
      },
    },
  };
}
