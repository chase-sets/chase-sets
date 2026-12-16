import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

function github(args) {
  return execFileSync("gh", args, { encoding: "utf8", timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
}

// Only a hint for the closed-PR worker. It verifies the PR and head again under
// the deploy lock. Ambiguous merges and missing evidence stay with the sweep.
export function requestMergedPreviewCleanup(repository, sha, gh = github) {
  const get = (path) => JSON.parse(gh(["api", "--method", "GET", `repos/${repository}/${path}`]));
  const pulls = get(`commits/${sha}/pulls`);
  if (pulls.length !== 1) return;
  const [pr] = pulls;
  if (
    pr.state !== "closed" ||
    !pr.merged_at ||
    pr.merge_commit_sha !== sha ||
    pr.base?.ref !== "main" ||
    pr.base.repo?.full_name !== repository ||
    pr.head?.repo?.full_name !== repository ||
    !Number.isSafeInteger(pr.number) ||
    pr.number < 1 ||
    typeof pr.head.sha !== "string" ||
    !/^(?!0{40}$)[0-9a-f]{40}$/.test(pr.head.sha)
  )
    return;

  const head = pr.head.sha;
  const {
    workflow_runs: [run],
  } = get(`actions/workflows/platform-pr.yml/runs?event=pull_request&head_sha=${head}&per_page=1`);
  if (
    run?.head_sha !== head ||
    run.head_repository?.full_name !== repository ||
    run.event !== "pull_request" ||
    run.conclusion !== "success" ||
    !Number.isSafeInteger(run.id) ||
    run.id < 1
  )
    return;
  const { jobs } = get(`actions/runs/${run.id}/jobs?per_page=100`);
  const deploy = jobs.find((job) => job.name === "Deploy Preview and Smoke" && job.conclusion === "success");
  if (!deploy) return;
  // GitHub can clear the linked PRs after merge. A head SHA can be shared,
  // so require the exact namespace's confirmation even when a link survives.
  if (
    Array.isArray(run.pull_requests) &&
    (run.pull_requests.length === 0 ||
      (run.pull_requests.length === 1 && run.pull_requests[0]?.number === pr.number)) &&
    deploy.steps?.some(
      (step) => step.name === `Confirm smoke-only preview released (pr-${pr.number})` && step.conclusion === "success",
    )
  )
    return;

  gh([
    "workflow",
    "run",
    "platform-preview-cleanup.yml",
    "--repo",
    repository,
    "--ref",
    "main",
    "-f",
    `pr_number=${pr.number}`,
    "-f",
    "closed_pr_recheck=true",
    "-f",
    `expected_pr_head=${head}`,
  ]);
  console.log(`Requested closed-preview recheck for pr-${pr.number}.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    requestMergedPreviewCleanup(process.env.GITHUB_REPOSITORY, process.env.GITHUB_SHA);
  } catch {
    console.error("Merged preview cleanup could not be confirmed. Leave reconciliation to the scheduled sweep.");
    process.exitCode = 1;
  }
}
