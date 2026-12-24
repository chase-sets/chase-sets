import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
import { module as channelsModule } from "@chase-sets/channels";
import { composeChannelOrderFulfillmentInbound, tcgplayerSaleKey } from "@chase-sets/channels/server";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as fulfillmentModule } from "@chase-sets/fulfillment";
import type { ChannelPackagePlanPorts } from "@chase-sets/fulfillment/server";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for the large order DB test.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
let pools: Readonly<Record<"channels" | "fulfillment", PgTransactionalPool>>;
const reference = "synthetic-large-order";
const record = "fulfillment.channel-fulfillment-record";

describeDb("a channel order from Channels to Fulfillment", () => {
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["channels", "fulfillment"], "large_order");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(channelsModule, pools.channels);
    await bootstrapContextDatabase(fulfillmentModule, pools.fulfillment);
    await pools.channels.query(`INSERT INTO channel_connections
      (connection_id,account_id,provider_key,environment,status,created_at,created_at_instant,bindings,projection_updated_at,last_stream_version)
      VALUES ('connection-1','account-1','tcgplayer','sandbox','active',now(),now(),
        '[{"storageLocationId":"location-1","revision":1}]',now(),1)`);
    await pools.channels.query(`INSERT INTO channels_connection_facts
      (connection_id,account_id,provider_key,environment,status,updated_at,connection_stream_version)
      VALUES ('connection-1','account-1','tcgplayer','sandbox','active',now(),1)`);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  it.each([
    [100, false],
    [500, true],
  ])(
    "creates one complete record of %i lines through an interruption, a replay and a cancellation",
    async (count, inParts) => {
      const order = fullOrder(count);
      await admit(order);
      const channels = channelsModule.createServices(pools.channels, {
        channelSaleRecorder: async () => {
          throw new Error("Unexpected sale authoring");
        },
      });
      await channels.fulfillmentObservations.interpretDueConnections();
      const reported = (await createPostgresEventStore({ pool: pools.channels }).readAll()).filter((event) =>
        event.eventType.startsWith("channels.order-fulfillment-observation."),
      );
      expect(reported.length > 1).toBe(inParts);
      expect("lines" in reported.at(-1)!.payload).toBe(!inParts);

      const storageLocationShipFromResolver = vi.fn<ChannelPackagePlanPorts["storageLocationShipFromResolver"]>(
        async () => null,
      );
      const services = fulfillmentModule.createServices(createProjectionAwarePool(pools.fulfillment), {
        postagePolicyResolver: async () => postagePolicy,
        productMeasureResolver: async () => [],
        storageLocationShipFromResolver,
      });
      const subscription = fulfillmentModule.buildSubscriptions!(services).find(
        (candidate) => candidate.projectionName === "fulfillment-channel-observation-subscription",
      )!;
      const runner = createSubscriptionRunner("fulfillment", pools.fulfillment, pools.channels, subscription);
      const drain = async () => {
        while ((await runner.runOnce()).processed > 0) {
          /* Until nothing is left. */
        }
        expect(await runner.refreshStatus()).toMatchObject({ blockedStreamCount: 0 });
      };

      storageLocationShipFromResolver.mockRejectedValue(new Error("offline"));
      await runner.runOnce().catch(() => undefined);
      expect(storageLocationShipFromResolver).toHaveBeenCalled();
      expect(await recordEvents()).toEqual([]);
      storageLocationShipFromResolver.mockResolvedValue(null);

      await drain();
      const created = await recordEvents();
      expect(created.filter((event) => event.eventType === `${record}.created`)).toHaveLength(1);
      expect(created.at(-1)?.eventType).toBe(`${record}.created`);
      const snapshot = snapshotOf(created);
      expect(snapshot).toMatchObject({ sellerAccountId: "account-1", externalOrderReference: reference });
      expect(snapshot.lines.map((line) => [line.saleKey.orderLineIdentity, line.quantity])).toEqual(
        order.lines.map((line) => [line.providerOrderLineIdentity, line.quantity]),
      );

      await runner.reset();
      await drain();
      expect(await recordEvents()).toEqual(created);

      await admit({
        version: 1,
        variant: "status-only",
        providerKey: "tcgplayer",
        externalOrderReference: reference,
        providerOrderStatus: { surface: "list", value: "Canceled" },
        revision: "synthetic-canceled",
      });
      await channels.fulfillmentObservations.interpretDueConnections();
      await drain();
      expect((await recordEvents()).slice(created.length).map((event) => event.eventType)).toEqual([
        `${record}.cancelled`,
      ]);
    },
    120_000,
  );
});

type Observation = Parameters<typeof composeChannelOrderFulfillmentInbound>[0];

/** Synthetic cards nothing here is linked to. They are handed over a day after they were read. */
function fullOrder(count: number) {
  return {
    version: 1,
    variant: "full",
    providerKey: "tcgplayer",
    externalOrderReference: reference,
    providerOrderStatus: { surface: "list", value: "Ready to Ship" },
    orderedAt: "2026-09-12T16:56:27.225Z",
    providerShippingType: { surface: "list", value: "Expedited" },
    shipTo: null,
    lines: Array.from({ length: count }, (_, index) => {
      const line = {
        productId: String(1000 + index),
        skuId: String(1000 + index),
        quantity: 2,
        unitPriceAmount: "10.00",
      };
      const { orderLineIdentity } = tcgplayerSaleKey("account-1", "connection-1", reference, line);
      return { ...line, providerOrderLineIdentity: orderLineIdentity };
    }),
    productAmount: (20 * count).toFixed(2),
    shippingAmount: "3.00",
    currency: { code: "USD", provenance: "tcgplayer-constant" },
  } satisfies Observation;
}

/** What the connector's inbox holds once it admitted this read of the order, 25 hours ago. */
async function admit(observation: Observation) {
  const { inboundKind, externalReference, payload } = await composeChannelOrderFulfillmentInbound(observation);
  const id = JSON.stringify(["connection-1", inboundKind, externalReference]);
  await pools.channels.query(
    `INSERT INTO channel_connector_inbound_events
    (provider_event_id,provider_name,event_kind,provider_object_reference,received_at)
    VALUES ($1,'channel-connector',$2,$3,now()-interval '25 hours')`,
    [id, inboundKind, externalReference],
  );
  await pools.channels.query(
    `INSERT INTO channel_connector_inbound_payloads (provider_event_id,inbound_kind,received_at,payload)
    VALUES ($1,$2,now()-interval '25 hours',$3::jsonb)`,
    [id, inboundKind, JSON.stringify(payload)],
  );
}

async function recordEvents() {
  return (await createPostgresEventStore({ pool: pools.fulfillment }).readAll()).filter((event) =>
    event.eventType.startsWith(`${record}.`),
  );
}

type Snapshot = Readonly<{
  sellerAccountId: string;
  externalOrderReference: string;
  lines: readonly Readonly<{ quantity: number; saleKey: Readonly<{ orderLineIdentity: string }> }>[];
}>;
function snapshotOf(events: Awaited<ReturnType<typeof recordEvents>>): Snapshot {
  const parts = events.filter((event) => event.eventType === `${record}.snapshot-part`);
  if (!parts.length) return events.at(-1)!.payload as unknown as Snapshot;
  const bytes = Buffer.concat(parts.map((part) => Buffer.from(String(part.payload.bytes), "base64")));
  return JSON.parse(bytes.toString("utf8")) as Snapshot;
}

const postagePolicy: Awaited<ReturnType<ChannelPackagePlanPorts["postagePolicyResolver"]>> = {
  policyVersion: "synthetic-policy",
  maxLetterUnits: 8,
  maxLetterWeightOunces: 3.5,
  maxLetterThicknessInches: 0.25,
  maxLetterDeclaredValueAmount: 50,
  letterEnvelopeWeightOunces: 0.4,
  parcelPackagingWeightOunces: 2,
  parcelRequiredShippingOptions: ["expedited", "priority"],
  letterRequiredPhysicalFlags: ["bendable"],
  parcelRequiredPhysicalFlags: ["rigid", "metal", "jumbo", "irregular"],
  signatureRequiredShippingOptions: ["priority"],
  signatureRequiredDeclaredValueAmount: 250,
  signatureRequiredPhysicalFlags: [],
  insuranceRequiredDeclaredValueAmount: 500,
};
