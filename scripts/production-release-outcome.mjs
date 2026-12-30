#!/usr/bin/env node
// Names how a production release ended and which newer commits on main it left waiting, for the release's health record.
// It imports only Node built-ins because Platform Deploy extracts this one file from the workflow's commit; the release
// in the workspace can be older.
import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function describeProductionOutcome(env, waiting) {
  const mode = env.RELEASE_STATE_MODE;
  const release = { commit: env.RELEASE_COMMIT, imageDigest: env.RELEASE_IMAGE_DIGEST };
  let outcome = { type: "failed", ...release };
  // A completed rollback decides the outcome even when the marker had already moved.
  if (env.PRODUCTION_ROLLBACK_RESULT === "success") {
    outcome = {
      type: "rolled-back",
      commit: env.ROLLBACK_TARGET_COMMIT,
      imageDigest: env.ROLLBACK_OBSERVED_DIGEST,
    };
  } else if (env.PRODUCTION_MARKER_UPDATED === "true") {
    outcome = { type: "promoted", ...release };
  }
  return [
    { type: "active", ...release, mode },
    ...(waiting
      ? [
          { type: "pending", commit: waiting.commit, mode: "automatic" },
          { type: "coalesced", commit: waiting.commit, count: waiting.count },
        ]
      : []),
    { ...outcome, mode },
  ];
}

function readWaitingCommits(release, workspace) {
  const git = (...args) =>
    execFileSync("git", args, { cwd: workspace, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
  git("fetch", "origin", "refs/heads/main");
  const commit = git("rev-parse", "refs/remotes/origin/main");
  if (commit === release) return undefined;
  return { commit, count: Number(git("rev-list", "--count", `${release}..${commit}`)) };
}

function main(env, workspace) {
  if (!workspace || !env.GITHUB_OUTPUT) {
    console.error("Usage: production-release-outcome.mjs <workspace>, in a Platform Deploy run");
    return 1;
  }
  // Only automatic releases pass over commits; a dispatched release says nothing about the ones after it.
  const waiting = env.AUTOMATIC_RELEASE === "true" ? readWaitingCommits(env.RELEASE_COMMIT, workspace) : undefined;
  const transitions = describeProductionOutcome(env, waiting);
  appendFileSync(env.GITHUB_OUTPUT, `transitions=${JSON.stringify(transitions)}\n`);
  console.log(
    `Terminal release outcome: ${transitions.at(-1).type}; pending latest: ${waiting?.commit ?? "none"}; coalesced commits: ${waiting?.count ?? 0}.`,
  );
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  process.exitCode = main(process.env, process.argv[2]);
}
