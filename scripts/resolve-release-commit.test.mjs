import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { normalizeDeliveryConclusion } from "./release-health-delivery-health.mjs";
import {
  createLatestOnlyReleaseState,
  parseResolveReleaseCommitArgs,
  reduceLatestOnlyReleaseState,
  resolveReleaseCommit,
} from "./resolve-release-commit.mjs";

const commit = "a".repeat(40);
const digest = `sha256:${"d".repeat(64)}`;

function execRecorder(responses = {}) {
  const calls = [];
  return {
    calls,
    execFile: async (command, args) => {
      calls.push({ command, args });
      const key = args.join(" ");
      const response = responses[key];
      if (response instanceof Error) {
        response.code ??= 1;
        throw response;
      }
      return { stdout: response ?? "", stderr: "" };
    },
  };
}

describe("resolve release commit", () => {
  it("uses the push SHA for push-triggered releases and writes GitHub output", async () => {
    const appended = [];
    const exec = execRecorder();
    const result = await resolveReleaseCommit(
      {
        eventName: "push",
        pushCommit: commit,
        githubOutputPath: "github-output.txt",
        gitPath: "git",
      },
      {
        execFile: exec.execFile,
        appendFile: async (path, value) => appended.push({ path, value }),
        log: () => {},
      },
    );

    expect(result.releaseCommit).toBe(commit);
    expect(exec.calls.map((call) => call.args)).toEqual([
      ["fetch", "origin", "main"],
      ["merge-base", "--is-ancestor", commit, "origin/main"],
    ]);
    expect(appended).toEqual([{ path: "github-output.txt", value: `release_commit=${commit}\n` }]);
  });

  it("resolves an input ref, verifies ancestry, checks it out, and writes GitHub env", async () => {
    const appended = [];
    const exec = execRecorder({
      "rev-parse --verify --quiet release-1^{commit}": "",
      "rev-parse release-1^{commit}": `${commit}\n`,
    });

    await resolveReleaseCommit(
      {
        releaseRef: "release-1",
        checkout: true,
        githubEnvPath: "github.env",
        gitPath: "git",
      },
      {
        execFile: exec.execFile,
        appendFile: async (path, value) => appended.push({ path, value }),
        log: () => {},
      },
    );

    expect(exec.calls.map((call) => call.args)).toEqual([
      ["fetch", "origin", "main"],
      ["fetch", "origin", "release-1"],
      ["rev-parse", "--verify", "--quiet", "release-1^{commit}"],
      ["rev-parse", "release-1^{commit}"],
      ["merge-base", "--is-ancestor", commit, "origin/main"],
      ["checkout", "--detach", commit],
    ]);
    expect(appended).toEqual([{ path: "github.env", value: `release_commit=${commit}\n` }]);
  });

  it("falls back to the origin ref when the local ref does not exist", async () => {
    const missingLocalRef = new Error("missing local ref");
    missingLocalRef.code = 1;
    const exec = execRecorder({
      "rev-parse --verify --quiet feature^{commit}": missingLocalRef,
      "rev-parse --verify --quiet origin/feature^{commit}": "",
      "rev-parse origin/feature^{commit}": `${commit}\n`,
    });

    const result = await resolveReleaseCommit(
      {
        releaseRef: "feature",
        gitPath: "git",
      },
      {
        execFile: exec.execFile,
        appendFile: async () => {},
        log: () => {},
      },
    );

    expect(result.releaseCommit).toBe(commit);
  });

  it("fails when the release ref cannot be resolved", async () => {
    const missingRef = new Error("missing ref");
    missingRef.code = 1;
    const exec = execRecorder({
      "rev-parse --verify --quiet nope^{commit}": missingRef,
      "rev-parse --verify --quiet origin/nope^{commit}": missingRef,
    });

    await expect(
      resolveReleaseCommit(
        { releaseRef: "nope", gitPath: "git" },
        {
          execFile: exec.execFile,
          appendFile: async () => {},
          log: () => {},
        },
      ),
    ).rejects.toThrow("Release ref 'nope' does not resolve to a commit.");
  });

  it("parses options from CLI flags and environment", () => {
    expect(
      parseResolveReleaseCommitArgs(["--release-ref", "main", "--checkout", "true", "--github-output", "out"], {
        GITHUB_SHA: commit,
        GITHUB_ENV: "env",
      }),
    ).toMatchObject({
      releaseRef: "main",
      checkout: true,
      githubOutputPath: "out",
      githubEnvPath: "env",
      pushCommit: commit,
    });
  });

  it("wires operational workflows through the shared resolver script", () => {
    const resolveSteps = [
      ".github/workflows/platform-production.yml",
      ".github/workflows/platform-staging-reset.yml",
      ".github/workflows/platform-staging-wake-drills.yml",
      ".github/workflows/platform-staging-route-matrix-evidence.yml",
      ".github/workflows/platform-staging-representative-commerce-state.yml",
      ".github/workflows/marketplace-provider-proof-status.yml",
      ".github/workflows/checkout-order-readiness-trace.yml",
    ].map((file) => workflowStep(readFileSync(resolve(file), "utf8"), "Resolve release commit"));

    for (const step of resolveSteps) {
      expect(step).toContain("node ./scripts/resolve-release-commit.mjs");
      expect(step).not.toContain('git fetch origin "${release_ref}" || true');
      expect(step).not.toContain('git merge-base --is-ancestor "$release_commit" origin/main');
      expect(step).not.toContain('git checkout --detach "$release_commit"');
    }

    const platformWorkflow = parse(readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8"));
    const platformResolver = platformWorkflow.jobs["resolve-release"].steps.find((step) => step.id === "release");
    expect(platformResolver.env.RELEASE_REF).toBe("${{ inputs.release_ref }}");
    expect(
      platformResolver.run
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim()),
    ).toEqual([
      "set -euo pipefail",
      "node ./scripts/resolve-release-commit.mjs \\",
      '--event-name "$GITHUB_EVENT_NAME" \\',
      '--release-ref "$RELEASE_REF" \\',
      '--github-output "$GITHUB_OUTPUT"',
    ]);
    expect(resolveSteps[1]).toContain('--github-output "$GITHUB_OUTPUT"');
    expect(resolveSteps[5]).toContain('--github-env "$GITHUB_ENV"');
    for (const step of resolveSteps.slice(2)) {
      expect(step).toContain("--checkout true");
    }
  });

  it("dispatches and reads only inputs that Platform Deploy declares", () => {
    const source = readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8");
    const declared = Object.keys(parse(source).on.workflow_dispatch.inputs);
    // An undeclared input reads as empty, so a guard on one would pass without checking anything.
    const read = new Set([...source.matchAll(/\binputs\.([a-z_]+)/g)].map(([, name]) => name));
    expect([...read].filter((name) => !declared.includes(name))).toEqual([]);

    const dispatcher = parse(readFileSync(resolve(".github/workflows/platform-release-candidate.yml"), "utf8"));
    const { run } = dispatcher.jobs["dispatch-release-candidate"].steps.find(
      ({ name }) => name === "Dispatch automatic release",
    );
    const passed = [...run.matchAll(/--field ([a-z_]+)=/g)].map(([, name]) => name);
    expect(passed).toEqual(["release_ref", "dispatch_source", "dispatch_run_id", "dispatch_attempt"]);
    expect(passed.filter((name) => !declared.includes(name))).toEqual([]);

    // The retired App Platform plan ran outside the release group. Undeclared, a dispatch naming it is invalid.
    expect(declared).not.toContain("decommission_plan_only");
  });

  it("coalesces waiting pushes without cancelling active dispatch or promotion", () => {
    const workflow = readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8");
    const dispatcherWorkflow = readFileSync(resolve(".github/workflows/platform-release-candidate.yml"), "utf8");
    const dispatcher = workflowJob(dispatcherWorkflow, "dispatch-release-candidate");
    const staging = workflowJob(workflow, "deploy-staging");
    const production = workflowJob(workflow, "deploy-production");

    expect(parse(workflow).concurrency).toEqual({ group: "platform-registry-mutation", "cancel-in-progress": false });
    expect(dispatcherWorkflow).toContain("name: Platform Release Candidate Dispatch");
    expect(parse(dispatcherWorkflow).jobs["dispatch-release-candidate"].concurrency).toEqual({
      group: "platform-release-candidate",
      "cancel-in-progress": false,
    });
    expect(dispatcher).toContain("actions: write");
    expect(dispatcher).toContain("gh workflow run platform-production.yml");
    expect(dispatcher).toContain("--field dispatch_source=automatic");
    expect(dispatcher).toContain('--field dispatch_run_id="${{ github.run_id }}"');
    expect(dispatcher).toContain('--field dispatch_attempt="${{ github.run_attempt }}"');
    expect(parse(workflow).jobs["resolve-release"].if).toMatch(/^github\.event_name == 'workflow_dispatch' &&/);

    const activationIndex = staging.indexOf("- name: Activate immutable release before staging mutation");
    const firstMutationIndex = staging.indexOf("- name: Terraform apply staging environment DNS");
    expect(activationIndex).toBeGreaterThan(-1);
    expect(activationIndex).toBeLessThan(firstMutationIndex);
    expect(staging).toContain("RELEASE_IMAGE_DIGEST: ${{ needs.build-image.outputs.platform_image_digest }}");
    expect(staging).not.toContain("Re-check release freshness before staging verification");
    expect(production).not.toContain("Confirm automatic deploy is latest main");
    expect(production).toContain(
      "TF_VAR_platform_image_digest: ${{ needs.deploy-staging.outputs.platform_image_digest }}",
    );
    const markerStep = workflowStep(production, "Mark production release");
    expect(markerStep).toContain("node ./scripts/production-release-marker.mjs publish");
    expect(markerStep).toContain("RELEASE_COMMIT: ${{ needs.resolve-release.outputs.release_commit }}");
    expect(markerStep).toContain("RELEASE_IMAGE: ${{ steps.image.outputs.image }}");
    expect(markerStep).toContain("RELEASE_IMAGE_DIGEST: ${{ steps.image.outputs.digest }}");
    expect(readFileSync(resolve("scripts/production-release-marker.mjs"), "utf8")).toMatch(
      /"docker",\s*\["buildx",\s*"imagetools",\s*"create",\s*"--tag",\s*image,\s*`\$\{identity\.image\}@\$\{identity\.digest\}`\]/,
    );
    expect(production).toContain("group: platform-deploy-production");
    expect(production).toContain("cancel-in-progress: false");
    expect(production).toContain("- name: Resolve terminal release state");
  });

  it("dispatches the admitted SHA across new merges, never a stale start or an unverified lineage", () => {
    const workflow = parse(readFileSync(resolve(".github/workflows/platform-release-candidate.yml"), "utf8"));
    const [, admission, guard, , dispatch] = workflow.jobs["dispatch-release-candidate"].steps;
    expect(admission).toMatchObject({ id: "candidate", env: { RELEASE_COMMIT: "${{ github.sha }}" } });
    expect(guard).toMatchObject({
      id: "guard",
      name: "Known Failure Guard",
      if: "steps.candidate.outputs.admitted == 'true'",
    });
    expect(guard.run).toContain('--candidate-sha "${{ github.sha }}"');
    expect(dispatch).toMatchObject({
      if: "steps.guard.outcome == 'success'",
      env: { RELEASE_COMMIT: "${{ github.sha }}" },
    });

    const bash =
      process.platform === "win32"
        ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
        : "bash";
    const root = mkdtempSync(resolve(tmpdir(), "release-dispatch-"));
    const newer = "b".repeat(40);
    try {
      const run = (step, tip, fetchStatus = 0, ancestryStatus = 0) => {
        const script = `
          git() {
            case "$1" in
              fetch) [[ "$*" == "fetch origin main" ]] || exit 91; return "$FETCH_STATUS";;
              rev-parse) [[ "$2" == FETCH_HEAD ]] || exit 92; echo "$TIP";;
              merge-base) [[ "$*" == "merge-base --is-ancestor $RELEASE_COMMIT $TIP" ]] || exit 93; return "$ANCESTRY_STATUS";;
              *) exit 94;;
            esac
          }
          gh() { echo "called: $*"; }
          : > output
          ${step.run.replaceAll(/\$\{\{ github\.[^}]+\}\}/g, "fixture")}`;
        const result = spawnSync(bash, ["-c", script], {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            RELEASE_COMMIT: commit,
            TIP: tip,
            FETCH_STATUS: String(fetchStatus),
            ANCESTRY_STATUS: String(ancestryStatus),
            GITHUB_STEP_SUMMARY: "summary",
            GITHUB_OUTPUT: "output",
          },
        });
        return {
          status: result.status,
          output: readFileSync(resolve(root, "output"), "utf8").trim(),
          calls: result.stdout.split(/\r?\n/).filter((line) => line.startsWith("called:")),
        };
      };
      expect(run(admission, newer)).toEqual({ status: 0, output: "", calls: [] });
      expect(run(admission, commit, 9)).toEqual({ status: 9, output: "", calls: [] });
      expect(run(admission, commit)).toEqual({ status: 0, output: "admitted=true", calls: [] });
      for (const tip of [commit, newer]) {
        expect(run(dispatch, tip)).toEqual({
          status: 0,
          output: "",
          calls: [
            expect.stringContaining(
              `workflow run platform-production.yml --repo fixture --ref main --field release_ref=${commit} `,
            ),
          ],
        });
      }
      for (const [fetch, ancestry] of [
        [9, 0],
        [0, 1],
        [0, 128],
      ]) {
        expect(run(dispatch, newer, fetch, ancestry)).toEqual({ status: fetch || ancestry, output: "", calls: [] });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("has exactly one main-push dispatcher and one workflow-dispatch release root", () => {
    const dispatcher = readFileSync(resolve(".github/workflows/platform-release-candidate.yml"), "utf8");
    const deploy = readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8");

    expect(dispatcher.match(/^  push:$/gm)).toHaveLength(1);
    expect(dispatcher).not.toContain("workflow_dispatch:");
    expect(deploy).not.toMatch(/^  push:$/m);
    expect(deploy.match(/^  workflow_dispatch:$/gm)).toHaveLength(1);
    expect(deploy).not.toContain("dispatch-release-candidate:");
  });

  it("records only removed-lineage candidates as superseded, not as pending-run coalescing", () => {
    const workflow = readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8");
    const stagingHealth = workflowJob(workflow, "record-staging-release-health");
    expect(stagingHealth).toContain('if [ "${STAGING_SUPERSEDED:-}" = "true" ]; then');
    const supersededReason = "candidate-superseded-not-on-main-before-staging-mutation";
    expect(stagingHealth).toContain(`attempt_reason="${supersededReason}"`);
    expect(normalizeDeliveryConclusion({ conclusion: "skipped", reason: supersededReason })).toBe(
      "intentional-superseded/coalesced",
    );
    expect(stagingHealth).toContain('{type:"superseded", commit:$commit, supersededByCommit:$pending, mode:$mode}');
    expect(stagingHealth).not.toContain('{type:"coalesced", commit:$commit');
    expect(stagingHealth).toContain('{type:"active", commit:$commit, imageDigest:$digest, mode:$mode}');
    const incident = workflowStep(workflow, "Classify deploy outcome");
    expect(incident).toContain("STAGING_SUPERSEDED: ${{ needs.deploy-staging.outputs.superseded || 'false' }}");
    expect(parse(workflow).jobs["deploy-production"].if.split(" && ")).toEqual([
      "needs.deploy-staging.outputs.deployed == 'true'",
      "needs.deploy-staging.outputs.corten_admin_image != ''",
      "needs.deploy-staging.outputs.corten_marketplace_image != ''",
      "needs.deploy-staging.outputs.corten_public_image != ''",
    ]);
  });
});

describe("latest-only release state", () => {
  it("keeps one immutable active release and coalesces ten rapid merges to the latest pending commit", () => {
    const commits = Array.from({ length: 10 }, (_, index) => (index + 1).toString(16).repeat(40));
    const events = [
      { type: "candidate", commit: commits[0], mode: "automatic" },
      { type: "activate", commit: commits[0], imageDigest: digest },
      ...commits.slice(1).map((candidateCommit) => ({
        type: "candidate",
        commit: candidateCommit,
        mode: "automatic",
      })),
    ];

    const state = reduceLatestOnlyReleaseState(events);

    expect(state.active).toEqual({ commit: commits[0], imageDigest: digest, mode: "automatic" });
    expect(state.pending).toEqual({ commit: commits[9], mode: "automatic" });
    expect(state.coalescedCount).toBe(8);
    expect(state.transitions.filter(({ type }) => type === "pending")).toHaveLength(9);
  });

  it("requires production promotion to use the staging-activated commit and image digest", () => {
    const active = reduceLatestOnlyReleaseState([
      { type: "candidate", commit, mode: "automatic" },
      { type: "activate", commit, imageDigest: digest },
    ]);

    expect(() =>
      reduceLatestOnlyReleaseState(
        [{ type: "terminal", outcome: "promoted", commit: "b".repeat(40), imageDigest: digest }],
        active,
      ),
    ).toThrow("terminal release commit must match");
    expect(() =>
      reduceLatestOnlyReleaseState(
        [{ type: "terminal", outcome: "promoted", commit, imageDigest: `sha256:${"e".repeat(64)}` }],
        active,
      ),
    ).toThrow("terminal image digest must match");

    const promoted = reduceLatestOnlyReleaseState(
      [{ type: "terminal", outcome: "promoted", commit, imageDigest: digest }],
      active,
    );
    expect(promoted.active).toBeNull();
    expect(promoted.transitions.at(-1)).toEqual({ type: "promoted", commit, imageDigest: digest, mode: "automatic" });
  });

  it("does not start a pending release until failure or rollback handling reaches a terminal outcome", () => {
    const pendingCommit = "b".repeat(40);
    const active = reduceLatestOnlyReleaseState([
      { type: "candidate", commit, mode: "automatic" },
      { type: "activate", imageDigest: digest },
      { type: "candidate", commit: pendingCommit, mode: "automatic" },
    ]);

    expect(active.active?.commit).toBe(commit);
    expect(active.candidate).toBeNull();
    expect(active.pending?.commit).toBe(pendingCommit);

    const failed = reduceLatestOnlyReleaseState([{ type: "terminal", outcome: "failed" }], active);
    expect(failed.active).toBeNull();
    expect(failed.candidate?.commit).toBe(pendingCommit);
    expect(failed.pending).toBeNull();

    const retried = reduceLatestOnlyReleaseState(
      [{ type: "activate", imageDigest: `sha256:${"f".repeat(64)}` }],
      failed,
    );
    expect(retried.active?.commit).toBe(pendingCommit);
  });

  it("gives the immutable active release precedence over newer manual, recovery, and emergency requests", () => {
    const manualCommit = "b".repeat(40);
    const recoveryCommit = "c".repeat(40);
    const emergencyCommit = "d".repeat(40);
    const state = reduceLatestOnlyReleaseState([
      { type: "candidate", commit, mode: "automatic" },
      { type: "activate", imageDigest: digest },
      { type: "candidate", commit: manualCommit, mode: "manual" },
      { type: "candidate", commit: recoveryCommit, mode: "recovery" },
      { type: "candidate", commit: emergencyCommit, mode: "emergency" },
    ]);

    expect(state.active).toEqual({ commit, imageDigest: digest, mode: "automatic" });
    expect(state.pending).toEqual({ commit: emergencyCommit, mode: "emergency" });
    expect(state.coalescedCount).toBe(2);
  });

  it("uses latest-only pending precedence regardless of automatic, manual, recovery, or emergency trigger type", () => {
    const state = reduceLatestOnlyReleaseState([
      { type: "candidate", commit, mode: "automatic" },
      { type: "activate", imageDigest: digest },
      { type: "candidate", commit: "b".repeat(40), mode: "emergency" },
      { type: "candidate", commit: "c".repeat(40), mode: "manual" },
      { type: "candidate", commit: "d".repeat(40), mode: "recovery" },
      { type: "candidate", commit: "e".repeat(40), mode: "automatic" },
    ]);

    expect(state.active?.commit).toBe(commit);
    expect(state.pending).toEqual({ commit: "e".repeat(40), mode: "automatic" });
    expect(state.coalescedCount).toBe(3);
  });

  it("starts from an explicit empty state", () => {
    expect(createLatestOnlyReleaseState()).toEqual({
      candidate: null,
      active: null,
      pending: null,
      coalescedCount: 0,
      transitions: [],
    });
  });
});

function workflowStep(source, stepName) {
  const start = source.indexOf(`- name: ${stepName}`);
  expect(start).not.toBe(-1);
  const next = source.indexOf("\n      - name:", start + 1);
  return next === -1 ? source.slice(start) : source.slice(start, next);
}

function workflowJob(source, jobName) {
  const start = source.indexOf(`  ${jobName}:`);
  expect(start).not.toBe(-1);
  const remaining = source.slice(start + `  ${jobName}:`.length);
  const nextOffset = remaining.search(/\n  [a-zA-Z0-9_-]+:\r?\n/);
  return nextOffset === -1 ? source.slice(start) : source.slice(start, start + `  ${jobName}:`.length + nextOffset);
}
