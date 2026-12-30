#!/usr/bin/env node
// Resolves the metadata a release job records beside its outcome. The staging and production
// jobs share it, so both record the same fallbacks when GitHub cannot answer.
import { execFileSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isCommitSha, readEnv, readOption } from "./lib/cli-options.mjs";
import { collectReleaseHealthCiMetadata, formatGitHubOutput } from "./release-health-ci-metadata.mjs";
import { collectReleaseHealthGithubMetadata, formatGithubOutput } from "./release-health-github-metadata.mjs";

export async function resolveReleaseMetadata(options, dependencies) {
  const { git, now, warn, collect = collectReleaseHealthGithubMetadata } = dependencies;
  const completedAt = now()
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
  const committedAt = git(["show", "-s", "--format=%cI", options.releaseCommit]);
  let github;
  try {
    github = await collect(options);
  } catch (error) {
    warn(error instanceof Error ? error.message : String(error));
    warn("GitHub release-health metadata was unavailable; writing deterministic fallbacks.");
    github = {
      queueQueuedAt: options.sourceWorkflowCreatedAt,
      queueMergedAt: committedAt,
      queueBatchSize: 1,
      mergeSha: options.releaseCommit,
    };
  }
  const drift = productionDrift(options.releaseCommit, git);
  return [
    formatGithubOutput(github).trimEnd(),
    `completed_at=${completedAt}`,
    `committed_at=${committedAt}`,
    `drift_commits=${drift.commits}`,
    `drift_seconds=${drift.seconds}`,
    "",
  ].join("\n");
}

export async function resolveCiMetadata(options, { warn, collect = collectReleaseHealthCiMetadata }) {
  try {
    return formatGitHubOutput(await collect(options));
  } catch (error) {
    warn(error instanceof Error ? error.message : String(error));
    return formatGitHubOutput({ retryCount: 0, flakyFailureCount: 0, topFlakyJobs: [] });
  }
}

// Drift is advisory: an unreachable marker leaves the last fetched one, and a missing marker reads as none.
function productionDrift(releaseCommit, git) {
  attempt(() => git(["fetch", "origin", "refs/heads/production"]));
  if (attempt(() => git(["show-ref", "--verify", "refs/remotes/origin/production"])) === null)
    return { commits: "0", seconds: 0 };
  const epoch = (ref) => Number(git(["show", "-s", "--format=%ct", ref]));
  return {
    commits: attempt(() => git(["rev-list", "--count", `refs/remotes/origin/production..${releaseCommit}`])) ?? "0",
    seconds: Math.max(0, epoch(releaseCommit) - epoch("refs/remotes/origin/production")),
  };
}

function attempt(run) {
  try {
    return run();
  } catch {
    return null;
  }
}

async function main(argv, env = process.env) {
  const [section] = argv;
  const options = {
    repository: readOption(argv, "--repository") ?? readEnv("GITHUB_REPOSITORY", env),
    releaseCommit: readOption(argv, "--release-commit"),
    sourceWorkflowCreatedAt: readEnv("SOURCE_WORKFLOW_CREATED_AT", env),
    token: readEnv("GH_TOKEN", env) ?? readEnv("GITHUB_TOKEN", env),
    fetchImpl: globalThis.fetch,
  };
  if (!["release", "ci"].includes(section) || !isCommitSha(options.releaseCommit)) {
    console.error("Usage: release-health-metadata.mjs <release|ci> --release-commit <40-character SHA>");
    return 2;
  }
  const dependencies = {
    git: (args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim(),
    now: () => new Date(),
    warn: (message) => console.error(message),
  };
  const resolve = section === "release" ? resolveReleaseMetadata : resolveCiMetadata;
  process.stdout.write(await resolve(options, dependencies));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
