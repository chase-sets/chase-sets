#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { apiLimit } from "./github-api-limit.mjs";
import { isCommitSha, readEnv, readOption } from "./lib/cli-options.mjs";

export const RELEASE_DISPATCH_SOURCES = Object.freeze(["automatic", "manual", "recovery", "emergency"]);

const STAGING_RECOVERY_TITLE = "Platform Deploy (staging recovery only)";
const STAGING_RECOVERY_VALIDATION = "Validate staging-only recovery request";
const FULL_RELEASE_JOBS = new Set([
  "Preflight Deployment Contract (production)",
  "Reconcile Managed Postgres CA (production)",
  "Reconcile Production Marker Only",
  "Deploy Production",
  "Dispatch Ephemeral Verification",
  "Notify Production Deploy Incident",
  "Notify Production Rollback Incident",
  "Close Resolved Production Deploy Incidents",
]);

export function platformDeployRunScope(run, jobs = run.jobs ?? []) {
  // The checked-in run-name is a fixed enum, not dispatch text. It exists even
  // when the run is cancelled before GitHub can report any jobs or steps.
  if (
    run.name !== "Platform Deploy" ||
    run.path !== ".github/workflows/platform-production.yml" ||
    run.event !== "workflow_dispatch" ||
    run.head_branch !== "main"
  )
    return "unknown";
  const validation = jobs
    .filter((job) => job.name === "Resolve Release")
    .flatMap((job) => job.steps ?? [])
    .filter((step) => step.name === STAGING_RECOVERY_VALIDATION);
  if (run.display_title === "Platform Deploy") {
    return validation.every((step) => step.conclusion === "skipped") ? "full" : "unknown";
  }
  if (
    run.display_title === STAGING_RECOVERY_TITLE &&
    !jobs.some((job) => FULL_RELEASE_JOBS.has(job.name) && job.conclusion !== "skipped")
  )
    return "staging-only";
  return "unknown";
}

export function currentPlatformDeployJobs(run, jobs = run.jobs ?? []) {
  if (!Number.isSafeInteger(run.id) || run.id < 1 || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1)
    return [];
  return jobs.filter((job) => job.run_id === run.id && job.run_attempt === run.run_attempt);
}

export function stagingRecoveryEvidence(run, jobs) {
  const currentJobs = currentPlatformDeployJobs(run, jobs);
  const stages = currentJobs.filter((job) => job.name === "Deploy Staging");
  if (stages.length !== 1) return null;
  const job = stages[0];
  if (!job.conclusion || job.conclusion === "skipped") return null;
  const resolves = currentJobs.filter((job) => job.name === "Resolve Release");
  const validation = (resolves[0]?.steps ?? []).filter((step) => step.name === STAGING_RECOVERY_VALIDATION);
  const resolver =
    resolves.length === 1 &&
    resolves[0].conclusion === "success" &&
    validation.length === 1 &&
    validation[0].conclusion === "success"
      ? resolves[0]
      : null;
  // A partial rerun can fail in staging without rerunning release resolution.
  if (job.conclusion === "failure") return { job, resolver };
  if (!resolver) return null;
  const applied = (job.steps ?? []).filter((step) => step.name === "Mark staging applied");
  if (job.conclusion === "success" && (applied.length !== 1 || applied[0].conclusion !== "success")) return null;
  return { job, resolver };
}

export function parseReleaseDispatchContractArgs(argv, env = process.env) {
  return {
    releaseCommit: readOption(argv, "--release-commit") ?? readEnv("RELEASE_COMMIT", env),
    source: readOption(argv, "--source") ?? readEnv("DISPATCH_SOURCE", env),
    dispatchRunId: readOption(argv, "--dispatch-run-id") ?? readEnv("DISPATCH_RUN_ID", env),
    dispatchAttempt: readOption(argv, "--dispatch-attempt") ?? readEnv("DISPATCH_ATTEMPT", env),
    reason: readOption(argv, "--reason") ?? readEnv("DISPATCH_REASON", env),
    emergencyRelease: readOption(argv, "--emergency-release") ?? readEnv("EMERGENCY_RELEASE", env) ?? "false",
    emergencyReference: readOption(argv, "--emergency-reference") ?? readEnv("EMERGENCY_REFERENCE", env),
  };
}

export function validateReleaseDispatchContract(input) {
  const errors = [];
  const source = String(input.source ?? "").trim();
  const reason = String(input.reason ?? "").trim();
  const runId = String(input.dispatchRunId ?? "").trim();
  const attempt = String(input.dispatchAttempt ?? "").trim();
  const emergencyRelease = String(input.emergencyRelease ?? "false").trim() === "true";
  const emergencyReference = String(input.emergencyReference ?? "").trim();

  if (!isCommitSha(input.releaseCommit)) {
    errors.push("release_commit must resolve to a 40-character Git commit SHA.");
  }
  if (!RELEASE_DISPATCH_SOURCES.includes(source)) {
    errors.push(`dispatch_source must be one of: ${RELEASE_DISPATCH_SOURCES.join(", ")}.`);
  }

  if (source === "automatic") {
    if (!isPositiveInteger(runId))
      errors.push("dispatch_run_id is required and must be a positive integer for automatic releases.");
    if (!isPositiveInteger(attempt)) {
      errors.push("dispatch_attempt is required and must be a positive integer for automatic releases.");
    }
  } else {
    if (!reason) errors.push("reason is required for manual, recovery, and emergency releases.");
    if (runId || attempt) errors.push("dispatch_run_id and dispatch_attempt are only valid for automatic releases.");
  }

  if (source === "emergency") {
    if (!emergencyRelease) errors.push("emergency_release must be true when dispatch_source is emergency.");
    if (!emergencyReference) errors.push("emergency_reference is required for emergency releases.");
  } else if (emergencyRelease) {
    errors.push("emergency_release may only be true when dispatch_source is emergency.");
  }

  return {
    errors,
    contract: {
      releaseCommit: String(input.releaseCommit ?? "").trim(),
      source,
      dispatchRunId: runId || null,
      dispatchAttempt: attempt || null,
      reason: reason || null,
    },
  };
}

function isPositiveInteger(value) {
  return /^[1-9]\d*$/.test(value);
}

// Anyone who may dispatch the workflow can type a run ID, so the run itself has to show that it is the
// dispatcher's own run for this commit on main.
export function automaticDispatchCreatedAt(run, contract) {
  if (
    run?.name !== "Platform Release Candidate Dispatch" ||
    run.event !== "push" ||
    run.head_branch !== "main" ||
    run.head_sha !== contract.releaseCommit ||
    run.run_attempt !== Number(contract.dispatchAttempt)
  )
    throw new Error("Automatic dispatch provenance does not match the selected release commit.");
  return run.created_at;
}

function readDispatchRun(repository, runId) {
  const output = execFileSync("gh", ["api", `repos/${repository}/actions/runs/${runId}`], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  });
  return JSON.parse(output);
}

async function main() {
  const { GITHUB_OUTPUT, GITHUB_REPOSITORY, RELEASE_REF, STAGING_RECOVERY_ONLY } = process.env;
  const result = validateReleaseDispatchContract(parseReleaseDispatchContractArgs(process.argv.slice(2)));
  if (result.errors.length > 0) {
    for (const error of result.errors) console.error(`- ${error}`);
    process.exitCode = 1;
    return;
  }
  const { contract } = result;
  console.log(`Validated ${contract.source} release dispatch for ${contract.releaseCommit}.`);
  if (STAGING_RECOVERY_ONLY === "true" && RELEASE_REF?.toLowerCase() !== contract.releaseCommit)
    throw new Error("Staging-only recovery must resolve to the requested commit SHA.");
  const createdAt =
    contract.source === "automatic"
      ? automaticDispatchCreatedAt(
          await apiLimit().retry(() => readDispatchRun(GITHUB_REPOSITORY, contract.dispatchRunId)),
          contract,
        )
      : "";
  appendFileSync(GITHUB_OUTPUT, `dispatch_created_at=${createdAt}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
