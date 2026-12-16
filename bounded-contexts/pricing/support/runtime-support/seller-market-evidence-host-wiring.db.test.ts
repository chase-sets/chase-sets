import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
  runInProjectionDbContext,
  withProjectionTransaction,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as channelsModule } from "@chase-sets/channels";
import { isChannelsServices, type ChannelsServices } from "@chase-sets/channels/server";
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import type { ChannelSellerMarketEvidenceAdmittedPayload } from "@chase-sets/event-core/public-event-payloads";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as pricingModule } from "../../index";
import { createPricingHostPorts } from "./host-ports";

// The worker builds every context's services over a projection-aware facade, and that facade sends each query made
// inside a projection transaction to the transaction, whichever context's facade it is. Pricing projects seller
// market evidence in its own transaction on the Pricing database and resolves the evidence pseudonym through a
// Channels host port. This composes both contexts as the worker does, so a resolver that reads through Channels'
// facade instead of its own pool reaches the Pricing database and fails.
const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["channels", "pricing"] as const;
const accountId = "acc_host_wiring_seller";
const connectionId = "connection_host_wiring";
const catalogItemId = "cat_host_wiring";

function admitted(subject: string, requestId: string): ChannelSellerMarketEvidenceAdmittedPayload {
  // Inside the projection's retention window whenever this runs.
  const capturedAt = new Date(Date.now() - 60 * 60_000).toISOString();
  const soldAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
  return {
    requestId,
    subject,
    providerKey: "tcgplayer",
    currencyCode: "USD",
    issuedAt: capturedAt,
    capturedAt,
    products: [
      {
        catalogItemId,
        providerProductId: 101,
        sales: {
          status: "observed",
          coverage: "complete",
          rows: [
            {
              condition: "Near Mint",
              variant: "Normal",
              language: "English",
              listingType: "ListingWithoutPhotos",
              quantity: 1,
              unitPriceAmount: "2.00",
              shippingAmount: "0.99",
              soldAt,
            },
          ],
        },
        listings: {
          status: "observed",
          coverage: "complete",
          rows: [
            {
              sellerOrdinal: 1,
              condition: "Near Mint",
              printing: "Normal",
              language: "English",
              deliveredAmount: "3.00",
            },
          ],
        },
      },
    ],
  };
}

function event(id: string, data: ChannelSellerMarketEvidenceAdmittedPayload) {
  const recordedAt = data.capturedAt;
  return {
    id,
    type: "channels.seller-market-evidence.admitted",
    streamId: `channels.seller-market-evidence-${id}`,
    streamVersion: 1,
    globalPosition: "1",
    tenantId: "tnt_channels_worker",
    data,
    metadata: {},
    audit: { performedByUserId: "usr_channels_worker", forAccountId: "acc_channels_system" },
    trace: {},
    timing: { occurredAt: recordedAt, recordedAt },
  } as never;
}

describeDb("seller market evidence host wiring under projection transactions", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;
  let channels: ChannelsServices;
  let channelsFacade: PgTransactionalPool;
  let pricing: ReturnType<typeof pricingModule.createServices>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      contextNames,
      "pricing_seller_market_host_wiring",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(channelsModule, pools.channels);
    await pools.pricing.query(pricingModule.schemaSql);
    // As the worker composes them: each context's services over its own projection-aware facade.
    channelsFacade = createProjectionAwarePool(pools.channels);
    const services = channelsModule.createServices(channelsFacade, {
      channelSaleRecorder: async () => {
        throw new Error("no sale in this test");
      },
    });
    if (!isChannelsServices(services)) throw new Error("channels services expected");
    channels = services;
    const hostPorts = createPricingHostPorts({
      hasPricingPool: true,
      commercialTermsResolver: createNoopCommercialTermsResolver(),
      getChannelConnections: () => undefined,
      getSellerMarketEvidenceSubjects: () => channels.connectorFeed.resolveSellerMarketEvidenceSubject,
    });
    if (!hostPorts) throw new Error("pricing host ports expected");
    pricing = pricingModule.createServices(createProjectionAwarePool(pools.pricing), hostPorts);
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  async function linkSubject() {
    const subject = randomUUID();
    await pools.channels.query(
      "INSERT INTO channel_seller_market_evidence_subjects (connection_id,account_id,subject,created_at) VALUES ($1,$2,$3,now())",
      [connectionId, accountId, subject],
    );
    return subject;
  }
  const handler = () => {
    const subscription = pricingModule.buildSubscriptions!(pricing).find(
      (entry) =>
        entry.sourceContextName === "channels" && entry.projectionName === "pricing-seller-market-evidence-projection",
    );
    if (!subscription) throw new Error("missing seller market evidence subscription");
    return subscription.handlers["channels.seller-market-evidence.admitted"]!;
  };
  // What the subscription runner does for each event.
  const inProjection = <T>(work: () => Promise<T>) =>
    withProjectionTransaction(pools.pricing, undefined, (client) => runInProjectionDbContext(client, work));
  const project = (payload: ChannelSellerMarketEvidenceAdmittedPayload) =>
    withProjectionTransaction(pools.pricing, undefined, (client) =>
      runInProjectionDbContext(client, () => handler()(event(payload.requestId, payload), { db: client })),
    );
  const captures = async () =>
    (
      await pools.pricing.query<{ seller_account_id: string; subject: string }>(
        "SELECT seller_account_id,subject FROM pricing_seller_market_captures",
      )
    ).rows;

  it("routes a Channels facade query made inside a Pricing projection to the Pricing database", async () => {
    // The control: this is why the resolver must not read through the facade.
    await expect(
      inProjection(() => channelsFacade.query("SELECT 1 FROM channel_seller_market_evidence_subjects")),
    ).rejects.toMatchObject({ code: "42P01" });
  });

  it("resolves the pseudonym through Channels' own pool inside the Pricing projection transaction", async () => {
    const subject = await linkSubject();
    await expect(inProjection(() => pricing.sellerMarketEvidenceSubjects!.resolve(subject))).resolves.toEqual({
      accountId,
      connectionId,
    });
    await project(admitted(subject, "req_host_wiring"));
    expect(await captures()).toEqual([{ seller_account_id: accountId, subject }]);
  });

  it("fails the projection, rather than treating evidence as erased, when Channels cannot answer", async () => {
    const subject = await linkSubject();
    // Channels' store is unreachable: the projection fails and retries, it does not skip the evidence.
    await pools.channels.query(
      "ALTER TABLE channel_seller_market_evidence_subjects RENAME TO channel_seller_market_evidence_subjects_unavailable",
    );
    await expect(project(admitted(subject, "req_host_wiring_unavailable"))).rejects.toMatchObject({ code: "42P01" });
    expect(await captures()).toEqual([]);
    expect((await pools.pricing.query("SELECT 1 FROM pricing_seller_market_subject_withdrawals")).rows).toEqual([]);
    await pools.channels.query(
      "ALTER TABLE channel_seller_market_evidence_subjects_unavailable RENAME TO channel_seller_market_evidence_subjects",
    );
    await project(admitted(subject, "req_host_wiring_unavailable"));
    expect(await captures()).toEqual([{ seller_account_id: accountId, subject }]);
  });

  it("projects nothing once Channels has deleted the pseudonym", async () => {
    const subject = await linkSubject();
    await pools.channels.query("DELETE FROM channel_seller_market_evidence_subjects WHERE subject=$1", [subject]);
    await project(admitted(subject, "req_host_wiring_erased"));
    expect(await captures()).toEqual([]);
  });
});
