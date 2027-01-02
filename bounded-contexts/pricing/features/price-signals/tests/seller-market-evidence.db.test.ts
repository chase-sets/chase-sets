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
import { buildSellerMarketCurve } from "../../repricing-engine/read-model/seller-market-curve";
import {
  loadRepricingRoundInputs,
  loadRepricingRoundInputsPage,
  repricingProductKey,
} from "../../repricing-engine/read-model/queries";
import {
  readSellerMarketNames,
  type OwnMarketNamesReader,
} from "../../repricing-engine/read-model/seller-market-names";
import { economicsNeverResolved } from "../../repricing-engine/tests/round-capture-fixture";
import { goalDirective } from "../../repricing-engine/tests/curve-objective-fixture";
import { REPRICING_ENGINE_LAUNCH_POLICY_VALUE } from "../../repricing-engine/domain/policy";
import { DEMAND_CURVE_LAUNCH_POLICY_VALUE } from "../../market-estimates/domain/demand-curve-policy";
import { MARKET_ESTIMATE_LAUNCH_POLICY_VALUE } from "../../market-estimates/domain/estimate-policy";
import { PROVIDER_OBSERVATION_LAUNCH_POLICY_VALUE } from "../domain/provider-observation-policy";
import type { SellerMarketCurvePolicies } from "../../repricing-engine/read-model/seller-market-curve";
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
/** Channels' link from each seller's pseudonym to the seller. Erasing one makes it resolve to no one. */
const subjects = new Map<string, Readonly<{ accountId: string; connectionId: string }>>();
const subjectOf = (accountId: string) => `subject_${accountId}`;
const link = (accountId: string) =>
  subjects.set(subjectOf(accountId), { accountId, connectionId: `connection_${accountId}` });

type AdmittedProduct = ChannelSellerMarketEvidenceAdmittedPayload["products"][number];
type SalesCoverage = AdmittedProduct["sales"]["coverage"];
type ListingsCoverage = AdmittedProduct["listings"]["coverage"];

function admitted(
  accountId: string,
  requestId: string,
  capturedAt: string,
  sales: readonly Readonly<{ unit: string; soldAt: string }>[],
  asks: readonly string[],
  condition = "Near Mint",
  coverage: Readonly<{ sales?: SalesCoverage; listings?: ListingsCoverage }> = {},
): ChannelSellerMarketEvidenceAdmittedPayload {
  return {
    requestId,
    subject: subjectOf(accountId),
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
          coverage: coverage.sales ?? "complete",
          rows: sales.map((sale) => ({
            condition,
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
          coverage: coverage.listings ?? "complete",
          rows: asks.map((deliveredAmount, index) => ({
            sellerOrdinal: index + 1,
            condition,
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
    subjects.clear();
    link("acc_seller_a");
    link("acc_seller_b");
  });
  afterAll(async () => closeMultiContextTestPools({ pricing: pool }));
  // A fixed projection clock, so the retention bound does not move under these fixtures.
  const handlers = () =>
    buildPricingSellerMarketEvidenceProjectionHandlers(
      pool,
      { resolve: async (subject) => subjects.get(subject) ?? null },
      () => new Date("2026-10-08T00:00:00.000Z"),
    );
  // Evidence events are recorded by the Channels worker identity, never the seller's.
  const project = (
    payload: ChannelSellerMarketEvidenceAdmittedPayload,
    id = payload.requestId,
    recordedAt = "2026-10-07T12:00:00.000Z",
  ) =>
    handlers()["channels.seller-market-evidence.admitted"]!(
      event("channels.seller-market-evidence.admitted", id, "acc_channels_system", payload, recordedAt),
    );
  const withdraw = (accountId: string, recordedAt = "2026-10-07T13:00:00.000Z") =>
    handlers()["channels.seller-market-evidence.withdrawn"]!(
      event(
        "channels.seller-market-evidence.withdrawn",
        `withdrawn_${accountId}`,
        "acc_channels_system",
        { subject: subjectOf(accountId), reason: "disconnected", withdrawnAt: recordedAt },
        recordedAt,
      ),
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
      salesWindows: [],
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

  it("keeps which printing and language a read's asks were asked for", async () => {
    const supply = async () =>
      (await readSellerMarketEvidence(pool, { ...window, sellerAccountId: "acc_seller_a" })).supply;
    const open = admitted("acc_seller_a", "req_open", "2026-10-07T10:00:00.000Z", [], ["5.00"]);
    await project(open);
    expect(await supply()).toMatchObject({ variant: null, language: null });
    const narrow = admitted("acc_seller_a", "req_narrow", "2026-10-07T11:00:00.000Z", [], ["5.00"]);
    const [product] = narrow.products;
    const listings = { ...product!.listings, printing: "Holofoil", language: "English" };
    await project({ ...narrow, products: [{ ...product!, listings }] });
    expect(await supply()).toMatchObject({ variant: "Holofoil", language: "English" });
    // A worker of the release before drops the two, so its asks could be of one printing only. They set no price.
    for (const column of ["listings_printing", "listings_language"]) {
      await pool.query(`UPDATE pricing_seller_market_captures SET ${column}=NULL WHERE request_id='req_narrow'`);
      expect(await supply()).toMatchObject({ capturedAt: "2026-10-07T10:00:00.000Z", variant: null, language: null });
    }
    await pool.query("UPDATE pricing_seller_market_captures SET listings_language=NULL");
    expect(await supply()).toBeNull();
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

  it("projects nothing for a subject Channels no longer links to a seller, and never guesses one", async () => {
    subjects.delete(subjectOf("acc_seller_a"));
    await project(admitted("acc_seller_a", "req_a", "2026-10-07T10:00:00.000Z", [sale], ["5.00"]));
    expect(await rows("acc_seller_a")).toEqual(none);
    // Without the Channels resolver the projection stops rather than dropping or misplacing evidence.
    const unresolved = buildPricingSellerMarketEvidenceProjectionHandlers(pool, undefined, () => new Date(window.asOf));
    await expect(
      unresolved["channels.seller-market-evidence.admitted"]!(
        event(
          "channels.seller-market-evidence.admitted",
          "req_b",
          "acc_channels_system",
          admitted("acc_seller_b", "req_b", "2026-10-07T10:00:00.000Z", [sale], ["5.00"]),
        ),
      ),
    ).rejects.toThrow("subject resolver");
    expect(await rows("acc_seller_b")).toEqual(none);
  });

  it("deletes a disconnected connection's rows and keeps them out when its admission is replayed", async () => {
    const payload = admitted("acc_seller_a", "req_a", "2026-10-07T10:00:00.000Z", [sale], ["5.00"]);
    await project(payload);
    await project(admitted("acc_seller_b", "req_b", "2026-10-07T10:00:00.000Z", [sale], ["5.00"]));
    expect(await rows("acc_seller_a")).toEqual(some);
    await withdraw("acc_seller_a");
    expect(await rows("acc_seller_a")).toEqual(none);
    expect(await rows("acc_seller_b")).toEqual(some);
    // A blocked stream retried after the withdrawal replays the original admission. The
    // watermark keeps it out even before Channels' deletion of the subject is visible.
    await project(payload);
    expect(await rows("acc_seller_a")).toEqual(none);
    // Once the subject is gone from Channels, it resolves to no one at all.
    subjects.delete(subjectOf("acc_seller_a"));
    await project(payload, "req_a", "2026-10-07T14:00:00.000Z");
    expect(await rows("acc_seller_a")).toEqual(none);
    expect(await rows("acc_seller_b")).toEqual(some);
  });

  it("sweeps a withdrawal once no evidence it shadows could still be projected", async () => {
    await withdraw("acc_seller_a");
    await withdraw("acc_seller_b");
    await pool.query(
      "UPDATE pricing_seller_market_subject_withdrawals SET withdrawn_through=now() - interval '182 days' WHERE subject=$1",
      [subjectOf("acc_seller_a")],
    );
    await pool.query("UPDATE pricing_seller_market_subject_withdrawals SET withdrawn_through=now() WHERE subject=$1", [
      subjectOf("acc_seller_b"),
    ]);
    const sweep = pricingSellerMarketEvidenceRetentionSweeps.find(
      (candidate) => candidate.tableName === "pricing_seller_market_subject_withdrawals",
    );
    expect(await executeRetentionSweepBatch(pool, sweep!)).toBe(1);
    expect(
      (await pool.query("SELECT subject FROM pricing_seller_market_subject_withdrawals")).rows.map(
        (row) => row.subject,
      ),
    ).toEqual([subjectOf("acc_seller_b")]);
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
    // Closure is terminal: evidence recorded after it never belongs to the account, even
    // if Channels has not yet deleted the subject.
    await project(
      admitted("acc_seller_a", "req_a_later", "2026-10-07T14:00:00.000Z", [sale], ["5.00"]),
      "req_a_later",
      "2026-10-07T14:00:00.000Z",
    );
    expect(await rows("acc_seller_a")).toEqual(none);
    expect(await rows("acc_seller_b")).toEqual(some);
  });

  it("keeps the asks of a card's newest read and of the day before it, and every read's sales", async () => {
    const asksOf = async () =>
      (
        await pool.query<{ request_id: string; asks: number }>(
          `SELECT capture.request_id, count(ask.ask_index)::integer AS asks FROM pricing_seller_market_captures capture
           LEFT JOIN pricing_seller_market_asks ask USING (request_id, provider_product_id)
           GROUP BY 1 ORDER BY 1`,
        )
      ).rows.map((row) => [row.request_id, row.asks]);
    const read = (requestId: string, capturedAt: string, accountId = "acc_seller_a") =>
      project(admitted(accountId, requestId, capturedAt, [{ unit: "4.00", soldAt: capturedAt }], ["5.00", "6.00"]));
    await read("req_1", "2026-10-03T10:00:00.000Z");
    await read("req_1_other_seller", "2026-10-03T10:00:00.000Z", "acc_seller_b");
    const otherCard = admitted("acc_seller_a", "req_1_other_card", "2026-10-03T10:00:00.000Z", [sale], ["5.00"]);
    await project({ ...otherCard, products: [{ ...otherCard.products[0]!, catalogItemId: "cat_other" }] });
    await read("req_2", "2026-10-04T10:00:00.000Z");
    // Exactly a day apart: both stay, for a pricing round that began before the newer read.
    expect(await asksOf()).toEqual([
      ["req_1", 2],
      ["req_1_other_card", 1],
      ["req_1_other_seller", 2],
      ["req_2", 2],
    ]);
    // A read that did not see the listings, or whose answer contradicts itself, leaves the last known asks in place.
    for (const [requestId, status, coverage] of [
      ["req_3_refused", "unavailable", "unknown"],
      ["req_3_broken", "observed", "unknown"],
      ["req_3_inconsistent", "observed", "inconsistent"],
    ] as const) {
      const partial = admitted("acc_seller_a", requestId, "2026-10-06T10:00:00.000Z", [], ["5.00"]);
      const [product] = partial.products;
      const rows = status === "observed" ? product!.listings.rows : [];
      await project({ ...partial, products: [{ ...product!, listings: { status, coverage, rows } }] });
      expect(await asksOf()).toContainEqual(["req_1", 2]);
      expect(await asksOf()).toContainEqual(["req_2", 2]);
    }
    await read("req_4", "2026-10-06T11:00:00.000Z");
    expect(await asksOf()).toEqual([
      ["req_1", 0],
      ["req_1_other_card", 1],
      ["req_1_other_seller", 2],
      ["req_2", 0],
      ["req_3_broken", 1],
      ["req_3_inconsistent", 1],
      ["req_3_refused", 0],
      ["req_4", 2],
    ]);
    const evidence = await readSellerMarketEvidence(pool, { ...window, sellerAccountId: "acc_seller_a" });
    expect(evidence.sales).toHaveLength(3);
    expect(evidence.supply).toMatchObject({ capturedAt: "2026-10-06T11:00:00.000Z", asks: [{}, {}] });
    // A replay of the older reads brings nothing back.
    await read("req_1", "2026-10-03T10:00:00.000Z");
    expect(await asksOf()).toContainEqual(["req_1", 0]);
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
    const sweep = pricingSellerMarketEvidenceRetentionSweeps.find(
      (candidate) => candidate.tableName === "pricing_seller_market_captures",
    );
    expect(await executeRetentionSweepBatch(pool, sweep!)).toBe(1);
    // Sales and asks go with their capture.
    expect(await rows("acc_seller_a")).toEqual(none);
    expect(await rows("acc_seller_b")).toEqual(some);
  });

  it("names a product from a sale recorded earlier the same day, and never from a later one or a later week", async () => {
    const observedAt = "2026-10-08T09:00:00.000Z";
    await pool.query(
      `INSERT INTO pricing_external_market_captures
         (capture_id, provider_key, catalog_item_id, external_key, signal_pass_started_at,
          signal_policy_revision_id, products_per_pass, capture_started_at, capture_completed_at,
          authenticated_request, recorded_signal_count, unresolved_signal_count, outcome_kind, rejected_row_count)
       VALUES ('capture_same_day', 'tcgplayer', $1, 'product:same-day', $2, 'policy', 1, $2, $2, true, 1, 0, 'recorded', 0)`,
      [catalogItemId, observedAt],
    );
    await pool.query(
      `INSERT INTO pricing_external_weekly_sale_buckets
         (provider_key, external_key, catalog_item_id, catalog_product_key, week_start,
          provider_condition, provider_variant, provider_language, transaction_count, quantity_sold,
          last_capture_id, last_observed_at, updated_at)
       VALUES
         ('tcgplayer', 'same-day', $1, 'prod_same_day', '2026-10-05', 'Near Mint', 'Normal', 'English', 1, 1, 'capture_same_day', $2, $2),
         ('tcgplayer', 'next-week', $1, 'prod_next_week', '2026-10-12', 'Damaged', 'Normal', 'English', 1, 1, 'capture_same_day', $2, $2)`,
      [catalogItemId, observedAt],
    );
    const named = async (productId: string, asOf: string) => {
      const candidate = {
        seller_account_id: "acc_seller_a",
        catalog_catalog_item_id: catalogItemId,
        product_id: productId,
        grading: "raw",
      } as const;
      return (await readSellerMarketNames(pool, [candidate], { since: window.since, asOf }))(candidate);
    };
    const nearMint = { condition: "Near Mint", variant: "Normal", language: "English" };
    expect(await named("prod_same_day", "2026-10-08T12:00:00.000Z")).toEqual(nearMint);
    expect(await named("prod_same_day", observedAt)).toEqual(nearMint);
    expect(await named("prod_same_day", "2026-10-08T08:59:59.999Z")).toBeUndefined();
    expect(await named("prod_next_week", "2026-10-11T23:59:59.999Z")).toBeUndefined();
    expect(await named("prod_next_week", "2026-10-12T00:00:00.000Z")).toBeDefined();
  });

  it.each(["inconsistent", "unknown"] as const)(
    "prices from the newest good answer when a later one has %s coverage",
    async (coverage) => {
      const good = [
        { unit: "4.00", soldAt: "2026-10-06T10:00:00.000Z" },
        { unit: "4.50", soldAt: "2026-10-06T11:00:00.000Z" },
        { unit: "5.00", soldAt: "2026-10-06T12:00:00.000Z" },
      ];
      const wrong = good.map((sold, index) => ({ unit: "90.00", soldAt: `2026-10-07T0${index}:00:00.000Z` }));
      const read = (requestId: string, capturedAt: string, sales: typeof good, asks: string[], over = {}) =>
        project(admitted("acc_seller_a", requestId, capturedAt, sales, asks, "Near Mint", over));
      const evidence = () => readSellerMarketEvidence(pool, { ...window, sellerAccountId: "acc_seller_a" });
      const curve = async () =>
        buildSellerMarketCurve({
          evidence: await evidence(),
          catalogItemId,
          productId: "prod_seller_curve",
          condition: "Near Mint",
          variant: "Normal",
          language: "English",
          currencyCode: "USD",
          asOf: window.asOf,
        });

      // A card whose only answer contradicts itself is a card never read.
      const both = { sales: coverage, listings: coverage };
      await read("req_wrong_first", "2026-10-06T13:00:00.000Z", wrong, ["99.00"], both);
      expect(await evidence()).toEqual({ sales: [], ownSalesExcluded: 0, salesWindows: [], supply: null });
      expect(await curve()).toBeNull();

      await read("req_good", "2026-10-07T10:00:00.000Z", good, ["5.50"]);
      const before = await curve();
      expect(before?.source).toMatchObject({ capturedAt: "2026-10-07T10:00:00.000Z", saleCount: 3 });
      await read("req_wrong_later", "2026-10-07T12:00:00.000Z", wrong, ["99.00"], both);
      expect((await evidence()).supply?.asks.map((ask) => ask.deliveredAmount)).toEqual(["5.50"]);
      expect(await curve()).toEqual(before);

      // The two parts of an answer are judged apart: good sales count beside listings that contradict themselves.
      await read(
        "req_good_sales",
        "2026-10-07T13:00:00.000Z",
        [{ unit: "4.75", soldAt: "2026-10-07T09:00:00.000Z" }],
        ["99.00"],
        { listings: coverage },
      );
      const apart = await evidence();
      expect(apart.sales.map((sold) => sold.unitPriceAmount)).toEqual(["4.00", "4.50", "5.00", "4.75"]);
      expect(apart.supply).toMatchObject({ capturedAt: "2026-10-07T10:00:00.000Z" });
      await read("req_good_asks", "2026-10-07T14:00:00.000Z", wrong, ["6.00"], { sales: coverage });
      const swapped = await evidence();
      expect(swapped.sales).toEqual(apart.sales);
      expect(swapped.supply).toMatchObject({
        capturedAt: "2026-10-07T14:00:00.000Z",
        asks: [{ deliveredAmount: "6.00" }],
      });
    },
  );

  it("knows which days each read covers: all of them, or back to its oldest sale when there may be more", async () => {
    const days = (count: number, day: string) =>
      Array.from({ length: count }, (_, index) => ({
        unit: "4.00",
        soldAt: `2026-10-${day}T10:${String(index % 60).padStart(2, "0")}:00.000Z`,
      }));
    const read = (requestId: string, capturedAt: string, sales: ReturnType<typeof days>, coverage: SalesCoverage) =>
      project(admitted("acc_seller_a", requestId, capturedAt, sales, ["5.00"], "Near Mint", { sales: coverage }));
    const windows = async () =>
      (await readSellerMarketEvidence(pool, { ...window, sellerAccountId: "acc_seller_a" })).salesWindows;

    await read("req_cut", "2026-10-03T12:00:00.000Z", days(3, "02"), "page-budget-truncated");
    await read("req_cut_empty", "2026-10-03T13:00:00.000Z", [], "page-budget-truncated");
    await read("req_wrong", "2026-10-04T12:00:00.000Z", days(3, "01"), "inconsistent");
    // TCGplayer returns no more than its latest 100, so a read with 100 may have missed older ones.
    await read("req_full", "2026-10-06T12:00:00.000Z", days(100, "05"), "complete");
    expect(await windows()).toEqual([
      { from: "2026-10-02T10:00:00.000Z", to: "2026-10-03T12:00:00.000Z" },
      { from: "2026-10-05T10:00:00.000Z", to: "2026-10-06T12:00:00.000Z" },
    ]);
    await read("req_all", "2026-10-07T12:00:00.000Z", days(3, "05"), "complete");
    expect((await windows()).at(-1)).toEqual({ from: window.since, to: "2026-10-07T12:00:00.000Z" });
  });

  it("has no fresh price when the last good answer is past the freshness limit and a later one contradicts itself", async () => {
    const sales = ["10", "11", "12"].map((hour) => ({ unit: "4.00", soldAt: `2026-10-04T${hour}:00:00.000Z` }));
    await project(admitted("acc_seller_a", "req_good", "2026-10-05T00:00:00.000Z", sales, ["5.50"]));
    await project(
      admitted("acc_seller_a", "req_wrong", "2026-10-07T12:00:00.000Z", sales, ["5.50"], "Near Mint", {
        listings: "inconsistent",
      }),
    );
    const evidence = await readSellerMarketEvidence(pool, { ...window, sellerAccountId: "acc_seller_a" });
    expect(evidence.supply?.capturedAt).toBe("2026-10-05T00:00:00.000Z");
    expect(
      buildSellerMarketCurve({
        evidence,
        catalogItemId,
        productId: "prod_seller_curve",
        condition: "Near Mint",
        variant: "Normal",
        language: "English",
        currencyCode: "USD",
        asOf: window.asOf,
      }),
    ).toBeNull();
  });

  it("loads seller-private curves through a repricing round without crossing sellers", async () => {
    const product = { catalogItemId, productId: "prod_round_near_mint" };
    const lightlyPlayed = { catalogItemId, productId: "prod_round_lightly_played" };
    const ambiguous = { catalogItemId, productId: "prod_round_ambiguous" };
    const capturedAt = window.asOf;
    const rules = JSON.stringify([{ conditions: [], directive: goalDirective() }]);
    const sellerMarketPolicies: SellerMarketCurvePolicies = {
      demandCurve: DEMAND_CURVE_LAUNCH_POLICY_VALUE,
      marketEstimate: MARKET_ESTIMATE_LAUNCH_POLICY_VALUE,
      providerObservation: PROVIDER_OBSERVATION_LAUNCH_POLICY_VALUE,
    };

    await pool.query(
      `INSERT INTO pricing_catalog_item_inputs (catalog_item_id, title, status, updated_at)
       VALUES ($1, 'Seller evidence round fixture', 'active', $2)`,
      [catalogItemId, capturedAt],
    );
    await pool.query(
      `INSERT INTO pricing_market_listing_inputs
         (listing_id, seller_account_id, inventory_item_id, catalog_catalog_item_id, product_id,
          price_amount, price_currency_code, quantity_cap, status, created_at, updated_at, last_stream_version)
       VALUES
         ('lst_round_a', 'acc_seller_a', NULL, $1, 'prod_round_near_mint', 10, 'USD', 1, 'active', $2, $2, 1),
         ('lst_round_b', 'acc_seller_b', NULL, $1, 'prod_round_near_mint', 12, 'USD', 1, 'active', $2, $2, 1),
         ('lst_round_lp', 'acc_seller_a', NULL, $1, 'prod_round_lightly_played', 9, 'USD', 1, 'active', $2, $2, 1),
         ('lst_round_ambiguous', 'acc_seller_a', NULL, $1, 'prod_round_ambiguous', 8, 'USD', 1, 'active', $2, $2, 1)`,
      [catalogItemId, capturedAt],
    );
    await pool.query(
      `INSERT INTO pricing_repricing_policies
         (policy_id, seller_account_id, name, status, scope_kind, rules, max_changes_per_day, created_at, updated_at)
       VALUES
         ('rpp_round_a', 'acc_seller_a', 'Round A', 'active', 'all-listings', $1::jsonb, 100, $2, $2),
         ('rpp_round_b', 'acc_seller_b', 'Round B', 'active', 'all-listings', $1::jsonb, 100, $2, $2)`,
      [rules, capturedAt],
    );
    await project(
      admitted(
        "acc_seller_a",
        "req_round_near_mint",
        "2026-10-07T10:00:00.000Z",
        [
          { unit: "4.00", soldAt: "2026-10-06T10:00:00.000Z" },
          { unit: "4.50", soldAt: "2026-10-06T11:00:00.000Z" },
          { unit: "5.00", soldAt: "2026-10-06T12:00:00.000Z" },
        ],
        ["5.50"],
      ),
    );
    await project(
      admitted(
        "acc_seller_a",
        "req_round_lightly_played",
        "2026-10-07T11:00:00.000Z",
        [
          { unit: "3.00", soldAt: "2026-10-06T10:00:00.000Z" },
          { unit: "3.50", soldAt: "2026-10-06T11:00:00.000Z" },
          { unit: "4.00", soldAt: "2026-10-06T12:00:00.000Z" },
        ],
        ["4.50"],
        "Lightly Played",
      ),
    );
    // Seller A has enough fresh Damaged evidence, so only the ambiguous binding below can explain a fallback.
    await project(
      admitted(
        "acc_seller_a",
        "req_round_damaged",
        "2026-10-07T12:00:00.000Z",
        [
          { unit: "2.00", soldAt: "2026-10-06T10:00:00.000Z" },
          { unit: "2.50", soldAt: "2026-10-06T11:00:00.000Z" },
          { unit: "3.00", soldAt: "2026-10-06T12:00:00.000Z" },
        ],
        ["3.50"],
        "Damaged",
      ),
    );
    await pool.query(
      `INSERT INTO pricing_external_market_captures
         (capture_id, provider_key, catalog_item_id, external_key, signal_pass_started_at,
          signal_policy_revision_id, products_per_pass, capture_started_at, capture_completed_at,
          authenticated_request, recorded_signal_count, unresolved_signal_count, outcome_kind, rejected_row_count)
       VALUES ('capture_round', 'tcgplayer', $1, 'product:round', $2, 'round-policy', 1, $2, $2, true, 1, 0, 'recorded', 0)`,
      [catalogItemId, capturedAt],
    );
    await pool.query(
      `INSERT INTO pricing_external_weekly_sale_buckets
         (provider_key, external_key, catalog_item_id, catalog_product_key, week_start,
          provider_condition, provider_variant, provider_language, transaction_count, quantity_sold,
          last_capture_id, last_observed_at, updated_at)
       VALUES
         ('tcgplayer', 'round-near-mint', $1, 'prod_round_near_mint', '2026-10-05', 'Near Mint', 'Normal', 'English', 1, 1, 'capture_round', $2, $2),
         ('tcgplayer', 'round-lightly-played', $1, 'prod_round_lightly_played', '2026-10-05', 'Lightly Played', 'Normal', 'English', 1, 1, 'capture_round', $2, $2),
         ('tcgplayer', 'round-ambiguous-a', $1, 'prod_round_ambiguous', '2026-10-05', 'Damaged', 'Normal', 'English', 1, 1, 'capture_round', $2, $2),
         ('tcgplayer', 'round-ambiguous-null', $1, NULL, '2026-10-05', 'Damaged', 'Normal', 'English', 1, 1, 'capture_round', $2, $2)`,
      [catalogItemId, capturedAt],
    );
    const capture = {
      capturedAt,
      policy: REPRICING_ENGINE_LAUNCH_POLICY_VALUE,
      economics: economicsNeverResolved,
      sellerMarketPolicies,
    } as const;
    const nearMintRound = await loadRepricingRoundInputs(pool, { product, ...capture });
    expect(nearMintRound.sellerMarketSources?.get("lst_round_a")).toEqual(
      // Three sales in each of three conditions: the curve scales them all to this one.
      expect.objectContaining({ kind: "seller-tcgplayer", saleCount: 9 }),
    );
    expect(nearMintRound.sellerMarketCurves?.has("lst_round_a")).toBe(true);
    expect(nearMintRound.sellerMarketCurves?.has("lst_round_b")).toBe(false);

    await project(
      admitted(
        "acc_seller_a",
        "req_round_contradictory",
        "2026-10-07T13:00:00.000Z",
        [{ unit: "90.00", soldAt: "2026-10-07T09:00:00.000Z" }],
        ["99.00"],
        "Near Mint",
        { sales: "inconsistent", listings: "inconsistent" },
      ),
    );
    const afterContradiction = await loadRepricingRoundInputs(pool, { product, ...capture });
    expect(afterContradiction.sellerMarketCurves).toEqual(nearMintRound.sellerMarketCurves);
    expect(afterContradiction.sellerMarketSources).toEqual(nearMintRound.sellerMarketSources);

    const lightlyPlayedRound = await loadRepricingRoundInputs(pool, { product: lightlyPlayed, ...capture });
    expect(lightlyPlayedRound.sellerMarketSources?.get("lst_round_lp")).toEqual(
      expect.objectContaining({ kind: "seller-tcgplayer" }),
    );
    const ambiguousRound = await loadRepricingRoundInputs(pool, { product: ambiguous, ...capture });
    expect(ambiguousRound.sellerMarketCurves).toBeUndefined();

    // Seller A's own matched SKU says what that product is, for a listing known to be a raw card only.
    const asked: unknown[] = [];
    const sellerMarketNames: OwnMarketNamesReader = async (input) => {
      asked.push(input);
      return input.products.map((named) => ({
        ...named,
        condition: "Damaged",
        printing: "Normal",
        language: "English",
      }));
    };
    const grade = (grading: string | null) =>
      pool.query("UPDATE pricing_market_listing_inputs SET grading=$1 WHERE listing_id='lst_round_ambiguous'", [
        grading,
      ]);
    for (const grading of ["graded", null]) {
      await grade(grading);
      const unnamed = await loadRepricingRoundInputs(pool, { product: ambiguous, ...capture, sellerMarketNames });
      expect(unnamed.sellerMarketCurves).toBeUndefined();
    }
    expect(asked).toEqual([]);
    await grade("raw");
    const ownRound = await loadRepricingRoundInputs(pool, { product: ambiguous, ...capture, sellerMarketNames });
    expect(ownRound.sellerMarketSources?.get("lst_round_ambiguous")).toEqual(
      expect.objectContaining({ kind: "seller-tcgplayer", saleCount: 9 }),
    );
    expect(ownRound.sellerMarketCurves?.get("lst_round_ambiguous")?.providerCondition).toBe("Damaged");
    expect(asked).toEqual([{ accountId: "acc_seller_a", products: [ambiguous] }]);

    // A condition the ladder does not order leaves that listing without a curve, and the page still loads.
    await project(
      admitted(
        "acc_seller_a",
        "req_round_unopened",
        "2026-10-07T12:30:00.000Z",
        [
          { unit: "20.00", soldAt: "2026-10-06T10:00:00.000Z" },
          { unit: "21.00", soldAt: "2026-10-06T11:00:00.000Z" },
          { unit: "22.00", soldAt: "2026-10-06T12:00:00.000Z" },
        ],
        ["23.00"],
        "Unopened",
      ),
    );
    const page = await loadRepricingRoundInputsPage(pool, {
      products: [ambiguous, product],
      ...capture,
      sellerMarketNames: async (input) =>
        input.products.map((named) => ({ ...named, condition: "Unopened", printing: "Normal", language: "English" })),
    });
    expect(page.get(repricingProductKey(ambiguous))?.listings.map((row) => row.listingId)).toEqual([
      "lst_round_ambiguous",
    ]);
    expect(page.get(repricingProductKey(ambiguous))?.sellerMarketCurves).toBeUndefined();
    expect(page.get(repricingProductKey(product))?.sellerMarketCurves?.has("lst_round_a")).toBe(true);

    const baselineOnly = await loadRepricingRoundInputs(pool, {
      product,
      ...capture,
      sellerMarketPolicies: undefined,
    });
    expect(baselineOnly.sellerMarketCurves).toBeUndefined();

    await withdraw("acc_seller_a");
    const withdrawn = await loadRepricingRoundInputs(pool, { product, ...capture });
    expect(withdrawn.sellerMarketCurves).toBeUndefined();
  });

  it("builds a private curve from one account's sufficient fresh evidence and falls back after withdrawal or staleness", async () => {
    const sales = [
      { unit: "4.00", soldAt: "2026-10-06T10:00:00.000Z" },
      { unit: "4.50", soldAt: "2026-10-06T11:00:00.000Z" },
      { unit: "5.00", soldAt: "2026-10-06T12:00:00.000Z" },
    ];
    await project(admitted("acc_seller_a", "req_a", "2026-10-07T10:00:00.000Z", sales, ["5.50"]));
    await project(
      admitted(
        "acc_seller_b",
        "req_b",
        "2026-10-07T10:00:00.000Z",
        [{ unit: "4.00", soldAt: sales[0]!.soldAt }],
        ["5.50"],
      ),
    );
    const a = await readSellerMarketEvidence(pool, { ...window, sellerAccountId: "acc_seller_a" });
    const b = await readSellerMarketEvidence(pool, { ...window, sellerAccountId: "acc_seller_b" });
    const curveInput = (evidence: typeof a, asOf = window.asOf) => ({
      evidence,
      catalogItemId,
      productId: "prod_seller_curve",
      condition: "Near Mint",
      variant: "Normal",
      language: "English",
      currencyCode: "USD",
      asOf,
    });
    expect(buildSellerMarketCurve(curveInput(a))).not.toBeNull();
    expect(buildSellerMarketCurve(curveInput(b))).toBeNull();
    await withdraw("acc_seller_a");
    const withdrawn = await readSellerMarketEvidence(pool, { ...window, sellerAccountId: "acc_seller_a" });
    expect(buildSellerMarketCurve(curveInput(withdrawn))).toBeNull();
    expect(buildSellerMarketCurve(curveInput(a, "2027-01-01T00:00:00.000Z"))).toBeNull();
  });
});
