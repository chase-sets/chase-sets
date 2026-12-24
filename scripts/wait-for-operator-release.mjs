import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// Operator-dispatched workflows whose whole run joins platform-registry-mutation.
// GitHub keeps one waiting run per group and cancels it when another one queues.
export const OPERATOR_RELEASE_WORKFLOWS = Object.freeze([
  "platform-production.yml",
  "platform-production-stale-helm-recovery.yml",
  "platform-staging-reset.yml",
]);
const NOT_STARTED = ["pending", "queued", "requested"];
const AUTOMATIC_ACTOR = "github-actions[bot]";

const run = promisify(execFile);

async function readRuns(path) {
  const { stdout } = await run("gh", ["api", "--method", "GET", path], {
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

export async function findWaitingOperatorRuns(repository, read = readRuns) {
  const lookups = await Promise.allSettled(
    OPERATOR_RELEASE_WORKFLOWS.flatMap((workflow) =>
      NOT_STARTED.map(async (status) => {
        const response = await read(
          `repos/${repository}/actions/workflows/${workflow}/runs?status=${status}&per_page=100`,
        );
        if (!Array.isArray(response?.workflow_runs)) throw new Error("Unexpected run listing");
        return response.workflow_runs;
      }),
    ),
  );
  return {
    complete: lookups.every(({ status }) => status === "fulfilled"),
    // A run without a readable actor counts as an operator's: waiting is recoverable, displacing it is not.
    runs: lookups
      .flatMap(({ value }) => value ?? [])
      .filter((candidate) => candidate.triggering_actor?.login !== AUTOMATIC_ACTOR),
  };
}

// Returns "clear" when no operator run waits, or "unknown" when GitHub never
// answered. An unknown answer alone must not stop releases, because the shared
// group still allows only one mutation. Once an operator run has been seen, only
// a complete lookup without one ends the wait.
export async function waitForOperatorRelease({
  repository,
  read,
  sleep = delay,
  now = Date.now,
  log = console.log,
  limitMs = 300 * 60_000,
  pollMs = 30_000,
  retryMs = 5_000,
  attempts = 3,
}) {
  const deadline = now() + limitMs;
  let seen = false;
  let failures = 0;
  for (;;) {
    const { complete, runs } = await findWaitingOperatorRuns(repository, read);
    if (runs.length > 0) {
      if (!seen) log(`Waiting for an operator run to start: ${runs.map((waiting) => waiting.html_url).join(", ")}`);
      seen = true;
    } else if (complete) {
      return "clear";
    } else if (!seen && ++failures >= attempts) {
      return "unknown";
    }
    if (now() >= deadline) throw new Error("An operator run is still waiting to start");
    await sleep(seen ? pollMs : retryMs);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = await waitForOperatorRelease({ repository: process.env.GITHUB_REPOSITORY });
    console.log(
      result === "clear"
        ? "No operator run is waiting to start."
        : "::warning title=Operator run lookup failed::Dispatching without knowing whether an operator run is waiting. If one was, this release cancelled it: check Platform Deploy and dispatch it again.",
    );
  } catch (error) {
    console.error(
      `::error title=Automatic release not dispatched::${error.message}. Clear the waiting run, then re-run this job.`,
    );
    process.exitCode = 1;
  }
}
