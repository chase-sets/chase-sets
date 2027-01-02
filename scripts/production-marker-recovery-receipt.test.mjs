import { execFile, execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { buildProductionMarkerRecoveryReceipt, publishReceipt } from "./production-marker-recovery-receipt.mjs";
import { admitPriorProductionJob } from "./production-release-marker.mjs";

const run = {
  id: 50428289603,
  run_attempt: 1,
  path: ".github/workflows/platform-production.yml",
  head_sha: "a".repeat(40),
  status: "completed",
  conclusion: "failure",
};
const names = [
  "Verify promoted platform runtime image",
  "Capture production rollback target",
  "Deploy production Kubernetes release",
  "Verify production DOKS live hosts and certificate",
  "Production post-deploy readiness gate",
  "Smoke check",
  "Stage 1 production canary",
  "Verify production Kubernetes deployment transition",
  "Upload production Kubernetes deployment transition",
];
function job(markerConclusion = "failure") {
  return {
    id: 123,
    name: "Deploy Production",
    status: "completed",
    conclusion: "failure",
    steps: [
      ...names.map((name) => ({ name, status: "completed", conclusion: "success" })),
      { name: "Mark production release", status: "completed", conclusion: markerConclusion },
    ],
  };
}

describe("production marker recovery receipt", () => {
  it("admits only a failure confined to marker publication", () => {
    const receipt = buildProductionMarkerRecoveryReceipt({
      run,
      productionJob: job(),
      checkedAt: "2026-12-19T00:00:00.000Z",
    });
    expect(receipt.eligibility.eligible).toBe(true);
    expect(receipt.eligibility.mutationPerformed).toBe(false);
  });

  it.each([
    ["wrong workflow", { path: ".github/workflows/other.yml" }],
    ["staging failure", { conclusion: "failure", status: "completed" }, { conclusion: "success" }],
    ["another production step failed", {}, { name: "Smoke check", conclusion: "failure" }],
    ["marker skipped", {}, { name: "Mark production release", conclusion: "skipped" }],
  ])("refuses %s", (_name, runPatch = {}, stepPatch = {}) => {
    const changedRun = { ...run, ...runPatch };
    let changedJob = job();
    if (stepPatch.name)
      changedJob = {
        ...changedJob,
        steps: changedJob.steps.map((step) => (step.name === stepPatch.name ? { ...step, ...stepPatch } : step)),
      };
    if (stepPatch.conclusion === "success" && !stepPatch.name) changedJob = { ...changedJob, conclusion: "success" };
    const receipt = buildProductionMarkerRecoveryReceipt({
      run: changedRun,
      productionJob: changedJob,
      checkedAt: "2026-12-19T00:00:00.000Z",
    });
    expect(receipt.eligibility.eligible).toBe(false);
    expect(receipt.eligibility.mutationPerformed).toBe(false);
  });
});

// The complete job shape the jobs API returns, so the receipt and the marker's own admission read one fixture.
const at = (seconds) => `2030-01-01T00:00:${String(seconds).padStart(2, "0")}Z`;
function detailedJob(conclusion, patches = {}) {
  const ordered = [
    ...names,
    "Roll back production Kubernetes release",
    "Mint production marker push token",
    "Mark production release",
    "Resolve terminal release state",
  ];
  const defaults = {
    "Roll back production Kubernetes release": "skipped",
    "Mark production release": conclusion === "failure" ? "failure" : "cancelled",
  };
  return {
    id: 123,
    run_id: run.id,
    run_attempt: 1,
    head_sha: run.head_sha,
    name: "Deploy Production",
    status: "completed",
    conclusion,
    started_at: at(0),
    completed_at: at(50),
    steps: ordered.map((name, index) => ({
      name,
      number: index + 1,
      status: "completed",
      conclusion: patches[name] ?? defaults[name] ?? "success",
      started_at: at(index * 2),
      completed_at: at(index * 2 + 1),
    })),
  };
}
// Cancels a step where it ran: later steps are skipped, the trailing always() step still completes.
function interruptedAt(name) {
  const index = names.indexOf(name);
  return Object.fromEntries([
    [name, "cancelled"],
    ...names.slice(index + 1).map((later) => [later, "skipped"]),
    ["Mint production marker push token", "skipped"],
    ["Mark production release", "skipped"],
  ]);
}

// A runner that stopped answering: the running step stays in progress and later steps pending, without conclusions.
function unansweredFrom(productionJob, name) {
  const index = productionJob.steps.findIndex((step) => step.name === name);
  Object.assign(productionJob.steps[index], { status: "in_progress", conclusion: null, completed_at: null });
  for (const step of productionJob.steps.slice(index + 1))
    Object.assign(step, { status: "pending", conclusion: null, started_at: null, completed_at: null });
  return productionJob;
}

describe("production marker recovery receipt for a cancelled job", () => {
  const cancelledRun = { ...run, conclusion: "cancelled" };
  const shapes = [
    ["a failed publication", run, detailedJob("failure"), "marker-failure", false],
    ["an interrupted publication", cancelledRun, detailedJob("cancelled"), "cancelled-after-verification", false],
    [
      "a publication that never started",
      cancelledRun,
      detailedJob("cancelled", { "Mark production release": "skipped" }),
      "cancelled-after-verification",
      false,
    ],
    [
      "a cancelled marker token mint",
      cancelledRun,
      detailedJob("cancelled", {
        "Mint production marker push token": "cancelled",
        "Mark production release": "skipped",
      }),
      "cancelled-after-verification",
      false,
    ],
    [
      "a runner that stopped answering during the publication",
      run,
      unansweredFrom(detailedJob("cancelled"), "Mark production release"),
      "cancelled-after-verification",
      false,
    ],
    [
      "a runner that stopped answering during the marker token mint",
      cancelledRun,
      unansweredFrom(detailedJob("cancelled"), "Mint production marker push token"),
      "cancelled-after-verification",
      false,
    ],
    [
      "a runner that stopped answering during the smoke check",
      cancelledRun,
      unansweredFrom(detailedJob("cancelled"), "Smoke check"),
      null,
      true,
    ],
    [
      "a runner that stopped answering before the rollback step was decided",
      cancelledRun,
      unansweredFrom(detailedJob("cancelled"), "Roll back production Kubernetes release"),
      null,
      false,
    ],
    [
      "a runner that stopped answering during a rollback",
      cancelledRun,
      unansweredFrom(
        detailedJob("cancelled", { "Smoke check": "failure", "Stage 1 production canary": "skipped" }),
        "Roll back production Kubernetes release",
      ),
      null,
      false,
    ],
    ["an interrupted smoke check", cancelledRun, detailedJob("cancelled", interruptedAt("Smoke check")), null, true],
    [
      "an interrupted transition upload",
      cancelledRun,
      detailedJob("cancelled", interruptedAt("Upload production Kubernetes deployment transition")),
      null,
      true,
    ],
    [
      "an interrupted Helm upgrade",
      cancelledRun,
      detailedJob("cancelled", interruptedAt("Deploy production Kubernetes release")),
      null,
      false,
    ],
    [
      "a failure followed by a cancellation",
      cancelledRun,
      detailedJob("cancelled", { "Resolve terminal release state": "failure" }),
      null,
      false,
    ],
    [
      "a rollback inside a cancelled job",
      cancelledRun,
      detailedJob("cancelled", { "Roll back production Kubernetes release": "success" }),
      null,
      false,
    ],
    [
      "a marker that was already published",
      cancelledRun,
      detailedJob("cancelled", { "Mark production release": "success" }),
      null,
      false,
    ],
    [
      "a failed job whose marker step never ran",
      run,
      detailedJob("failure", { "Mark production release": "skipped" }),
      null,
      false,
    ],
  ];

  it.each(shapes)(
    "reads %s as the marker's own admission does",
    (_name, sourceRun, productionJob, admission, unverified) => {
      const receipt = buildProductionMarkerRecoveryReceipt({ run: sourceRun, productionJob, checkedAt: at(59) });
      let admitted = true;
      try {
        admitPriorProductionJob(productionJob, { runId: run.id, attempt: 1, workflowHead: run.head_sha });
      } catch {
        admitted = false;
      }
      expect(receipt.eligibility.eligible).toBe(admitted);
      expect(receipt.eligibility.eligible).toBe(admission !== null);
      expect(receipt.eligibility.admission).toBe(admission);
      expect(receipt.eligibility.unverifiedCutover).toBe(unverified);
      expect(receipt.eligibility.mutationPerformed).toBe(false);
    },
  );

  it("names the verification an interrupted job left unfinished and sends the operator away from marker-only", () => {
    const { eligibility } = buildProductionMarkerRecoveryReceipt({
      run: cancelledRun,
      productionJob: detailedJob("cancelled", interruptedAt("Smoke check")),
      checkedAt: at(59),
    });
    expect(eligibility.unfinishedVerification).toEqual([
      "Smoke check",
      "Stage 1 production canary",
      "Verify production Kubernetes deployment transition",
      "Upload production Kubernetes deployment transition",
    ]);
    expect(eligibility.operatorAction).toContain("Do not run marker-only recovery");
    expect(eligibility.operatorAction).toContain("docs/runbooks/doks-platform-operations.md");
  });

  it("refuses a cancelled job from another workflow or without an exact head", () => {
    for (const patch of [{ path: ".github/workflows/other.yml" }, { head_sha: "main" }, { conclusion: "success" }]) {
      const receipt = buildProductionMarkerRecoveryReceipt({
        run: { ...cancelledRun, ...patch },
        productionJob: detailedJob("cancelled"),
        checkedAt: at(59),
      });
      expect(receipt.eligibility.eligible, JSON.stringify(patch)).toBe(false);
    }
  });

  describe("read from the jobs API", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });
    const inspect = async (sourceRun, jobs) => {
      const root = await mkdtemp(join(tmpdir(), "marker-receipt-"));
      try {
        vi.stubEnv("GITHUB_REPOSITORY", "synthetic/receipt");
        vi.stubGlobal(
          "fetch",
          vi.fn(async (url) => Response.json(url.includes("/jobs?") ? { jobs } : sourceRun)),
        );
        await publishReceipt({
          sourceRunId: sourceRun.id,
          sourceAttempt: sourceRun.run_attempt,
          outPath: join(root, "receipt.json"),
          token: "synthetic",
        });
        return JSON.parse(await readFile(join(root, "receipt.json"), "utf8"));
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    };

    it("publishes an eligible receipt for a cancelled run whose job finished its verification", async () => {
      const receipt = await inspect(cancelledRun, [detailedJob("cancelled")]);
      expect(receipt.eligibility).toMatchObject({ eligible: true, admission: "cancelled-after-verification" });
    });

    it("reads a run cancelled before its production job existed as having deployed nothing", async () => {
      const receipt = await inspect(cancelledRun, []);
      expect(receipt.eligibility).toMatchObject({ eligible: false, unverifiedCutover: false });
    });

    it("still refuses a failed run without exactly one production job", async () => {
      await expect(inspect(run, [])).rejects.toThrow("marker-recovery-production-job-missing-or-duplicate");
      await expect(inspect(cancelledRun, [detailedJob("cancelled"), detailedJob("cancelled")])).rejects.toThrow(
        "marker-recovery-production-job-missing-or-duplicate",
      );
    });
  });
});

const readWorkflow = async (name) => parse(await readFile(resolve(".github/workflows", name), "utf8"));
const bash =
  process.platform === "win32"
    ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
    : "bash";

function evaluate(expression, contexts) {
  const names = ["github", "inputs", "matrix", "needs", "runner", "steps"];
  const source = expression.replaceAll(/'[^']*'|\.(?=[a-zA-Z_])/g, (part) => (part === "." ? "?." : part));
  const format = (text, ...values) => text.replaceAll(/\{(\d)\}/g, (_, index) => values[index]);
  return new Function(...names, "format", "fromJSON", "always", `return (${source});`)(
    ...names.map((name) => contexts[name]),
    format,
    JSON.parse,
    () => true,
  );
}
function interpolate(value, contexts) {
  const whole = /^\$\{\{([^}]*)\}\}$/.exec(String(value).trim());
  if (whole) return evaluate(whole[1], contexts);
  return String(value).replaceAll(/\$\{\{([\s\S]*?)\}\}/g, (_, expression) => evaluate(expression, contexts) ?? "");
}

// Runs the workflow's own steps in order against a local GitHub API, as a runner would.
describe("production marker recovery receipt workflow", () => {
  const token = "synthetic-token";
  let root, server, api, runs, artifacts, workflow, passes;

  const failedRun = (id, patch = {}) => ({ ...run, id, updated_at: new Date().toISOString(), ...patch });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "marker-receipt-workflow-"));
    await mkdir(join(root, "scripts"));
    for (const name of ["production-marker-recovery-receipt.mjs", "github-api-limit.mjs"])
      await cp(resolve("scripts", name), join(root, "scripts", name));
    workflow = await readWorkflow("platform-production-marker-recovery-receipt.yml");
    [runs, artifacts, passes] = [[], [], 0];
    server = createServer((request, response) => {
      const url = new URL(request.url, "http://localhost");
      const path = url.pathname.replace("/repos/synthetic/receipt/actions/", "");
      const [, id, detail] = /^runs\/(\d+)(?:\/attempts\/1)?(\/jobs)?$/.exec(path) ?? [];
      const found = runs.find((candidate) => String(candidate.id) === id);
      let body;
      if (request.headers.authorization !== `Bearer ${token}`) body = undefined;
      else if (path === "workflows/platform-production.yml/runs")
        body = {
          workflow_runs: runs.filter((candidate) => candidate.conclusion === url.searchParams.get("status")),
        };
      else if (path === "artifacts")
        body = { artifacts: artifacts.filter(({ name }) => name === url.searchParams.get("name")) };
      else if (found) body = detail ? { jobs: [detailedJob("failure")] } : found;
      response.writeHead(body ? 200 : 404, { "content-type": "application/json" });
      response.end(JSON.stringify(body ?? {}));
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    api = `http://127.0.0.1:${server.address().port}`;
  });
  afterEach(async () => {
    await new Promise((done) => server.close(done));
    await rm(root, { recursive: true, force: true });
  });

  async function runStep(step, contexts, eventPath) {
    const output = join(root, "output");
    await writeFile(output, "");
    const env = {
      ...process.env,
      ...Object.fromEntries(
        Object.entries(step.env ?? {}).map(([name, value]) => [name, String(interpolate(value, contexts) ?? "")]),
      ),
      // GitHub sets these after a step's own env, so a step cannot replace them.
      GITHUB_API_URL: api,
      GITHUB_EVENT_NAME: contexts.github.event_name,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: "synthetic/receipt",
      GITHUB_STEP_SUMMARY: join(root, "summary"),
      RUNNER_TEMP: root,
    };
    await new Promise((done, fail) => {
      execFile(bash, ["-e", "-c", interpolate(step.run, contexts)], { cwd: root, env }, (error, _out, stderr) =>
        error ? fail(new Error(`${step.name}: ${stderr}`)) : done(),
      );
    });
    const lines = (await readFile(output, "utf8")).split("\n").filter(Boolean);
    return Object.fromEntries(
      lines.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
  }

  // Returns the receipts one event publishes, by artifact name.
  async function fire(eventName, event) {
    const eventPath = join(root, "event.json");
    await writeFile(eventPath, JSON.stringify(event));
    passes += 1;
    const contexts = {
      github: { event_name: eventName, event, event_path: eventPath, token, run_id: passes, run_attempt: 1 },
      inputs: event.inputs ?? {},
      runner: { temp: root },
      needs: {},
    };
    const published = {};
    for (const [id, job] of Object.entries(workflow.jobs)) {
      if ([job.needs ?? []].flat().some((name) => !contexts.needs[name])) continue;
      if (job.if && !evaluate(job.if, contexts)) continue;
      const entries = job.strategy ? interpolate(job.strategy.matrix.source, contexts) : [undefined];
      for (const source of entries) {
        const scope = { ...contexts, matrix: { source }, steps: {} };
        for (const step of job.steps) {
          if (step.if && !evaluate(step.if, scope)) continue;
          if (step.run) {
            const outputs = await runStep(step, scope, eventPath);
            if (step.id) scope.steps[step.id] = { outputs };
          } else if (step.uses.startsWith("actions/upload-artifact@")) {
            const name = interpolate(step.with.name, scope);
            published[name] = JSON.parse(await readFile(join(root, step.with.path), "utf8"));
            await rm(join(root, step.with.path));
            artifacts.push(artifact(name));
          }
        }
        contexts.needs[id] = {
          outputs: Object.fromEntries(
            Object.entries(job.outputs ?? {}).map(([name, value]) => [name, interpolate(value, scope)]),
          ),
        };
      }
    }
    return published;
  }
  const artifact = (name, patch = {}) => ({
    name,
    expired: false,
    workflow_run: { head_branch: "main", head_repository_id: 1, repository_id: 1, ...patch },
  });
  const finished = (name, event) => ({ workflow_run: { id: 9, name, event, conclusion: "success" } });
  const mergeGroup = finished("Platform PR", "merge_group");

  it("publishes the receipt an operator asks for", async () => {
    runs = [failedRun(101), failedRun(102, { conclusion: "cancelled" })];
    const receipts = await fire("workflow_dispatch", { inputs: { source_run_id: "101" } });
    expect(Object.values(receipts).map(({ source }) => source.runId)).toEqual([101]);
    expect(Object.values(receipts)[0].eligibility).toMatchObject({ eligible: true, admission: "marker-failure" });
    const cancelled = await fire("workflow_dispatch", { inputs: { source_run_id: "102" } });
    expect(Object.values(cancelled).map(({ source }) => source.runId)).toEqual([102]);
  }, 30_000);

  it("publishes a failed automatic deploy once, on the next merge group, without an event from that deploy", async () => {
    runs = [failedRun(101), failedRun(102), failedRun(103, { conclusion: "success" })];
    const receipts = await fire("workflow_run", mergeGroup);
    expect(Object.keys(receipts)).toEqual(["production-marker-recovery-101-1", "production-marker-recovery-102-1"]);
    expect(await fire("workflow_run", mergeGroup)).toEqual({});
    runs.push(failedRun(104));
    expect(Object.keys(await fire("schedule", {}))).toEqual(["production-marker-recovery-104-1"]);
  }, 30_000);

  it("ignores old failures, and receipts that main did not publish", async () => {
    runs = [failedRun(101), failedRun(102), failedRun(103), failedRun(104, { updated_at: "2020-01-01T00:00:00Z" })];
    artifacts = [
      artifact("production-marker-recovery-101-1", { head_branch: "codex/other" }),
      artifact("production-marker-recovery-102-1", { head_repository_id: 2 }),
      { ...artifact("production-marker-recovery-103-1"), expired: true },
    ];
    expect(Object.keys(await fire("workflow_run", mergeGroup))).toEqual(
      [101, 102, 103].map((id) => `production-marker-recovery-${id}-1`),
    );
  }, 30_000);

  it("does nothing for an ordinary pull request, and never lets one replace a waiting pass", async () => {
    runs = [failedRun(101)];
    const pullRequest = finished("Platform PR", "pull_request");
    expect(await fire("workflow_run", pullRequest)).toEqual({});
    const group = (event_name, event) =>
      interpolate(workflow.concurrency.group, {
        github: { event_name, event, run_id: 7 },
        inputs: event.inputs ?? {},
      });
    const prefix = "platform-production-marker-recovery-receipt-";
    expect(group("workflow_run", pullRequest)).toBe(`${prefix}ignored-7`);
    expect(group("workflow_run", mergeGroup)).toBe(`${prefix}automatic`);
    expect(group("workflow_run", finished("Platform Deploy", "workflow_dispatch"))).toBe(`${prefix}automatic`);
    expect(group("schedule", {})).toBe(`${prefix}automatic`);
    expect(group("workflow_dispatch", { inputs: { source_run_id: "101" } })).toBe(`${prefix}101`);
  }, 30_000);

  it("refuses a run id that is not a number", async () => {
    await expect(fire("workflow_dispatch", { inputs: { source_run_id: "101/../102" } })).rejects.toThrow(
      "marker-recovery-run-id-invalid",
    );
  }, 30_000);

  it("listens to an event GitHub sends while automatic deploys are dispatched with GITHUB_TOKEN", async () => {
    const [deploy, pullRequests, candidate] = await Promise.all(
      ["platform-production.yml", "platform-pr.yml", "platform-release-candidate.yml"].map(readWorkflow),
    );
    const dispatch = candidate.jobs["dispatch-release-candidate"].steps.at(-1);
    expect(dispatch.run).toContain("node ./scripts/dispatch-automatic-release.mjs");
    expect(dispatch.env.GH_TOKEN).toBe("${{ github.token }}");
    expect(workflow.on.workflow_run.workflows).toEqual([deploy.name, pullRequests.name]);
    expect(pullRequests.on).toHaveProperty("merge_group");
    expect(workflow.on.schedule).toHaveLength(1);
  });
});
