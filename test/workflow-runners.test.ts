import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../.github/workflows/", import.meta.url));

// Protect the public runner boundary. A new workflow, matrix expression or
// reusable call could otherwise route untrusted events to a private runner.
// actionlint checks syntax, not placement. Parse the actual config on both runtimes.
test("only manual release preparation can use InstaBox", () => {
  for (const file of readdirSync(cwd).filter((name) => /\.ya?ml$/.test(name))) {
    const yaml = execFileSync(
      "bun",
      ["-e", "console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(process.argv[1]).text())))", file],
      { cwd, encoding: "utf8" },
    );
    const workflow: {
      on: object;
      jobs: Record<string, { "runs-on"?: string; if?: string; permissions?: Record<string, string> }>;
    } = JSON.parse(yaml);
    for (const [id, job] of Object.entries(workflow.jobs)) {
      if (file === "publish.yml" && id === "prepare") {
        assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
        assert.equal(
          job.if,
          "github.event_name == 'workflow_dispatch' && github.repository == 'code-yeongyu/omowright'",
        );
        assert.deepEqual(job.permissions, { contents: "read", actions: "read" });
        assert.equal(
          job["runs-on"],
          "${{ (inputs.hosted_fallback || github.run_attempt > 1) && 'ubuntu-latest' || 'instabox-medium' }}",
        );
        continue;
      }
      assert.ok(
        ["ubuntu-slim", "ubuntu-latest", "windows-latest", "macos-latest"].includes(job["runs-on"] ?? ""),
        file + " / " + id,
      );
    }
  }
});
