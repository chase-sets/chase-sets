#!/usr/bin/env node
import { apiLimit, githubRequest } from "./github-api-limit.mjs";
import { main as letOperatorRunStart } from "./wait-for-operator-release.mjs";

const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, RELEASE_COMMIT } = process.env;
if (!/^[0-9a-f]{40}$/.test(RELEASE_COMMIT ?? "")) throw new Error("RELEASE_COMMIT must be a commit SHA.");

const limit = apiLimit();
const operatorDeadline = Date.now() + 90 * 60_000;

/** GitHub did not carry out a request that the limit refused. Any other failure can have started a release. */
async function mayDispatchAgain(response) {
  if (!(await limit(response))) return false;
  // Dispatching cancels a run that waits for the release group, and an operator can have queued one meanwhile.
  await letOperatorRunStart({
    read: async (path) => (await githubRequest(path, { limit })).json(),
    limitMs: Math.max(operatorDeadline - Date.now(), 0),
  });
  return true;
}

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
