import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../.github/workflows/", import.meta.url));

// Release placement is a configuration contract. Parse the job graph and
// resolved YAML aliases on both runtimes, including PR workflows.
type Step = { uses?: string; run?: string; with?: Record<string, string | boolean>; env?: Record<string, string> };
type Job = { "runs-on"?: string; if?: string; permissions?: Record<string, string>; steps?: Step[]; needs?: string[] };

function checkRelease(jobs: Record<string, Job>) {
  const { test: tests, pack, publish } = jobs;
  assert.ok(tests?.steps && pack?.steps && publish?.steps);
  assert.equal(pack["runs-on"], "ubuntu-latest");
  assert.deepEqual(pack.permissions, { contents: "read" });
  assert.equal(pack.needs, undefined);
  assert.ok(pack.steps[0]?.uses?.startsWith("actions/checkout@"));
  assert.equal(pack.steps[0]?.with?.["ref"], "${{ github.sha }}");
  for (const step of [...tests.steps, ...pack.steps]) {
    assert.doesNotMatch(step.uses ?? "", /^actions\/(cache|download-artifact)/);
    if (step.uses?.startsWith("oven-sh/setup-bun@")) assert.equal(step.with?.["no-cache"], true);
    if (step.uses?.startsWith("actions/setup-node@")) {
      assert.equal(step.with?.["package-manager-cache"], false);
      assert.equal(step.with?.["cache"], undefined);
    }
  }
  for (const step of tests.steps) {
    assert.doesNotMatch(step.uses ?? "", /^actions\/upload-artifact/);
    assert.doesNotMatch(step.run ?? "", /\bnpm pack\b|\bsha256sum\b/);
  }
  assert.equal(publish["runs-on"], "ubuntu-latest");
  assert.deepEqual(publish.needs?.toSorted(), ["pack", "test"]);
  assert.equal(publish.steps[0]?.with?.["name"], "${{ needs.pack.outputs.artifact }}");
  assert.ok(publish.steps.some((step) => step.env?.["MANIFEST"] === "${{ needs.pack.outputs.manifest }}"));
}

test("only manual release tests can use InstaBox", () => {
  for (const file of readdirSync(cwd).filter((name) => /\.ya?ml$/.test(name))) {
    const yaml = execFileSync(
      "bun",
      ["-e", "console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(process.argv[1]).text())))", file],
      { cwd, encoding: "utf8" },
    );
    const workflow: { on: object; jobs: Record<string, Job> } = JSON.parse(yaml);
    if (file === "publish.yml") checkRelease(workflow.jobs);
    for (const [id, job] of Object.entries(workflow.jobs)) {
      if (file === "publish.yml" && id === "test") {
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
