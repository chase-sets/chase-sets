import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { normalizeDeliveryConclusion } from "./release-health-delivery-health.mjs";
import { describeStagingAttempt } from "./staging-release-attempt.mjs";

const script = "scripts/staging-release-attempt.mjs";
const job = parse(readFileSync(".github/workflows/platform-production.yml", "utf8")).jobs[
  "record-staging-release-health"
];
const step = job.steps.find(({ name }) => name === "Write staging release health summary");

const commit = "a".repeat(40);
const active = "b".repeat(40);
const newer = "c".repeat(40);
const digest = `sha256:${"d".repeat(64)}`;
const mode = "automatic";
// What the step passes on when Deploy Staging failed before it activated a release.
const failed = {
  RELEASE_COMMIT: commit,
  RELEASE_STATE_MODE: mode,
  STAGING_JOB_RESULT: "failure",
  STAGING_APPLIED: "false",
  STAGING_SUPERSEDED: "false",
  STAGING_SUPERSEDED_BY_COMMIT: "",
  ACTIVE_RELEASE_COMMIT: "",
  ACTIVE_IMAGE_DIGEST: "",
  CANARY_RESULT: "skipped",
};
const superseded = { ...failed, STAGING_SUPERSEDED: "true", STAGING_SUPERSEDED_BY_COMMIT: newer };
const neverActive = [
  { type: "candidate", commit, mode },
  { type: "failed", commit, mode },
];

function attempt(env) {
  const { RELEASE_STATE_TRANSITIONS, ...described } = describeStagingAttempt(env);
  return { ...described, transitions: JSON.parse(RELEASE_STATE_TRANSITIONS) };
}

describe("staging release attempt", () => {
  it.each([
    ["a failed job", "failure", "failure", "staging-failure"],
    ["a cancelled job", "cancelled", "cancelled", "staging-cancelled"],
    ["a skipped job", "skipped", "skipped", "staging-skipped"],
    ["a job that passed without applying the release", "success", "skipped", "staging-not-applied"],
    ["a job without a result", "", "unknown", "staging-unknown"],
  ])("names what stopped %s", (_name, jobResult, result, reason) => {
    expect(attempt({ ...failed, STAGING_JOB_RESULT: jobResult })).toEqual({
      STAGING_RESULT: result,
      CANARY_SKIPPED_REASON: reason,
      RELEASE_ATTEMPT_RESULT: result,
      RELEASE_ATTEMPT_PHASE: "staging",
      RELEASE_ATTEMPT_REASON: reason,
      RELEASE_ATTEMPT_SUPERSEDED_BY_COMMIT: "",
      transitions: neverActive,
    });
  });

  it("records the release that was active when the job failed", () => {
    const release = { commit: active, imageDigest: digest, mode };
    expect(attempt({ ...failed, ACTIVE_RELEASE_COMMIT: active, ACTIVE_IMAGE_DIGEST: digest }).transitions).toEqual([
      { type: "active", ...release },
      { type: "failed", ...release },
    ]);
  });

  it("records a candidate that left main as superseded, not as coalesced", () => {
    // Superseded wins over an active release.
    const described = attempt({ ...superseded, ACTIVE_RELEASE_COMMIT: active, ACTIVE_IMAGE_DIGEST: digest });
    expect(described).toEqual({
      STAGING_RESULT: "failure",
      CANARY_SKIPPED_REASON: "candidate-superseded-not-on-main-before-staging-mutation",
      RELEASE_ATTEMPT_RESULT: "skipped",
      RELEASE_ATTEMPT_PHASE: "queue",
      RELEASE_ATTEMPT_REASON: "candidate-superseded-not-on-main-before-staging-mutation",
      RELEASE_ATTEMPT_SUPERSEDED_BY_COMMIT: newer,
      transitions: [
        { type: "pending", commit: newer, mode: "automatic" },
        { type: "superseded", commit, supersededByCommit: newer, mode },
      ],
    });
    expect(
      normalizeDeliveryConclusion({
        conclusion: described.RELEASE_ATTEMPT_RESULT,
        reason: described.RELEASE_ATTEMPT_REASON,
      }),
    ).toBe("intentional-superseded/coalesced");
  });

  it("gives no reason for a canary that ran", () => {
    expect(describeStagingAttempt({ ...failed, CANARY_RESULT: "failure" })).not.toHaveProperty("CANARY_SKIPPED_REASON");
  });

  it("refuses to run without a workspace", () => {
    const { status, stderr } = spawnSync(process.execPath, [script], { encoding: "utf8" });
    expect(status).toBe(1);
    expect(stderr).toContain("Usage:");
  });
});

describe("the staging release health step", () => {
  let root;
  let workspace;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "staging-attempt-"));
    workspace = join(root, "workspace");
    mkdirSync(workspace);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("passes on everything the script reads", () => {
    expect(Object.keys(step.env)).toEqual(expect.arrayContaining(Object.keys(failed)));
    // The script does not handle an applied release, because the job never records one.
    expect(job.if).toContain("needs.deploy-staging.outputs.applied != 'true'");
  });

  // Windows tar reads a drive letter as a remote host.
  it.skipIf(process.platform === "win32")("writes the record with the older release's own writer", () => {
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
        cwd: workspace,
        encoding: "utf8",
      }).trim();
    const add = (path) => {
      mkdirSync(dirname(join(workspace, path)), { recursive: true });
      cpSync(resolve(path), join(workspace, path));
    };
    const save = (message) => {
      git("add", "--all");
      git("commit", "--quiet", "--no-gpg-sign", "-m", message);
      return git("rev-parse", "HEAD");
    };
    git("init", "--quiet", "--initial-branch=main");
    for (const file of ["release-health", "release-lock", "lib/cli-options", "lib/output-file"]) {
      add(`scripts/${file}.mjs`);
    }
    const release = save("release");
    add(script);
    const workflowCommit = save("workflow");
    git("checkout", "--quiet", "--detach", release);
    expect(existsSync(join(workspace, script))).toBe(false);

    const run = (env) =>
      spawnSync("bash", ["-e", "-c", step.run], {
        cwd: workspace,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_SHA: workflowCommit,
          GITHUB_WORKSPACE: workspace,
          GITHUB_RUN_ID: "123",
          GITHUB_RUN_ATTEMPT: "1",
          RUNNER_TEMP: root,
          RELEASE_HEALTH_OUT: step.env.RELEASE_HEALTH_OUT,
          DEPLOYMENT_REQUIRED: "true",
          PRODUCTION_RESULT: step.env.PRODUCTION_RESULT,
          RELEASE_ATTEMPT_WORKFLOW_URL: step.env.RELEASE_ATTEMPT_WORKFLOW_URL,
          ...superseded,
          ...env,
        },
      });
    const { status, stderr } = run();
    expect(status, stderr).toBe(0);
    const record = JSON.parse(readFileSync(join(workspace, step.env.RELEASE_HEALTH_OUT), "utf8"));
    expect(record.attempt).toMatchObject({
      result: "skipped",
      phase: "queue",
      supersededByCommit: newer,
      workflowUrl:
        "https://github.com/${{ github.repository }}/actions/runs/${{ github.run_id }}/attempts/${{ github.run_attempt }}",
    });

    // The writer's refusal has to fail the step.
    expect(run({ RELEASE_COMMIT: "main" }).status).toBe(1);
    writeFileSync(join(workspace, "scripts/release-health.mjs"), "process.exitCode = 7;");
    expect(run().status).toBe(7);
    writeFileSync(join(workspace, "scripts/release-health.mjs"), 'process.kill(process.pid, "SIGKILL");');
    expect(run().status).toBe(1);
  });
});
