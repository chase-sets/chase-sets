import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkerRunner } from "@chase-sets/bounded-context-module";
import {
  composedNativeJobs,
  durableLaneWork,
  NATIVE_JOBS,
  nativeJobIncumbent,
  placeNativeJobs,
} from "../src/native-jobs";
import { createPlatformWorkerJobComposition } from "../src/worker-job-composition";
import { censusInput, censusRetention } from "./runner-census-test-support";

afterEach(() => {
  vi.unstubAllEnvs();
});

const compose = (profile: "landing" | "proof" | "public", enabled = true) =>
  createPlatformWorkerJobComposition(censusInput(profile, enabled), censusRetention);
const native = (name: string): WorkerRunner => ({
  name,
  kind: "job",
  leaseName: `native-job:${name}`,
  runOnce: async () => ({ processed: 0, lastGlobalPosition: "0" as never }),
});
const names = (runners: readonly WorkerRunner[]) => runners.map(({ name }) => name);

describe("the place a native job takes", () => {
  it("is its TypeScript runner's, whichever group that was composed in", () => {
    const composed = compose("public");
    // Lanes of durable work sit in two of the groups.
    for (const group of ["jobs", "inventory-jobs"] as const)
      expect(names(composed[group]), group).toContainEqual(expect.stringMatching(/^job:.+\.lane-1$/u));
    for (const [group, runners] of Object.entries(composed)) {
      expect(runners, group).not.toEqual([]);
      for (const incumbent of runners) {
        const hosted = native(incumbent.name);
        const placed = placeNativeJobs(composed, [hosted]);
        const dispatched = group === "dispatch";
        expect(placed, incumbent.name).toEqual({
          groups: {
            ...composed,
            [group]: runners.flatMap((runner) => (runner !== incumbent ? [runner] : dispatched ? [hosted] : [])),
          },
          native: dispatched ? [] : [hosted],
        });
        // One of the two runs it, and it is the host.
        const run = [...Object.values(placed.groups).flat(), ...placed.native];
        expect(run.filter(({ name }) => name === incumbent.name)).toEqual([hosted]);
        expect(run).not.toContain(incumbent);
      }
    }
  });

  it("is that of the lane a job with a name of its own stands in for", () => {
    const composed = compose("public");
    const hosted = native("inventory.channel-sku-rematch");
    const { groups, native: apart } = placeNativeJobs(composed, [hosted]);
    expect(apart).toEqual([hosted]);
    expect(names(composed["inventory-jobs"])).toContain("job:inventory.channel-sku-rematch.lane-1");
    expect(names(groups["inventory-jobs"])).not.toContain("job:inventory.channel-sku-rematch.lane-1");
  });

  it("stays with TypeScript for every job the host did not take over", () => {
    const composed = compose("public");
    expect(placeNativeJobs(composed, [])).toEqual({ groups: composed, native: [] });
  });

  it("never adds a job this worker did not compose", () => {
    const listed = [...Object.keys(NATIVE_JOBS), "job:inventory.import-batches.lane-99", "job:unknown.jobs.lane-1"];
    // Landing composes a few lanes alone; without their settings a worker leaves some of its schedules out.
    for (const composed of [compose("landing"), compose("public", false)]) {
      const composedNames = names(Object.values(composed).flat());
      const kept = composedNativeJobs(listed.map(native), composed);
      expect(names(kept)).toEqual(listed.filter((name) => composedNames.includes(nativeJobIncumbent(name))));
      expect(kept.length).toBeLessThan(Object.keys(NATIVE_JOBS).length);
      const { groups, native: apart } = placeNativeJobs(composed, listed.map(native));
      const run = names([...Object.values(groups).flat(), ...apart]);
      expect(run.map(nativeJobIncumbent).sort()).toEqual([...composedNames].sort());
    }
  });
});

describe("what a lane of durable work asks before it takes the host", () => {
  const LANE = "job:example.jobs.lane-1";

  it("names its jobs, their units and whatever else it finds work in", () => {
    const jobs = "example_jobs";
    const whole =
      "SELECT 1 FROM example_jobs WHERE job_kind IN ('a', 'b') AND ((status = 'running'" +
      " AND claim_owner_id IN ('parked:job:example.jobs.lane-1', 'parked:job:example.jobs.lane-1~last'))" +
      " OR ((status = 'queued' OR (status = 'running' AND claimed_until <= now())) AND next_eligible_at <= now()))";
    const parts =
      "SELECT 1 FROM example_units AS unit JOIN example_jobs AS job ON job.job_id = unit.job_id" +
      " WHERE job.status IN ('queued', 'running') AND job.job_kind IN ('c')" +
      " AND ((unit.state = 'running' AND unit.claim_owner_id = 'parked:job:example.jobs.lane-1')" +
      " OR (unit.state = 'queued' OR (unit.state = 'running' AND unit.claimed_until <= now())))";
    const units = { table: "example_units", kinds: ["c"] };
    expect(durableLaneWork(LANE, { jobs, kinds: ["a", "b"] })).toBe(`SELECT 1 WHERE EXISTS (${whole})`);
    expect(durableLaneWork(LANE, { jobs, units })).toBe(`SELECT 1 WHERE EXISTS (${parts})`);
    expect(durableLaneWork(LANE, { jobs, kinds: ["a", "b"], units, also: ["SELECT 1 FROM example_changes"] })).toBe(
      `SELECT 1 WHERE EXISTS (${whole}) OR EXISTS (${parts}) OR EXISTS (SELECT 1 FROM example_changes)`,
    );
  });

  it("finds what the stores' own claims would", () => {
    const flat = (text: string) => text.replace(/\s+/gu, "");
    const store = (name: string) =>
      flat(readFileSync(new URL(`../../../infrastructure/platform-runtime/${name}.ts`, import.meta.url), "utf8"));
    const units = { table: "example_units", kinds: ["c"] };
    const question = flat(durableLaneWork(LANE, { jobs: "example_jobs", kinds: ["a"], units }));
    const job = flat("(status = 'queued' OR (status = 'running' AND claimed_until <= now()))");
    const eligible = flat("AND next_eligible_at <= now()");
    // Its question leaves out the attempts, as a claim also fails a job that has none left.
    expect(store("durable-job-store")).toContain(`WHERE${job}ANDattempt_count<$4::integer${eligible}`);
    expect(store("durable-job-store")).toContain(`WHERE${job}ANDattempt_count>=$2::integer${eligible}`);
    expect(question).toContain(job + eligible);
    const parent = flat("WHERE job.status IN ('queued', 'running') AND ");
    const unit = flat("(unit.state = 'queued' OR (unit.state = 'running' AND unit.claimed_until <= now()))");
    for (const text of [parent, unit]) {
      expect(store("durable-job-work-units")).toContain(text);
      expect(question).toContain(text);
    }
  });
});
