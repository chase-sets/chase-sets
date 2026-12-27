#!/usr/bin/env node
// Ends the staging advisory's scenario seed. The seed pauses the staging worker, so whatever happened to its Job, this
// waits until nothing of it runs, lets the worker start again and removes the Job's access. When the cluster does not
// show that the seed has ended, the worker stays paused and the step fails. It imports only Node built-ins because the
// advisory extracts this one file from the workflow's commit; the release command it starts comes from the applied
// release in the workspace.
import { spawnSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// Longer than the seed Job's own deadline. It leaves 70 seconds of the step's 15 minutes to delete the Job and clean up,
// which very slow answers from the cluster can still exceed.
export const JOB_WAIT_SECONDS = 830;
export const JOB_DELETE_SECONDS = 45;
const POLL_MS = 10_000;

function runCommand(command, args, { cwd, env, capture }) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
  });
  return { exit: result.error?.code ?? result.status ?? result.signal, stdout: result.stdout };
}

export async function endStagingScenarioSeed(
  env,
  { root, run = runCommand, sleep = delay, now = Date.now, error = console.error } = {},
) {
  const { CHASE_SETS_HELM_RELEASE: release, CHASE_SETS_KUBERNETES_NAMESPACE: namespace } = env;
  if (!root || !release || !namespace || !env.GITHUB_RUN_ID || !env.GITHUB_RUN_ATTEMPT) {
    throw new Error("Usage: staging-scenario-seed-cleanup.mjs <workspace of the applied release>, in an advisory run");
  }
  const job = `${release}-scenario-seed-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
  const kubectl = (args, capture = false) => run("kubectl", [...args, "-n", namespace], { cwd: root, env, capture });
  // The object, null when it does not exist, or undefined when the cluster gave no usable answer.
  const read = (...args) => {
    const options = ["--ignore-not-found=true", "--request-timeout=10s", "-o", "json"];
    const { exit, stdout } = kubectl(["get", ...args, ...options], true);
    if (exit !== 0) return undefined;
    try {
      return stdout.trim() ? JSON.parse(stdout) : null;
    } catch {
      return undefined;
    }
  };
  const readSeed = () => {
    const seedJob = read("job", job);
    const pods = read("pods", "-l", `batch.kubernetes.io/job-name=${job}`);
    const running = pods?.items?.some(({ status }) => !["Succeeded", "Failed"].includes(status?.phase));
    const ended =
      seedJob === null ||
      seedJob?.status?.conditions?.some(
        ({ type, status }) => ["Complete", "Failed"].includes(type) && status === "True",
      );
    return { job: seedJob, over: ended === true && (pods === null || running === false) };
  };
  const deleteJob = () =>
    kubectl([
      ...["delete", "job", job, "--ignore-not-found=true"],
      ...["--cascade=foreground", "--wait=true", `--timeout=${JOB_DELETE_SECONDS}s`],
    ]);
  const problems = [];

  const deadline = now() + JOB_WAIT_SECONDS * 1000;
  if (env.ADVISORY_CANCELLED === "true") deleteJob();
  let seed = readSeed();
  while (!seed.over && now() < deadline) {
    await sleep(Math.min(POLL_MS, deadline - now()));
    seed = readSeed();
  }
  if (!seed.over) {
    problems.push("the Job was still active, or its state unreadable, at the end of the wait");
    deleteJob();
    seed = readSeed();
  } else if (seed.job === null) {
    problems.push("the Job no longer exists");
  }

  // A release that started meanwhile owns the pause itself, so only this Job's own pause is lifted.
  const worker = read("scaledobject", `${release}-chase-sets-platform-platform-worker`);
  if (worker === undefined) {
    problems.push("the worker's pause could not be read");
  } else if (worker?.metadata?.annotations?.["chase-sets.com/quiesce-owner"] === `scenario-seed:${job}`) {
    // --reclaim makes the command prove from the Job that the seed has ended. A deleted Job cannot show that; there,
    // that neither the Job nor a running pod of it is left is the proof.
    const command = ["./scripts/platform-kubernetes-deployment.mjs", "scenario-seed-release", "--job-name", job];
    const target = ["--namespace", namespace, "--release", release, "--reclaim", String(seed.job !== null)];
    if (!seed.over || run("node", [...command, ...target], { cwd: root, env }).exit !== 0) {
      problems.push("the worker's pause could not be lifted");
    }
  }
  const access = `app.kubernetes.io/instance=${release},app.kubernetes.io/component=scenario-seed-quiesce,chase-sets.com/scenario-seed-job=${job}`;
  if (kubectl(["delete", "rolebinding,role,serviceaccount", "-l", access, "--ignore-not-found=true"]).exit !== 0) {
    problems.push("the Job's access could not be removed");
  }

  for (const problem of problems) error(`::error::Staging scenario seed ${job}: ${problem}; its evidence is stale.`);
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    const problems = await endStagingScenarioSeed(process.env, { root: process.argv[2] });
    if (problems.length > 0) {
      appendFileSync(process.env.GITHUB_OUTPUT, "cleanup_outcome=stale\n");
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
