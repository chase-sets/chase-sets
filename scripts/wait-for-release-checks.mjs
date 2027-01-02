#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { API_LIMIT_WINDOW_MS, apiLimit } from "./github-api-limit.mjs";
import { isCommitSha, readEnv, readOption } from "./lib/cli-options.mjs";

const REQUIRED_CHECK = "PR Required";
const WAIT_SECONDS = 1_800;
const POLL_SECONDS = 30;

// One JSON object per line, because `gh --paginate` applies --jq to each page separately.
function readCheckRuns(repository, commit) {
  const output = execFileSync(
    "gh",
    [
      "api",
      "--paginate",
      `repos/${repository}/commits/${commit}/check-runs?per_page=100`,
      "--jq",
      ".check_runs[] | {name, status, conclusion, html_url} | tojson",
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] },
  );
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

// A commit can carry several runs of the check. One success is enough; without one, a finished run
// that did not succeed refuses the release at once. A failed read refuses it too, unless GitHub's API limit
// explains it: then this waits for the limit, and that time does not count as waiting for the check.
export async function waitForReleaseChecks({ repository, commit }, dependencies = {}) {
  const read = dependencies.readCheckRuns ?? readCheckRuns;
  const wait = dependencies.sleep ?? sleep;
  const now = dependencies.now ?? (() => performance.now());
  const log = dependencies.log ?? console.log;

  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "")) throw new Error("A repository in owner/name form is required.");
  if (!isCommitSha(commit)) throw new Error("A 40-character release commit SHA is required.");

  const limit = dependencies.limit ?? apiLimit({ limitMs: WAIT_SECONDS * 1_000 + API_LIMIT_WINDOW_MS });
  let deadline = now() + WAIT_SECONDS * 1_000;
  for (;;) {
    const readAt = now();
    const runs = await limit.retry(() => read(repository, commit));
    deadline += now() - readAt;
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
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
