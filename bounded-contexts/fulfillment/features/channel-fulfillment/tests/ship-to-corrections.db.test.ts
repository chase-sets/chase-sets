import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { executeRetentionSweepBatch } from "@chase-sets/platform-runtime/retention-sweep";
import { module as fulfillment } from "../../../index";
import { anotherPurchaseTarget, purchaseTarget } from "../domain/postage";
import { shipToBasis } from "../domain/ship-to";
import {
  postgresShipToCorrections,
  shipToCorrectedType,
  shipToCorrectionRemovedType,
  shipToCorrectionStamp,
  shipToCorrectionStream,
  type ShipToCorrectionChange,
} from "../read-model/ship-to-corrections";
import {
  claimReservedPostageOperation,
  reservePostageOperation,
  transitionPostageOperation,
} from "../../shipments/read-model/postage-operation-authority";

const seller = { tenantId: "tnt_identity", sellerAccountId: "acc_seller" };
const context = {
  tenantId: seller.tenantId as never,
  audit: { performedByUserId: "usr_seller" as never, forAccountId: seller.sellerAccountId as never },
};
const recordId = `cfr_${"a".repeat(64)}`;
const marketplace = {
  name: "Synthetic Recipient",
  line1: "1 Test St",
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
};
const corrected = { ...marketplace, line1: "12 Corrected Ave", country: "US" as const };
const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseUrl ? describe : describe.skip;

/** Hosted PostgreSQL coverage. Never run this file on a workstation. */
describeDb("a seller's corrected ship-to address (hosted DB)", () => {
  let pool: PgTransactionalPool;
  /** A second connection pool, for the other party to a lock. */
  let other: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["fulfillment"], "channel_ship_to_corrections");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pool = createMultiContextTestPools(urls).fulfillment;
    other = createMultiContextTestPools(urls).fulfillment;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await bootstrapContextDatabase(fulfillment, pool);
  });

  afterAll(async () => {
    if (other) await closeMultiContextTestPools({ fulfillment: other });
    if (pool) await closeMultiContextTestPools({ fulfillment: pool });
  });

  const setup = () => {
    const store = createPostgresEventStore({ pool });
    return { store, corrections: postgresShipToCorrections(pool, store) };
  };
  const change = (over: Partial<ShipToCorrectionChange> = {}): ShipToCorrectionChange => ({
    context,
    ...seller,
    recordId,
    targetKey: purchaseTarget(recordId, "test"),
    attempt: "11111111-1111-4111-8111-111111111111",
    expectedRevision: 0,
    basis: shipToBasis(marketplace),
    shipTo: corrected,
    changed: ["line1"],
    originalReceivedAt: "2026-12-20T08:00:00.000Z",
    now: "2026-12-24T12:00:00.000Z",
    ...over,
  });
  const lapsed = async (
    corrections: ReturnType<typeof setup>["corrections"],
    sellerAccountId = seller.sellerAccountId,
  ) => [...(await corrections.lapsed({ sellerAccountId, recordIds: [recordId] }))];
  const received = async () =>
    (
      await pool.query<{ at: Date }>(
        "SELECT original_received_at AS at FROM fulfillment_channel_ship_to_corrections WHERE record_id = $1",
        [recordId],
      )
    ).rows[0]?.at.toISOString();
  const sweep = () => fulfillment.retentionSweeps!.find(({ name }) => name === "channel-ship-to-corrections")!;
  const read = async (corrections: ReturnType<typeof setup>["corrections"], sellerAccountId = seller.sellerAccountId) =>
    (await corrections.read({ sellerAccountId, recordIds: [recordId] })).get(recordId);
  /** A purchase of the order's label in one provider mode, left reserved. */
  const reserve = async (
    providerMode: "test" | "production",
    keyDigest: string,
    targetKey = purchaseTarget(recordId, providerMode),
  ) => {
    await pool.query(
      `INSERT INTO fulfillment_channel_fulfillment_record_tenant_resolutions
         (channel_fulfillment_record_id, tenant_id, seller_account_id, status, reason_code, resolved_at)
       VALUES ($1,$2,$3,'resolved','accepted',now()) ON CONFLICT DO NOTHING`,
      [recordId, seller.tenantId, seller.sellerAccountId],
    );
    const { operation } = await reservePostageOperation(pool, {
      ...seller,
      providerName: "easypost",
      providerMode,
      subjectKind: "channel-fulfillment-record",
      subjectId: recordId,
      keyDigest,
      requestHash: keyDigest,
      targetKey,
      operationKind: "purchase-usps-label",
      request: { batch: "batch_db_1" },
    });
    return operation;
  };

  it("saves a change once, with who made it and when, and records it without the address", async () => {
    const { store, corrections } = setup();
    const first = await corrections.change(change());
    expect(first).toMatchObject({
      outcome: "saved",
      correction: {
        recordId,
        revision: 1,
        basis: shipToBasis(marketplace),
        shipTo: corrected,
        correctedByUserId: "usr_seller",
        correctedAt: "2026-12-24T12:00:00.000Z",
      },
    });

    // The same request again, as a double click or a replay sends it, changes nothing more.
    const again = await corrections.change(change({ now: "2026-12-24T12:05:00.000Z" }));
    expect(again).toEqual(first);
    expect(await read(corrections)).toEqual(first.correction);
    expect(await received()).toBe("2026-12-20T08:00:00.000Z");

    // The same attempt with another address, or with none, is not the same change: it is never
    // answered as saved, and nothing changes.
    for (const shipTo of [{ ...corrected, line1: "14 Other Ave" }, { ...corrected, line1: "12 CORRECTED AVE" }, null]) {
      expect(await corrections.change(change({ shipTo }))).toEqual({ outcome: "stale", correction: first.correction });
    }
    expect(await read(corrections)).toEqual(first.correction);
    expect(await store.readStream({ streamId: shipToCorrectionStream(recordId) })).toHaveLength(1);

    const removed = await corrections.change(
      change({ attempt: "22222222-2222-4222-8222-222222222222", expectedRevision: 1, shipTo: null, changed: [] }),
    );
    expect(removed).toMatchObject({ outcome: "saved", correction: { revision: 2, shipTo: null } });

    const events = await store.readStream({ streamId: shipToCorrectionStream(recordId) });
    expect(events.map((event) => event.eventType)).toEqual([shipToCorrectedType, shipToCorrectionRemovedType]);
    expect(events[0]!.payload).toEqual({
      channelFulfillmentRecordId: recordId,
      revision: 1,
      attempt: "11111111-1111-4111-8111-111111111111",
      changed: ["line1"],
    });
    expect(events[0]).toMatchObject({ performedByUserId: "usr_seller", forAccountId: seller.sellerAccountId });
    const written = JSON.stringify(events);
    for (const part of ["Corrected Ave", "Test St", "Synthetic Recipient", "60601", shipToBasis(marketplace)]) {
      expect(written).not.toContain(part);
    }
  });

  it("refuses a change made from an older revision and never shows or changes another seller's row", async () => {
    const { store, corrections } = setup();
    await corrections.change(change());

    const stale = await corrections.change(
      change({ attempt: "33333333-3333-4333-8333-333333333333", shipTo: { ...corrected, line1: "40 Late Rd" } }),
    );
    expect(stale).toMatchObject({ outcome: "stale", correction: { revision: 1, shipTo: corrected } });

    const other = await corrections.change(
      change({ sellerAccountId: "acc_other", attempt: "44444444-4444-4444-8444-444444444444", expectedRevision: 1 }),
    );
    expect(other).toEqual({ outcome: "stale", correction: null });
    expect(await read(corrections, "acc_other")).toBeUndefined();
    expect(await read(corrections)).toMatchObject({ revision: 1, shipTo: corrected });
    expect(await store.readStream({ streamId: shipToCorrectionStream(recordId) })).toHaveLength(1);
  });

  it("saves nothing while a purchase holds the order's label, and saves again once it closed without one", async () => {
    const { store, corrections } = setup();
    const operation = await reserve("test", "digest_purchase");

    expect(await corrections.change(change())).toEqual({ outcome: "busy", correction: null });
    expect(await read(corrections)).toBeUndefined();
    expect(await store.readStream({ streamId: shipToCorrectionStream(recordId) })).toEqual([]);

    const claim = (await claimReservedPostageOperation(pool, operation))!;
    await transitionPostageOperation(pool, {
      claim,
      from: "reserved",
      to: "failed-safe",
      closedReason: "order-changed",
      completedAt: "2026-12-24T12:10:00.000Z",
    });
    expect(await corrections.change(change())).toMatchObject({ outcome: "saved", correction: { revision: 1 } });
  });

  it("saves nothing while a purchase of another label for the order holds it", async () => {
    const { corrections } = setup();
    await reserve("test", "digest_another", anotherPurchaseTarget(recordId, "test", "a".repeat(64)));
    expect(await corrections.change(change())).toEqual({ outcome: "busy", correction: null });
    // It holds the order in its own provider mode only.
    const live = change({ targetKey: purchaseTarget(recordId, "production") });
    expect(await corrections.change(live)).toMatchObject({ outcome: "saved" });
  });

  it("is not held by a purchase in the other provider mode", async () => {
    const { corrections } = setup();
    await reserve("production", "digest_live");
    expect(await corrections.change(change())).toMatchObject({ outcome: "saved" });
    const live = change({
      attempt: "55555555-5555-4555-8555-555555555555",
      expectedRevision: 1,
      targetKey: purchaseTarget(recordId, "production"),
    });
    expect(await corrections.change(live)).toMatchObject({ outcome: "busy", correction: { revision: 1 } });
  });

  it("tells a purchase whether the corrections it planned with still stand, after any change in flight", async () => {
    const { corrections } = setup();
    const none = new Map([[recordId, ""]]);
    expect(await corrections.unchanged({ ...seller, stamps: none })).toBe(true);
    expect(await corrections.unchanged({ ...seller, stamps: new Map() })).toBe(true);

    const { correction } = await corrections.change(change());
    const stamp = new Map([[recordId, shipToCorrectionStamp(correction!)]]);
    expect(await corrections.unchanged({ ...seller, stamps: none })).toBe(false);
    expect(await corrections.unchanged({ ...seller, stamps: stamp })).toBe(true);

    // A change that holds the order's lock, on its own connection, is waited for, then seen.
    let answered: boolean | undefined;
    let asked: Promise<void> | undefined;
    await withPgTransaction(other, async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('fulfillment-channel-ship-to:' || $1, 0))", [
        recordId,
      ]);
      asked = corrections.unchanged({ ...seller, stamps: stamp }).then((value) => void (answered = value));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(answered).toBeUndefined();
      await db.query(
        "UPDATE fulfillment_channel_ship_to_corrections SET revision = 2, attempt = $2 WHERE record_id = $1",
        [recordId, "66666666-6666-4666-8666-666666666666"],
      );
    });
    await asked;
    expect(answered).toBe(false);
  });

  it("deletes a correction 90 days after the address it corrects was received, however late it was given", async () => {
    const { corrections } = setup();
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    // Given today, of an address received 89 days ago: it has one day left, not ninety.
    await corrections.change(change({ now: new Date().toISOString(), originalReceivedAt: ago(89) }));
    expect(sweep().intervalMs).toBe(3_600_000);
    await expect(executeRetentionSweepBatch(pool, sweep())).resolves.toBe(0);
    expect(await read(corrections)).toMatchObject({ revision: 1 });
    expect(await lapsed(corrections)).toEqual([]);

    await pool.query(
      "UPDATE fulfillment_channel_ship_to_corrections SET original_received_at = now() - interval '90 days 1 minute' WHERE record_id = $1",
      [recordId],
    );
    await expect(executeRetentionSweepBatch(pool, sweep())).resolves.toBe(1);
    expect(await read(corrections)).toBeUndefined();
    // Its stamp no longer stands, so a purchase planned with it is not made.
    expect(await corrections.unchanged({ ...seller, stamps: new Map([[recordId, "1:x"]]) })).toBe(false);
  });

  it("keeps a correction as long as a newer read of the address it stands beside, and only the correction named", async () => {
    const { corrections } = setup();
    const { correction } = await corrections.change(change());
    const stamp = shipToCorrectionStamp(correction!);
    const renew = (over: Partial<Parameters<typeof corrections.renew>[0]> = {}) =>
      corrections.renew({
        sellerAccountId: seller.sellerAccountId,
        recordId,
        stamp,
        originalReceivedAt: "2026-12-22T08:00:00.000Z",
        ...over,
      });
    expect(await read(corrections)).toMatchObject({ originalReceivedAt: "2026-12-20T08:00:00.000Z" });

    // Not for another seller, nor for a correction that has changed since it was read.
    await renew({ sellerAccountId: "acc_other" });
    await renew({ stamp: "1:22222222-2222-4222-8222-222222222222" });
    expect(await received()).toBe("2026-12-20T08:00:00.000Z");

    await renew();
    expect(await received()).toBe("2026-12-22T08:00:00.000Z");
    // It changes nothing a purchase compares, and never moves back.
    expect(await read(corrections)).toMatchObject({ revision: 1, attempt: correction!.attempt, shipTo: corrected });
    expect(await corrections.unchanged({ ...seller, stamps: new Map([[recordId, stamp]]) })).toBe(true);
    await renew({ originalReceivedAt: "2026-12-21T08:00:00.000Z" });
    expect(await received()).toBe("2026-12-22T08:00:00.000Z");

    // A correction that was taken back holds no address, so nothing is kept longer for it.
    const back = await corrections.change(
      change({ attempt: "33333333-3333-4333-8333-333333333333", expectedRevision: 1, shipTo: null, changed: [] }),
    );
    await renew({ stamp: shipToCorrectionStamp(back.correction!), originalReceivedAt: "2026-12-23T08:00:00.000Z" });
    expect(await received()).toBe("2026-12-20T08:00:00.000Z");
  });

  it("deletes a closed account's corrections at once, and no other account's", async () => {
    const { corrections } = setup();
    await corrections.change(change({ now: new Date().toISOString(), originalReceivedAt: new Date().toISOString() }));
    const account = (accountId: string, status: string) =>
      pool.query(
        `INSERT INTO fulfillment_account_pages (account_id, display_name, status, updated_at)
         VALUES ($1, 'Synthetic Seller', $2, now())
         ON CONFLICT (account_id) DO UPDATE SET status = EXCLUDED.status`,
        [accountId, status],
      );
    await account(seller.sellerAccountId, "active");
    await account("acc_other", "closed");
    await expect(executeRetentionSweepBatch(pool, sweep())).resolves.toBe(0);
    expect(await read(corrections)).toMatchObject({ revision: 1 });

    await account(seller.sellerAccountId, "closed");
    await expect(executeRetentionSweepBatch(pool, sweep())).resolves.toBe(1);
    expect(await read(corrections)).toBeUndefined();
  });

  it("knows an order's correction was deleted from the record of it, which holds no address", async () => {
    const { store, corrections } = setup();
    expect(await lapsed(corrections)).toEqual([]);
    await corrections.change(change());
    // A correction that is kept has not lapsed.
    expect(await lapsed(corrections)).toEqual([]);

    await pool.query("DELETE FROM fulfillment_channel_ship_to_corrections WHERE record_id = $1", [recordId]);
    expect(await lapsed(corrections)).toEqual([recordId]);
    // Another seller is told nothing about it.
    expect(await lapsed(corrections, "acc_other")).toEqual([]);
    expect([...(await corrections.lapsed({ ...seller, recordIds: [] }))]).toEqual([]);

    // The seller chooses the marketplace's address: that is recorded, and the order is theirs to ship again.
    const chosen = await corrections.change(
      change({ attempt: "77777777-7777-4777-8777-777777777777", shipTo: null, changed: [] }),
    );
    expect(chosen).toMatchObject({ outcome: "saved", correction: { revision: 1, shipTo: null } });
    expect(await lapsed(corrections)).toEqual([]);
    // That row holds no address. Once it is deleted too, the record still says what the seller chose.
    await pool.query("DELETE FROM fulfillment_channel_ship_to_corrections WHERE record_id = $1", [recordId]);
    expect(await lapsed(corrections)).toEqual([]);
    const events = await store.readStream({ streamId: shipToCorrectionStream(recordId) });
    expect(events.map((event) => event.eventType)).toEqual([shipToCorrectedType, shipToCorrectionRemovedType]);
  });
});
