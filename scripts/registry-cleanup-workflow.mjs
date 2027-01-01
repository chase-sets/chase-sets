// The steps of platform-registry-cleanup.yml around the cleanup itself: whether a release holds the registry, the
// record of a cleanup that did not run, and the run summary.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import process from "node:process";

import {
  DIGITALOCEAN_REGISTRY_CLEANUP_VERSION,
  parseDigitalOceanRegistryCleanupArgs,
} from "./digitalocean-registry-cleanup.mjs";
import { writeJsonRecord } from "./lib/output-file.mjs";

// Scan in release order to reduce gaps between stages.
// A merge group writes no image, but a release follows it and would wait for the registry while a cleanup runs.
const releaseWorkflows = [
  { workflow: "platform-pr.yml", event: "merge_group" },
  { workflow: "platform-release-candidate.yml", event: "push" },
  { workflow: "platform-production.yml" },
  { workflow: "platform-staging-reset.yml" },
];
const activeStatuses = ["queued", "in_progress", "waiting", "requested", "pending"];

function readGitHub(path) {
  const result = spawnSync("gh", ["api", path], { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 });
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || `gh api ${path} failed`);
  }
  return JSON.parse(result.stdout);
}

function findReleaseRuns({ repository, currentRunId }) {
  const runs = [];
  for (const { workflow, event } of releaseWorkflows) {
    for (const status of activeStatuses) {
      const query = new URLSearchParams({ status, per_page: "100" });
      if (event) query.set("event", event);
      const response = readGitHub(`repos/${repository}/actions/workflows/${workflow}/runs?${query}`);
      // An answer without a list is not an empty lane: a cleanup would then run beside a release.
      if (!Array.isArray(response?.workflow_runs)) {
        throw new Error(`GitHub did not list the ${status} runs of ${workflow}.`);
      }
      for (const run of response.workflow_runs) {
        if (String(run.id) === currentRunId) continue;
        runs.push({
          workflow,
          id: run.id,
          status: run.status,
          event: run.event,
          headSha: run.head_sha,
          url: run.html_url,
        });
      }
    }
  }
  return runs;
}

// Every field the cleanup's own record has, for a cleanup that deleted nothing.
function recordWithoutCleanup(options, outcome) {
  return {
    schemaVersion: DIGITALOCEAN_REGISTRY_CLEANUP_VERSION,
    checkedAt: options.checkedAt,
    mode: options.dryRun ? "dry-run" : "apply",
    requestedMode: options.requestedDryRun ? "dry-run" : "apply",
    repository: options.repository,
    registry: options.registry,
    retentionDays: options.retentionDays,
    retainRecentShaTreeTags: options.retainRecentShaTreeTags,
    protectedTags: [],
    protectedDigests: [],
    retainedRecentShaTreeTags: [],
    selectedDeletionTags: [],
    deletedTags: [],
    failedTags: [],
    ...outcome,
  };
}

async function checkDeployLane(options, recordPath) {
  const blockers = findReleaseRuns({
    repository: process.env.GITHUB_REPOSITORY,
    currentRunId: String(process.env.GITHUB_RUN_ID),
  });
  if (blockers.length === 0) {
    appendFileSync(process.env.GITHUB_OUTPUT, "deferred=false\n");
    console.log("No queued or active platform release work found.");
    return;
  }

  const deferred = recordWithoutCleanup(options, {
    garbageCollection: { status: "skipped", reason: "deploy-lane-active" },
    result: "deferred",
    deployLaneBlockers: blockers,
    errors: [],
  });
  await writeJsonRecord(recordPath, deferred);
  appendFileSync(process.env.GITHUB_OUTPUT, "deferred=true\n");
  console.log(`Deferring registry cleanup because ${blockers.length} platform release run(s) are queued or active.`);
}

async function recordCancelled(options, recordPath) {
  // A cleanup that got far enough to write its own record knows more than this one.
  if (existsSync(recordPath)) return;
  const cancelled = recordWithoutCleanup(options, {
    garbageCollection: { status: "cancelled", reason: "workflow-cancelled", errors: [] },
    result: "failure",
    errors: ["Registry cleanup workflow was cancelled before terminal GC observation."],
  });
  await writeJsonRecord(recordPath, cancelled);
}

function summarize(record) {
  const lines = [
    "## DigitalOcean Registry Cleanup",
    "",
    `- Result: ${record.result}`,
    `- Mode: ${record.mode}`,
    `- Retained SHA/tree tags: ${record.retainedRecentShaTreeTags?.length ?? 0}/${record.retainRecentShaTreeTags ?? "unknown"}`,
    `- Explicitly protected tags: ${record.protectedTags?.length ?? 0}`,
    `- Explicitly protected digests: ${record.protectedDigests?.length ?? 0}`,
    `- Cleanup candidates: ${record.selectedDeletionTags?.length ?? 0}`,
    `- Deleted tags: ${record.deletedTags?.length ?? 0}`,
    `- Failed deletes: ${record.failedTags?.length ?? 0}`,
    `- Garbage collection: ${record.garbageCollection?.status ?? "unknown"}/${record.garbageCollection?.reason ?? "unknown"}`,
  ];
  if (record.deployLaneBlockers?.length) {
    lines.push("", "### Deploy lane blockers");
    for (const run of record.deployLaneBlockers) {
      lines.push(`- ${run.workflow} #${run.id}: ${run.status} (${run.url})`);
    }
  }
  if (record.errors?.length) {
    lines.push("", "### Errors", ...record.errors.map((error) => `- ${error}`));
  }
  return lines.join("\n");
}

function printSummary(recordPath) {
  if (!existsSync(recordPath)) {
    console.log("No registry cleanup record was written.");
    process.exitCode = 1;
    return;
  }
  console.log(summarize(JSON.parse(readFileSync(recordPath, "utf8"))));
}

const [command, recordPath, ...args] = process.argv.slice(2);
if (!recordPath || recordPath.startsWith("--")) throw new Error("A registry cleanup record path is required.");
if (command === "check-deploy-lane") {
  await checkDeployLane(parseDigitalOceanRegistryCleanupArgs(args), recordPath);
} else if (command === "record-cancelled") {
  await recordCancelled(parseDigitalOceanRegistryCleanupArgs(args), recordPath);
} else if (command === "summary") {
  printSummary(recordPath);
} else {
  throw new Error(`Unknown registry cleanup workflow command: ${command}`);
}
