import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseArgs } from "./platform-kubernetes-deployment.mjs";
import { describeProductionRollback } from "./production-rollback-report.mjs";

const { steps } = parse(readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8")).jobs[
  "deploy-production"
];
const step = steps.find(({ name }) => name === "Roll back production Kubernetes release");

const commit = "b".repeat(40);
const digest = `sha256:${"d".repeat(64)}`;
const reference = "github-4242-2-automated-production-rollback";
const env = {
  CHASE_SETS_HELM_RELEASE: "synthetic-release",
  CHASE_SETS_KUBERNETES_NAMESPACE: "synthetic-namespace",
  ROLLBACK_TARGET_COMMIT: commit,
  ROLLBACK_RELEASE_TAG: "release-20260102030405-bbbbbbb",
  ROLLBACK_COMPONENTS: "platform-api,platform-worker",
  ROLLBACK_REFERENCE: reference,
};
const restored = {
  result: "success",
  rollbackIdentity: { sourceRevision: 41, resultingRevision: 43, observedTag: commit, observedDigest: digest },
};
const outputs = (result) => ({ result, rollback_reference: reference, rollback_target_commit: commit });
const failedSummary = (result, reason) => `## Automated production rollback failed

A production verification step failed and the automated Helm rollback did not restore the target revision.

- Result: ${result}
- Reason: ${reason}
- Target commit: ${commit}
- Reference: ${reference}
`;
const restoredSummary = `## Automated production rollback

A post-cutover production verification step failed. Helm restored the captured successful production revision and every application workload matched its image identity.

- Target commit: ${commit}
- Source Helm revision: 41
- Resulting Helm revision: 43
- Release tag: release-20260102030405-bbbbbbb
- Observed image tag: ${commit}
- Observed image digest: ${digest}
- Workloads: platform-api,platform-worker
- Reference: ${reference}
`;

describe("production rollback report", () => {
  it("names the restored release", () => {
    expect(describeProductionRollback(restored, env)).toEqual({ result: "success", summary: restoredSummary });
  });

  // Only "success" may read as a restored production.
  it.each([
    ["a failure", { result: "failure", reason: "helm refused" }, "failure", "helm refused"],
    [
      "a release Helm does not know",
      { result: "skipped", reason: "helm-release-not-found" },
      "skipped",
      "helm-release-not-found",
    ],
    ["a record without a result", {}, "unknown", "unknown"],
  ])("reports %s as not restored", (_name, record, result, reason) => {
    expect(describeProductionRollback(record, env)).toEqual({ result, summary: failedSummary(result, reason) });
  });

  it("refuses to run without the workspace, the rollback's exit or its reference", () => {
    const run = (args, extra = {}) =>
      spawnSync(process.execPath, ["scripts/production-rollback-report.mjs", ...args], {
        encoding: "utf8",
        env: { ...process.env, ...env, ...extra },
      });
    for (const { status, stderr } of [run([]), run(["."]), run([".", "0"], { ROLLBACK_REFERENCE: "" })]) {
      expect(status).toBe(1);
      expect(stderr).toContain("Usage:");
    }
  });
});

// The stand-in commands are shell scripts, which Windows cannot start by these names.
describe.skipIf(process.platform === "win32")("Roll back production Kubernetes release", () => {
  const revision = "${{ steps.rollback_target.outputs.rollback_source_revision }}";
  const script = step.run.replace(revision, "41");
  const recordPath = "artifacts/release-health/production-rollback.json";

  function rollBack({ record, exit = 0, refuses = false, archived = true } = {}) {
    const root = mkdtempSync(join(tmpdir(), "production-rollback-"));
    try {
      // The release checkout does not hold the script, as in a recovery to an older release.
      const release = join(root, "release");
      const bin = join(root, "bin");
      for (const folder of [release, bin]) mkdirSync(folder);
      const stub = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      stub(
        "git",
        archived
          ? '[ "$1 $2" = "archive $GITHUB_SHA" ] || exit 9; shift 2; exec tar -c -C "$STUB_COMMIT" "$@"'
          : "exit 128",
      );
      stub(
        "node",
        `case "$1" in scripts/production-rollback-report.mjs) exec "$STUB_NODE" "$@" ;; esac
printf "%s\\0" node "$@" >> "$RUNNER_TEMP/calls"
exit ${refuses ? 1 : 0}`,
      );
      if (record) writeFileSync(join(root, "record"), JSON.stringify(record));
      stub(
        "pnpm",
        `printf "%s\\0" "$PWD" pnpm "$@" >> "$RUNNER_TEMP/calls"
${record ? `cp "$RUNNER_TEMP/record" ${recordPath}; echo "result=${record.result}" >> "$GITHUB_OUTPUT"` : ""}
exit ${exit}`,
      );
      const files = { output: join(root, "output"), summary: join(root, "summary") };
      for (const file of Object.values(files)) writeFileSync(file, "");
      const { status, stderr } = spawnSync("bash", ["-e", "-c", script], {
        cwd: release,
        encoding: "utf8",
        env: {
          ...env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_SHA: "a".repeat(40),
          GITHUB_WORKSPACE: release,
          GITHUB_OUTPUT: files.output,
          GITHUB_STEP_SUMMARY: files.summary,
          RUNNER_TEMP: root,
          ARGO_ROLLOUTS_ENABLED: "false",
          CHASE_SETS_KUBERNETES_ROLLOUT_TIMEOUT: "15m",
          STUB_COMMIT: resolve("."),
          STUB_NODE: process.execPath,
        },
      });
      const written = join(release, recordPath);
      return {
        status,
        stderr,
        release,
        calls: readFileSync(join(root, "calls"), "utf8").split("\0").slice(0, -1),
        // GitHub keeps the last value written for a name.
        outputs: Object.fromEntries(
          readFileSync(files.output, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
        ),
        summary: readFileSync(files.summary, "utf8"),
        record: existsSync(written) ? JSON.parse(readFileSync(written, "utf8")) : undefined,
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("takes its values from the captured target and has no other expression", () => {
    expect(step.env).toEqual({
      ROLLBACK_TARGET_COMMIT: "${{ steps.rollback_target.outputs.last_known_good_commit }}",
      ROLLBACK_RELEASE_TAG: "${{ steps.rollback_target.outputs.rollback_release_tag }}",
      ROLLBACK_COMPONENTS: "${{ steps.rollback_target.outputs.rollback_components }}",
      ROLLBACK_REFERENCE: "github-${{ github.run_id }}-${{ github.run_attempt }}-automated-production-rollback",
    });
    expect(script).not.toContain("${{");
  });

  it("asks whether the target may serve, rolls back to its revision and reports it", () => {
    const result = rollBack({ record: restored });
    const { githubOutputPath, ...options } = parseArgs(result.calls.slice(11), {});

    expect(result.status, result.stderr).toBe(0);
    const asked = ["node", "./scripts/agent-grant-revocation-release.mjs", "check-rollback"];
    expect(result.calls.slice(0, 7)).toEqual([...asked, ...["--namespace", "synthetic-namespace", "--commit", commit]]);
    expect(result.calls.slice(7, 11)).toEqual([result.release, "pnpm", "run", "platform:kubernetes-deployment"]);
    expect(githubOutputPath).toMatch(/output$/);
    expect(options).toMatchObject({
      command: "rollback",
      namespace: "synthetic-namespace",
      release: "synthetic-release",
      revision: "41",
      rollbackTargetPath: "artifacts/release-health/production-rollback-target.json",
      rolloutsEnabled: false,
      envOverrides: { DEPLOYMENT_ENVIRONMENT: "production" },
      timeout: "15m",
      outPath: recordPath,
    });
    expect(result).toMatchObject({ outputs: outputs("success"), summary: restoredSummary, record: restored });
  });

  it("reports a failed rollback and leaves the job's failure to the step that caused it", () => {
    const record = { result: "failure", reason: "helm refused" };
    const result = rollBack({ record, exit: 1 });

    expect(result.status, result.stderr).toBe(0);
    expect(result).toMatchObject({
      outputs: outputs("failure"),
      summary: failedSummary("failure", "helm refused"),
      record,
    });
  });

  it("records a failure when the rollback stopped before it wrote its record", () => {
    const result = rollBack({ exit: 137 });

    expect(result.status, result.stderr).toBe(0);
    const reason = "rollback command exited with code 137";
    expect(result).toMatchObject({ outputs: outputs("failure"), summary: failedSummary("failure", reason) });
    expect(result.record).toEqual({
      schemaVersion: "platform-kubernetes-deployment/v1",
      action: "rollback",
      release: "synthetic-release",
      namespace: "synthetic-namespace",
      result: "failure",
      reason,
    });
  });

  it("still names the restored release when its report cannot be written", () => {
    const result = rollBack({ record: restored, archived: false });

    expect(result.status).not.toBe(0);
    expect(result).toMatchObject({ outputs: outputs("success"), summary: "", record: restored });
  });

  it("rolls nothing back when the target may not serve", () => {
    const result = rollBack({ record: restored, refuses: true });

    expect(result.status).toBe(1);
    expect(result.calls).not.toContain("pnpm");
    expect(result).toMatchObject({ outputs: {}, summary: "", record: undefined });
  });
});
