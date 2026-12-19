import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// omowright#444: importing omowright never reads the page bundle. A program compiled with `bun build --compile` has no
// page-bundle.js beside the module, so it must start, and fail only when the bundle is actually asked for.
const here = path.dirname(fileURLToPath(import.meta.url));

// Compile the fixture with its own bounded setup budget, not the five-second runtime
// deadline. A cold Windows compiler can otherwise consume the entire test before launch.
const dir = mkdtempSync(path.join(tmpdir(), "omowright-compiled-"));
const program = path.join(dir, "program");
try {
  const entry = path.join(dir, "entry.ts");
  writeFileSync(
    entry,
    `import { hostAppBrowser, loadPageBundle } from ${JSON.stringify(path.join(here, "..", "src", "index.ts"))};
console.log(typeof hostAppBrowser === "function" ? "imported" : "missing");
try {
  loadPageBundle();
  console.log("bundle read");
} catch (error) {
  console.log(error instanceof Error && "code" in error ? String(error.code) : "other");
}
`,
  );
  const built = spawnSync("bun", ["build", "--compile", entry, "--outfile", program], {
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(built.status, 0, built.stderr);
} catch (error) {
  rmSync(dir, { recursive: true, force: true });
  throw error;
}
after(() => rmSync(dir, { recursive: true, force: true }));

test("a compiled program that imports omowright starts without page-bundle.js and fails only when it asks for the bundle", () => {
  const run = spawnSync(program, [], { encoding: "utf8", timeout: 5_000 });
  assert.deepEqual(
    { status: run.status, lines: run.stdout.trim().split("\n") },
    {
      status: 0,
      lines: ["imported", "ENOENT"],
    },
  );
});
