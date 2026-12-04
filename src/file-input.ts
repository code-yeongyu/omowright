import { stat } from "node:fs/promises";

/** Why `locator.setInputFiles` refused: the target is no file input, or a local path names no readable file. */
export type FileInputErrorCode = "not_file_input" | "missing_file" | "not_a_file";

export class FileInputError extends Error {
  override readonly name = "FileInputError";
  readonly code: FileInputErrorCode;
  /** The resolved local path the refusal is about; undefined for `not_file_input`. */
  readonly path: string | undefined;
  constructor(code: FileInputErrorCode, message: string, filePath?: string) {
    super(message);
    this.code = code;
    this.path = filePath;
  }
}

/** The in-page message setInputFiles throws when the target resolves to no `<input type="file">`. */
export const NOT_FILE_INPUT_MESSAGE = 'Element is not an <input type="file">';

/**
 * A path handed to a file input must name an existing regular file. The browser accepts any path and uploads a
 * missing one as an empty file, so the page would receive zero bytes with no error.
 */
export async function assertUploadableFile(resolved: string): Promise<string> {
  const info = await stat(resolved).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return null;
    throw error;
  });
  if (info === null) throw new FileInputError("missing_file", `No file to upload at ${resolved}`, resolved);
  if (!info.isFile()) throw new FileInputError("not_a_file", `Not a regular file: ${resolved}`, resolved);
  return resolved;
}
