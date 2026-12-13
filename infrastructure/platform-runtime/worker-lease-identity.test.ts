import type { WorkerRunner } from "@chase-sets/bounded-context-module";
import { expect, it } from "vitest";
import { createWorkerRunnerLeaseName } from "./worker";
import { createDurableJobLaneRunners } from "./worker-jobs";
import fixture from "./worker-lease-identity.fixture.json" with { type: "json" };

it("binds native job lane lease fixtures to the incumbent worker's stored keys", () => {
  for (const row of fixture.lanes) {
    const runners = createDurableJobLaneRunners({
      workflowName: row.workflow,
      laneCount: row.lane,
      runLane: async () => {
        throw new Error("lease identity must not run a job");
      },
    });
    const runner = runners[row.lane - 1]!;
    expect(runner.name).toBe(row.name);
    expect(createWorkerRunnerLeaseName(runner)).toBe(row.lease);
  }
  for (const row of fixture.leases) {
    const runner = {
      kind: row.kind as WorkerRunner["kind"],
      name: row.name,
      leaseName: row.override ?? undefined,
    };
    expect(createWorkerRunnerLeaseName(runner)).toBe(row.lease);
  }
});
