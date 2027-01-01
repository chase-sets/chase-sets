import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkerRunner } from "@chase-sets/bounded-context-module";
import {
  composedNativeJobs,
  durableLaneWork,
  NATIVE_JOBS,
  nativeJobDelivers,
  nativeJobIncumbent,
  nativeJobStandsAlone,
  placeNativeJobs,
  type NativeJobName,
} from "../src/native-jobs";
import { createPlatformWorkerJobComposition } from "../src/worker-job-composition";
import { censusInput, censusRetention } from "./runner-census-test-support";

afterEach(() => {
  vi.unstubAllEnvs();
});

const RECOVERY = "auth.agent-grant-revocation-recovery";
const WEBHOOKS = "auth.agent-webhook-dispatcher";
const CLEANUP = "support-evidence-operation-cleanup";

const compose = (profile: "landing" | "proof" | "public", enabled = true) =>
  createPlatformWorkerJobComposition(censusInput(profile, enabled), censusRetention);
const native = (name: string): WorkerRunner => ({
  name,
  kind: "job",
  leaseName: `native-job:${name}`,
  runOnce: async () => ({ processed: 0, lastGlobalPosition: "0" as never }),
});
const names = (runners: readonly WorkerRunner[]) => runners.map(({ name }) => name);
/** The same service with something else at this path. */
const having = (service: unknown, [key, ...rest]: readonly string[], value: unknown): unknown =>
  new Proxy(service as object, {
    get: (target, name) => {
      const found: unknown = Reflect.get(target, name);
      if (name !== key) return found;
      return rest.length > 0 ? having(found, rest, value) : value;
    },
  });

describe("the place a native job takes", () => {
  it("is its TypeScript runner's, whichever group that was composed in", () => {
    const composed = compose("public");
    // Lanes of durable work sit in three of the groups.
    for (const group of ["jobs", "inventory-jobs", "outbound-jobs"] as const)
      expect(names(composed[group]), group).toContainEqual(expect.stringMatching(/^job:.+\.lane-1$/u));
    for (const [group, runners] of Object.entries(composed)) {
      expect(runners, group).not.toEqual([]);
      for (const incumbent of runners) {
        const hosted = native(incumbent.name);
        const placed = placeNativeJobs(composed, [hosted]);
        // A dispatcher stays in its group, but for the recovery, which waits for the projections' admission.
        const stays = group === "dispatch" && incumbent.name !== RECOVERY;
        expect(placed, incumbent.name).toEqual({
          groups: {
            ...composed,
            [group]: runners.flatMap((runner) => (runner !== incumbent ? [runner] : stays ? [hosted] : [])),
          },
          native: stays ? [] : [hosted],
        });
        // One of the two runs it, and it is the host.
        const run = [...Object.values(placed.groups).flat(), ...placed.native];
        expect(run.filter(({ name }) => name === incumbent.name)).toEqual([hosted]);
        expect(run).not.toContain(incumbent);
      }
    }
  });

  it("is beside no other native job for one that delivers, so that no long job is ahead of it", () => {
    const composed = compose("public");
    const listed = (Object.keys(NATIVE_JOBS) as NativeJobName[]).map(native);
    const { groups, native: apart } = placeNativeJobs(composed, listed);
    const delivers = ({ name }: WorkerRunner) => nativeJobDelivers(name as NativeJobName);
    expect(groups.dispatch).toHaveLength(11);
    expect(groups.dispatch.every((runner) => listed.includes(runner) && delivers(runner))).toBe(true);
    expect(apart.filter(delivers)).toEqual([]);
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

  it("is taken only where this worker runs the job itself", () => {
    const listed = [RECOVERY, WEBHOOKS, CLEANUP].map(native);
    const served = (change: (input: ReturnType<typeof censusInput>) => ReturnType<typeof censusInput>) => {
      const composed = createPlatformWorkerJobComposition(change(censusInput("public")), censusRetention);
      const kept = composedNativeJobs(listed, composed);
      const { groups, native: apart } = placeNativeJobs(composed, listed);
      const run = [...Object.values(groups).flat(), ...apart];
      expect(listed.filter((runner) => run.includes(runner))).toEqual(kept);
      return names(kept);
    };
    const changed = (context: string, path: readonly string[], value?: unknown) =>
      served((input) => {
        const services = { ...input.services, [context]: having(input.services[context], path, value) };
        return { ...input, services, runtime: { ...input.runtime, services } };
      });
    expect(served((input) => input)).toEqual([RECOVERY, WEBHOOKS, CLEANUP]);
    // Without Auth there is no webhook to send and no grant to finish.
    const besideAuth = served((input) => {
      const mountedContexts = input.runtime.mountedContexts.filter(({ contextName }) => contextName !== "auth");
      return { ...input, runtime: { ...input.runtime, mountedContexts } };
    });
    expect(besideAuth).toEqual([CLEANUP]);
    // A recovery needs both Identity's revocations and Payments' part in them.
    expect(changed("identity", ["agentGrantRevocations"])).toEqual([WEBHOOKS, CLEANUP]);
    expect(changed("payments", ["payments", "revokeSavedCheckoutInstrumentsForAgentGrant"])).toEqual([
      WEBHOOKS,
      CLEANUP,
    ]);
    // The cleanup needs a binding that allows it.
    const denied = { kind: "not-mounted" };
    expect(changed("platform-operations", ["supportRequests", "attachmentCleanup"], denied)).toEqual([
      RECOVERY,
      WEBHOOKS,
    ]);
  });

  it("never adds a job this worker did not compose", () => {
    const listed = [...Object.keys(NATIVE_JOBS), "job:inventory.import-batches.lane-99", "job:unknown.jobs.lane-1"];
    // Landing composes a few lanes alone; without their settings a worker leaves some of its schedules out.
    for (const composed of [compose("landing"), compose("public", false)]) {
      const composedNames = names(Object.values(composed).flat());
      const kept = composedNativeJobs(listed.map(native), composed);
      const alone = listed.filter(nativeJobStandsAlone);
      expect(names(kept)).toEqual(
        listed.filter((name) => alone.includes(name) || composedNames.includes(nativeJobIncumbent(name))),
      );
      expect(kept.length).toBeLessThan(Object.keys(NATIVE_JOBS).length);
      const { groups, native: apart } = placeNativeJobs(composed, listed.map(native));
      const run = names([...Object.values(groups).flat(), ...apart]);
      expect(run.map(nativeJobIncumbent).sort()).toEqual([...composedNames, ...alone].sort());
    }
  });

  it("is its own where no worker has a TypeScript runner for the job", () => {
    const alone = Object.keys(NATIVE_JOBS).filter(nativeJobStandsAlone);
    expect(alone).toHaveLength(5);
    for (const composed of [compose("landing"), compose("public")]) {
      // One with a runner after all would run twice.
      const composedNames = names(Object.values(composed).flat());
      expect(alone.filter((name) => composedNames.includes(name))).toEqual([]);
      const hosted = alone.map(native);
      expect(composedNativeJobs(hosted, composed)).toEqual(hosted);
      expect(placeNativeJobs(composed, hosted)).toEqual({ groups: composed, native: hosted });
    }
    expect(nativeJobStandsAlone(RECOVERY)).toBe(false);
    expect(nativeJobStandsAlone("toString")).toBe(false);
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

  it("asks for no pass of a job that waits for one of its units, where its lane says so", () => {
    const { backoff, ...units } = { table: "example_units", kinds: ["c"], backoff: true } as const;
    const open = "(unit.state = 'queued' OR (unit.state = 'running' AND unit.claimed_until <= now()))";
    const [always, waits] = [units, { ...units, backoff }].map((asked) =>
      durableLaneWork(LANE, { jobs: "example_jobs", units: asked }),
    );
    expect(waits).toBe(
      always!.replace(
        open,
        `(${open} AND (job.status = 'queued' OR unit.job_id NOT IN (SELECT job_id FROM example_units` +
          " WHERE state = 'queued' AND attempt_count > 0 AND updated_at > now()" +
          " - LEAST(60000, 1000 * power(2, LEAST(attempt_count - 1, 10))) * interval '1 millisecond')))",
      ),
    );
    // The host's own claim, and how long it has a unit wait.
    const host = (file: string) =>
      readFileSync(new URL(`../../../infrastructure/platform-runtime/native/src/${file}.rs`, import.meta.url), "utf8")
        .replace(/\s+/gu, " ")
        .replace(/ \)/gu, ")");
    const claim = host("durable_job_work_units");
    expect(claim).toContain(
      "AND (job.status = 'queued' OR NOT EXISTS ( SELECT 1 FROM {units} AS waiting WHERE waiting.job_id = job.job_id" +
        " AND waiting.state = 'queued' AND waiting.attempt_count > 0 AND waiting.updated_at > now() -" +
        " (LEAST($3::numeric, $2::numeric * power(2::numeric, LEAST(waiting.attempt_count - 1, 10)))" +
        "::integer::text || ' milliseconds')::interval))",
    );
    expect(host("durable_job_acquire")).toContain("fn default() -> Self { Self::new(10, 1_000, 60_000) }");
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
    // The store says the same of a unit in a form that no index fits.
    const stored =
      "CASE unit.state WHEN 'queued' THEN true WHEN 'running' THEN unit.claimed_until <= now() ELSE false END";
    for (const text of [parent, flat(stored)]) expect(store("durable-job-work-units")).toContain(text);
    for (const text of [parent, unit]) expect(question).toContain(text);
  });
});
