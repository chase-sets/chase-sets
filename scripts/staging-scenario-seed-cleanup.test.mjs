import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { JOB_WAIT_SECONDS, endStagingScenarioSeed } from "./staging-scenario-seed-cleanup.mjs";

const jobName = "platform-scenario-seed-123-1";
const runEnv = {
  CHASE_SETS_HELM_RELEASE: "platform",
  CHASE_SETS_KUBERNETES_NAMESPACE: "staging",
  GITHUB_RUN_ID: "123",
  GITHUB_RUN_ATTEMPT: "1",
};
const complete = { status: { conditions: [{ type: "Complete", status: "True" }] } };
const failed = { status: { conditions: [{ type: "Failed", status: "True" }] } };
const active = { status: { active: 1 } };
const pod = (phase) => ({ status: { phase } });
// Lifting the pause of a deleted Job rests on these answers, so the stand-in cluster accepts no other question.
const readOptions = ["--ignore-not-found=true", "--request-timeout=10s", "-o", "json", "-n", "staging"];
const reads = {
  "get job": ["get", "job", jobName, ...readOptions],
  "get pods": ["get", "pods", "-l", `batch.kubernetes.io/job-name=${jobName}`, ...readOptions],
  "get scaledobject": ["get", "scaledobject", "platform-chase-sets-platform-platform-worker", ...readOptions],
};

// A cluster whose Job and pods go away when the Job is deleted, unless `stuck`. `later` replaces its state on a poll.
async function clean({
  job = complete,
  pods = [pod("Succeeded")],
  owner = `scenario-seed:${jobName}`,
  stuck = false,
  later = [],
  exits = {},
  garbled = "",
  readMs = 0,
  env = {},
} = {}) {
  const state = { job, pods };
  const calls = [];
  const errors = [];
  let clock = 0;
  const problems = await endStagingScenarioSeed(
    { ...runEnv, ...env },
    {
      root: "/release",
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        Object.assign(state, later.shift());
      },
      error: (line) => errors.push(line),
      run: (command, args, { cwd, capture }) => {
        expect(cwd).toBe("/release");
        const name = command === "node" ? "release" : `${args[0]} ${args[1]}`;
        if (command === "kubectl") expect(args.slice(-2)).toEqual(["-n", "staging"]);
        expect(Boolean(capture), name).toBe(name.startsWith("get "));
        if (name.startsWith("get ")) {
          expect(args).toEqual(reads[name]);
          clock += readMs;
        } else {
          calls.push([name, ...args.slice(command === "node" ? 1 : 2)].join(" "));
        }
        const exit = exits[name] ?? 0;
        if (exit !== 0) return { exit, stdout: "" };
        if (name === garbled) return { exit, stdout: '{"items":' };
        if (name === "delete job" && !stuck) Object.assign(state, { job: null, pods: [] });
        const value = {
          "get job": state.job,
          "get pods": state.pods.length > 0 ? { items: state.pods } : null,
          "get scaledobject": { metadata: { annotations: owner ? { "chase-sets.com/quiesce-owner": owner } : {} } },
        }[name];
        return { exit, stdout: value ? JSON.stringify(value) : "" };
      },
    },
  );
  expect(errors).toEqual(
    problems.map((problem) => `::error::Staging scenario seed ${jobName}: ${problem}; its evidence is stale.`),
  );
  return { problems, calls, seconds: clock / 1000 };
}

const release = (reclaim) =>
  `release scenario-seed-release --job-name ${jobName} --namespace staging --release platform --reclaim ${reclaim}`;
const deleteJob = `delete job ${jobName} --ignore-not-found=true --cascade=foreground --wait=true --timeout=45s -n staging`;
const deleteAccess = `delete rolebinding,role,serviceaccount -l app.kubernetes.io/instance=platform,app.kubernetes.io/component=scenario-seed-quiesce,chase-sets.com/scenario-seed-job=${jobName} --ignore-not-found=true -n staging`;

describe("staging scenario seed cleanup", () => {
  it.each([
    ["finished", complete, "Succeeded"],
    ["failed", failed, "Failed"],
  ])("lifts the pause a %s Job left, then removes its access", async (_name, job, phase) => {
    expect(await clean({ job, pods: [pod(phase)] })).toEqual({
      problems: [],
      calls: [release(true), deleteAccess],
      seconds: 0,
    });
  });

  it.each([
    ["none", null],
    ["a release", "helm-hook:pod-x"],
    ["another seed", "scenario-seed:other"],
  ])("leaves the worker alone when %s holds the pause", async (_name, owner) => {
    expect(await clean({ owner })).toEqual({ problems: [], calls: [deleteAccess], seconds: 0 });
  });

  it("waits for the Job to end and for its pods to stop", async () => {
    const result = await clean({
      job: active,
      pods: [pod("Running")],
      later: [{ job: complete }, { pods: [pod("Succeeded")] }],
    });

    expect(result).toEqual({ problems: [], calls: [release(true), deleteAccess], seconds: 20 });
  });

  it("deletes the Job of a cancelled advisory and lets the worker start again", async () => {
    const result = await clean({ job: active, pods: [pod("Running")], env: { ADVISORY_CANCELLED: "true" } });

    expect(result).toEqual({
      problems: ["the Job no longer exists"],
      calls: [deleteJob, release(false), deleteAccess],
      seconds: 0,
    });
  });

  it("lets the worker start again when something else deleted the Job, once its pods have stopped", async () => {
    const result = await clean({ job: null, pods: [pod("Running")], later: [{ pods: [] }] });

    expect(result).toEqual({
      problems: ["the Job no longer exists"],
      calls: [release(false), deleteAccess],
      seconds: 10,
    });
  });

  it("deletes a Job that outlasts the wait", async () => {
    const result = await clean({ job: active, pods: [pod("Running")] });

    expect(result).toEqual({
      problems: ["the Job was still active, or its state unreadable, at the end of the wait"],
      calls: [deleteJob, release(false), deleteAccess],
      seconds: JOB_WAIT_SECONDS,
    });
  });

  it("does not let slow answers stretch the wait by another poll", async () => {
    const { seconds } = await clean({ job: active, pods: [pod("Running")], readMs: 3000 });

    // The Job and its pods are read at the end of the wait and again after the deletion, then the worker once.
    expect(seconds).toBe(JOB_WAIT_SECONDS + 5 * 3);
  });

  it.each([
    ["the Job survives its deletion", { job: active, pods: [pod("Running")], stuck: true }],
    ["the Job cannot be read", { exits: { "get job": 1 } }],
    ["its pods cannot be read", { exits: { "get pods": 1 } }],
    ["the answer about the Job is garbled", { garbled: "get job" }],
    ["the answer about its pods is garbled", { garbled: "get pods" }],
    ["a pod of a deleted Job is still pending", { job: null, pods: [pod("Pending")], stuck: true }],
    [
      "the Job's end is not confirmed",
      { job: { status: { conditions: [{ type: "Complete", status: "False" }] } }, stuck: true },
    ],
  ])("keeps the worker paused when %s", async (_name, options) => {
    const result = await clean(options);

    expect(result.calls).toEqual([deleteJob, deleteAccess]);
    expect(result.problems).toEqual([
      "the Job was still active, or its state unreadable, at the end of the wait",
      "the worker's pause could not be lifted",
    ]);
  });

  it.each([
    ["release", "the worker's pause could not be lifted", [release(true), deleteAccess]],
    ["get scaledobject", "the worker's pause could not be read", [deleteAccess]],
    ["delete rolebinding,role,serviceaccount", "the Job's access could not be removed", [release(true), deleteAccess]],
  ])("reports a failed %s and still finishes", async (name, problem, calls) => {
    expect(await clean({ exits: { [name]: 1 } })).toEqual({ problems: [problem], calls, seconds: 0 });
  });

  it("does not guess who holds the pause from a garbled answer", async () => {
    expect(await clean({ garbled: "get scaledobject" })).toEqual({
      problems: ["the worker's pause could not be read"],
      calls: [deleteAccess],
      seconds: 0,
    });
  });

  it.each(Object.keys(runEnv))("refuses to run without %s", async (name) => {
    await expect(clean({ env: { [name]: "" } })).rejects.toThrow("Usage:");
  });
});

describe("the advisory's cleanup step", () => {
  const step = parse(readFileSync(resolve(".github/workflows/platform-staging-advisory-evidence.yml"), "utf8")).jobs[
    "staging-advisory-evidence"
  ].steps.find(({ id }) => id === "await_scenario_seed");

  it("runs whenever the seed step ran, and tells the script about a cancellation", () => {
    expect(step.if).toBe("always() && steps.scenario_seed.outcome != 'skipped'");
    expect(step.env).toEqual({ ADVISORY_CANCELLED: "${{ job.status == 'cancelled' }}" });
    expect(step).not.toHaveProperty("continue-on-error");
  });

  // The stand-in commands are shell scripts, which Windows cannot start by these names.
  it.skipIf(process.platform === "win32").each([
    ["a finished Job", "false", 0, ""],
    ["a cancelled advisory", "true", 1, "cleanup_outcome=stale\n"],
  ])("lifts the pause with the applied release's own command after %s", (_name, cancelled, status, output) => {
    const root = mkdtempSync(join(tmpdir(), "seed-cleanup-"));
    try {
      const bin = join(root, "bin");
      mkdirSync(bin);
      const stub = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      stub("git", '[ "$1 $2" = "archive $GITHUB_SHA" ] || exit 9; shift 2; exec tar -c -C "$GITHUB_WORKSPACE" "$@"');
      const metadata = { name: jobName, uid: "synthetic-uid" };
      const paused = {
        metadata: {
          resourceVersion: "1",
          annotations: {
            "chase-sets.com/quiesce-owner": `scenario-seed:${jobName}`,
            "autoscaling.keda.sh/paused-replicas": "0",
          },
        },
      };
      const seedPod = { metadata: { ownerReferences: [{ kind: "Job", uid: metadata.uid }] }, ...pod("Succeeded") };
      stub(
        "kubectl",
        `gone() { [ -e "$RUNNER_TEMP/deleted" ]; }
case "$1 $2" in
  "delete job") touch "$RUNNER_TEMP/deleted" ;;
  "get job") gone || echo '${JSON.stringify({ metadata, ...complete })}' ;;
  "get job/"*) if gone; then exit 1; fi; echo '${JSON.stringify({ metadata, ...complete })}' ;;
  "get pods") gone || echo '${JSON.stringify({ items: [seedPod] })}' ;;
  "get scaledobject"*) echo '${JSON.stringify(paused)}' ;;
  "patch scaledobject/platform-chase-sets-platform-platform-worker") echo "$*" > "$RUNNER_TEMP/patch"; echo '{}' ;;
esac`,
      );
      const result = spawnSync("bash", ["-e", "-c", step.run], {
        cwd: resolve("."),
        encoding: "utf8",
        env: {
          ...runEnv,
          PATH: `${bin}:${process.env.PATH}`,
          ADVISORY_CANCELLED: cancelled,
          GITHUB_OUTPUT: join(root, "output"),
          GITHUB_SHA: "a".repeat(40),
          GITHUB_WORKSPACE: resolve("."),
          RUNNER_TEMP: root,
        },
      });

      expect(result.status, result.stderr).toBe(status);
      expect(readFileSync(join(root, "patch"), "utf8")).toContain('"autoscaling.keda.sh/paused-replicas":null');
      expect(existsSync(join(root, "output")) ? readFileSync(join(root, "output"), "utf8") : "").toBe(output);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
