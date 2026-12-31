import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresUcpIdempotencyStore, platformUcpRuntimeSchemaSql } from "./ucp";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;

describe("kept idempotency keys", () => {
  let pools: Readonly<Record<"control", PgTransactionalPool>>;

  beforeAll(async () => {
    if (!adminDatabaseUrl) throw new Error("TEST_DATABASE_URL is required for idempotency DB tests.");
    const databaseUrls = createMultiContextTestDatabaseUrls(adminDatabaseUrl, ["control"], "agent_repeat_keys");
    await ensureMultiContextTestDatabases(adminDatabaseUrl, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.control.query(platformUcpRuntimeSchemaSql);
  });

  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  const store = () =>
    createPostgresUcpIdempotencyStore<Readonly<{ ok: boolean }>>(pools.control, {
      retentionMs: 7 * 24 * 60 * 60 * 1000,
    });
  const reserve = (requestHash = "hash_1") =>
    store().reserve({ key: "key_1", requestHash, createdAt: new Date().toISOString() });
  const finish = async () => {
    const reservation = await reserve();
    expect(reservation.outcome).toBe("reserved");
    await store().complete({ ...reservation.record, response: { ok: true } });
  };
  const age = (interval: string) =>
    pools.control.query(
      `UPDATE platform_ucp_idempotency_records
       SET created_at = created_at - $1::interval, updated_at = updated_at - $1::interval,
           expires_at = expires_at - $1::interval`,
      [interval],
    );

  it("repeats a finished answer for seven days from its finish and refuses the key after that", async () => {
    const reservation = await reserve();
    await age("90 seconds");
    await store().complete({ ...reservation.record, response: { ok: true } });
    const kept = await pools.control.query<{ days: string }>(
      "SELECT extract(epoch FROM expires_at - updated_at) / 86400 AS days FROM platform_ucp_idempotency_records",
    );
    expect(Number(kept.rows[0].days)).toBe(7);

    await age("6 days 23 hours 59 minutes");
    expect(await reserve()).toMatchObject({ outcome: "completed", record: { response: { ok: true } } });
    await age("1 minute");
    expect((await reserve()).outcome).toBe("expired");
    expect((await reserve("hash_2")).outcome).toBe("conflict");
    await age("1 year");
    expect((await reserve()).outcome).toBe("expired");
  });

  it("calls a reservation in progress for two minutes, then unknown for good", async () => {
    expect((await reserve()).outcome).toBe("reserved");
    await age("1 minute 50 seconds");
    expect((await reserve()).outcome).toBe("pending");
    await age("10 seconds");
    expect((await reserve()).outcome).toBe("unknown");
    expect((await reserve("hash_2")).outcome).toBe("conflict");
    await age("1 year");
    expect((await reserve()).outcome).toBe("unknown");
  });

  it("takes the answer of a call that finishes after its outcome read as unknown", async () => {
    const reservation = await reserve();
    await age("5 minutes");
    expect((await reserve()).outcome).toBe("unknown");
    await store().complete({ ...reservation.record, response: { ok: true } });
    expect(await reserve()).toMatchObject({ outcome: "completed", record: { response: { ok: true } } });
  });

  it("frees a key only while its call has not finished", async () => {
    await reserve();
    await store().abandon({ key: "key_1", requestHash: "hash_1" });
    await finish();
    await store().abandon({ key: "key_1", requestHash: "hash_1" });
    expect((await reserve()).outcome).toBe("completed");
  });

  it("treats a completed key without an answer as unknown", async () => {
    await finish();
    await pools.control.query("UPDATE platform_ucp_idempotency_records SET response = NULL");
    expect((await reserve()).outcome).toBe("unknown");
  });

  describe("beside the release before it", () => {
    /** The statement that release reserves with. It takes over a reservation whose expiry has passed. */
    const reserveBefore = () =>
      pools.control.query(
        `INSERT INTO platform_ucp_idempotency_records (
           key, request_hash, response, status, created_at, expires_at, updated_at
         ) VALUES ('key_1', 'hash_1', NULL, 'pending', now(), now() + interval '2 minutes', now())
         ON CONFLICT (key) DO UPDATE
         SET request_hash = EXCLUDED.request_hash, response = NULL, status = 'pending',
             created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at, updated_at = now()
         WHERE platform_ucp_idempotency_records.status = 'pending'
           AND platform_ucp_idempotency_records.expires_at IS NOT NULL
           AND platform_ucp_idempotency_records.expires_at <= now()
         RETURNING key`,
      );

    it("keeps its own reservations from being taken over", async () => {
      await reserve();
      await age("1 hour");
      expect((await reserveBefore()).rows).toEqual([]);
      expect((await reserve()).outcome).toBe("unknown");
    });

    it("does not take over that release's reservations", async () => {
      expect((await reserveBefore()).rows).toHaveLength(1);
      expect((await reserve()).outcome).toBe("pending");
      await age("1 hour");
      expect((await reserve()).outcome).toBe("unknown");
    });

    it("repeats an answer that release kept with a two minute expiry", async () => {
      await reserveBefore();
      await pools.control.query(
        "UPDATE platform_ucp_idempotency_records SET response = '{\"ok\":true}', status = 'completed'",
      );
      await age("1 day");
      expect(await reserve()).toMatchObject({ outcome: "completed", record: { response: { ok: true } } });
    });
  });
});
