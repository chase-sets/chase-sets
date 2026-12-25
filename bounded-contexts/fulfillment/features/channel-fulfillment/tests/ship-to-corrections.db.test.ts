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
import { purchaseTarget } from "../domain/postage";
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

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["fulfillment"], "channel_ship_to_corrections");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pool = createMultiContextTestPools(urls).fulfillment;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await bootstrapContextDatabase(fulfillment, pool);
  });

  afterAll(async () => {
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
    now: "2026-12-24T12:00:00.000Z",
    ...over,
  });
  const read = async (corrections: ReturnType<typeof setup>["corrections"], sellerAccountId = seller.sellerAccountId) =>
    (await corrections.read({ sellerAccountId, recordIds: [recordId] })).get(recordId);
  /** A purchase of the order's label in one provider mode, left reserved. */
  const reserve = async (providerMode: "test" | "production", keyDigest: string) => {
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
      targetKey: purchaseTarget(recordId, providerMode),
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

    // A change that holds the order's lock is waited for, then seen.
    let answered: boolean | undefined;
    let asked: Promise<void> | undefined;
    await withPgTransaction(pool, async (db) => {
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

  it("deletes a correction 90 days after it was given, and not before", async () => {
    const { corrections } = setup();
    await corrections.change(change({ now: new Date().toISOString() }));
    const sweep = fulfillment.retentionSweeps!.find(({ name }) => name === "channel-ship-to-corrections")!;

    await pool.query(
      "UPDATE fulfillment_channel_ship_to_corrections SET corrected_at = now() - interval '89 days' WHERE record_id = $1",
      [recordId],
    );
    await expect(executeRetentionSweepBatch(pool, sweep)).resolves.toBe(0);
    expect(await read(corrections)).toMatchObject({ revision: 1 });

    await pool.query(
      "UPDATE fulfillment_channel_ship_to_corrections SET corrected_at = now() - interval '91 days' WHERE record_id = $1",
      [recordId],
    );
    await expect(executeRetentionSweepBatch(pool, sweep)).resolves.toBe(1);
    expect(await read(corrections)).toBeUndefined();
    // Its stamp no longer stands, so a purchase planned with it is not made.
    expect(await corrections.unchanged({ ...seller, stamps: new Map([[recordId, "1:x"]]) })).toBe(false);
  });
});
