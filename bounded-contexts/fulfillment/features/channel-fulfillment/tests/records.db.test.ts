import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
  createSubscriptionRunner,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  createPostgresEventStore,
  eventCorePostgresSchemaSql,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { module as fulfillment } from "../../../index";
import {
  claimReservedPostageOperation,
  reservePostageOperation,
  transitionPostageOperation,
} from "../../shipments/read-model/postage-operation-authority";
import { anotherPurchaseTarget, postageBatchId, purchaseTarget, standingLabelsBasis } from "../domain/postage";
import { channelFulfillmentRecordId } from "../domain/record";
import { recordDispatchedEvent } from "../integrations/package-events";
import { accepted, acceptedInParts, largeObservation, ports, unlinkedLine } from "./fixtures";
import { readChannelRecordSnapshot } from "../integrations/snapshot";
import { countUnshippedChannelPackages, unfinishedPostageBatches } from "../read-model/pick-orders";

describe("Channel Fulfillment Record committed authority", () => {
  let pools: Record<"channels" | "fulfillment", PgTransactionalPool>;
  let pool: PgTransactionalPool;
  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL required for channel record replay.");
    const urls = createMultiContextTestDatabaseUrls(url, ["channels", "fulfillment"], "channel_records");
    await ensureMultiContextTestDatabases(url, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.fulfillment;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.channels.query(eventCorePostgresSchemaSql);
    await bootstrapContextDatabase(fulfillment, pool);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  it("picks an order whose card is not linked to stock and explains one whose size is unknown", async () => {
    const {
      channelFulfillment: { picks, observationHandlers },
    } = fulfillment.createServices(pool, {
      ...ports(),
      channelPickSaleResolver: async (_, lines) => lines.map(() => ({ sku: "103", refusedQuantity: 0 })),
      channelPickReadyResolver: async () => orders,
      channelPickProductResolver: async () => {
        throw new Error("No Product is known for these orders.");
      },
    });
    const order = (externalOrderReference: string, singleCard: boolean) => ({
      ...accepted,
      externalOrderReference,
      productAmount: "10.00",
      lines: [unlinkedLine({ condition: "Near Mint", singleCard })],
    });
    const orders = [order("card", true), order("sealed", false)];
    const type = "channels.order-fulfillment-observation.accepted";
    for (const data of orders)
      await observationHandlers[type]!(
        buildTransportEvent(type, data, {
          tenantId: "tnt_channels_worker",
          audit: { performedByUserId: "usr_worker", forAccountId: accepted.accountId },
        }),
      );
    const actor = { accountId: accepted.accountId, tenantId: "tnt_identity" };
    const recordId = channelFulfillmentRecordId(orders[0]!);
    expect(await picks.listReady(actor)).toMatchObject({
      items: [{ recordId, quantity: 1 }],
      blocked: [{ externalOrderReference: "sealed", nextAction: "Pack and ship this order on TCGplayer." }],
    });
    expect(await picks.select(actor, { recordIds: [recordId] })).toMatchObject({
      status: "ready",
      sort: "set",
      rows: [
        {
          unlinked: true,
          sku: "103",
          productId: null,
          itemTitle: "Umbreon",
          setName: "Neo Discovery",
          number: "13/75",
          condition: "Near Mint",
        },
      ],
    });
  });

  it("scopes pick reads to resolved seller authority and reflects cancellation without waiting for replay", async () => {
    const resolvers = ports();
    resolvers.productMeasureResolver.mockResolvedValue([
      {
        product_id: "prod_1",
        measure_snapshot: {
          productId: "prod_1",
          catalogItemId: "cat_1",
          selectedOptions: [],
          measureVersion: "1",
          unitLengthInches: 3,
          unitWidthInches: 2,
          unitHeightInches: 0.01,
          unitWeightOunces: 0.1,
          physicalFlags: [],
          stackBehavior: "stackable-height",
          source: "profile",
          confidence: "measured",
        },
      },
    ]);
    const {
      channelFulfillment: { picks, observationHandlers, projector },
    } = fulfillment.createServices(pool, {
      ...resolvers,
      channelPickSaleResolver: async () => [{ sku: "101", refusedQuantity: 1 }],
      channelPickReadyResolver: async () => [accepted],
      channelPickProductResolver: async (_, products) =>
        products.map((product) => ({ ...product, condition: "Near Mint", printing: "Foil", language: "English" })),
    });
    const actor = { accountId: accepted.accountId, tenantId: "tnt_identity" };
    const authority = {
      tenantId: "tnt_channels_worker",
      audit: { performedByUserId: "usr_worker", forAccountId: accepted.accountId },
    };
    const type = "channels.order-fulfillment-observation.accepted";
    await observationHandlers[type]!(buildTransportEvent(type, accepted, authority));
    const recordId = channelFulfillmentRecordId(accepted);
    const selection = { recordIds: [recordId] };
    // A pre-upgrade worker can commit after the one-time migration if a rollout rolls back.
    await pool.query(
      "UPDATE fulfillment_channel_fulfillment_record_tenant_resolutions SET pick_summary=NULL WHERE channel_fulfillment_record_id=$1",
      [recordId],
    );
    expect(await picks.listReady({ ...actor, locationScope: ["other"] })).toMatchObject({ items: [], orderCount: 0 });
    const repaired = await pool.query<{ pick_summary: unknown }>(
      "SELECT pick_summary FROM fulfillment_channel_fulfillment_record_tenant_resolutions WHERE channel_fulfillment_record_id=$1",
      [recordId],
    );
    expect(repaired.rows[0]?.pick_summary).toMatchObject({ recordId });
    expect(JSON.stringify(repaired.rows[0])).not.toMatch(/Recipient|shipTo|shipFrom|Address|postalCode/);
    const markFailed = async (minutes: number) =>
      pool.query(
        `UPDATE fulfillment_channel_fulfillment_record_tenant_resolutions
       SET pick_summary=jsonb_build_object('repairFailedAt',statement_timestamp()-$2::int * interval '1 minute')
       WHERE channel_fulfillment_record_id=$1`,
        [recordId, minutes],
      );
    await markFailed(1);
    expect(await picks.listReady(actor)).toMatchObject({ items: [], blockedCount: 1 });
    expect(await picks.listReady({ ...actor, locationScope: ["loc_1"] })).toMatchObject({
      items: [],
      blockedCount: 0,
      needsOwner: true,
    });
    await markFailed(16);
    expect(await picks.listReady(actor)).toMatchObject({ items: [{ recordId }], blockedCount: 0 });
    await markFailed(1);
    const created = (await createPostgresEventStore({ pool }).readAll()).find(
      (e) => e.eventType === "fulfillment.channel-fulfillment-record.created",
    )!;
    await projector.handlers[created.eventType]!(toTransportEvent(created));
    expect(await picks.listReady(actor)).toMatchObject({ items: [{ recordId }] });
    expect(await picks.select(actor, selection)).toMatchObject({ quantity: 2, shortageQuantity: 1 });
    const context = {
      tenantId: actor.tenantId as never,
      audit: { performedByUserId: "usr_picker" as never, forAccountId: actor.accountId as never },
    };
    const initial = await picks.session(actor, context, selection);
    if (!initial || "error" in initial) throw new Error("Expected a readable session");
    const update = {
      ...selection,
      counts: [{ rowId: initial.rows[0]!.rowId, pickedQuantity: 1, shortageQuantity: 1 }],
    };
    expect(await picks.session(actor, context, update, initial.revision)).toMatchObject({
      pickedQuantity: 1,
      shortageQuantity: 1,
      readyToPack: false,
    });
    expect(await picks.listReady(actor)).toMatchObject({ resume: [{ recordIds: [recordId] }] });
    expect(await picks.session(actor, context, selection)).toMatchObject({
      rows: [{ pickedQuantity: 1, shortageQuantity: 1, allocations: [{ recordId }] }],
    });
    // The sort a person last chose is kept for them alone, and the saved counts stay.
    expect(await picks.sort(actor, context)).toBeUndefined();
    for (const sort of ["name", "set", "name"] as const)
      expect(await picks.session(actor, context, { ...selection, sort })).toMatchObject({ sort, pickedQuantity: 1 });
    expect(await picks.session(actor, context, selection)).toMatchObject({ sort: "name", pickedQuantity: 1 });
    expect(await picks.sort(actor, context)).toBe("name");
    const someoneElse = { ...context, audit: { ...context.audit, performedByUserId: "usr_other" as never } };
    expect(await picks.sort(actor, someoneElse)).toBeUndefined();
    expect(await picks.sort(actor, { ...context, tenantId: "tnt_other" as never })).toBeUndefined();
    expect(await picks.select({ accountId: "other" }, selection)).toEqual({ error: "selection_unavailable" });
    expect(await picks.listReady({ ...actor, locationScope: ["other"] })).toMatchObject({
      items: [],
      blocked: [],
      nextCursor: null,
    });
    const statusType = "channels.order-fulfillment-observation.status-changed";
    await observationHandlers[statusType]!(
      buildTransportEvent(
        statusType,
        {
          accountId: accepted.accountId,
          providerKey: accepted.providerKey,
          connectionId: accepted.connectionId,
          externalOrderReference: accepted.externalOrderReference,
          status: "cancelled",
        },
        authority,
      ),
    );
    expect(await picks.select(actor, selection)).toEqual({ error: "selection_unavailable" });
    expect(await picks.session(actor, context, selection)).toEqual({ error: "selection_unavailable" });
    expect(await picks.listReady(actor)).toMatchObject({ resume: [] });
  });

  it("atomically commits and replays a multipart snapshot with one postage identity", async () => {
    const { channelFulfillment } = fulfillment.createServices(pool, ports());
    const type = "channels.order-fulfillment-observation.accepted";
    const data = largeObservation(500);
    const event = buildTransportEvent(type, data, {
      tenantId: "tnt_channels_worker",
      audit: { performedByUserId: "usr_worker", forAccountId: data.accountId },
    });
    const handler = channelFulfillment.observationHandlers[type]!;
    await pool.query(
      "ALTER TABLE fulfillment_channel_fulfillment_record_tenant_resolutions ADD CONSTRAINT simulate_authority_failure CHECK (false)",
    );
    await expect(handler(event)).rejects.toThrow("simulate_authority_failure");
    expect(await createPostgresEventStore({ pool }).readAll()).toEqual([]);
    await pool.query(
      "ALTER TABLE fulfillment_channel_fulfillment_record_tenant_resolutions DROP CONSTRAINT simulate_authority_failure",
    );
    await handler(event);
    await handler(event);
    const events = await createPostgresEventStore({ pool }).readAll();
    expect(events.filter((e) => e.eventType === "fulfillment.channel-fulfillment-record.created")).toHaveLength(1);
    expect(readChannelRecordSnapshot(events)).toMatchObject({ lines: data.lines, shipTo: data.shipTo });
    expect(
      (
        await pool.query(
          "SELECT channel_fulfillment_record_id,status FROM fulfillment_channel_fulfillment_record_tenant_resolutions",
        )
      ).rows,
    ).toEqual([{ channel_fulfillment_record_id: channelFulfillmentRecordId(data), status: "resolved" }]);
  });

  it("reads an order in parts back from its source stream and holds only the order whose parts are damaged", async () => {
    const source = createPostgresEventStore({ pool: pools.channels });
    const whole = largeObservation(500);
    const damaged = { ...whole, externalOrderReference: "damaged-order" };
    const context = {
      tenantId: "tnt_channels_worker",
      audit: { performedByUserId: "usr_worker", forAccountId: whole.accountId },
    } as EventStoreContext;
    const damagedParts = acceptedInParts(damaged);
    const wholeParts = acceptedInParts(whole);
    for (const stream of [
      [...damagedParts.parts.slice(1), damagedParts.completed],
      [...wholeParts.parts, wholeParts.completed],
    ])
      await source.appendToStream({
        streamId: stream[0]!.streamId,
        expectedVersion: "no_stream",
        context,
        events: stream.map(({ type, data }) => ({ eventType: type, payload: data })),
      });
    const services = fulfillment.createServices(createProjectionAwarePool(pool), ports());
    const subscription = fulfillment.buildSubscriptions!(services).find(
      (candidate) => candidate.projectionName === "fulfillment-channel-observation-subscription",
    )!;
    const runner = createSubscriptionRunner("fulfillment", pool, pools.channels, subscription);
    const drain = async () => {
      while ((await runner.runOnce()).processed > 0) {
        /* Until nothing is left. */
      }
      expect(await runner.refreshStatus()).toMatchObject({ blockedStreamCount: 1 });
      return createPostgresEventStore({ pool }).readAll();
    };
    const events = await drain();
    expect(new Set(events.map((event) => event.streamId))).toEqual(
      new Set([`fulfillment.channel-fulfillment-record-${channelFulfillmentRecordId(whole)}`]),
    );
    expect(readChannelRecordSnapshot(events)).toMatchObject({ lines: whole.lines, shipTo: whole.shipTo });
    await runner.reset();
    expect(await drain()).toEqual(events);
  });

  it("commits one record on competing accepts, survives replay and refuses postage on identity drift", async () => {
    const services = fulfillment.createServices(pool, ports());
    const handlers = services.channelFulfillment.observationHandlers;
    const type = "channels.order-fulfillment-observation.accepted";
    const receive = (seller = accepted.accountId) =>
      handlers[type]!(
        buildTransportEvent(
          type,
          { ...accepted, accountId: seller },
          {
            tenantId: "tnt_channels_worker",
            audit: { performedByUserId: "usr_worker", forAccountId: seller },
          },
        ),
      );
    const results = await Promise.allSettled([receive(), receive()]);
    expect(results.some((result) => result.status === "fulfilled")).toBe(true);
    for (const result of results)
      if (result.status === "rejected") expect(result.reason).toMatchObject({ projectionFailureKind: "transient" });
    await receive();
    const store = createPostgresEventStore({ pool });
    const events = await store.readAll();
    expect(events.map((event) => event.eventType)).toEqual(["fulfillment.channel-fulfillment-record.created"]);
    expect(events[0]?.payload).toMatchObject({
      lines: accepted.lines,
      shipTo: accepted.shipTo,
      packagePlan: { missingProductIds: ["prod_1"] },
    });
    const id = channelFulfillmentRecordId(accepted);
    const authority = async () =>
      (
        await pool.query(
          `SELECT tenant_id,seller_account_id,status,reason_code FROM fulfillment_channel_fulfillment_record_tenant_resolutions
       WHERE channel_fulfillment_record_id=$1`,
          [id],
        )
      ).rows;
    const original = { tenant_id: "tnt_channels_worker", seller_account_id: accepted.accountId };
    expect(await authority()).toEqual([{ ...original, status: "resolved", reason_code: "authoritative-history" }]);
    await receive("acc_other");
    await receive();
    const replay = services.channelFulfillment.projector.handlers;
    for (const event of events) await replay[event.eventType]!(toTransportEvent(event));
    expect(await authority()).toEqual([
      { ...original, status: "quarantined", reason_code: "projection-identity-mismatch" },
    ]);
    expect((await store.readAll()).map((event) => event.eventType)).toEqual([
      "fulfillment.channel-fulfillment-record.created",
      "fulfillment.channel-fulfillment-record.quarantined",
    ]);
    await expect(
      reservePostageOperation(pool, {
        tenantId: original.tenant_id,
        sellerAccountId: accepted.accountId,
        subjectKind: "channel-fulfillment-record",
        subjectId: id,
        keyDigest: "key",
        requestHash: "hash",
        targetKey: `purchase:${id}:initial`,
        operationKind: "purchase-usps-label",
        providerName: "synthetic",
        providerMode: "test",
        request: { subjectId: id },
      }),
    ).rejects.toThrow("tenant authority is unavailable");
    expect((await pool.query("SELECT shipment_id FROM fulfillment_shipment_pages")).rows).toEqual([]);
    expect((await pool.query("SELECT operation_key FROM fulfillment_postage_label_operations")).rows).toEqual([]);
  });

  it("lists confirmed postage batches with an open purchase before applying the limit", async () => {
    const { observationHandlers } = fulfillment.createServices(pool, ports()).channelFulfillment;
    const type = "channels.order-fulfillment-observation.accepted";
    const worker = {
      tenantId: "tnt_channels_worker",
      audit: { performedByUserId: "usr_worker", forAccountId: accepted.accountId },
    };
    await observationHandlers[type]!(buildTransportEvent(type, accepted, worker));
    const recordId = channelFulfillmentRecordId(accepted);
    const store = createPostgresEventStore({ pool });
    const seller = {
      tenantId: "tnt_identity",
      audit: { performedByUserId: "usr_1", forAccountId: accepted.accountId },
    };
    const confirm = (batch: string) =>
      store.appendToStream({
        streamId: `fulfillment.channel-postage-batch-${batch}`,
        expectedVersion: "no_stream",
        wakeSourceContextName: "fulfillment",
        context: seller as never,
        events: [
          { eventType: "fulfillment.channel-postage-batch.confirmed", payload: { batch, packages: [{ recordId }] } },
        ],
      });
    const purchase = (batch: string) =>
      reservePostageOperation(pool, {
        tenantId: worker.tenantId,
        sellerAccountId: accepted.accountId,
        subjectKind: "channel-fulfillment-record",
        subjectId: recordId,
        keyDigest: `key-${batch}`,
        requestHash: `hash-${batch}`,
        targetKey: `purchase:${recordId}:${batch}`,
        operationKind: "purchase-usps-label",
        providerName: "synthetic",
        providerMode: "test",
        request: { batch, subjectId: recordId },
      });
    const list = async (limit: number) =>
      (await unfinishedPostageBatches(pool, { tenantId: seller.tenantId, accountId: accepted.accountId, limit })).map(
        (batch) => batch.id,
      );
    await confirm("open");
    await confirm("closed");
    // The newer batch's only purchase is closed, so a limit of one still finds the older open one.
    const closed = await purchase("closed");
    const claim = await claimReservedPostageOperation(pool, closed.operation);
    expect(
      await transitionPostageOperation(pool, {
        claim: claim!,
        from: "reserved",
        to: "failed-safe",
        closedReason: "order-unavailable",
        completedAt: new Date().toISOString(),
      }),
    ).toMatchObject({ status: "failed-safe" });
    expect(await list(1)).toEqual(["open"]);
    // A purchase still under way keeps its batch listed.
    await purchase("open");
    expect(await list(5)).toEqual(["open"]);
    // Another label can start for 15 minutes. One not recorded by then is never bought, and is not listed.
    const confirmAnother = (batch: string, minutesAgo: number) =>
      store.appendToStream({
        streamId: `fulfillment.channel-postage-batch-${batch}`,
        expectedVersion: "no_stream",
        wakeSourceContextName: "fulfillment",
        context: seller as never,
        events: [
          {
            eventType: "fulfillment.channel-postage-batch.confirmed-another",
            occurredAt: new Date(Date.now() - minutesAgo * 60_000).toISOString() as never,
            payload: { batch, packages: [{ recordId }] },
          },
        ],
      });
    await confirmAnother("late", 20);
    await confirmAnother("recent", 14);
    expect(await list(5)).toEqual(["recent", "open"]);
    await purchase("late");
    expect(await list(5)).toEqual(["recent", "late", "open"]);
    expect(
      await unfinishedPostageBatches(pool, { tenantId: worker.tenantId, accountId: accepted.accountId, limit: 5 }),
    ).toEqual([]);
  });

  it("lists a bought batch until its packages ship, and only for real labels from the last two weeks", async () => {
    const { observationHandlers } = fulfillment.createServices(pool, ports()).channelFulfillment;
    const type = "channels.order-fulfillment-observation.accepted";
    const worker = {
      tenantId: "tnt_channels_worker",
      audit: { performedByUserId: "usr_worker", forAccountId: accepted.accountId },
    };
    await observationHandlers[type]!(buildTransportEvent(type, accepted, worker));
    const recordId = channelFulfillmentRecordId(accepted);
    const seller = {
      tenantId: "tnt_identity",
      audit: { performedByUserId: "usr_1", forAccountId: accepted.accountId },
    };
    const store = createPostgresEventStore({ pool });
    const append = (streamId: string, eventType: string, payload: object, expectedVersion: "no_stream" | number) =>
      store.appendToStream({
        streamId,
        expectedVersion,
        wakeSourceContextName: "fulfillment",
        context: seller as never,
        events: [{ eventType, payload } as never],
      });
    await append(
      "fulfillment.channel-postage-batch-real",
      "fulfillment.channel-postage-batch.confirmed",
      { batch: "real", packages: [{ recordId }] },
      "no_stream",
    );
    const { operation } = await reservePostageOperation(pool, {
      tenantId: worker.tenantId,
      sellerAccountId: accepted.accountId,
      subjectKind: "channel-fulfillment-record",
      subjectId: recordId,
      keyDigest: "key-real",
      requestHash: "hash-real",
      targetKey: `purchase:${recordId}:real`,
      operationKind: "purchase-usps-label",
      providerName: "synthetic",
      providerMode: "test",
      request: { batch: "real", subjectId: recordId },
    });
    const purchase = (mode: "test" | "production", age: string) =>
      pool.query(
        `UPDATE fulfillment_postage_label_operations
         SET status='effect-applied', provider_mode=$2, updated_at=now() - $3::interval WHERE operation_id=$1`,
        [operation.operation_id, mode, age],
      );
    const list = () =>
      unfinishedPostageBatches(pool, { tenantId: seller.tenantId, accountId: accepted.accountId, limit: 5 });
    const count = () => countUnshippedChannelPackages(pool, accepted.accountId);
    await purchase("test", "1 hour");
    expect(await list()).toEqual([]);
    expect(await count()).toBe(0);
    await purchase("production", "15 days");
    expect(await list()).toEqual([]);
    expect(await count()).toBe(0);
    await purchase("production", "13 days");
    expect(await list()).toEqual([{ id: "real", toShipCount: 1 }]);
    expect(await count()).toBe(1);
    expect(await countUnshippedChannelPackages(pool, "acc_another_seller")).toBe(0);
    await append(`fulfillment.channel-package-${recordId}`, "fulfillment.channel-package.packed", {}, "no_stream");
    expect(await list()).toEqual([{ id: "real", toShipCount: 1 }]);
    expect(await count()).toBe(1);
    await append(`fulfillment.channel-package-${recordId}`, "fulfillment.channel-package.dispatched", {}, 1);
    expect(await list()).toEqual([]);
    expect(await count()).toBe(0);
  });

  it("counts each of an order's labels until its own package ships, and not a label a newer one replaced", async () => {
    const { observationHandlers } = fulfillment.createServices(pool, ports()).channelFulfillment;
    const type = "channels.order-fulfillment-observation.accepted";
    const worker = {
      tenantId: "tnt_channels_worker",
      audit: { performedByUserId: "usr_worker", forAccountId: accepted.accountId },
    };
    await observationHandlers[type]!(buildTransportEvent(type, accepted, worker));
    const recordId = channelFulfillmentRecordId(accepted);
    const seller = {
      tenantId: "tnt_identity",
      audit: { performedByUserId: "usr_1", forAccountId: accepted.accountId },
    };
    const store = createPostgresEventStore({ pool });
    const append = (streamId: string, eventType: string, payload: object, context: object = seller) =>
      store.appendToStream({
        streamId,
        expectedVersion: "any",
        wakeSourceContextName: "fulfillment",
        context: context as never,
        events: [{ eventType, payload } as never],
      });
    /** A bought real label of the order, under its own batch. */
    const buy = async (batch: string, targetKey: string, request: object) => {
      await append(
        `fulfillment.channel-postage-batch-${batch}`,
        targetKey === purchaseTarget(recordId, "production")
          ? "fulfillment.channel-postage-batch.confirmed"
          : "fulfillment.channel-postage-batch.confirmed-another",
        { batch, packages: [{ recordId }] },
      );
      const reserved = await reservePostageOperation(pool, {
        tenantId: worker.tenantId,
        sellerAccountId: accepted.accountId,
        subjectKind: "channel-fulfillment-record",
        subjectId: recordId,
        keyDigest: `key-${batch}`,
        requestHash: `hash-${batch}`,
        targetKey,
        operationKind: "purchase-usps-label",
        providerName: "synthetic",
        providerMode: "production",
        request: { batch, subjectId: recordId, ...request },
      });
      if (reserved.targetConflict) return reserved;
      await transitionPostageOperation(pool, {
        claim: (await claimReservedPostageOperation(pool, reserved.operation))!,
        from: "reserved",
        to: "effect-applied",
        completedAt: new Date().toISOString(),
      });
      return reserved;
    };
    const list = async () =>
      (await unfinishedPostageBatches(pool, { tenantId: seller.tenantId, accountId: accepted.accountId, limit: 5 }))
        .map((batch) => `${batch.id}:${batch.toShipCount}`)
        .sort();
    const count = () => countUnshippedChannelPackages(pool, accepted.accountId);
    const leaves = async (packageId: string) => {
      await append(`fulfillment.channel-package-${packageId}`, "fulfillment.channel-package.dispatched", {});
      const marked = await pool.query(
        `SELECT 1 FROM event_store_events WHERE stream_id=$1
            AND event_type='fulfillment.channel-fulfillment-record.dispatched'`,
        [`fulfillment.channel-fulfillment-record-${recordId}`],
      );
      // An order is marked shipped once, by its first package to leave.
      if (marked.rows.length) return;
      await store.appendToStream({
        streamId: `fulfillment.channel-fulfillment-record-${recordId}`,
        expectedVersion: "any",
        wakeSourceContextName: "fulfillment",
        context: worker as never,
        events: [
          recordDispatchedEvent({
            recordId,
            sellerAccountId: accepted.accountId,
            packageId,
            labelReference: "lbl_1",
            trackingIdentifier: null,
            dispatchedAt: "2026-12-22T10:00:00.000Z",
          }),
        ],
      });
    };

    const first = await buy("first", purchaseTarget(recordId, "production"), {});
    expect(await count()).toBe(1);
    expect(await list()).toEqual(["first:1"]);
    // Every purchase made while the order has only this label holds the same target.
    const beside = anotherPurchaseTarget(recordId, "production", standingLabelsBasis([first.operation.operation_id]));

    // A label bought in its place: only the replacement is to ship, and the first's batch is done.
    const replacement = await buy("replacement", beside, {
      packageId: "cfp_replacement",
      another: "replacement",
      replaces: first.operation.operation_id,
    });
    expect(await count()).toBe(1);
    expect(await list()).toEqual(["replacement:1"]);
    // Once the replacement is given up, the label it replaced is the one to ship again.
    await pool.query(
      `UPDATE fulfillment_postage_label_operations
          SET status='failed-safe', closed_reason='label-voided', completed_at=now() WHERE operation_id=$1`,
      [replacement.operation.operation_id],
    );
    expect(await count()).toBe(1);
    expect(await list()).toEqual(["first:1"]);

    // A label for a second box counts beside the first.
    await buy("box", beside, { packageId: "cfp_box", another: "second-box" });
    // Another purchase made while the order had the same labels holds the same target: it is refused.
    expect(await buy("rival", beside, { packageId: "cfp_rival", another: "second-box" })).toMatchObject({
      targetConflict: true,
      operation: { status: "failed-safe", closed_reason: "active-target-conflict" },
    });
    expect(await count()).toBe(2);
    expect(await list()).toEqual(["box:1", "first:1"]);

    // The second box leaves first and marks the order shipped. The first label still waits for its own package.
    await leaves("cfp_box");
    expect(await count()).toBe(1);
    expect(await list()).toEqual(["first:1"]);
    await leaves(recordId);
    expect(await count()).toBe(0);
    expect(await list()).toEqual([]);
  });

  it("keeps a package on its batch's documents after it ships", async () => {
    const { observationHandlers, postage } = fulfillment.createServices(pool, ports()).channelFulfillment;
    const type = "channels.order-fulfillment-observation.accepted";
    const worker = {
      tenantId: "tnt_channels_worker",
      audit: { performedByUserId: "usr_worker", forAccountId: accepted.accountId },
    };
    await observationHandlers[type]!(buildTransportEvent(type, accepted, worker));
    const recordId = channelFulfillmentRecordId(accepted);
    const actor = { accountId: accepted.accountId, tenantId: "tnt_identity" };
    const seller = {
      tenantId: actor.tenantId as never,
      audit: { performedByUserId: "usr_1" as never, forAccountId: accepted.accountId as never },
    };
    const attempt = "00000000-0000-4000-8000-000000000001";
    const batch = postageBatchId(accepted.accountId, attempt);
    const store = createPostgresEventStore({ pool });
    await store.appendToStream({
      streamId: `fulfillment.channel-postage-batch-${batch}`,
      expectedVersion: "no_stream",
      wakeSourceContextName: "fulfillment",
      context: seller,
      events: [
        {
          eventType: "fulfillment.channel-postage-batch.confirmed",
          payload: {
            batch,
            attempt,
            digest: "0".repeat(64),
            recordIds: [recordId],
            separate: [],
            totalCents: 499,
            currency: "USD",
            packages: [
              {
                recordId,
                externalOrderReference: accepted.externalOrderReference,
                tenantId: worker.tenantId,
                version: 1,
                mailpiece: "parcel",
                service: "GroundAdvantage",
                amountCents: 499,
                currency: "USD",
                parcelReasons: [],
                signature: false,
              },
            ],
          },
        },
      ],
    });
    const documents = () => postage.documents(actor, seller, attempt);
    const slip = { packageId: recordId, orders: [{ externalOrderReference: accepted.externalOrderReference }] };
    expect(await documents()).toMatchObject({ packageCount: 1, omittedCount: 0, packages: [slip] });

    await store.appendToStream({
      streamId: `fulfillment.channel-fulfillment-record-${recordId}`,
      expectedVersion: "any",
      wakeSourceContextName: "fulfillment",
      context: worker as never,
      events: [
        recordDispatchedEvent({
          recordId,
          sellerAccountId: accepted.accountId,
          packageId: recordId,
          labelReference: "lbl_1",
          trackingIdentifier: null,
          dispatchedAt: "2026-12-22T10:00:00.000Z",
        }),
      ],
    });
    expect(await documents()).toMatchObject({ packageCount: 1, omittedCount: 0, packages: [slip] });
  });

  it("counts the orders and shipments a seller still has to ship", async () => {
    const order = (providerKey: "tcgplayer" | "ebay", externalOrderReference: string) => ({
      providerKey,
      connectionId: "con_1",
      externalOrderReference,
    });
    const shipped = order("tcgplayer", "shipped");
    const { unshippedOrders } = fulfillment.createServices(pool, {
      ...ports(),
      channelUnshippedOrderResolver: async (account) =>
        account === accepted.accountId ? [order("tcgplayer", "waiting"), shipped, order("ebay", "waiting")] : [],
    }).channelFulfillment;
    const recordId = channelFulfillmentRecordId({ ...shipped, accountId: accepted.accountId });
    await createPostgresEventStore({ pool }).appendToStream({
      streamId: `fulfillment.channel-fulfillment-record-${recordId}`,
      expectedVersion: "no_stream",
      wakeSourceContextName: "fulfillment",
      context: {
        tenantId: "tnt_channels_worker",
        audit: { performedByUserId: "usr_worker", forAccountId: accepted.accountId },
      } as never,
      events: [
        recordDispatchedEvent({
          recordId,
          sellerAccountId: accepted.accountId,
          packageId: recordId,
          labelReference: "lbl_1",
          trackingIdentifier: null,
          dispatchedAt: "2026-12-22T10:00:00.000Z",
        }),
      ],
    });
    const shipments: readonly (readonly [string, string, string | null])[] = [
      [accepted.accountId, "awaiting-package", null],
      [accepted.accountId, "packing", null],
      [accepted.accountId, "awaiting-label", null],
      [accepted.accountId, "label-attached", null],
      [accepted.accountId, "exception", null],
      [accepted.accountId, "exception", "2026-12-22T10:00:00.000Z"],
      [accepted.accountId, "dispatched", "2026-12-22T10:00:00.000Z"],
      [accepted.accountId, "delivered", "2026-12-22T10:00:00.000Z"],
      [accepted.accountId, "returned", "2026-12-22T10:00:00.000Z"],
      [accepted.accountId, "cancelled", null],
      ["acc_other", "awaiting-package", null],
    ];
    for (const [index, [seller, status, dispatchedAt]] of shipments.entries())
      await pool.query(
        `INSERT INTO fulfillment_shipment_pages (
           shipment_id, tenant_id, order_id, buyer_account_id, seller_account_id, shipping_option,
           display_reference, status, package_status, dispatched_at, created_at, updated_at
         ) VALUES ($1, 'tnt_1', $1, 'acc_buyer', $2, 'standard', $1, $3, 'awaiting-package', $4, now(), now())`,
        [`shp_${index}`, seller, status, dispatchedAt],
      );
    expect(await unshippedOrders(accepted.accountId)).toEqual({
      channels: [
        { providerKey: "ebay", orders: 1 },
        { providerKey: "tcgplayer", orders: 1 },
      ],
      shipments: 5,
    });
    expect(await unshippedOrders("acc_other")).toEqual({ channels: [], shipments: 1 });
    expect(await unshippedOrders("acc_none")).toEqual({ channels: [], shipments: 0 });
  });

  it("lists a batch confirmed in parts while a package in any part is still open", async () => {
    const { observationHandlers } = fulfillment.createServices(pool, ports()).channelFulfillment;
    const type = "channels.order-fulfillment-observation.accepted";
    const worker = {
      tenantId: "tnt_channels_worker",
      audit: { performedByUserId: "usr_worker", forAccountId: accepted.accountId },
    };
    const reference = `${accepted.externalOrderReference}-2`;
    const another = {
      ...accepted,
      externalOrderReference: reference,
      lines: accepted.lines.map((line) => ({ ...line, saleKey: { ...line.saleKey, orderLineIdentity: reference } })),
    };
    await observationHandlers[type]!(buildTransportEvent(type, accepted, worker));
    await observationHandlers[type]!(buildTransportEvent(type, another, worker));
    const seller = {
      tenantId: "tnt_identity",
      audit: { performedByUserId: "usr_1", forAccountId: accepted.accountId },
    };
    const first = channelFulfillmentRecordId(accepted);
    const later = channelFulfillmentRecordId(another);
    expect(later).not.toBe(first);
    const store = createPostgresEventStore({ pool });
    await store.appendToStream({
      streamId: "fulfillment.channel-postage-batch-parted",
      expectedVersion: "no_stream",
      wakeSourceContextName: "fulfillment",
      context: seller as never,
      events: [
        {
          eventType: "fulfillment.channel-postage-batch.confirmed-in-parts",
          payload: { batch: "parted", parts: 2, recordIds: [first], separate: [], packages: [{ recordId: first }] },
        },
        {
          eventType: "fulfillment.channel-postage-batch.confirmed-part",
          payload: { batch: "parted", part: 1, recordIds: [later], separate: [], packages: [{ recordId: later }] },
        },
      ],
    });
    const close = async (subjectId: string) => {
      const reserved = await reservePostageOperation(pool, {
        tenantId: worker.tenantId,
        sellerAccountId: accepted.accountId,
        subjectKind: "channel-fulfillment-record",
        subjectId,
        keyDigest: `key-${subjectId}`,
        requestHash: `hash-${subjectId}`,
        targetKey: `purchase:${subjectId}:test`,
        operationKind: "purchase-usps-label",
        providerName: "synthetic",
        providerMode: "test",
        request: { batch: "parted", subjectId },
      });
      const claim = await claimReservedPostageOperation(pool, reserved.operation);
      await transitionPostageOperation(pool, {
        claim: claim!,
        from: "reserved",
        to: "failed-safe",
        closedReason: "order-unavailable",
        completedAt: new Date().toISOString(),
      });
    };
    const list = async () =>
      (
        await unfinishedPostageBatches(pool, { tenantId: seller.tenantId, accountId: accepted.accountId, limit: 5 })
      ).map((batch) => batch.id);
    // The first part's package is closed, but the later part's has not started.
    await close(first);
    expect(await list()).toEqual(["parted"]);
    await close(later);
    expect(await list()).toEqual([]);
  });
});
