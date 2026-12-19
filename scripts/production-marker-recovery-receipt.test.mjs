import { describe, expect, it } from "vitest";
import { buildProductionMarkerRecoveryReceipt } from "./production-marker-recovery-receipt.mjs";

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
