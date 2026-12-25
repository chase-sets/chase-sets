#!/usr/bin/env node
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const PRODUCTION_MARKER_RECOVERY_RECEIPT_VERSION = "production-marker-recovery/v1";
const WORKFLOW_PATH = ".github/workflows/platform-production.yml";
const PRODUCTION_JOB = "Deploy Production";
const MARKER_STEP = "Mark production release";
const DEPLOY_STEP = "Deploy production Kubernetes release";
const ROLLBACK_STEP = "Roll back production Kubernetes release";
const MARKER_TOKEN_STEP = "Mint production marker push token";
const REQUIRED_STEPS = [
  "Verify promoted platform runtime image",
  "Capture production rollback target",
  DEPLOY_STEP,
  "Verify production DOKS live hosts and certificate",
  "Production post-deploy readiness gate",
  "Smoke check",
  "Stage 1 production canary",
  "Verify production Kubernetes deployment transition",
  "Upload production Kubernetes deployment transition",
];

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function terminalStep(job, name) {
  const matches = (job.steps ?? []).filter((step) => step.name === name);
  return matches.length === 1 ? matches[0] : null;
}

// A runner that honours a cancellation reports the running step `cancelled` and later steps `skipped`; one that
// stops answering leaves them `in_progress` and `pending` without a conclusion.
function interrupted(step) {
  return step.status === "completed"
    ? ["cancelled", "skipped"].includes(step.conclusion)
    : ["in_progress", "pending", "queued"].includes(step.status) && step.conclusion == null;
}

export function buildProductionMarkerRecoveryReceipt({ run, productionJob, checkedAt }) {
  requireValue(run && typeof run === "object", "marker-recovery-run-missing");
  requireValue(productionJob && typeof productionJob === "object", "marker-recovery-job-missing");
  const marker = terminalStep(productionJob, MARKER_STEP);
  const required = Object.fromEntries(REQUIRED_STEPS.map((name) => [name, terminalStep(productionJob, name)]));
  const requiredSucceeded = REQUIRED_STEPS.every((name) => required[name]?.conclusion === "success");
  const onlyMarkerFailed =
    (productionJob.steps ?? []).filter((step) => !["success", "skipped"].includes(step.conclusion)).length === 1;
  const exactWorkflow = run.path === WORKFLOW_PATH && productionJob.name === PRODUCTION_JOB;
  const sourceFailed = run.status === "completed" && run.conclusion === "failure";
  const markerFailed = marker?.status === "completed" && marker.conclusion === "failure";
  const exactHead = typeof run.head_sha === "string" && /^[0-9a-f]{40}$/.test(run.head_sha);
  const failedAtMarker = Boolean(
    exactWorkflow &&
    sourceFailed &&
    productionJob.status === "completed" &&
    productionJob.conclusion === "failure" &&
    markerFailed &&
    requiredSucceeded &&
    onlyMarkerFailed &&
    exactHead,
  );
  // The same step evidence as admitPriorProductionJob in production-release-marker.mjs, which stays the authority.
  const jobCancelled = productionJob.status === "completed" && productionJob.conclusion === "cancelled";
  const steps = productionJob.steps ?? [];
  const markerInterrupted = Boolean(marker) && interrupted(marker) && marker.number > 0;
  const cancellationConfined = steps.every(
    (step) =>
      (step.status === "completed" && ["success", "skipped"].includes(step.conclusion)) ||
      (interrupted(step) && (step === marker || step.name === MARKER_TOKEN_STEP || step.number > marker?.number)),
  );
  const cancelledAfterVerification = Boolean(
    exactWorkflow &&
    run.status === "completed" &&
    ["failure", "cancelled"].includes(run.conclusion) &&
    jobCancelled &&
    markerInterrupted &&
    requiredSucceeded &&
    REQUIRED_STEPS.every((name) => required[name].number < marker.number) &&
    terminalStep(productionJob, ROLLBACK_STEP)?.conclusion === "skipped" &&
    cancellationConfined &&
    exactHead,
  );
  const eligible = failedAtMarker || cancelledAfterVerification;
  const unfinishedVerification = REQUIRED_STEPS.slice(REQUIRED_STEPS.indexOf(DEPLOY_STEP) + 1).filter(
    (name) => required[name]?.conclusion !== "success",
  );
  // The cutover ran, nothing rolled it back and its verification never finished: Helm may serve an unproven release.
  const unverifiedCutover = Boolean(
    exactWorkflow &&
    !eligible &&
    required[DEPLOY_STEP]?.conclusion === "success" &&
    unfinishedVerification.length > 0 &&
    !steps.some((step) => step.conclusion === "failure") &&
    // Skipped, or never reached by a runner that stopped answering; a rollback that ran is a different incident.
    ["skipped", null, undefined].includes(terminalStep(productionJob, ROLLBACK_STEP)?.conclusion) &&
    terminalStep(productionJob, ROLLBACK_STEP)?.status !== "in_progress",
  );
  return {
    schemaVersion: PRODUCTION_MARKER_RECOVERY_RECEIPT_VERSION,
    checkedAt,
    source: {
      runId: run.id ?? null,
      attempt: run.run_attempt ?? null,
      workflow: run.path ?? null,
      headSha: run.head_sha ?? null,
      status: run.status ?? null,
      conclusion: run.conclusion ?? null,
    },
    productionJob: {
      id: productionJob.id ?? null,
      status: productionJob.status ?? null,
      conclusion: productionJob.conclusion ?? null,
    },
    markerStep: { status: marker?.status ?? null, conclusion: marker?.conclusion ?? null },
    requiredSteps: Object.fromEntries(
      REQUIRED_STEPS.map((name) => [
        name,
        { status: required[name]?.status ?? null, conclusion: required[name]?.conclusion ?? null },
      ]),
    ),
    eligibility: {
      exactWorkflow,
      sourceFailed,
      markerFailed,
      requiredSucceeded,
      onlyMarkerFailed,
      cancelledAfterVerification,
      unverifiedCutover,
      unfinishedVerification,
      admission: failedAtMarker ? "marker-failure" : cancelledAfterVerification ? "cancelled-after-verification" : null,
      eligible,
      mutationPerformed: false,
      operatorAction: eligible
        ? "Use the existing marker-only recovery workflow with this run ID and attempt after independently verifying live Helm identity."
        : unverifiedCutover
          ? "Do not run marker-only recovery: the job stopped before post-cutover verification finished, so nothing proved this release. Confirm which release Helm serves, then follow Production Marker Recovery in docs/runbooks/doks-platform-operations.md to restore the marker commit."
          : "Do not run marker-only recovery; investigate the failed deployment and obtain fresh operator authority.",
    },
  };
}

async function githubJson(path, token) {
  const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!response.ok) throw new Error(`github-authority-read-${response.status}`);
  return response.json();
}

export async function main({
  eventPath = process.env.GITHUB_EVENT_PATH,
  outPath,
  summaryPath,
  token = process.env.GITHUB_TOKEN,
} = {}) {
  requireValue(eventPath && outPath && token, "marker-recovery-input-missing");
  const event = JSON.parse(await readFile(eventPath, "utf8"));
  const run = event.workflow_run;
  requireValue(run && run.id, "marker-recovery-event-missing");
  const jobs = await githubJson(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`, token);
  const productionJobs = (jobs.jobs ?? []).filter((job) => job.name === PRODUCTION_JOB);
  // A run cancelled while it waited in the release lane never created its jobs; it deployed nothing.
  const neverStarted = productionJobs.length === 0 && run.conclusion === "cancelled";
  requireValue(productionJobs.length === 1 || neverStarted, "marker-recovery-production-job-missing-or-duplicate");
  const receipt = buildProductionMarkerRecoveryReceipt({
    run,
    productionJob: neverStarted ? { name: PRODUCTION_JOB, steps: [] } : productionJobs[0],
    checkedAt: new Date().toISOString(),
  });
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(receipt, null, 2)}\n`);
  if (summaryPath) {
    await appendFile(
      summaryPath,
      `\n### Production marker recovery receipt\n\n- Eligible: **${receipt.eligibility.eligible ? "yes" : "no"}**\n- Source run: \`${run.id}\` attempt \`${run.run_attempt}\`\n- Head: \`${run.head_sha}\`\n- Mutation performed: **no**\n- Action: ${receipt.eligibility.operatorAction}\n`,
    );
  }
  return receipt;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main({
    outPath: process.argv[process.argv.indexOf("--out") + 1],
    summaryPath: process.env.GITHUB_STEP_SUMMARY,
  }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
