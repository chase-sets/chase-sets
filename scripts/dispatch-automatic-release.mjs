#!/usr/bin/env node
import { githubRequest } from "./github-api-limit.mjs";

const { RELEASE_COMMIT, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env;
if (!/^[0-9a-f]{40}$/.test(RELEASE_COMMIT ?? "")) throw new Error("RELEASE_COMMIT must be a commit SHA.");
await githubRequest("actions/workflows/platform-production.yml/dispatches", {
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
});
