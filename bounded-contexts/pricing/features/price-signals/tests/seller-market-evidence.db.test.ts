import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { executeRetentionSweepBatch } from "@chase-sets/platform-runtime/retention-sweep";
import type { ChannelSellerMarketEvidenceAdmittedPayload } from "@chase-sets/event-core/public-event-payloads";
import { module as pricingModule } from "../../../index";
import { buildPricingSellerMarketEvidenceProjectionHandlers } from "../integrations/channels/seller-market-evidence-projection";
import { readSellerMarketEvidence } from "../read-model/seller-market-evidence-queries";
import { pricingSellerMarketEvidenceRetentionSweeps } from "../read-model/seller-market-evidence-retention-policy";
import { listProviderSaleEvidence, latestProviderMarketCapture } from "../read-model/provider-observation-queries";
import { buildPricingOwnSaleObservationProjectionHandlers } from "../../own-sale-observations/integrations/inventory/projection";
import { buildPricingInventoryInputProjectionHandlers } from "../../recommendations/integrations/source/source-projection";

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const catalogItemId = "cat_seller_evidence";
const window = {
  catalogItemId,
  currencyCode: "USD",
  since: "2026-10-01T00:00:00.000Z",
  asOf: "2026-10-08T00:00:00.000Z",
};

function admitted(
  accountId: string,
  requestId: string,
  capturedAt: string,
  sales: readonly Readonly<{ unit: string; soldAt: string }>[],
  asks: readonly string[],
): ChannelSellerMarketEvidenceAdmittedPayload {
  return {
    requestId,
    accountId,
    connectionId: `connection_${accountId}`,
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
          rows: sales.map((sale) => ({
            condition: "Near Mint",
            variant: "Normal",
            language: "English",
            listingType: "ListingWithoutPhotos",
            quantity: 1,
            unitPriceAmount: sale.unit,
            shippingAmount: "0.99",
            soldAt: sale.soldAt,
          })),
        },
        listings: {
          status: "observed",
          coverage: "complete",
          rows: asks.map((deliveredAmount, index) => ({
            sellerOrdinal: index + 1,
            condition: "Near Mint",
            printing: "Normal",
            language: "English",
            deliveredAmount,
          })),
        },
      },
    ],
  };
}
function event(type: string, id: string, accountId: string, data: unknown, recordedAt = "2026-10-07T12:00:00.000Z") {
  return {
    id,
    type,
    streamId: `stream-${id}`,
    streamVersion: 1,
    globalPosition: "1",
    tenantId: "tnt_seller_evidence",
    data,
    metadata: {},
    audit: { performedByUserId: "usr_seller_evidence", forAccountId: accountId },
    trace: {},
    timing: { occurredAt: recordedAt, recordedAt },
  } as never;
}

describeDb("seller-private market evidence", () => {
  let pool: PgTransactionalPool;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["pricing"], "pricing_seller_market_evidence");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createMultiContextTestPools(urls).pricing;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ pricing: pool });
    await pool.query(pricingModule.schemaSql);
  });
  afterAll(async () => closeMultiContextTestPools({ pricing: pool }));
  // A fixed projection clock, so the retention bound does not move under these fixtures.
  const handlers = () =>
    buildPricingSellerMarketEvidenceProjectionHandlers(pool, () => new Date("2026-10-08T00:00:00.000Z"));
  const project = (
    payload: ChannelSellerMarketEvidenceAdmittedPayload,
    id = payload.requestId,
    recordedAt = "2026-10-07T12:00:00.000Z",
  ) =>
    handlers()["channels.seller-market-evidence.admitted"]!(
      event("channels.seller-market-evidence.admitted", id, payload.accountId, payload, recordedAt),
    );
  const rows = async (accountId: string) =>
    Object.fromEntries(
      await Promise.all(
        ["pricing_seller_market_captures", "pricing_seller_market_sales", "pricing_seller_market_asks"].map(
          async (table) => [
            table,
            (
              await pool.query<{ count: number }>(
                `SELECT count(*)::integer AS count FROM ${table} WHERE seller_account_id=$1`,
                [accountId],
              )
            ).rows[0]!.count,
          ],
        ),
      ),
    );
  const none = { pricing_seller_market_captures: 0, pricing_seller_market_sales: 0, pricing_seller_market_asks: 0 };
  const some = { pricing_seller_market_captures: 1, pricing_seller_market_sales: 1, pricing_seller_market_asks: 1 };
  const sale = { unit: "4.00", soldAt: "2026-10-06T10:00:00.000Z" };

  it("keeps two sellers of one product from influencing each other's inputs or any shared evidence", async () => {
    await project(
      admitted(
        "acc_seller_a",
        "req_a",
        "2026-10-07T10:00:00.000Z",
        [{ unit: "4.00", soldAt: "2026-10-06T10:00:00.000Z" }],
        ["5.00", "5.50"],
      ),
    );
    await project(
      admitted(
        "acc_seller_b",
        "req_b",
        "2026-10-07T11:00:00.000Z",
        [{ unit: "9.00", soldAt: "2026-10-06T11:00:00.000Z" }],
        ["9.50"],
      ),
    );
    const a = await readSellerMarketEvidence(pool, { ...window, sellerAccountId: "acc_seller_a" });
    const b = await readSellerMarketEvidence(pool, { ...window, sellerAccountId: "acc_seller_b" });
    expect(a.sales.map((sale) => sale.unitPriceAmount)).toEqual(["4.00"]);
    expect(a.supply?.asks.map((ask) => ask.deliveredAmount)).toEqual(["5.00", "5.50"]);
    expect(b.sales.map((sale) => sale.unitPriceAmount)).toEqual(["9.00"]);
    expect(b.supply?.asks.map((ask) => ask.deliveredAmount)).toEqual(["9.50"]);
    expect(await readSellerMarketEvidence(pool, { ...window, sellerAccountId: "acc_seller_c" })).toEqual({
      sales: [],
      ownSalesExcluded: 0,
      supply: null,
    });
    // Nothing reaches the shared provider evidence that estimates and curves read.
    for (const table of [
      "pricing_external_market_captures",
      "pricing_external_sale_observations",
      "pricing_external_listing_ask_depth",
      "pricing_external_listing_snapshots",
      "pricing_external_weekly_sale_buckets",
      "pricing_demand_curve_versions",
      "pricing_market_trades",
    ])
      expect((await pool.query(`SELECT count(*)::integer AS count FROM ${table}`)).rows).toEqual([{ count: 0 }]);
    expect(
      await listProviderSaleEvidence(pool, {
        providerKey: "tcgplayer",
        catalogItemId,
        soldSince: window.since,
        soldUntil: window.asOf,
      }),
    ).toEqual([]);
    expect(
      await latestProviderMarketCapture(pool, { providerKey: "tcgplayer", catalogItemId, asOf: window.asOf }),
    ).toBeNull();
  });

  it("counts a sale seen by several reads once and replays an event without a second copy", async () => {
    const sale = { unit: "4.00", soldAt: "2026-10-06T10:00:00.000Z" };
    const first = admitted("acc_seller_a", "req_1", "2026-10-07T10:00:00.000Z", [sale, sale], ["5.00"]);
    await project(first);
    await project(first);
    await project(admitted("acc_seller_a", "req_2", "2026-10-07T11:00:00.000Z", [sale], ["6.00"]));
    const evidence = await readSellerMarketEvidence(pool, { ...window, sellerAccountId: "acc_seller_a" });
    // Two copies in one read are two sales; the same sale in a later read is not a third.
    expect(evidence.sales).toHaveLength(2);
    expect(evidence.supply).toMatchObject({
      capturedAt: "2026-10-07T11:00:00.000Z",
      asks: [{ deliveredAmount: "6.00" }],
    });
    expect(
      (await pool.query("SELECT count(*)::integer AS count FROM pricing_seller_market_sales WHERE request_id='req_1'"))
        .rows,
    ).toEqual([{ count: 2 }]);
  });

  it("leaves the seller's own recorded TCGplayer sale out of its market sales without touching another seller", async () => {
    const own = { unit: "4.00", soldAt: "2026-10-06T10:00:00.000Z" };
    const other = { unit: "4.50", soldAt: "2026-10-06T12:00:00.000Z" };
    await project(admitted("acc_seller_a", "req_a", "2026-10-07T10:00:00.000Z", [own, other], ["5.00"]));
    await project(admitted("acc_seller_b", "req_b", "2026-10-07T10:00:00.000Z", [own, other], ["5.00"]));
    const inventory = buildPricingInventoryInputProjectionHandlers(pool);
    await inventory["inventory.item.created"]!(
      event("inventory.item.created", "evt_item", "acc_seller_a", {
        itemId: "inv_seller_a",
        accountId: "acc_seller_a",
        catalogItemId,
        productId: "prod_seller_evidence",
        totalQuantity: 1,
      }),
    );
    await buildPricingOwnSaleObservationProjectionHandlers(pool)["inventory.external-channel-sale.recorded"]!(
      event("inventory.external-channel-sale.recorded", "evt_own_sale", "acc_seller_a", {
        eventVersion: 1,
        saleKey: {
          version: "v1",
          providerKey: "tcgplayer",
          sellerEnvironmentLineage: "synthetic-environment",
          orderLineIdentity: "synthetic-line",
        },
        commandFingerprint: "synthetic-fingerprint",
        accountId: "acc_seller_a",
        inventoryItemId: "inv_seller_a",
        storageLocationId: "loc_seller_a",
        requestedQuantity: 1,
        unitPriceAmount: "4.00",
        currencyCode: "USD",
        soldAt: "2026-10-06T10:05:00.000Z",
        collisionMode: "protect-orders",
        collisionPolicyRef: "synthetic-policy",
        collisionPolicyRevision: 1,
        reasonCode: "sold-external-channel",
        result: { appliedQuantity: 1 },
      }),
    );
    const a = await readSellerMarketEvidence(pool, { ...window, sellerAccountId: "acc_seller_a" });
    expect(a.ownSalesExcluded).toBe(1);
    expect(a.sales.map((sale) => sale.unitPriceAmount)).toEqual(["4.50"]);
    const b = await readSellerMarketEvidence(pool, { ...window, sellerAccountId: "acc_seller_b" });
    expect(b.ownSalesExcluded).toBe(0);
    expect(b.sales.map((sale) => sale.unitPriceAmount)).toEqual(["4.00", "4.50"]);
    // The own sale stays in its own model, once.
    expect((await pool.query("SELECT count(*)::integer AS count FROM pricing_own_sale_observations")).rows).toEqual([
      { count: 1 },
    ]);
  });

  it("refuses an event that names a different account than its audit", async () => {
    const payload = admitted("acc_seller_a", "req_a", "2026-10-07T10:00:00.000Z", [], []);
    await expect(
      handlers()["channels.seller-market-evidence.admitted"]!(
        event("channels.seller-market-evidence.admitted", "req_a", "acc_seller_b", payload),
      ),
    ).rejects.toThrow("must belong to the account it names");
  });

  it("deletes a disconnected connection's rows and leaves every other connection's", async () => {
    await project(admitted("acc_seller_a", "req_a", "2026-10-07T10:00:00.000Z", [sale], ["5.00"]));
    await project(admitted("acc_seller_b", "req_b", "2026-10-07T10:00:00.000Z", [sale], ["5.00"]));
    expect(await rows("acc_seller_a")).toEqual(some);
    await handlers()["channels.seller-market-evidence.withdrawn"]!(
      event("channels.seller-market-evidence.withdrawn", "withdrawn_a", "acc_seller_a", {
        accountId: "acc_seller_a",
        connectionId: "connection_acc_seller_a",
        reason: "disconnected",
        withdrawnAt: "2026-10-07T13:00:00.000Z",
      }),
    );
    expect(await rows("acc_seller_a")).toEqual(none);
    expect(await rows("acc_seller_b")).toEqual(some);
  });

  it("deletes a closed account's rows and keeps them out when a rebuild sees the closure first", async () => {
    const payload = admitted("acc_seller_a", "req_a", "2026-10-07T10:00:00.000Z", [sale], ["5.00"]);
    await project(payload);
    await project(admitted("acc_seller_b", "req_b", "2026-10-07T10:00:00.000Z", [sale], ["5.00"]));
    const closed = {
      ...(event("identity.account.closed", "closed_a", "acc_seller_a", {}, "2026-10-07T13:00:00.000Z") as object),
      streamId: "identity.account-acc_seller_a",
    } as never;
    await handlers()["identity.account.closed"]!(closed);
    expect(await rows("acc_seller_a")).toEqual(none);
    expect(await rows("acc_seller_b")).toEqual(some);
    // Identity and Channels have separate checkpoints; a replayed admission from before the closure stays out.
    await project(payload);
    expect(await rows("acc_seller_a")).toEqual(none);
    // Evidence admitted after a reactivation is the seller's again.
    await project(
      admitted("acc_seller_a", "req_a_later", "2026-10-07T14:00:00.000Z", [sale], ["5.00"]),
      "req_a_later",
      "2026-10-07T14:00:00.000Z",
    );
    expect(await rows("acc_seller_a")).toEqual(some);
  });

  it("never projects evidence older than the retention window and sweeps rows that age out", async () => {
    // 181 days before the projection clock.
    await project(admitted("acc_seller_a", "req_old", "2026-04-10T00:00:00.000Z", [sale], ["5.00"]));
    expect(await rows("acc_seller_a")).toEqual(none);
    await project(admitted("acc_seller_a", "req_a", "2026-10-07T10:00:00.000Z", [sale], ["5.00"]));
    await project(admitted("acc_seller_b", "req_b", "2026-10-07T10:00:00.000Z", [sale], ["5.00"]));
    // The sweep measures against the database clock.
    await pool.query(
      "UPDATE pricing_seller_market_captures SET captured_at=now() - interval '181 days' WHERE request_id='req_a'",
    );
    await pool.query("UPDATE pricing_seller_market_captures SET captured_at=now() WHERE request_id='req_b'");
    const [sweep] = pricingSellerMarketEvidenceRetentionSweeps;
    expect(await executeRetentionSweepBatch(pool, sweep!)).toBe(1);
    // Sales and asks go with their capture.
    expect(await rows("acc_seller_a")).toEqual(none);
    expect(await rows("acc_seller_b")).toEqual(some);
  });
});
