import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { bootstrapPlatformControlPlane, readWorkerQuiesceCohort } from "./control-plane";
import { createEventConsumerAdmission, PLATFORM_WORKER_KIND } from "./worker-event-capability";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
const requirement = { anchorEventType: "thing.created", requiredEventTypes: ["thing.paused", "thing.ended"] };
const required = [requirement.anchorEventType, ...requirement.requiredEventTypes];
/** What a worker reports: hundreds of event types, whatever is asked about. */
const reported = [...required, ...Array.from({ length: 400 }, (_, n) => `another-context.another-thing.changed-${n}`)];

describe("worker event admission Postgres integration", () => {
  let pools: Readonly<Record<"control", PgTransactionalPool>>;

  beforeAll(async () => {
    if (!adminDatabaseUrl) {
      throw new Error("TEST_DATABASE_URL is required for platform-runtime worker event admission DB tests.");
    }
    const databaseUrls = createMultiContextTestDatabaseUrls(adminDatabaseUrl, ["control"], "platform_admission");
    await ensureMultiContextTestDatabases(adminDatabaseUrl, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapPlatformControlPlane(pools.control);
    await pools.control.query(
      "INSERT INTO platform_worker_quiesces (worker_kind, quiesced_at) VALUES ($1, now() - interval '1 hour')",
      [PLATFORM_WORKER_KIND],
    );
  });

  afterAll(async () => {
    if (pools) {
      await closeMultiContextTestPools(pools);
    }
  });

  /** Workers that started and were last heard of so long ago. */
  const workers = (name: string, count: number, started: string, heard: string, events: unknown) =>
    pools.control.query(
      `INSERT INTO platform_worker_heartbeats (worker_id, worker_kind, metadata, started_at, heartbeat_at)
       SELECT $1 || '-' || n, $2, $3::jsonb, now() - $4::interval, now() - $5::interval
       FROM generate_series(1, $6::int) AS n`,
      [
        name,
        PLATFORM_WORKER_KIND,
        JSON.stringify({ consumedEventTypes: events, runnerCount: 1 }),
        started,
        heard,
        count,
      ],
    );
  const check = () => createEventConsumerAdmission({ open: true, db: pools.control, requirement }).check();

  it("reads little however many workers there were, and still refuses for the one that is in the way", async () => {
    await workers("retired", 1_000, "3 days", "2 days", reported);
    await workers("since", 200, "50 minutes", "40 minutes", reported);
    await workers("current", 1, "30 minutes", "0 seconds", reported);

    await expect(check()).resolves.toEqual({ admitted: true });
    const cohort = await readWorkerQuiesceCohort(pools.control, PLATFORM_WORKER_KIND, required);
    expect(cohort.workers).toHaveLength(201);
    expect(cohort.workers.at(-1)).toMatchObject({
      worker_id: "current-1",
      metadata: { consumedEventTypes: expect.arrayContaining(required) },
    });
    // Everything the workers reported is more than 20 MB.
    expect(JSON.stringify(cohort).length).toBeLessThan(60_000);

    // One that is long unheard of and does not read them all may be running still.
    await workers("behind", 1, "55 minutes", "54 minutes", required.slice(0, 2));
    await expect(check()).resolves.toEqual({
      admitted: false,
      reason: "worker_without_capability",
      workerIds: ["behind-1"],
    });
    await pools.control.query("DELETE FROM platform_worker_heartbeats WHERE worker_id = 'behind-1'");
    await workers("silent", 1, "3 days", "1 second", "all");
    await expect(check()).resolves.toMatchObject({ reason: "worker_without_capability", workerIds: ["silent-1"] });
    await pools.control.query("DELETE FROM platform_worker_heartbeats WHERE worker_id = 'silent-1'");

    await pools.control.query(
      `INSERT INTO platform_control_leases (lease_name, owner_id, fencing_token, expires_at, acquired_at, renewed_at)
       VALUES ('kept', 'retired-7', 1, now() + interval '1 minute', now(), now())`,
    );
    await expect(check()).resolves.toEqual({
      admitted: false,
      reason: "retired_worker_holds_lease",
      workerIds: ["retired-7"],
    });
  });

  it("counts a worker as running from the millisecond of the quiesce on", async () => {
    const at = async (offset: string) => {
      await pools.control.query("DELETE FROM platform_worker_heartbeats");
      await workers("current", 1, "30 minutes", "0 seconds", required);
      await pools.control.query(
        `UPDATE platform_worker_quiesces SET quiesced_at = date_trunc('milliseconds', quiesced_at) + interval '900 microseconds'`,
      );
      await pools.control.query(
        `INSERT INTO platform_worker_heartbeats (worker_id, worker_kind, metadata, started_at, heartbeat_at)
         SELECT 'near', worker_kind, '{}', quiesced_at - interval '1 minute',
           date_trunc('milliseconds', quiesced_at) + $1::interval
         FROM platform_worker_quiesces`,
        [offset],
      );
      return check();
    };
    await expect(at("100 microseconds")).resolves.toMatchObject({ workerIds: ["near"] });
    await expect(at("-1 microsecond")).resolves.toEqual({ admitted: true });
  });

  it("stays closed while no quiesce was ever recorded", async () => {
    await pools.control.query("DELETE FROM platform_worker_quiesces");
    await workers("current", 1, "30 minutes", "0 seconds", required);
    await expect(check()).resolves.toEqual({ admitted: false, reason: "workers_not_quiesced", workerIds: [] });
  });
});
