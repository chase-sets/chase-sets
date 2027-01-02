#!/usr/bin/env node
import { realpathSync } from "node:fs";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { apiLimit, githubRequest } from "./github-api-limit.mjs";
import { isCommitSha, readEnv, readOption } from "./lib/cli-options.mjs";

const REQUIRED_CHECK = "PR Required";
const WAIT_SECONDS = 1_800;
const POLL_SECONDS = 30;

async function readCheckRuns(repository, commit, limit) {
  const runs = [];
  for (let page = 1; ; page += 1) {
    const path = `repos/${repository}/commits/${commit}/check-runs?per_page=100&page=${page}`;
    const response = await githubRequest(path, { limit });
    const { total_count: total, check_runs: found } = await response.json();
    runs.push(...found);
    if (found.length === 0 || runs.length >= total) return runs;
  }
}

// A commit can carry several runs of the check. One success is enough; without one, a finished run
// that did not succeed refuses the release at once. A failed read refuses it too.
// `waitForApiLimit` also waits out a used-up API limit, on top of the time the check gets.
export async function waitForReleaseChecks({ repository, commit, waitForApiLimit = false }, dependencies = {}) {
  const read = dependencies.readCheckRuns ?? readCheckRuns;
  const wait = dependencies.sleep ?? sleep;
  const now = dependencies.now ?? (() => performance.now());
  const log = dependencies.log ?? console.log;

  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "")) throw new Error("A repository in owner/name form is required.");
  if (!isCommitSha(commit)) throw new Error("A 40-character release commit SHA is required.");

  let deadline = now() + WAIT_SECONDS * 1_000;
  const waitLonger = async (ms) => {
    await wait(ms);
    deadline += ms;
  };
  const limit = waitForApiLimit ? apiLimit({ sleep: waitLonger, log }) : undefined;
  for (;;) {
    const runs = await read(repository, commit, limit);
    const completed = runs.filter((run) => run.name === REQUIRED_CHECK && run.status === "completed");
    const passed = completed.find((run) => run.conclusion === "success");
    if (passed) {
      log(`Validated ${REQUIRED_CHECK}: ${passed.html_url}`);
      return;
    }
    if (completed.length > 0) {
      throw new Error(
        `Release commit ${commit} has a completed non-success '${REQUIRED_CHECK}' check: ${completed[0].html_url}`,
      );
    }
    if (now() >= deadline) throw new Error(`Timed out waiting for '${REQUIRED_CHECK}' on ${commit}.`);
    log(`Waiting for '${REQUIRED_CHECK}' on ${commit}...`);
    await wait(POLL_SECONDS * 1_000);
  }
}

// Without the real path, a call through a symlink would check nothing and still exit 0.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    await waitForReleaseChecks({
      repository: readEnv("GITHUB_REPOSITORY"),
      commit: readOption(process.argv.slice(2), "--release-commit"),
      waitForApiLimit: process.argv.includes("--wait-for-api-limit"),
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
