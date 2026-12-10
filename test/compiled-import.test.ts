import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// omowright#444: importing omowright never reads the page bundle. A program compiled with `bun build --compile` has no
// page-bundle.js beside the module, so it must start, and fail only when the bundle is actually asked for.
const dir = mkdtempSync(join(tmpdir(), "omowright-compiled-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a compiled program that imports omowright starts without page-bundle.js and fails only when it asks for the bundle", async () => {
  const entry = join(dir, "entry.ts");
  writeFileSync(
    entry,
    `import { hostAppBrowser, loadPageBundle } from ${JSON.stringify(join(import.meta.dir, "..", "src", "index.ts"))};
console.log(typeof hostAppBrowser === "function" ? "imported" : "missing");
try {
  loadPageBundle();
  console.log("bundle read");
} catch (error) {
  console.log(error instanceof Error && "code" in error ? String(error.code) : "other");
}
`,
  );
  const outfile = join(dir, "program");
  const built = await Bun.build({ entrypoints: [entry], compile: { outfile } });
  expect(built.success).toBe(true);
  const run = Bun.spawn([outfile], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  expect({ code, lines: out.trim().split("\n"), err: err.includes("ENOENT") && code !== 0 }).toEqual({
    code: 0,
    lines: ["imported", "ENOENT"],
    err: false,
  });
});
