#!/usr/bin/env node
// Decides whether staging advisory evidence may start (wait-admit) and whether staging stayed unchanged
// while it was collected (post-window). The workflow takes this file from its own commit, so it imports only
// Node built-ins directly; the deployment helpers come from the release checked out in the workspace.
import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const { parsePlatformImageRef, readGitHubActiveWorkflowRuns, readHelmOperationCensus } = await import(
  pathToFileURL(`${process.env.GITHUB_WORKSPACE ?? process.cwd()}/scripts/platform-kubernetes-deployment.mjs`)
);

const execFileAsync = promisify(execFile);
const target = { release: "chase-sets-platform", namespace: "chase-sets-platform" };
const activeRunStatuses = new Set(["requested", "pending", "queued", "in_progress", "waiting"]);
const activeJobStatuses = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);
const productionStagingJobs = new Set(["Reconcile Managed Postgres CA (staging)", "Deploy Staging"]);
// The workflows that can change staging.
const members = [
  "platform-preview-wildcard-tls.yml",
  "platform-production.yml",
  "platform-staging-admin-qa-actor-fixtures.yml",
  "platform-staging-bootstrap-hook-drill.yml",
  "platform-staging-cluster-addons.yml",
  "platform-staging-evidence-window.yml",
  "platform-staging-helm-recovery.yml",
  "platform-staging-representative-commerce-state.yml",
  "platform-staging-reset.yml",
  "platform-staging-rollback-drill.yml",
];

const output = (name, value) =>
  appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${String(value ?? "").replaceAll(/[\r\n]+/g, " ")}\n`);
const outputObservedIdentity = (observed) => {
  output("observed_release_commit", observed.releaseCommit);
  output("observed_platform_image", observed.platformImage);
  output("observed_platform_image_digest", observed.platformImageDigest);
};
const parseTime = (value) => {
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : null;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const workflowName = (run) =>
  String(run.path ?? "")
    .split("/")
    .at(-1);
const isThisRun = (run) => String(run.id) === String(process.env.GITHUB_RUN_ID);
const jobIsActive = (job, run) =>
  activeJobStatuses.has(job.status) || (activeRunStatuses.has(run.status) && !job.completed_at && !job.conclusion);
// Name the evaluator's own bounded refusals; any other error stays generic because its text is not ours.
const authorityReason = (error) => {
  const message = String(error?.message ?? error);
  return /^GitHub authority (?:read failed with HTTP \d{3}|(?:job )?census )/.test(message)
    ? message
    : "GitHub authority read failed";
};

async function api(path) {
  const response = await fetch(`${process.env.GITHUB_API_URL}/repos/${process.env.GITHUB_REPOSITORY}/${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${process.env.GH_TOKEN}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!response.ok) throw new Error(`GitHub authority read failed with HTTP ${response.status}`);
  return response.json();
}

// The jobs of one attempt that can change staging. GitHub can list fewer jobs than it counts while a running
// deploy adds one, so read again before refusing.
async function readStagingJobs(run, workflow, attempt) {
  for (let read = 1; ; read += 1) {
    const { jobs, total_count: total } = await api(
      `actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100&page=1`,
    );
    const countable = Array.isArray(jobs) && Number.isSafeInteger(total) && total >= 0 && total <= 100;
    if (countable && jobs.length === total) {
      return workflow === "platform-production.yml" ? jobs.filter((job) => productionStagingJobs.has(job.name)) : jobs;
    }
    if (!countable || read === 4) {
      throw new Error(`GitHub authority job census is incomplete for ${workflow} run ${run.id}`);
    }
    await sleep(Number(process.env.ADVISORY_JOB_REREAD_MS ?? 5000));
  }
}

async function readAppliedIdentity() {
  const requested = parsePlatformImageRef(process.env.PLATFORM_IMAGE);
  const { stdout } = await execFileAsync("helm", [
    ...["get", "values", target.release],
    ...["--namespace", target.namespace, "--output", "json"],
  ]);
  const image = JSON.parse(stdout)?.global?.image;
  return {
    image,
    observed: {
      releaseCommit: image?.tag ?? null,
      platformImage: image ? `${image.registry}/${image.registryName}/${image.repository}:${image.tag}` : null,
      platformImageDigest: image?.digest ?? null,
    },
    matchesRequest:
      Boolean(image) &&
      image.registry === requested.registry &&
      image.registryName === requested.registryName &&
      image.repository === requested.repository &&
      image.tag === requested.tag &&
      image.digest === process.env.PLATFORM_IMAGE_DIGEST,
  };
}

const readLatestStagingJobs = (run, workflow) => readStagingJobs(run, workflow, run.run_attempt ?? run.runAttempt ?? 1);

async function stagingRunIsActive(run) {
  const workflow = workflowName(run);
  if (!members.includes(workflow)) return false;
  return (await readLatestStagingJobs(run, workflow)).some((job) => jobIsActive(job, run));
}

async function waitForAdmission() {
  const startedAt = parseTime(process.env.ADVISORY_JOB_STARTED_AT);
  if (startedAt === null) throw new Error("advisory preflight authority unknown: job-start anchor missing");
  const deadline = startedAt + 37 * 60 * 1000;
  const pollMs = Number(process.env.ADVISORY_WAIT_POLL_MS ?? 30000);
  let blockedRun;
  while (true) {
    // Recheck the known blocker before paying for another full member census.
    if (!blockedRun || !(await stagingRunIsActive(blockedRun))) {
      blockedRun = null;
      for (const run of await readGitHubActiveWorkflowRuns(members)) {
        if (isThisRun(run)) continue;
        if (await stagingRunIsActive(run)) {
          blockedRun = run;
          break;
        }
      }
      if (!blockedRun) return new Date().toISOString();
    }
    if (Date.now() >= deadline) throw new Error("advisory preflight refused: staging member wait timed out");
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
}

async function findMemberOverlap(at) {
  const created = encodeURIComponent(`>=${new Date(at - 90 * 60 * 1000).toISOString()}`);
  for (const workflow of members) {
    const { workflow_runs: runs, total_count: total } = await api(
      `actions/workflows/${workflow}/runs?created=${created}&per_page=100&page=1`,
    );
    if (!Array.isArray(runs) || !Number.isSafeInteger(total) || total < 0 || total > 100 || runs.length !== total) {
      throw new Error(`GitHub authority census is incomplete for ${workflow}`);
    }
    for (const run of runs) {
      if (isThisRun(run)) continue;
      const jobs = await readLatestStagingJobs(run, workflow);
      if (jobs.some((job) => jobIsActive(job, run))) {
        return `staging member ${workflow} run ${run.id} has an active or queued job`;
      }
      const overlaps = jobs.some((job) => {
        const started = parseTime(job.started_at);
        const completed = parseTime(job.completed_at);
        return started !== null && started < at && (completed === null || completed > at);
      });
      if (overlaps) return `staging member ${workflow} run ${run.id} overlaps the evidence window`;
    }
  }
  return null;
}

async function admit() {
  const admissionAt = await waitForAdmission();
  const { observed, matchesRequest } = await readAppliedIdentity();
  const refuse = (reason) => {
    throw Object.assign(new Error(`advisory preflight refused: ${reason}`), { observed });
  };
  if (!matchesRequest) refuse("applied staging release identity does not match requested inputs");
  const { activeOperations } = await readHelmOperationCensus(target);
  if (activeOperations.length > 0) {
    refuse(`active Helm hook ${activeOperations.map(({ kind, name }) => `${kind}/${name}`).join(", ")}`);
  }
  const overlap = await findMemberOverlap(parseTime(admissionAt));
  if (overlap) refuse(overlap);
  output("admission_at", admissionAt);
  output("admission_outcome", "admitted");
  output("freshness_status", "unknown");
  output("freshness_reason", "post-window advisory qualification is owned by Slice B");
  outputObservedIdentity(observed);
  output("error", "");
}

async function waitAdmit() {
  try {
    await admit();
  } catch (error) {
    const message = String(error?.message ?? error);
    const refused = message.startsWith("advisory preflight refused");
    const unknown = message.startsWith("advisory ")
      ? message
      : /HTTP (403|429)|rate.?limit/i.test(message)
        ? "GitHub authority rate limit"
        : authorityReason(error);
    const reason = refused ? message : `advisory preflight authority unknown: ${unknown}`;
    output("freshness_status", refused ? "stale" : "unknown");
    output("freshness_reason", reason);
    output("error", reason);
    output("admission_outcome", refused ? "refused" : "unknown");
    if (error?.observed) outputObservedIdentity(error.observed);
    throw error;
  }
}

// GitHub serves at most 1,000 results of a filtered run listing, so a longer creation window is read in
// halves. Each part must match its own total, and the halves must add up to the whole. The request budget is
// per workflow: at about 116 deploy runs a day, the 30-day window takes about 39 requests.
async function readWindowRuns(workflow, from, to) {
  const pageSize = 100;
  const resultCeiling = 1_000;
  const totalCeiling = 2_500;
  const requestBudget = 80;
  const incomplete = () => new Error(`GitHub authority census is incomplete for ${workflow}`);
  const instant = (second) => new Date(second * 1000).toISOString().replace(".000Z", "Z");
  const ids = new Set();
  let requests = 0;
  const readPage = async (first, last, pageNumber) => {
    requests += 1;
    if (requests > requestBudget) throw incomplete();
    const created = encodeURIComponent(`${instant(first)}..${instant(last)}`);
    const page = await api(
      `actions/workflows/${workflow}/runs?created=${created}&per_page=${pageSize}&page=${pageNumber}`,
    );
    if (
      !Array.isArray(page.workflow_runs) ||
      page.workflow_runs.length > pageSize ||
      !Number.isSafeInteger(page.total_count) ||
      page.total_count < 0
    ) {
      throw incomplete();
    }
    return page;
  };
  const createdBetween = async (first, last) => {
    let page = await readPage(first, last, 1);
    const expectedTotal = page.total_count;
    if (expectedTotal > resultCeiling) {
      if (first >= last) throw incomplete();
      const middle = Math.floor((first + last) / 2);
      const halves = [...(await createdBetween(first, middle)), ...(await createdBetween(middle + 1, last))];
      // GitHub stops counting at 2,500, so that total only says there are at least as many runs.
      if (expectedTotal === totalCeiling ? halves.length < expectedTotal : halves.length !== expectedTotal) {
        throw incomplete();
      }
      return halves;
    }
    const runs = [];
    for (let pageNumber = 1; ; pageNumber += 1) {
      if (pageNumber > 1) page = await readPage(first, last, pageNumber);
      if (page.total_count !== expectedTotal) throw incomplete();
      for (const run of page.workflow_runs) {
        if (!Number.isSafeInteger(run?.id) || ids.has(run.id)) throw incomplete();
        ids.add(run.id);
        runs.push(run);
      }
      if (runs.length === expectedTotal) return runs;
      if (page.workflow_runs.length === 0 || runs.length > expectedTotal) throw incomplete();
    }
  };
  return createdBetween(Math.floor(from / 1000) - 30 * 24 * 60 * 60, Math.ceil(to / 1000));
}

// Read every attempt: a re-run's latest attempt can report an unchanged CA reconcile and a skipped deploy
// while an earlier attempt of the same run changed staging inside the window.
async function readEveryStagingJob(run, workflow) {
  const latestAttempt = run.run_attempt ?? run.runAttempt ?? 1;
  if (!Number.isSafeInteger(latestAttempt) || latestAttempt < 1) {
    throw new Error(`GitHub authority job census is incomplete for ${workflow} run ${run.id}`);
  }
  const jobs = [];
  for (let attempt = 1; attempt <= latestAttempt; attempt += 1) {
    jobs.push(...(await readStagingJobs(run, workflow, attempt)));
  }
  return jobs;
}

// A day-after CA run proves it was a no-op by its own job record: it compares the versions of everything
// it can write (runtime Secret, KEDA CA ConfigMaps, keda-operator generation) before and after its
// writes, and its confirmation step runs only when they are equal and no pod template was reconciled.
// Any other shape, including runs recorded before that step existed, still counts as a mutation.
function isUnchangedCaReconcile(workflow, job) {
  if (workflow !== "platform-production.yml" || job.name !== "Reconcile Managed Postgres CA (staging)") return false;
  if (job.status !== "completed" || job.conclusion !== "success" || !Array.isArray(job.steps)) return false;
  const ended = (name, conclusion) => {
    const matches = job.steps.filter((step) => step?.name === name);
    return matches.length === 1 && matches[0].status === "completed" && matches[0].conclusion === conclusion;
  };
  return (
    ended("Confirm the staging CA reconciliation changed nothing", "success") &&
    ended("Reconcile managed Postgres CA pod templates", "skipped")
  );
}

// Why one job makes the evidence stale, or null when it does not. Every job that overlaps the window is added
// to the census.
function judgeWindowJob({ workflow, run, job, from, to, census }) {
  const started = parseTime(job.started_at);
  const completed = parseTime(job.completed_at);
  // A skipped job never ran; GitHub still stamps it with a zero-length span when its run reaches it.
  if (job.status === "completed" && job.conclusion === "skipped") return null;
  if (started === null || (completed !== null && completed < started)) {
    throw new Error(`GitHub authority job census returned unsafe timestamps for ${workflow} run ${run.id}`);
  }
  if (started >= to || (completed !== null && completed <= from)) return null;
  const entry = { workflow, runId: run.id, job: job.name, conclusion: job.conclusion ?? null, status: job.status };
  if (isUnchangedCaReconcile(workflow, job)) {
    census.push({ ...entry, unchanged: true });
    return null;
  }
  census.push(entry);
  if (jobIsActive({ ...job, completed_at: completed }, run)) {
    return `${workflow} run ${run.id} remained active at publication`;
  }
  if (["cancelled", "failure", "timed_out"].includes(job.conclusion)) {
    return `${workflow} run ${run.id} job ${job.name} ended ${job.conclusion} in the evidence window`;
  }
  if (/rollback|recovery|reset|seed|bootstrap|\bca\b|certificate/i.test(`${workflow} ${job.name}`)) {
    return `${workflow} run ${run.id} job ${job.name} mutated staging during the evidence window`;
  }
  return `${workflow} run ${run.id} job ${job.name} overlaps the evidence window`;
}

async function judgeWindow() {
  const from = parseTime(process.env.ADMISSION_AT);
  if (from === null) throw new Error("advisory post-window authority unknown: admission timestamp missing");
  const publicationAt = new Date().toISOString();
  const to = parseTime(publicationAt);
  output("publication_at", publicationAt);
  const stale = (reason) => new Error(`advisory post-window stale: ${reason}`);
  const seedOutcome = process.env.SCENARIO_SEED_OUTCOME ?? "skipped";
  const awaitOutcome = process.env.AWAIT_SCENARIO_SEED_OUTCOME ?? "skipped";
  if (process.env.SCENARIO_SEED_CLEANUP_OUTCOME === "stale") {
    throw stale("scenario-seed cleanup was stale or preempted");
  }
  if (seedOutcome !== "success" || awaitOutcome !== "success") {
    throw stale(`scenario-seed evidence was not successful (seed=${seedOutcome}, cleanup=${awaitOutcome})`);
  }

  const { image, observed, matchesRequest } = await readAppliedIdentity();
  if (
    !/^[0-9a-f]{40}$/.test(String(image?.tag ?? "")) ||
    !/^sha256:[0-9a-f]{64}$/.test(String(image?.digest ?? "")) ||
    !image.registry ||
    !image.registryName ||
    !image.repository
  ) {
    throw new Error("advisory post-window authority unknown: applied Helm identity is unreadable");
  }
  outputObservedIdentity(observed);
  output("observed_superseding_identity", matchesRequest ? "false" : "true");

  const census = [];
  let staleReason = matchesRequest ? "" : "applied staging identity was superseded during the evidence window";
  const activeRuns = new Map();
  for (const run of await readGitHubActiveWorkflowRuns(members, {
    env: { ...process.env, GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN },
  })) {
    if (members.includes(workflowName(run)) && !isThisRun(run)) activeRuns.set(String(run.id), run);
  }
  for (const workflow of members) {
    for (const run of await readWindowRuns(workflow, from, to)) {
      if (isThisRun(run)) continue;
      if (!run.path || !run.run_attempt) {
        throw new Error(`GitHub authority census returned malformed ${workflow} run`);
      }
      const runStarted = parseTime(run.run_started_at);
      const updated = parseTime(run.updated_at);
      const candidate =
        activeRuns.has(String(run.id)) ||
        (updated !== null && updated > from) ||
        (runStarted !== null && runStarted < to && runStarted > from);
      if (!candidate) continue;
      for (const job of await readEveryStagingJob(run, workflow)) {
        const reason = judgeWindowJob({ workflow, run, job, from, to, census });
        staleReason ||= reason ?? "";
      }
    }
  }
  for (const run of activeRuns.values()) {
    const workflow = workflowName(run);
    if ((await readEveryStagingJob(run, workflow)).some((job) => jobIsActive(job, run))) {
      staleReason ||= `${workflow} run ${run.id} remained active at publication`;
    }
  }
  output(
    "window_census",
    JSON.stringify({ admissionAt: new Date(from).toISOString(), publicationAt, overlaps: census }),
  );
  if (staleReason) throw stale(staleReason);
  output("freshness_status", "fresh");
  output("freshness_reason", "complete staging evidence window contained no staging mutation");
  output("error", "");
}

async function postWindow() {
  try {
    await judgeWindow();
  } catch (error) {
    const message = String(error?.message ?? error);
    const stale = message.startsWith("advisory post-window stale: ");
    const reason = stale
      ? message.slice("advisory post-window stale: ".length)
      : message.startsWith("advisory post-window authority unknown:")
        ? message
        : `advisory post-window authority unknown: ${authorityReason(error)}`;
    output("freshness_status", stale ? "stale" : "unknown");
    output("freshness_reason", reason);
    output("error", reason);
    throw error;
  }
}

const mode = process.argv[2];
if (mode === "wait-admit") await waitAdmit();
else if (mode === "post-window") await postWindow();
else throw new Error(`unsupported advisory evaluator mode: ${mode}`);
