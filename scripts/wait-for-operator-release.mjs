import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// Workflows whose whole run joins platform-registry-mutation. GitHub keeps one
// waiting run per group and cancels it when another one queues.
export const OPERATOR_RELEASE_WORKFLOWS = Object.freeze([
  "platform-production.yml",
  "platform-production-stale-helm-recovery.yml",
  "platform-staging-reset.yml",
  "platform-registry-cleanup.yml",
]);
// The order a run moves through, so reading them in turn cannot miss one that moves on in between.
const NOT_STARTED = ["requested", "queued", "pending"];
const AUTOMATIC_ACTOR = "github-actions[bot]";
const MINUTE = 60_000;

async function readGitHub(path) {
  const response = await fetch(`${process.env.GITHUB_API_URL ?? "https://api.github.com"}/${path}`, {
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${process.env.GH_TOKEN}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const error = new Error(`GitHub answered ${response.status}`);
    error.retryAfterMs = Number(response.headers.get("retry-after")) * 1000 || 0;
    throw error;
  }
  return response.json();
}

async function findWaitingOperatorRun(repository, read) {
  const lookups = await Promise.allSettled(
    OPERATOR_RELEASE_WORKFLOWS.map(async (workflow) => {
      const runs = [];
      for (const status of NOT_STARTED) {
        const path = `repos/${repository}/actions/workflows/${workflow}/runs?status=${status}&per_page=100`;
        const response = await read(path);
        if (!Array.isArray(response?.workflow_runs)) throw new Error("Unexpected run listing");
        runs.push(...response.workflow_runs);
      }
      // A run without a readable actor counts as an operator's: waiting is recoverable, displacing it is not.
      return runs.find((run) => run.event !== "schedule" && run.triggering_actor?.login !== AUTOMATIC_ACTOR);
    }),
  );
  const found = lookups.find(({ value }) => value)?.value;
  if (found) return found;
  const errors = lookups.filter(({ status }) => status === "rejected").map(({ reason }) => reason);
  if (errors.length === 0) return null;
  const error = new Error(errors[0].message);
  error.retryAfterMs = Math.max(...errors.map(({ retryAfterMs = 0 }) => retryAfterMs));
  throw error;
}

/**
 * Waits until no operator run is waiting to start. It never refuses a release: "unknown" means GitHub
 * did not answer a full lookup for lookupLimitMs, "still-waiting" that a run had not started after limitMs.
 * A run that cannot be read for lookupLimitMs is looked up again from the start. The shared group allows
 * one mutation at a time either way.
 */
export async function waitForOperatorRelease({
  repository,
  read = readGitHub,
  sleep = delay,
  now = Date.now,
  log = console.log,
  limitMs = 90 * MINUTE,
  pollMs = MINUTE,
  lookupLimitMs = 5 * MINUTE,
}) {
  const deadline = now() + limitMs;

  const lookUp = async () => {
    const lookupDeadline = now() + lookupLimitMs;
    for (let backoff = 5_000; ; backoff *= 2) {
      try {
        return { run: await findWaitingOperatorRun(repository, read) };
      } catch (error) {
        const remaining = lookupDeadline - now();
        if (remaining <= 0) return { failed: true };
        await sleep(Math.min(Math.max(backoff, error.retryAfterMs ?? 0), remaining));
      }
    }
  };

  for (;;) {
    const { run, failed } = await lookUp();
    if (failed) return { outcome: "unknown" };
    if (!run) return { outcome: "clear" };
    log(`Waiting for an operator run to start: ${run.html_url}`);
    let waiting = true;
    let pause = pollMs;
    let answeredAt = now();
    while (waiting && now() - answeredAt < lookupLimitMs) {
      if (now() >= deadline) return { outcome: "still-waiting", url: run.html_url };
      await sleep(Math.min(pause, Math.max(deadline - now(), 0), answeredAt + lookupLimitMs - now()));
      try {
        // One request per poll: every workflow in the repository shares the hourly API limit.
        waiting = NOT_STARTED.includes((await read(`repos/${repository}/actions/runs/${run.id}`)).status);
        pause = pollMs;
        answeredAt = now();
      } catch (error) {
        pause = Math.max(pollMs, error.retryAfterMs ?? 0);
      }
    }
  }
}

export async function main({ log = console.log, ...options } = {}) {
  let result;
  try {
    const repository = process.env.GITHUB_REPOSITORY;
    if (!repository) throw new Error("GITHUB_REPOSITORY is not set");
    result = await waitForOperatorRelease({ repository, log, ...options });
  } catch (error) {
    log(`Operator run lookup stopped: ${error.message}`);
    result = { outcome: "unknown" };
  }
  if (result.outcome === "clear") {
    log("No operator run is waiting to start.");
  } else if (result.outcome === "unknown") {
    log(
      "::warning title=Operator run lookup failed::Dispatching without knowing whether an operator run is waiting. If one was, this release cancels it: check that run and dispatch it again.",
    );
  } else {
    log(
      `::warning title=Operator run did not start::Dispatching after the wait limit. This release cancels ${result.url} if it is still waiting: check that run and dispatch it again.`,
    );
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
