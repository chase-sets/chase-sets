// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createCheckpointKey,
  createProjectionAwarePool,
  createSubscriptionRunner,
  rebuildProjectionGroup,
  resetProjectionGroup,
  resolveModuleProjectionGroups,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as platformOperationsModule } from "../../../index";
import type { SupportFlowType } from "../domain/common";
import { shipmentSourceCheckpointKey } from "../read-model/order-delivery";
import { actorContext, attemptId, buyer, participantFixture, requestHash } from "./participant-attempt.test-support";
import { createSupportRequestRuntime } from "./runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for Support delivery window tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["platform-operations", "fulfillment"] as const;
const projectionName = "support-shipment-source-projection";
const now = "2026-10-12T12:00:00.000Z";
const past = "2026-08-01T12:00:00.000Z";
const recent = "2026-10-01T12:00:00.000Z";
const late = /within 30 days of delivery/;
const unknown = { status: 503, code: "order-delivery-unknown" };

it("reads the state of the subscription that writes the shipment rows", () => {
  const subscriptions = platformOperationsModule.eventSubscriptions?.filter((s) => s.projectionName === projectionName);
  expect(subscriptions?.map(createCheckpointKey)).toEqual([shipmentSourceCheckpointKey]);
});

describeDb("opening a support request while the order's deliveries are not all known", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "support_delivery_window");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await db().query(composeModuleSchemaSql(platformOperationsModule));
    await pools.fulfillment.query(composeModuleSchemaSql({ schemaSql: "" }));
    await db().query(
      `INSERT INTO support_order_sources
         (order_id, buyer_account_id, seller_account_id, status, total_amount, created_at, updated_at)
       VALUES ('ord_attempt', $1, 'acc_seller', 'ready-for-fulfillment', 24, now(), now())`,
      [buyer.accountId],
    );
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  it("asks for another try while a crash has left the deliveries empty, and refuses a late report once they are back", async () => {
    await shipped("shp_1", past);
    await syncProjectionGroup(group());
    await expect(open()).rejects.toThrow(late);

    await db().query("TRUNCATE support_shipment_sources, event_projection_recovery_markers");
    await expect(open()).rejects.toMatchObject(unknown);
    expect(await opened()).toEqual([]);

    await rebuildProjectionGroup(group());
    await expect(open()).rejects.toThrow(late);
    expect(await opened()).toEqual([]);
  });

  it("asks for another try before the first replay and during a rebuild", async () => {
    await shipped("shp_1", past);
    await expect(open()).rejects.toMatchObject(unknown);
    await syncProjectionGroup(group());
    await resetProjectionGroup(group());
    await expect(open()).rejects.toMatchObject(unknown);
    // The rebuild has read the shipment but not its delivery yet.
    await db().query("UPDATE support_shipment_sources SET delivered_at = NULL");
    await expect(open()).rejects.toMatchObject(unknown);
    expect(await opened()).toEqual([]);
  });

  it("asks for another try while one of the order's shipments is stopped at an event", async () => {
    await shipped("shp_1", recent);
    await shipped("shp_2", null);
    await syncProjectionGroup(group());
    await db().query(
      `INSERT INTO event_projection_blocked_streams
         (projection_key, stream_id, first_blocked_global_position, first_blocked_stream_version,
          last_seen_global_position, state, updated_at)
       VALUES ($1, 'fulfillment.shipment-shp_2', 1, 1, 1, 'blocked', now())`,
      [shipmentSourceCheckpointKey],
    );
    await expect(open()).rejects.toMatchObject(unknown);
    expect(await opened()).toEqual([]);

    await db().query("UPDATE event_projection_blocked_streams SET state = 'resolved'");
    await open();
    expect(await opened()).toEqual([recent]);
  });

  it("counts from the last delivery of an order with several shipments", async () => {
    await shipped("shp_1", past);
    await shipped("shp_2", recent);
    await syncProjectionGroup(group());
    await open();
    expect(await opened()).toEqual([recent]);
  });

  it("opens at once for an order that never shipped, and for one that never arrived", async () => {
    await syncProjectionGroup(group());
    await open();
    await db().query("TRUNCATE event_store_events, event_store_streams CASCADE");
    await shipped("shp_1", null);
    await syncProjectionGroup(group());
    await open();
    expect(await opened()).toEqual([null]);
  });

  it("opens a request that delivery does not bound, whatever is known", async () => {
    await open("buyer-cancel-request");
    expect(await opened()).toHaveLength(1);
  });

  it("answers the buyer with a refusal that can be tried again, under the same attempt", async () => {
    await shipped("shp_1", recent);
    const attempts = participantFixture(createPostgresEventStore({ pool: db() }), db());
    const body = { orderId: "ord_attempt", flowType: "product-not-received" };
    const refused = await requestOpen(attempts.app, body);
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({
      error: { code: "order-delivery-unknown", message: "order-delivery-unknown" },
    });
    expect(await attempts.lookup("open-support-request", body)).toEqual({ outcome: "not-recorded" });

    await syncProjectionGroup(group());
    expect((await requestOpen(attempts.app, body)).status).toBe(201);
    expect(await opened()).toEqual([recent]);
  });

  const db = () => pools["platform-operations"];

  async function open(flowType: SupportFlowType = "product-not-received") {
    const runtime = createSupportRequestRuntime({
      eventStore: createPostgresEventStore({ pool: db() }),
      checkpointStore: { loadCheckpoint: async () => "0" as never, saveCheckpoint: async () => {} },
      db: db(),
      now: () => now,
    });
    return runtime.openSupportRequest(
      { orderId: "ord_attempt", flowType, accountId: buyer.accountId },
      actorContext(buyer),
    );
  }

  const requestOpen = (app: ReturnType<typeof participantFixture>["app"], body: unknown) =>
    app.request("/support-requests", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": attemptId,
        "X-Support-Request-Hash": requestHash("open-support-request", body),
      },
      body: JSON.stringify(body),
    });

  /** The delivery each opened request was given. */
  async function opened() {
    const result = await db().query<{ delivered: string | null }>(
      `SELECT payload->>'deliveredAt' AS delivered FROM event_store_events
       WHERE event_type = 'support.support-request.opened' ORDER BY global_position`,
    );
    return result.rows.map((row) => row.delivered && new Date(row.delivered).toISOString());
  }

  async function shipped(shipmentId: string, deliveredAt: string | null) {
    const append = (eventType: string, payload: JsonObject) =>
      createPostgresEventStore({ pool: pools.fulfillment }).appendToStream({
        streamId: `fulfillment.shipment-${shipmentId}`,
        expectedVersion: "any",
        context: actorContext(buyer),
        events: [{ eventType, payload }],
      });
    await append("fulfillment.shipment.created", {
      shipmentId,
      orderId: "ord_attempt",
      buyerAccountId: buyer.accountId,
      sellerAccountId: "acc_seller",
      createdAt: "2026-07-20T12:00:00.000Z",
    });
    if (deliveredAt)
      await append("fulfillment.shipment.delivered", { shipmentId, trackingIdentifier: null, deliveredAt });
  }

  function group() {
    const services = platformOperationsModule.createServices(createProjectionAwarePool(db()), {});
    const runners = platformOperationsModule.buildSubscriptions!(services)
      .filter((subscription) => subscription.projectionName === projectionName)
      .map((subscription) => createSubscriptionRunner("platform-operations", db(), pools.fulfillment, subscription));
    const [resolved] = resolveModuleProjectionGroups(
      [
        {
          contextName: "platform-operations",
          pool: db(),
          services,
          projectionHandlerSets: [],
          module: {
            ...platformOperationsModule,
            eventSubscriptions: platformOperationsModule.eventSubscriptions?.filter(
              (s) => s.projectionName === projectionName,
            ),
            projectionGroups: platformOperationsModule.projectionGroups?.filter(
              (g) => g.projectionName === projectionName,
            ),
          },
        },
      ],
      runners,
    );
    if (!resolved) throw new Error(`Missing Platform Operations projection group ${projectionName}.`);
    return resolved;
  }
});
