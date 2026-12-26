#!/usr/bin/env node
// Records a release that did not complete staging: names what stopped it, then lets the release's own release-health.mjs
// write the record. It imports only Node built-ins because Platform Deploy extracts this one file from the workflow's
// commit; the release in the workspace can be older.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function describeStagingAttempt(env) {
  const mode = env.RELEASE_STATE_MODE;
  // The job passed but handed over no applied release, so nothing reached staging.
  const notApplied = env.STAGING_JOB_RESULT === "success";
  const stagingResult = notApplied ? "skipped" : env.STAGING_JOB_RESULT || "unknown";
  const attempt = {
    result: stagingResult,
    phase: "staging",
    reason: notApplied ? "staging-not-applied" : `staging-${stagingResult}`,
    supersededByCommit: "",
  };
  let transitions;
  if (env.STAGING_SUPERSEDED === "true") {
    attempt.result = "skipped";
    attempt.phase = "queue";
    attempt.reason = "candidate-superseded-not-on-main-before-staging-mutation";
    attempt.supersededByCommit = env.STAGING_SUPERSEDED_BY_COMMIT ?? "";
    transitions = [
      { type: "pending", commit: attempt.supersededByCommit, mode: "automatic" },
      { type: "superseded", commit: env.RELEASE_COMMIT, supersededByCommit: attempt.supersededByCommit, mode },
    ];
  } else if (env.ACTIVE_RELEASE_COMMIT) {
    const active = { commit: env.ACTIVE_RELEASE_COMMIT, imageDigest: env.ACTIVE_IMAGE_DIGEST, mode };
    transitions = [
      { type: "active", ...active },
      { type: "failed", ...active },
    ];
  } else {
    transitions = ["candidate", "failed"].map((type) => ({ type, commit: env.RELEASE_COMMIT, mode }));
  }
  return {
    STAGING_RESULT: stagingResult,
    ...((env.CANARY_RESULT || "skipped") === "skipped" ? { CANARY_SKIPPED_REASON: attempt.reason } : {}),
    RELEASE_ATTEMPT_RESULT: attempt.result,
    RELEASE_ATTEMPT_PHASE: attempt.phase,
    RELEASE_ATTEMPT_REASON: attempt.reason,
    RELEASE_ATTEMPT_SUPERSEDED_BY_COMMIT: attempt.supersededByCommit,
    RELEASE_STATE_TRANSITIONS: JSON.stringify(transitions),
  };
}

function main(env, workspace) {
  if (!workspace) {
    console.error("Usage: staging-release-attempt.mjs <workspace>, in a Platform Deploy run");
    return 1;
  }
  const result = spawnSync(process.execPath, ["./scripts/release-health.mjs"], {
    cwd: workspace,
    env: { ...env, ...describeStagingAttempt(env) },
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  process.exitCode = main(process.env, process.argv[2]);
}
