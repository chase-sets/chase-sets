import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProductionMarkerRecoveryReceipt, main } from "./production-marker-recovery-receipt.mjs";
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
          vi.fn(async () => new Response(JSON.stringify({ jobs }), { status: 200 })),
        );
        await writeFile(join(root, "event.json"), JSON.stringify({ workflow_run: sourceRun }));
        await main({ eventPath: join(root, "event.json"), outPath: join(root, "receipt.json"), token: "synthetic" });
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
