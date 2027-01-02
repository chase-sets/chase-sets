#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { apiLimit, githubRequest } from "./github-api-limit.mjs";
import { waitForOperatorRelease } from "./wait-for-operator-release.mjs";

export async function dispatchAutomaticRelease({ limit = apiLimit(), waitForOperator = waitForOperatorRelease } = {}) {
  const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, RELEASE_COMMIT } = process.env;
  if (!/^[0-9a-f]{40}$/.test(RELEASE_COMMIT ?? "")) throw new Error("RELEASE_COMMIT must be a commit SHA.");
  const operatorDeadline = Date.now() + 90 * 60_000;

  /** GitHub did not carry out a request that the limit refused. Any other failure can have started a release. */
  const mayDispatchAgain = async (response) => {
    if (!(await limit(response))) return false;
    // Dispatching cancels a run that waits for the release group, and an operator can have queued one meanwhile.
    const { outcome } = await waitForOperator({
      repository: GITHUB_REPOSITORY,
      read: async (path) => (await githubRequest(path, { limit })).json(),
      limitMs: Math.max(operatorDeadline - Date.now(), 0),
    });
    if (outcome === "clear") return true;
    const reason = outcome === "unknown" ? "GitHub did not say whether an operator run waits" : "an operator run waits";
    throw new Error(
      `GitHub's API limit refused this release, and it was not dispatched again: ${reason}. The next push to main releases this commit too.`,
    );
  };

  await githubRequest(`repos/${GITHUB_REPOSITORY}/actions/workflows/platform-production.yml/dispatches`, {
    method: "POST",
    body: {
      ref: "main",
      inputs: {
        release_ref: RELEASE_COMMIT,
        dispatch_source: "automatic",
        dispatch_run_id: GITHUB_RUN_ID,
        dispatch_attempt: GITHUB_RUN_ATTEMPT,
      },
    },
    limit: mayDispatchAgain,
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]))
  await dispatchAutomaticRelease();
