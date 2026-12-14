import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { module as fulfillment } from "../../../index";
import { reservePostageOperation } from "../../shipments/read-model/postage-operation-authority";
import { channelFulfillmentRecordId } from "../domain/record";
import { accepted, largeObservation, ports } from "./fixtures";
import { readChannelRecordSnapshot } from "../integrations/snapshot";

describe("Channel Fulfillment Record committed authority", () => {
  let pool: PgTransactionalPool;
  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL required for channel record replay.");
    const urls = createMultiContextTestDatabaseUrls(url, ["fulfillment"], "channel_records");
    await ensureMultiContextTestDatabases(url, urls);
    pool = createMultiContextTestPools(urls).fulfillment;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await bootstrapContextDatabase(fulfillment, pool);
  });
  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ fulfillment: pool });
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
});
