import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  createMultiContextTestSnapshots,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as pricingModule } from "../../../index";
import { buildPricingMarketplaceInputProjectionHandlers } from "../../recommendations/integrations/source/source-projection";
import {
  BulkRepriceAttemptConflictError,
  createBulkRepriceIngestionRuntime,
  toBulkRepriceJobStatus,
  type BulkRepriceMarketplaceListingGateway,
} from "../api/runtime";
import { listBulkRepriceRows, upsertBulkRepriceRows, type BulkRepriceRowOutcome } from "../read-model/queries";
import { pricingBulkRepriceIngestionSchemaMigrations } from "../read-model/schema";

// phantom-SQL rule: exercised against a real Postgres sandbox
// (TEST_DATABASE_URL, see .env.sandbox.local / dev:bootstrap), never mocked.
const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const UNCONFIRMED_ROW = "We couldn't confirm this price. Check the listing before you upload it again.";
const describeDb = databaseBaseUrl ? describe : describe.skip;

// Monotonic version stamped in delivery order so the projection's stream-version
// guards advance across an entity's lifecycle events even when these seed events
// are not all keyed by the same streamId (mirrors real ordered delivery).
let nextEventStreamVersion = 0;
function event(type: string, data: Record<string, unknown>, recordedAt: string, streamId?: string) {
  nextEventStreamVersion += 1;
  return {
    type,
    streamId: streamId ?? `stream_${type}`,
    streamVersion: nextEventStreamVersion,
    data,
    timing: { recordedAt },
  } as never;
}

function eventContext(accountId: string) {
  return {
    tenantId: "ten_1" as never,
    audit: {
      performedByUserId: "usr_1" as never,
      forAccountId: accountId as never,
    },
  } as never;
}

describeDb("pricing bulk reprice ingestion job engine (#4328)", () => {
  let snapshots: MultiContextTestSnapshots<"pricing"> | undefined;
  let pools: Readonly<Record<"pricing", PgTransactionalPool>>;

  beforeAll(async () => {
    snapshots = await createMultiContextTestSnapshots(databaseBaseUrl!, "pricing_bulk_reprice", {
      pricing: (pool) => pool.query(pricingModule.schemaSql),
    });
  });

  beforeEach(async () => {
    pools = await snapshots!.restore();
    for (const migration of pricingBulkRepriceIngestionSchemaMigrations) {
      for (const statement of migration.statements) {
        await pools.pricing.query(statement);
      }
    }
    await pools.pricing.query(
      `INSERT INTO platform_policy_documents
         (document_id, policy_key, context_name, schema_summary, status, value, effective_from, effective_until, created_at, updated_at)
       VALUES ('doc_bulk_reprice_enabled', 'pricing.bulk-reprice-ingestion', 'pricing', 'test override', 'active', $1::jsonb, now() - interval '1 day', NULL, now(), now())`,
      [
        JSON.stringify({
          enabled: true,
          chunkSize: 200,
          yieldIntervalMs: 0,
          maxActiveJobsPerAccount: 1,
          maxRowsPerUpload: 250_000,
          createJobRateLimitMax: 10,
          createJobRateLimitWindowMs: 60_000,
        }),
      ],
    );
  });

  afterAll(async () => snapshots?.close());

  async function seedListings(pool: PgTransactionalPool) {
    const handlers = buildPricingMarketplaceInputProjectionHandlers(pool);
    const listings = [
      { listingId: "lst_1", inventoryItemId: "inv_1", priceAmount: "10.00", priceCurrencyCode: "USD" },
      { listingId: "lst_2", inventoryItemId: null, priceAmount: "20.00", priceCurrencyCode: "USD" },
      { listingId: "lst_3", inventoryItemId: "inv_3", priceAmount: "15.00", priceCurrencyCode: "USD" },
    ] as const;

    for (const listing of listings) {
      await handlers["marketplace.listing.created"]!(
        event(
          "marketplace.listing.created",
          {
            listingId: listing.listingId,
            accountId: "acc_seller",
            inventoryItemId: listing.inventoryItemId ?? undefined,
            catalogItemId: "cat_1",
            productId: "cat_1::",
            priceAmount: listing.priceAmount,
            priceCurrencyCode: listing.priceCurrencyCode,
            quantityCap: 1,
          },
          "2026-07-01T00:00:00.000Z",
          `marketplace.listing-${listing.listingId}`,
        ),
      );
      await handlers["marketplace.listing.published"]!(
        event(
          "marketplace.listing.published",
          {},
          "2026-07-01T00:00:00.000Z",
          `marketplace.listing-${listing.listingId}`,
        ),
      );
    }
  }

  function fakeMarketplaceGateway(
    authoritativePrices: Record<string, string> = { lst_1: "10.00", lst_2: "20.00", lst_3: "15.00" },
  ): BulkRepriceMarketplaceListingGateway & { calls: number } {
    const gateway = {
      calls: 0,
      applyBulkListingPriceUpdates: async (body: {
        updates: readonly { listingId: string; priceAmount: string; priceCurrencyCode: string }[];
      }) => {
        gateway.calls += 1;
        return {
          items: body.updates.map((update) => {
            if (authoritativePrices[update.listingId] === update.priceAmount) {
              return { listingId: update.listingId, outcome: "no_op" as const };
            }
            authoritativePrices[update.listingId] = update.priceAmount;
            return { listingId: update.listingId, outcome: "applied" as const };
          }),
        };
      },
    };
    return gateway;
  }

  function fakeInventoryGateway() {
    return {
      resolveSellerSkusToInventoryItems: async (sellerSkus: readonly string[]) =>
        sellerSkus.map((sellerSku) => {
          if (sellerSku === "SKU-1") {
            return { sellerSku, status: "mapped" as const, inventoryItemId: "inv_1", inventoryItemIds: ["inv_1"] };
          }
          if (sellerSku === "SKU-3") {
            return { sellerSku, status: "mapped" as const, inventoryItemId: "inv_3", inventoryItemIds: ["inv_3"] };
          }
          if (sellerSku === "SKU-TWO-ITEMS") {
            return {
              sellerSku,
              status: "mapped" as const,
              inventoryItemId: "inv_3",
              inventoryItemIds: ["inv_1", "inv_3", "inv_unlisted"],
            };
          }
          return { sellerSku, status: "missing" as const };
        }),
    };
  }

  it("resolves rows locally, delegates authoritative no-op suppression, and reports per-row outcomes", async () => {
    const pool = pools.pricing;
    await seedListings(pool);
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });

    const job = await runtime.enqueueJob(
      {
        accountId: "acc_seller",
        rows: [
          { sellerSku: "SKU-1", newPriceAmount: "12.00" }, // resolves to lst_1 (10.00 -> 12.00): applied
          { listingId: "lst_2", newPriceAmount: "20.00" }, // unchanged
          { sellerSku: "SKU-MISSING", newPriceAmount: "5.00" }, // unresolved sku: failed
          { listingId: "lst_does_not_exist", newPriceAmount: "5.00" }, // not found: failed
          { sellerSku: "SKU-1", newPriceAmount: "1.00" }, // invalid price (< min? still valid money actually) duplicate target of lst_1
          { newPriceAmount: "9.99" }, // missing both sellerSku/listingId: failed at parse time
        ],
        sourceFilename: "test.csv",
      },
      eventContext("acc_seller"),
    );

    expect(job.status).toBe("queued");

    const marketplaceGateway = fakeMarketplaceGateway();
    const processed = await runtime.processNextBulkRepriceJob({
      claimOwnerId: "worker_1",
      claimTtlMs: 30_000,
      marketplaceListingGatewayForAccount: () => marketplaceGateway,
      inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
    });

    expect(processed).toBe(1);

    const completedJob = await runtime.getJob(job.jobId);
    expect(completedJob?.status).toBe("completed");
    expect(completedJob?.result).toEqual({ applied: 1, unchanged: 1, failed: 4, unconfirmed: 0, total: 6 });
    expect(marketplaceGateway.calls).toBe(1);

    const rows = await listBulkRepriceRows(pool, { jobId: job.jobId });
    expect(rows).toHaveLength(6);

    const byOutcome = (outcome: string) => rows.filter((row) => row.outcome === outcome);
    expect(byOutcome("applied")).toHaveLength(1);
    expect(byOutcome("unchanged")).toHaveLength(1);
    expect(byOutcome("failed")).toHaveLength(4);

    const duplicateRow = rows.find((row) => row.row_number === 5);
    expect(duplicateRow?.outcome).toBe("failed");
    expect(duplicateRow?.error_message).toMatch(/already has a price update from an earlier row/);

    const csv = await runtime.getResultsCsv(job.jobId);
    expect(csv.split("\n")).toHaveLength(7); // header + 6 rows
  });

  async function addListing(listingId: string, inventoryItemId: string, status: string) {
    await pools.pricing.query(
      `INSERT INTO pricing_market_listing_inputs
         (listing_id, seller_account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount, price_currency_code, quantity_cap, status, updated_at)
       VALUES ($1, 'acc_seller', $2, 'cat_1', 'cat_1::', 30.00, 'USD', 1, $3, now())`,
      [listingId, inventoryItemId, status],
    );
  }

  async function runUpload(rows: readonly { sellerSku?: string; listingId?: string; newPriceAmount: string }[]) {
    const runtime = createBulkRepriceIngestionRuntime({ db: pools.pricing });
    const job = await runtime.enqueueJob({ accountId: "acc_seller", rows }, eventContext("acc_seller"));
    const priced: string[] = [];
    await runtime.processNextBulkRepriceJob({
      claimOwnerId: "worker_1",
      claimTtlMs: 30_000,
      marketplaceListingGatewayForAccount: () => ({
        applyBulkListingPriceUpdates: async ({ updates }) => {
          priced.push(...updates.map(({ listingId }) => listingId));
          return { items: updates.map(({ listingId }) => ({ listingId, outcome: "applied" as const })) };
        },
      }),
      inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
    });
    return { priced, job: await runtime.getJob(job.jobId), rows: await runtime.listJobRows(job.jobId) };
  }

  it.each(["withdrawn", "paused"])("prices the listing a SKU still sells, not its %s one", async (status) => {
    await addListing("lst_0", "inv_1", status);
    await seedListings(pools.pricing);
    await addListing("lst_9", "inv_1", status);
    const { priced, rows } = await runUpload([{ sellerSku: "SKU-1", newPriceAmount: "12.00" }]);
    expect(priced).toEqual(["lst_1"]);
    expect(rows).toMatchObject([{ outcome: "applied", resolved_listing_id: "lst_1", previous_price_amount: "10.00" }]);
  });

  it("asks for a listing ID when a SKU has several listings that can be repriced", async () => {
    await seedListings(pools.pricing);
    await addListing("lst_4", "inv_1", "draft");
    const { priced, job, rows } = await runUpload([
      { sellerSku: "SKU-1", newPriceAmount: "12.00" },
      { listingId: "lst_4", newPriceAmount: "31.00" },
    ]);
    expect(priced).toEqual(["lst_4"]);
    expect(rows).toMatchObject([
      {
        outcome: "failed",
        resolved_listing_id: null,
        error_message: "Seller SKU 'SKU-1' has 2 listings you can reprice. Use the listing ID instead: lst_1, lst_4.",
      },
      { outcome: "applied", resolved_listing_id: "lst_4" },
    ]);
    expect(job).toMatchObject({ status: "completed", result: { applied: 1, failed: 1, unconfirmed: 0 } });
  });

  it("says why a SKU without a listing that can be repriced was refused", async () => {
    await addListing("lst_7", "inv_1", "withdrawn");
    await addListing("lst_8", "inv_1", "paused");
    await addListing("lst_9", "inv_1", "withdrawn");
    const { priced, rows } = await runUpload([{ sellerSku: "SKU-1", newPriceAmount: "12.00" }]);
    expect(priced).toEqual([]);
    expect(rows).toMatchObject([
      { outcome: "failed", error_message: "Listing 'lst_8' is 'paused' and not eligible for repricing." },
    ]);
  });

  it("looks at every item a SKU stands for", async () => {
    await seedListings(pools.pricing);
    const setStatus = (status: string) =>
      pools.pricing.query("UPDATE pricing_market_listing_inputs SET status = $1 WHERE listing_id = 'lst_3'", [status]);
    const upload = [{ sellerSku: "SKU-TWO-ITEMS", newPriceAmount: "12.00" }];
    await setStatus("withdrawn");
    expect((await runUpload(upload)).priced).toEqual(["lst_1"]);

    await setStatus("active");
    const { priced, rows } = await runUpload(upload);
    expect(priced).toEqual([]);
    expect(rows).toMatchObject([{ outcome: "failed", error_message: expect.stringContaining(": lst_1, lst_3.") }]);
  });

  /** The pool, with one error for the first statement that `fails` picks after `arm` is called. */
  function poolFailingOnce(error: object, fails: (sql: string) => boolean) {
    let armed = false;
    const db: PgTransactionalPool = {
      connect: pools.pricing.connect.bind(pools.pricing),
      query: async <Row>(sql: string, values?: readonly unknown[]) => {
        if (armed && fails(sql)) {
          armed = false;
          throw error;
        }
        return pools.pricing.query<Row>(sql, values);
      },
    };
    return {
      db,
      arm: () => {
        armed = true;
      },
    };
  }

  /** Marketplace as its receipts make it: one attempt key changes a price once and always gets its first answer. */
  function receiptGateway(prices: Record<string, string>, afterFirstCall: () => void | Promise<void>) {
    const receipts = new Map<string, string>();
    const gateway: BulkRepriceMarketplaceListingGateway = {
      applyBulkListingPriceUpdates: async ({ updates }) => {
        const first = receipts.size === 0;
        for (const update of updates) {
          if (receipts.has(update.idempotencyKey!)) continue;
          receipts.set(update.idempotencyKey!, update.listingId);
          prices[update.listingId] = update.priceAmount;
        }
        if (first) await afterFirstCall();
        return { items: updates.map(({ listingId }) => ({ listingId, outcome: "applied" as const })) };
      },
    };
    return { gateway, receipts };
  }

  const lockTimeout = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
  const retryNow = (jobId: string) =>
    pools.pricing.query("UPDATE pricing_bulk_reprice_jobs SET next_eligible_at = now() WHERE job_id = $1", [jobId]);

  it("tries again after a passing database error and gives each row's price once", async () => {
    await seedListings(pools.pricing);
    const { db, arm } = poolFailingOnce(lockTimeout, (sql) => sql.includes("INSERT INTO pricing_bulk_reprice_rows"));
    const runtime = createBulkRepriceIngestionRuntime({ db });
    const known = async (jobId: string) => (await runtime.listJobRows(jobId)).map(({ row_number }) => row_number);
    const job = await runtime.enqueueJob(
      {
        accountId: "acc_seller",
        rows: [
          { sellerSku: "SKU-1", newPriceAmount: "12.00" },
          { listingId: "lst_2", newPriceAmount: "22.00" },
          { listingId: "lst_missing", newPriceAmount: "5.00" },
        ],
      },
      eventContext("acc_seller"),
    );
    const prices: Record<string, string> = {};
    const { gateway, receipts } = receiptGateway(prices, arm);
    const [onJobFailed, onJobRetried] = [vi.fn(), vi.fn()];
    const run = (claimOwnerId: string) =>
      runtime.processNextBulkRepriceJob({
        claimOwnerId,
        claimTtlMs: 30_000,
        marketplaceListingGatewayForAccount: () => gateway,
        inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
        onJobFailed,
        onJobRetried,
      });

    expect(await run("worker_1")).toBe(1);
    expect(prices).toEqual({ lst_1: "12.00", lst_2: "22.00" });
    expect(await runtime.getJob(job.jobId)).toMatchObject({ status: "queued", errorMessage: null });
    expect(onJobRetried).toHaveBeenCalledExactlyOnceWith(lockTimeout, { jobId: job.jobId, attempt: 1 });
    // While the job goes on, its rows are only those with a result.
    expect(await known(job.jobId)).toEqual([3]);

    // Meanwhile the seller sets another price, takes the SKU's listing off sale and lists the item again.
    prices.lst_2 = "25.00";
    await pools.pricing.query(
      "UPDATE pricing_market_listing_inputs SET status = 'withdrawn' WHERE listing_id = 'lst_1'",
    );
    await addListing("lst_4", "inv_1", "active");
    await retryNow(job.jobId);
    expect(await run("worker_2")).toBe(1);

    expect(prices).toEqual({ lst_1: "12.00", lst_2: "25.00" });
    expect([...receipts.values()]).toEqual(["lst_1", "lst_2"]);
    expect(await runtime.listJobRows(job.jobId)).toMatchObject([
      { outcome: "applied", resolved_listing_id: "lst_1", previous_price_amount: "10.00", error_message: null },
      { outcome: "applied", resolved_listing_id: "lst_2", previous_price_amount: "20.00", error_message: null },
      { outcome: "failed", error_message: "Listing 'lst_missing' was not found for this account." },
    ]);
    expect(await runtime.getJob(job.jobId)).toMatchObject({
      status: "completed",
      result: { applied: 2, unchanged: 0, failed: 1, unconfirmed: 0, total: 3 },
    });
    expect(onJobFailed).not.toHaveBeenCalled();
  });

  it("asks about the same listing after a worker died, even when the SKU has another one by then", async () => {
    await seedListings(pools.pricing);
    const runtime = createBulkRepriceIngestionRuntime({ db: pools.pricing });
    const job = await runtime.enqueueJob(
      { accountId: "acc_seller", rows: [{ sellerSku: "SKU-1", newPriceAmount: "12.00" }] },
      eventContext("acc_seller"),
    );
    const prices: Record<string, string> = {};
    const { gateway } = receiptGateway(prices, async () => {
      await pools.pricing.query(
        "UPDATE pricing_bulk_reprice_jobs SET claimed_until = now() - interval '1 second', next_eligible_at = now()",
      );
      throw new Error("The worker is gone.");
    });
    const run = (claimOwnerId: string) =>
      runtime.processNextBulkRepriceJob({
        claimOwnerId,
        claimTtlMs: 30_000,
        marketplaceListingGatewayForAccount: () => gateway,
        inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
      });
    expect(await run("worker_1")).toBe(0);
    await pools.pricing.query(
      "UPDATE pricing_market_listing_inputs SET status = 'withdrawn', price_amount = 12 WHERE listing_id = 'lst_1'",
    );
    await addListing("lst_4", "inv_1", "active");
    expect(await run("worker_2")).toBe(1);
    expect(prices).toEqual({ lst_1: "12.00" });
    expect(await runtime.listJobRows(job.jobId)).toMatchObject([
      { outcome: "applied", resolved_listing_id: "lst_1", previous_price_amount: "10.00" },
    ]);
  });

  const lst1 = "UPDATE pricing_market_listing_inputs SET";
  it.each([
    { now: "has no currency", change: `${lst1} price_currency_code = NULL WHERE listing_id = 'lst_1'`, asked: false },
    { now: "is gone", change: "DELETE FROM pricing_market_listing_inputs WHERE listing_id = 'lst_1'", asked: false },
    {
      now: "belongs to another account",
      change: `${lst1} seller_account_id = 'acc_other' WHERE listing_id = 'lst_1'`,
      asked: false,
    },
    {
      now: "is also the target of an earlier row",
      change: `UPDATE pricing_bulk_reprice_rows SET outcome = 'unconfirmed', resolved_listing_id = 'lst_1'`,
      asked: false,
    },
    {
      now: "has another currency",
      change: `${lst1} price_currency_code = 'EUR' WHERE listing_id = 'lst_1'`,
      asked: true,
    },
    {
      now: "is withdrawn",
      change: `${lst1} status = 'withdrawn' WHERE listing_id = 'lst_1'`,
      asked: true,
      applied: true,
    },
  ])("does not call a sent price failed when its listing $now", async ({ change, asked, applied = false }) => {
    await seedListings(pools.pricing);
    const runtime = createBulkRepriceIngestionRuntime({ db: pools.pricing });
    const job = await runtime.enqueueJob(
      {
        accountId: "acc_seller",
        rows: [
          { listingId: "lst_missing", newPriceAmount: "5.00" },
          { listingId: "lst_1", newPriceAmount: "12.00" },
        ],
      },
      eventContext("acc_seller"),
    );
    const receipts = new Map<string, string>();
    let asks = 0;
    const run = () =>
      runtime.processNextBulkRepriceJob({
        claimOwnerId: "worker_1",
        claimTtlMs: 30_000,
        marketplaceListingGatewayForAccount: () => ({
          // Marketplace answers a known key from its receipt, and refuses it for another request.
          applyBulkListingPriceUpdates: async ({ updates }) => {
            const first = receipts.size === 0;
            const items = updates.map(({ listingId, idempotencyKey, priceAmount, priceCurrencyCode }) => {
              const request = `${priceAmount} ${priceCurrencyCode}`;
              const known = receipts.get(idempotencyKey!);
              if (known === undefined) receipts.set(idempotencyKey!, request);
              else asks += 1;
              const outcome = known === undefined || known === request ? ("applied" as const) : ("conflict" as const);
              return { listingId, outcome };
            });
            if (first) throw lockTimeout;
            return { items };
          },
        }),
        inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
      });
    await run();
    await pools.pricing.query(change);
    await retryNow(job.jobId);
    await run();
    expect(asks).toBe(asked ? 1 : 0);
    expect((await runtime.listJobRows(job.jobId)).at(-1)).toMatchObject({
      row_number: 2,
      outcome: applied ? "applied" : "unconfirmed",
      resolved_listing_id: "lst_1",
      error_message: applied ? null : UNCONFIRMED_ROW,
    });
  });

  it("does not send a row again that already has its result", async () => {
    await seedListings(pools.pricing);
    const { db, arm } = poolFailingOnce(lockTimeout, (sql) => sql.includes("GROUP BY outcome"));
    const runtime = createBulkRepriceIngestionRuntime({ db });
    const job = await runtime.enqueueJob(
      { accountId: "acc_seller", rows: [{ listingId: "lst_1", newPriceAmount: "10.00" }] },
      eventContext("acc_seller"),
    );
    let calls = 0;
    const run = () =>
      runtime.processNextBulkRepriceJob({
        claimOwnerId: "worker_1",
        claimTtlMs: 30_000,
        marketplaceListingGatewayForAccount: () => ({
          applyBulkListingPriceUpdates: async ({ updates }) => {
            calls += 1;
            arm();
            return { items: updates.map(({ listingId }) => ({ listingId, outcome: "no_op" as const })) };
          },
        }),
        inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
      });
    await run();
    await retryNow(job.jobId);
    await run();
    expect(calls).toBe(1);
    expect(await runtime.getJob(job.jobId)).toMatchObject({ status: "completed", result: { unchanged: 1, total: 1 } });
  });

  it("ends a job that keeps meeting a passing error after its last attempt", async () => {
    await seedListings(pools.pricing);
    const runtime = createBulkRepriceIngestionRuntime({ db: pools.pricing });
    const job = await runtime.enqueueJob(
      { accountId: "acc_seller", rows: [{ listingId: "lst_1", newPriceAmount: "12.00" }] },
      eventContext("acc_seller"),
    );
    let calls = 0;
    const run = () =>
      runtime.processNextBulkRepriceJob({
        claimOwnerId: "worker_1",
        claimTtlMs: 30_000,
        marketplaceListingGatewayForAccount: () => ({
          applyBulkListingPriceUpdates: async () => {
            calls += 1;
            throw lockTimeout;
          },
        }),
        inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
      });
    for (let attempt = 1; attempt <= 11; attempt += 1) {
      await run();
      await retryNow(job.jobId);
    }
    expect(calls).toBe(10);
    expect(await runtime.getJob(job.jobId)).toMatchObject({
      status: "failed",
      errorMessage: expect.stringMatching(/^We couldn't finish updating these prices\./),
      result: { applied: 0, unchanged: 0, failed: 0, unconfirmed: 1, total: 1 },
    });
    expect(await runtime.listJobRows(job.jobId)).toMatchObject([
      { outcome: "unconfirmed", resolved_listing_id: "lst_1", error_message: UNCONFIRMED_ROW },
    ]);
  });

  it.each([
    { attempts: "each gave the job back", died: false, notReached: "failed" },
    { attempts: "one worker died", died: true, notReached: "unconfirmed" },
  ])("says which prices an exhausted job never sent when $attempts", async ({ died, notReached }) => {
    await seedListings(pools.pricing);
    const runtime = createBulkRepriceIngestionRuntime({ db: pools.pricing });
    // The first wave has 200 rows, so the last row is in one that no attempt reaches.
    const filler = Array.from({ length: 199 }, () => ({ listingId: "lst_missing", newPriceAmount: "5.00" }));
    const job = await runtime.enqueueJob(
      {
        accountId: "acc_seller",
        rows: [
          { listingId: "lst_1", newPriceAmount: "12.00" },
          ...filler,
          { listingId: "lst_2", newPriceAmount: "22.00" },
        ],
      },
      eventContext("acc_seller"),
    );
    for (let attempt = 1; attempt <= 11; attempt += 1) {
      if (died && attempt === 5) {
        // A worker that never came back used this attempt; nobody knows how far it got.
        await pools.pricing.query("UPDATE pricing_bulk_reprice_jobs SET attempt_count = 5 WHERE job_id = $1", [
          job.jobId,
        ]);
        continue;
      }
      await runtime.processNextBulkRepriceJob({
        claimOwnerId: "worker_1",
        claimTtlMs: 30_000,
        marketplaceListingGatewayForAccount: () => ({
          applyBulkListingPriceUpdates: async () => {
            throw lockTimeout;
          },
        }),
        inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
      });
      await retryNow(job.jobId);
    }
    const rows = await runtime.listJobRows(job.jobId, { limit: 500 });
    expect(rows[0]).toMatchObject({ outcome: "unconfirmed", resolved_listing_id: "lst_1" });
    expect(rows[200]).toMatchObject({
      outcome: notReached,
      error_message: died
        ? UNCONFIRMED_ROW
        : "We stopped before this row and didn't change its price. You can upload it again.",
    });
    expect(await runtime.getJob(job.jobId)).toMatchObject({
      status: "failed",
      result: { failed: died ? 199 : 200, unconfirmed: died ? 2 : 1, total: 201 },
    });
  });

  it("lets the Marketplace append path suppress unchanged rows authoritatively", async () => {
    const pool = pools.pricing;
    await seedListings(pool);
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });

    const job = await runtime.enqueueJob(
      {
        accountId: "acc_seller",
        rows: [
          { listingId: "lst_1", newPriceAmount: "10.00" },
          { listingId: "lst_2", newPriceAmount: "20.00" },
          { listingId: "lst_3", newPriceAmount: "15.00" },
        ],
      },
      eventContext("acc_seller"),
    );

    const marketplaceGateway = fakeMarketplaceGateway();
    await runtime.processNextBulkRepriceJob({
      claimOwnerId: "worker_1",
      claimTtlMs: 30_000,
      marketplaceListingGatewayForAccount: () => marketplaceGateway,
      inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
    });

    expect(marketplaceGateway.calls).toBe(1);
    const completedJob = await runtime.getJob(job.jobId);
    expect(completedJob?.result).toEqual({ applied: 0, unchanged: 3, failed: 0, unconfirmed: 0, total: 3 });
  });

  it("re-drives only an explicit unknown target with its original wave batch and row attempt", async () => {
    const pool = pools.pricing;
    await seedListings(pool);
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });
    const job = await runtime.enqueueJob(
      {
        accountId: "acc_seller",
        rows: [
          { listingId: "lst_1", newPriceAmount: "12.00" },
          { listingId: "lst_2", newPriceAmount: "22.00" },
          { listingId: "lst_3", newPriceAmount: "17.00" },
        ],
      },
      eventContext("acc_seller"),
    );
    const calls: Parameters<BulkRepriceMarketplaceListingGateway["applyBulkListingPriceUpdates"]>[0][] = [];
    const gateway: BulkRepriceMarketplaceListingGateway = {
      applyBulkListingPriceUpdates: async (body) => {
        calls.push(body);
        return {
          items: body.updates.map(({ listingId }) => ({
            listingId,
            outcome:
              listingId === "lst_1"
                ? "applied"
                : listingId === "lst_2"
                  ? "conflict"
                  : calls.length === 1
                    ? "unknown"
                    : "no_op",
            message: listingId === "lst_2" ? "Listing changed." : undefined,
          })),
        };
      },
    };

    expect(
      await runtime.processNextBulkRepriceJob({
        claimOwnerId: "worker_unknown_retry",
        claimTtlMs: 30_000,
        marketplaceListingGatewayForAccount: () => gateway,
        inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
      }),
    ).toBe(1);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.batchId).toMatch(/^bri_wave_/);
    expect(calls[0]?.updates.every((update) => update.idempotencyKey?.startsWith("bri_row_"))).toBe(true);
    expect(calls[1]).toEqual({ batchId: calls[0]?.batchId, updates: [calls[0]?.updates[2]] });
    expect(calls.flatMap((call) => call.updates).map((update) => update.listingId)).toEqual([
      "lst_1",
      "lst_2",
      "lst_3",
      "lst_3",
    ]);
    expect(await runtime.listJobRows(job.jobId)).toMatchObject([
      { row_number: 1, outcome: "applied", error_message: null },
      { row_number: 2, outcome: "failed", error_message: "Listing changed." },
      { row_number: 3, outcome: "unchanged", error_message: null },
    ]);
    expect(await runtime.getJob(job.jobId)).toMatchObject({
      status: "completed",
      result: { applied: 1, unchanged: 1, failed: 1, total: 3 },
    });
  });

  it("stores and counts a row that stays unknown after one re-drive as unconfirmed, not failed", async () => {
    const pool = pools.pricing;
    await seedListings(pool);
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });
    const job = await runtime.enqueueJob(
      {
        accountId: "acc_seller",
        rows: [
          { listingId: "lst_1", newPriceAmount: "12.00" },
          { listingId: "lst_2", newPriceAmount: "20.00" },
          { listingId: "lst_3", newPriceAmount: "17.00" },
        ],
      },
      eventContext("acc_seller"),
    );
    const calls: Parameters<BulkRepriceMarketplaceListingGateway["applyBulkListingPriceUpdates"]>[0][] = [];
    const gateway: BulkRepriceMarketplaceListingGateway = {
      applyBulkListingPriceUpdates: async (body) => {
        calls.push(body);
        return {
          items: body.updates.map(({ listingId }) => ({
            listingId,
            outcome: listingId === "lst_1" ? "applied" : listingId === "lst_2" ? "no_op" : "unknown",
            message: "The target's outcome is unknown; retry the batch.",
          })),
        };
      },
    };

    await runtime.processNextBulkRepriceJob({
      claimOwnerId: "worker_still_unknown",
      claimTtlMs: 30_000,
      marketplaceListingGatewayForAccount: () => gateway,
      inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
    });

    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ batchId: calls[0]?.batchId, updates: [calls[0]?.updates[2]] });
    const rows = await runtime.listJobRows(job.jobId);
    expect(rows).toMatchObject([
      { row_number: 1, outcome: "applied" },
      { row_number: 2, outcome: "unchanged" },
      {
        row_number: 3,
        outcome: "unconfirmed",
        requested_price_amount: "17.00",
        resolved_listing_id: "lst_3",
        previous_price_amount: "15.00",
        error_message: UNCONFIRMED_ROW,
      },
    ]);
    const message = "We couldn't confirm every price. Download the results to see which listings to check.";
    const expected = {
      status: "failed",
      progress: { phase: "failed", completed: 2, total: 3, message },
      errorMessage: message,
      result: { applied: 1, unchanged: 1, failed: 0, unconfirmed: 1, total: 3 },
    };
    expect(await runtime.getJob(job.jobId)).toMatchObject(expected);
    // The stored job carries the same counts as the read.
    const stored = await pool.query(
      `SELECT status, progress, result FROM pricing_bulk_reprice_jobs WHERE job_id = $1`,
      [job.jobId],
    );
    expect(stored.rows[0]).toMatchObject({ status: "failed", progress: expected.progress, result: expected.result });
    expect(await runtime.getResultsCsv(job.jobId)).toContain(
      `3,,lst_3,17.00,lst_3,15.00,unconfirmed,${UNCONFIRMED_ROW}`,
    );

    // A result that arrives later settles the row, and the read no longer says that a price is not confirmed.
    await upsertBulkRepriceRows(pool, {
      jobId: job.jobId,
      rows: [
        {
          rowNumber: 3,
          sellerSku: null,
          listingId: "lst_3",
          requestedPriceAmount: "17.00",
          resolvedListingId: "lst_3",
          previousPriceAmount: "15.00",
          outcome: "applied",
          errorMessage: null,
        },
      ],
    });
    const settledMessage = "Every price now has a result. Download the results to see what changed.";
    expect(await runtime.getJob(job.jobId)).toMatchObject({
      progress: { completed: 3, total: 3, message: settledMessage },
      errorMessage: settledMessage,
      result: { applied: 2, unchanged: 1, failed: 0, unconfirmed: 0, total: 3 },
    });

    // A new upload may include the row again, and it is a new attempt.
    const again = await runtime.enqueueJob(
      { accountId: "acc_seller", rows: [{ listingId: "lst_3", newPriceAmount: "17.00" }] },
      eventContext("acc_seller"),
    );
    await runtime.processNextBulkRepriceJob({
      claimOwnerId: "worker_second_upload",
      claimTtlMs: 30_000,
      marketplaceListingGatewayForAccount: () => fakeMarketplaceGateway(),
      inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
    });
    expect((await runtime.getJob(again.jobId))?.result).toMatchObject({ applied: 1, unconfirmed: 0, total: 1 });
  });

  it("replaces an unconfirmed row with its real result and never the other way round", async () => {
    const pool = pools.pricing;
    const row = (rowNumber: number, outcome: BulkRepriceRowOutcome) => ({
      rowNumber,
      sellerSku: null,
      listingId: `lst_${rowNumber}`,
      requestedPriceAmount: "11.00",
      resolvedListingId: outcome === "unconfirmed" ? null : `lst_${rowNumber}`,
      previousPriceAmount: null,
      outcome,
      errorMessage: outcome === "failed" ? "Listing changed." : outcome === "unconfirmed" ? UNCONFIRMED_ROW : null,
    });
    const settled = ["applied", "unchanged", "failed"] as const;
    const write = (rows: ReturnType<typeof row>[]) => upsertBulkRepriceRows(pool, { jobId: "job_settles", rows });
    const read = async () =>
      (await listBulkRepriceRows(pool, { jobId: "job_settles" })).map(({ outcome, error_message }) => ({
        outcome,
        error_message,
      }));

    await write(settled.map((_, index) => row(index + 1, "unconfirmed")));
    expect((await read()).map(({ outcome }) => outcome)).toEqual(["unconfirmed", "unconfirmed", "unconfirmed"]);
    await write(settled.map((outcome, index) => row(index + 1, outcome)));
    const real = [
      { outcome: "applied", error_message: null },
      { outcome: "unchanged", error_message: null },
      { outcome: "failed", error_message: "Listing changed." },
    ];
    expect(await read()).toEqual(real);
    await write(settled.map((_, index) => row(index + 1, "unconfirmed")));
    expect(await read()).toEqual(real);
  });

  it("opens a job that ended before unconfirmed rows were stored with one result per row", async () => {
    const pool = pools.pricing;
    await seedListings(pool);
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });
    const job = await runtime.enqueueJob(
      {
        accountId: "acc_seller",
        rows: ["lst_1", "lst_2", "lst_3"].map((listingId) => ({ listingId, newPriceAmount: "12.00" })),
      },
      eventContext("acc_seller"),
    );
    await pool.query(
      `INSERT INTO pricing_bulk_reprice_rows (job_id, row_number, listing_id, outcome, updated_at)
       VALUES ($1, 1, 'lst_1', 'applied', now()), ($1, 3, 'lst_3', 'unchanged', now())`,
      [job.jobId],
    );
    await pool.query(
      `UPDATE pricing_bulk_reprice_jobs
       SET status = 'failed', completed_at = now(), result = '{"applied":1,"unchanged":1,"failed":0,"total":3}'::jsonb
       WHERE job_id = $1`,
      [job.jobId],
    );

    expect((await runtime.getJob(job.jobId))?.result).toEqual({
      applied: 1,
      unchanged: 1,
      failed: 0,
      unconfirmed: 1,
      total: 3,
    });
    expect(await runtime.listJobRows(job.jobId, { limit: 1, offset: 1 })).toMatchObject([
      { row_number: 2, outcome: "unconfirmed", error_message: UNCONFIRMED_ROW },
    ]);
    const lines = (await runtime.getResultsCsv(job.jobId)).split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[2]).toBe(`2,,lst_2,12.00,,,unconfirmed,${UNCONFIRMED_ROW}`);
  });

  it("gives every row a result when workers keep stopping before they can end the job", async () => {
    const pool = pools.pricing;
    await seedListings(pool);
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });
    const job = await runtime.enqueueJob(
      { accountId: "acc_seller", rows: [{ listingId: "lst_1", newPriceAmount: "12.00" }, { listingId: "lst_2" }] },
      eventContext("acc_seller"),
    );
    await pool.query(
      `UPDATE pricing_bulk_reprice_jobs
       SET status = 'running', attempt_count = 10, started_at = now() - interval '1 hour',
           claimed_until = now() - interval '1 minute', next_eligible_at = now() - interval '1 minute'
       WHERE job_id = $1`,
      [job.jobId],
    );
    const gateway = fakeMarketplaceGateway();
    expect(
      await runtime.processNextBulkRepriceJob({
        claimOwnerId: "worker_exhausted",
        claimTtlMs: 30_000,
        marketplaceListingGatewayForAccount: () => gateway,
        inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
      }),
    ).toBe(0);
    expect(gateway.calls).toBe(0);
    expect(await runtime.listJobRows(job.jobId)).toMatchObject([
      { row_number: 1, outcome: "unconfirmed", error_message: UNCONFIRMED_ROW },
      { row_number: 2, outcome: "failed", error_message: "Row is missing a new price." },
    ]);
    expect(await runtime.getJob(job.jobId)).toMatchObject({
      status: "failed",
      progress: { phase: "failed", completed: 1, total: 2 },
      errorMessage: expect.stringMatching(/^We couldn't finish updating these prices\./),
      result: { applied: 0, unchanged: 0, failed: 1, unconfirmed: 1, total: 2 },
    });
  });

  /** A pool that loses its connection once, at the first statement that matches. */
  function losingConnectionAt(pool: PgTransactionalPool, statement: RegExp): PgTransactionalPool {
    let lost = false;
    const query = (target: Pick<PgTransactionalPool, "query">) =>
      (async (text: string, values?: readonly unknown[]) => {
        if (!lost && statement.test(text)) {
          lost = true;
          throw new Error("Connection terminated unexpectedly");
        }
        return target.query(text, values);
      }) as PgTransactionalPool["query"];
    return {
      query: query(pool),
      connect: async () => {
        const client = await pool.connect();
        return { query: query(client), release: (error) => client.release(error) };
      },
    };
  }

  it.each([
    { when: "queued", at: "the rows", statement: /INSERT INTO pricing_bulk_reprice_rows/ },
    { when: "running", at: "the rows", statement: /INSERT INTO pricing_bulk_reprice_rows/ },
    { when: "queued", at: "the job", statement: /SET status = 'failed'/ },
    { when: "running", at: "the job", statement: /SET status = 'failed'/ },
    { when: "running", at: "the event", statement: /INSERT INTO pricing_bulk_reprice_job_events/ },
  ])("a cancellation of a $when job that fails at $at ends neither the job nor a row", async ({ when, statement }) => {
    const pool = pools.pricing;
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });
    const job = await runtime.enqueueJob(
      {
        accountId: "acc_seller",
        rows: ["lst_1", "lst_2", "lst_3"].map((listingId) => ({ listingId, newPriceAmount: "12.00" })),
      },
      eventContext("acc_seller"),
    );
    if (when === "running") {
      await pool.query(
        `UPDATE pricing_bulk_reprice_jobs
         SET status = 'running', attempt_count = 1, started_at = now(), claim_owner_id = 'worker_1',
             claimed_until = now() + interval '1 minute'
         WHERE job_id = $1`,
        [job.jobId],
      );
      await pool.query(
        `INSERT INTO pricing_bulk_reprice_rows (job_id, row_number, listing_id, outcome, updated_at)
         VALUES ($1, 2, 'lst_2', 'applied', now())`,
        [job.jobId],
      );
    }
    const before = await runtime.listJobRows(job.jobId);
    const events = await runtime.listJobEvents(job.jobId);

    await expect(
      createBulkRepriceIngestionRuntime({ db: losingConnectionAt(pool, statement) }).cancelJob(job.jobId, "acc_seller"),
    ).rejects.toThrow("Connection terminated unexpectedly");
    expect((await runtime.getJob(job.jobId))?.status).toBe(when);
    expect(await runtime.listJobRows(job.jobId)).toEqual(before);
    expect(await runtime.listJobEvents(job.jobId)).toEqual(events);

    // Cancelling again ends the job with a result for every row, and every reader and the stored event agree.
    await runtime.cancelJob(job.jobId, "acc_seller");
    const outcomes = when === "running" ? ["unconfirmed", "applied", "unconfirmed"] : ["failed", "failed", "failed"];
    const result =
      when === "running"
        ? { applied: 1, unchanged: 0, failed: 0, unconfirmed: 2, total: 3 }
        : { applied: 0, unchanged: 0, failed: 3, unconfirmed: 0, total: 3 };
    const ended = await runtime.getJob(job.jobId);
    expect(ended).toMatchObject({ status: "failed", result });
    expect((await runtime.listJobRows(job.jobId)).map(({ outcome }) => outcome)).toEqual(outcomes);
    const lines = (await runtime.getResultsCsv(job.jobId)).split("\n").slice(1);
    expect(lines).toHaveLength(3);
    outcomes.forEach((outcome, index) => expect(lines[index]).toContain(`,${outcome},`));
    expect((await runtime.listJobEvents(job.jobId)).at(-1)?.job).toEqual(toBulkRepriceJobStatus(ended!));
  });

  it("rolls the end of an exhausted job back when its rows cannot be stored", async () => {
    const pool = pools.pricing;
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });
    const job = await runtime.enqueueJob(
      { accountId: "acc_seller", rows: [{ listingId: "lst_1", newPriceAmount: "12.00" }] },
      eventContext("acc_seller"),
    );
    await pool.query(
      `UPDATE pricing_bulk_reprice_jobs
       SET status = 'running', attempt_count = 10, started_at = now() - interval '1 hour',
           claimed_until = now() - interval '1 minute', next_eligible_at = now() - interval '1 minute'
       WHERE job_id = $1`,
      [job.jobId],
    );
    const claim = (db: PgTransactionalPool) =>
      createBulkRepriceIngestionRuntime({ db }).processNextBulkRepriceJob({
        claimOwnerId: "worker_exhausted",
        claimTtlMs: 30_000,
        marketplaceListingGatewayForAccount: () => fakeMarketplaceGateway(),
        inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
      });
    await expect(claim(losingConnectionAt(pool, /INSERT INTO pricing_bulk_reprice_rows/))).rejects.toThrow(
      "Connection terminated unexpectedly",
    );
    expect((await runtime.getJob(job.jobId))?.status).toBe("running");

    expect(await claim(pool)).toBe(0);
    expect(await runtime.getJob(job.jobId)).toMatchObject({ status: "failed", result: { unconfirmed: 1, total: 1 } });
    expect(await runtime.listJobRows(job.jobId)).toMatchObject([{ row_number: 1, outcome: "unconfirmed" }]);
  });

  it("cancels a queued job of 10,000 rows with a result for each", async () => {
    const pool = pools.pricing;
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });
    const totalRows = 10_000;
    const job = await runtime.enqueueJob(
      {
        accountId: "acc_seller",
        rows: Array.from({ length: totalRows }, (_, index) => ({ listingId: `lst_${index}`, newPriceAmount: "1.00" })),
      },
      eventContext("acc_seller"),
    );
    expect((await runtime.cancelJob(job.jobId, "acc_seller")).result).toEqual({
      applied: 0,
      unchanged: 0,
      failed: totalRows,
      unconfirmed: 0,
      total: totalRows,
    });
  });

  it("widens the stored outcomes of a table that already exists", async () => {
    const pool = pools.pricing;
    await pool.query(
      `ALTER TABLE pricing_bulk_reprice_rows
         DROP CONSTRAINT pricing_bulk_reprice_rows_outcome_check,
         ADD CONSTRAINT pricing_bulk_reprice_rows_outcome_check CHECK (outcome IN ('applied', 'unchanged', 'failed'))`,
    );
    const insert = (outcome: string) =>
      pool.query(
        `INSERT INTO pricing_bulk_reprice_rows (job_id, row_number, outcome, updated_at) VALUES ('job_old', 1, $1, now())`,
        [outcome],
      );
    await expect(insert("unconfirmed")).rejects.toMatchObject({ code: "23514" });
    const migration = pricingBulkRepriceIngestionSchemaMigrations.find(({ migrationId }) =>
      migrationId.endsWith("_unconfirmed_rows"),
    );
    for (const statement of migration!.statements) await pool.query(statement);
    await expect(insert("other")).rejects.toMatchObject({ code: "23514" });
    await insert("unconfirmed");
  });

  it("gives every row a result and keeps known counts when a later wave rejects", async () => {
    const pool = pools.pricing;
    await seedListings(pool);
    await pool.query(
      `UPDATE platform_policy_documents SET value = jsonb_set(value, '{chunkSize}', '2'::jsonb)
       WHERE document_id = 'doc_bulk_reprice_enabled'`,
    );
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });
    const job = await runtime.enqueueJob(
      {
        accountId: "acc_seller",
        rows: [
          { listingId: "lst_1", newPriceAmount: "12.00" },
          { listingId: "lst_2", newPriceAmount: "22.00" },
          { listingId: "lst_3", newPriceAmount: "17.00" },
        ],
      },
      eventContext("acc_seller"),
    );
    const calls: Parameters<BulkRepriceMarketplaceListingGateway["applyBulkListingPriceUpdates"]>[0][] = [];
    const gateway: BulkRepriceMarketplaceListingGateway = {
      applyBulkListingPriceUpdates: async (body) => {
        calls.push(body);
        if (body.updates.some(({ listingId }) => listingId === "lst_3")) {
          throw new Error("Later-wave transport failure");
        }
        return {
          items: body.updates.map(({ listingId }) => ({
            listingId,
            outcome: listingId === "lst_1" ? "applied" : "unknown",
          })),
        };
      },
    };
    await runtime.processNextBulkRepriceJob({
      claimOwnerId: "worker_later_wave_failure",
      claimTtlMs: 30_000,
      marketplaceListingGatewayForAccount: () => gateway,
      inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
    });

    expect(calls).toHaveLength(3);
    expect(calls[1]).toEqual({ batchId: calls[0]?.batchId, updates: [calls[0]?.updates[1]] });
    expect(await runtime.listJobRows(job.jobId)).toMatchObject([
      { row_number: 1, outcome: "applied" },
      { row_number: 2, outcome: "unconfirmed", error_message: UNCONFIRMED_ROW },
      { row_number: 3, outcome: "unconfirmed", error_message: UNCONFIRMED_ROW },
    ]);
    const message = expect.stringMatching(/^We couldn't finish updating these prices\. Download the results/);
    expect(await runtime.getJob(job.jobId)).toMatchObject({
      status: "failed",
      progress: { phase: "failed", completed: 1, total: 3, message },
      errorMessage: message,
      result: { applied: 1, unchanged: 0, failed: 0, unconfirmed: 2, total: 3 },
    });
    const csv = await runtime.getResultsCsv(job.jobId);
    expect(csv.split("\n")).toHaveLength(4);
    expect(csv).not.toContain("Later-wave transport failure");
  });

  it("processes a 10k-row CSV through the job and downloadable outcomes CSV", async () => {
    const pool = pools.pricing;
    const accountId = "acc_10k_seller";
    const totalRows = 10_000;
    await pool.query(
      `INSERT INTO pricing_market_listing_inputs
         (listing_id, seller_account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount, price_currency_code, quantity_cap, status, updated_at)
       SELECT
         'lst_10k_' || generate_series,
         $1,
         NULL,
         'cat_10k',
         'cat_10k::',
         10.00,
         'USD',
         1,
         'active',
         now()
       FROM generate_series(1, $2)`,
      [accountId, totalRows],
    );

    const csvText = [
      "sellerSku,listingId,newPrice",
      ...Array.from(
        { length: totalRows },
        (_, index) => `,lst_10k_${index + 1},${index % 10 === 0 ? "11.00" : "10.00"}`,
      ),
    ].join("\n");
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });
    const job = await runtime.enqueueJob(
      { accountId, csvText, sourceFilename: "reprice-10k.csv" },
      eventContext(accountId),
    );
    let appliedUpdates = 0;
    const marketplaceGateway: BulkRepriceMarketplaceListingGateway = {
      applyBulkListingPriceUpdates: async (body) => {
        return {
          items: body.updates.map((update) => {
            if (update.priceAmount === "10.00") {
              return { listingId: update.listingId, outcome: "no_op" as const };
            }
            appliedUpdates += 1;
            return { listingId: update.listingId, outcome: "applied" as const };
          }),
        };
      },
    };

    const startedAt = Date.now();
    const processed = await runtime.processNextBulkRepriceJob({
      claimOwnerId: "worker_10k",
      claimTtlMs: 60_000,
      marketplaceListingGatewayForAccount: () => marketplaceGateway,
      inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
    });
    const processMs = Date.now() - startedAt;
    const completedJob = await runtime.getJob(job.jobId);
    const resultsCsv = await runtime.getResultsCsv(job.jobId);

    console.log(JSON.stringify({ proof: "bulk-reprice-10k", totalRows, processMs, appliedUpdates }));
    expect(processed).toBe(1);
    expect(completedJob?.result).toEqual({
      applied: 1_000,
      unchanged: 9_000,
      failed: 0,
      unconfirmed: 0,
      total: totalRows,
    });
    expect(appliedUpdates).toBe(1_000);
    expect(resultsCsv.split("\n")).toHaveLength(totalRows + 1);
  }, 120_000);

  it("atomically enforces one active job per account across concurrent submitters", async () => {
    const pool = pools.pricing;
    await seedListings(pool);
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });

    const submissions = await Promise.allSettled([
      runtime.enqueueJob(
        { accountId: "acc_seller", rows: [{ listingId: "lst_1", newPriceAmount: "11.00" }] },
        eventContext("acc_seller"),
      ),
      createBulkRepriceIngestionRuntime({ db: pool }).enqueueJob(
        { accountId: "acc_seller", rows: [{ listingId: "lst_2", newPriceAmount: "21.00" }] },
        eventContext("acc_seller"),
      ),
    ]);

    expect(submissions.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = submissions.find((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(rejected?.reason).toMatchObject({
      message:
        "This account already has an active bulk reprice job. Wait for it to finish, or cancel it, before starting another.",
    });
    const active = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM pricing_bulk_reprice_jobs
       WHERE status IN ('queued', 'running') AND payload->>'accountId' = 'acc_seller'`,
    );
    expect(active.rows[0]?.count).toBe("1");
  });

  it("shares the m110 create-request rate-limit bucket across runtime replicas", async () => {
    const firstReplica = createBulkRepriceIngestionRuntime({ db: pools.pricing });
    const secondReplica = createBulkRepriceIngestionRuntime({ db: pools.pricing });

    const decisions = [];
    for (let index = 0; index < 11; index += 1) {
      decisions.push(
        await (index % 2 === 0 ? firstReplica : secondReplica).checkCreateJobRateLimit("acc_rate_limited"),
      );
    }

    expect(decisions.slice(0, 10).every((decision) => !decision.limited)).toBe(true);
    expect(decisions[10]).toMatchObject({ limited: true, count: 11, limit: 10 });
  });

  it("never reports unchanged from a stale local price when Marketplace applies the authoritative delta", async () => {
    const pool = pools.pricing;
    await seedListings(pool); // local projection says 10.00
    const authoritativePrices = { lst_1: "11.00" };
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });
    const job = await runtime.enqueueJob(
      { accountId: "acc_seller", rows: [{ listingId: "lst_1", newPriceAmount: "10.00" }] },
      eventContext("acc_seller"),
    );

    await runtime.processNextBulkRepriceJob({
      claimOwnerId: "worker_stale_projection",
      claimTtlMs: 30_000,
      marketplaceListingGatewayForAccount: () => fakeMarketplaceGateway(authoritativePrices),
      inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
    });

    expect((await runtime.listJobRows(job.jobId))[0]).toMatchObject({ outcome: "applied" });
    expect(authoritativePrices.lst_1).toBe("10.00");
  });

  it("applies a price written with four decimals, as TCGplayer's exports write it", async () => {
    const pool = pools.pricing;
    await seedListings(pool);
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });
    const job = await runtime.enqueueJob(
      { accountId: "acc_seller", csvText: "sellerSku,listingId,newPrice\n,lst_1,21.3500\n,lst_2,21.3501" },
      eventContext("acc_seller"),
    );
    await runtime.processNextBulkRepriceJob({
      claimOwnerId: "worker_four_decimals",
      claimTtlMs: 30_000,
      marketplaceListingGatewayForAccount: () => fakeMarketplaceGateway(),
      inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
    });
    expect(await runtime.listJobRows(job.jobId)).toEqual([
      expect.objectContaining({ row_number: 2, outcome: "applied", requested_price_amount: "21.35" }),
      expect.objectContaining({
        row_number: 3,
        outcome: "failed",
        requested_price_amount: null,
        error_message: "New price '21.3501' has more than two decimals.",
      }),
    ]);
  });

  it("records an oversized money value as a row failure without collapsing the job", async () => {
    const pool = pools.pricing;
    await seedListings(pool);
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });
    const job = await runtime.enqueueJob(
      {
        accountId: "acc_seller",
        rows: [
          { listingId: "lst_1", newPriceAmount: "10000000000.00" },
          { listingId: "lst_2", newPriceAmount: "21.00" },
        ],
      },
      eventContext("acc_seller"),
    );

    await runtime.processNextBulkRepriceJob({
      claimOwnerId: "worker_money_bounds",
      claimTtlMs: 30_000,
      marketplaceListingGatewayForAccount: () => fakeMarketplaceGateway(),
      inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
    });

    expect((await runtime.getJob(job.jobId))?.result).toEqual({
      applied: 1,
      unchanged: 0,
      failed: 1,
      unconfirmed: 0,
      total: 2,
    });
    expect(await runtime.listJobRows(job.jobId)).toEqual([
      expect.objectContaining({
        row_number: 1,
        outcome: "failed",
        error_message: "New price '10000000000.00' is not a valid positive money amount at or below 9999999999.99.",
      }),
      expect.objectContaining({ row_number: 2, outcome: "applied" }),
    ]);
  });

  it("keeps an applied outcome when a replay observes the authoritative no-op", async () => {
    const pool = pools.pricing;
    await upsertBulkRepriceRows(pool, {
      jobId: "job_replay",
      rows: [
        {
          rowNumber: 1,
          sellerSku: null,
          listingId: "lst_1",
          requestedPriceAmount: "11.00",
          resolvedListingId: "lst_1",
          previousPriceAmount: "10.00",
          outcome: "applied",
          errorMessage: null,
        },
      ],
    });
    await upsertBulkRepriceRows(pool, {
      jobId: "job_replay",
      rows: [
        {
          rowNumber: 1,
          sellerSku: null,
          listingId: "lst_1",
          requestedPriceAmount: "11.00",
          resolvedListingId: "lst_1",
          previousPriceAmount: "11.00",
          outcome: "unchanged",
          errorMessage: null,
        },
      ],
    });

    expect((await listBulkRepriceRows(pool, { jobId: "job_replay" }))[0]).toMatchObject({
      outcome: "applied",
      previous_price_amount: "10.00",
    });
  });

  it("retains applied waves and says the later rows were not processed when cancelled mid-run", async () => {
    const pool = pools.pricing;
    const accountId = "acc_cancel_mid_wave";
    const totalRows = 201;
    await pool.query(
      `INSERT INTO pricing_market_listing_inputs
         (listing_id, seller_account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount, price_currency_code, quantity_cap, status, updated_at)
       SELECT 'lst_cancel_' || generate_series, $1, NULL, 'cat_cancel', 'cat_cancel::', 10.00, 'USD', 1, 'active', now()
       FROM generate_series(1, $2)`,
      [accountId, totalRows],
    );
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });
    const job = await runtime.enqueueJob(
      {
        accountId,
        rows: Array.from({ length: totalRows }, (_, index) => ({
          listingId: `lst_cancel_${index + 1}`,
          newPriceAmount: "11.00",
        })),
      },
      eventContext(accountId),
    );
    let calls = 0;
    const marketplaceGateway: BulkRepriceMarketplaceListingGateway = {
      applyBulkListingPriceUpdates: async (body) => {
        calls += 1;
        await runtime.cancelJob(job.jobId, accountId);
        return {
          items: body.updates.map((update) => ({ listingId: update.listingId, outcome: "applied" as const })),
        };
      },
    };

    await runtime.processNextBulkRepriceJob({
      claimOwnerId: "worker_cancel_mid_wave",
      claimTtlMs: 30_000,
      marketplaceListingGatewayForAccount: () => marketplaceGateway,
      inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
    });

    expect(calls).toBe(1);
    expect((await runtime.getJob(job.jobId))?.result).toEqual({
      applied: 200,
      unchanged: 0,
      failed: 1,
      unconfirmed: 0,
      total: 201,
    });
    expect((await runtime.getJob(job.jobId))?.progress).toMatchObject({
      completed: 201,
      total: 201,
      message: "Cancelled by account.",
    });
    expect((await runtime.getResultsCsv(job.jobId)).split("\n")).toHaveLength(202);
    expect((await runtime.listJobRows(job.jobId))[200]).toMatchObject({
      row_number: 201,
      outcome: "failed",
      error_message: "Row was not processed because the bulk reprice job was cancelled.",
    });
  });

  it.each(["unknown", "rejected"] as const)(
    "stores an unresolved target as unconfirmed when cancellation interrupts its %s re-drive",
    async (retry) => {
      const pool = pools.pricing;
      await seedListings(pool);
      const runtime = createBulkRepriceIngestionRuntime({ db: pool });
      const job = await runtime.enqueueJob(
        {
          accountId: "acc_seller",
          rows: [
            { listingId: "lst_1", newPriceAmount: "12.00" },
            { listingId: "lst_2", newPriceAmount: "20.00" },
            { listingId: "lst_3", newPriceAmount: "17.00" },
          ],
        },
        eventContext("acc_seller"),
      );
      const calls: Parameters<BulkRepriceMarketplaceListingGateway["applyBulkListingPriceUpdates"]>[0][] = [];
      const gateway: BulkRepriceMarketplaceListingGateway = {
        applyBulkListingPriceUpdates: async (body) => {
          calls.push(body);
          if (calls.length === 2) {
            await runtime.cancelJob(job.jobId, "acc_seller");
            // A different replica must retain the same conservative rule after cancel response loss.
            await createBulkRepriceIngestionRuntime({ db: pool }).cancelJob(job.jobId, "acc_seller");
            if (retry === "rejected") throw new Error("Re-drive response lost after cancellation");
          }
          return {
            items: body.updates.map(({ listingId }) => ({
              listingId,
              outcome: listingId === "lst_1" ? "applied" : listingId === "lst_2" ? "no_op" : "unknown",
            })),
          };
        },
      };
      expect(
        await runtime.processNextBulkRepriceJob({
          claimOwnerId: "worker_cancel_unknown",
          claimTtlMs: 30_000,
          marketplaceListingGatewayForAccount: () => gateway,
          inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
        }),
      ).toBe(0);

      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual({ batchId: calls[0]?.batchId, updates: [calls[0]?.updates[2]] });
      const rows = await runtime.listJobRows(job.jobId);
      expect(rows).toMatchObject([
        { row_number: 1, outcome: "applied" },
        { row_number: 2, outcome: "unchanged" },
        { row_number: 3, outcome: "unconfirmed", resolved_listing_id: "lst_3", error_message: UNCONFIRMED_ROW },
      ]);
      const expected = {
        status: "failed",
        progress: {
          phase: "failed",
          completed: 2,
          total: 3,
          message: "Cancelled by account.",
        },
        result: { applied: 1, unchanged: 1, failed: 0, unconfirmed: 1, total: 3 },
      };
      expect(await runtime.getJob(job.jobId)).toMatchObject(expected);
      expect(await runtime.cancelJob(job.jobId, "acc_seller")).toMatchObject(expected);
      const csv = await runtime.getResultsCsv(job.jobId);
      expect(csv).toContain("lst_1");
      expect(csv).toContain("lst_2");
      expect(csv).toContain("lst_3");
    },
  );

  it("cancels a queued job so it is never claimed", async () => {
    const pool = pools.pricing;
    await seedListings(pool);
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });

    const job = await runtime.enqueueJob(
      { accountId: "acc_seller", rows: [{ listingId: "lst_1", newPriceAmount: "11.00" }] },
      eventContext("acc_seller"),
    );

    const cancelled = await runtime.cancelJob(job.jobId, "acc_seller");
    expect(cancelled.status).toBe("failed");
    expect(cancelled).toMatchObject({
      progress: { completed: 1, total: 1, message: "Cancelled by account." },
      result: { applied: 0, unchanged: 0, failed: 1, total: 1 },
    });
    expect(await runtime.listJobRows(job.jobId)).toMatchObject([
      { outcome: "failed", error_message: "Row was not processed because the bulk reprice job was cancelled." },
    ]);

    const marketplaceGateway = fakeMarketplaceGateway();
    const processed = await runtime.processNextBulkRepriceJob({
      claimOwnerId: "worker_1",
      claimTtlMs: 30_000,
      marketplaceListingGatewayForAccount: () => marketplaceGateway,
      inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
    });

    expect(processed).toBe(0);
    expect(marketplaceGateway.calls).toBe(0);
  });

  it("bulk reprice attempt identity", async () => {
    const pool = pools.pricing;
    await seedListings(pool);
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });
    const attempt = "bulk_reprice_attempt_0000000001";
    const rows = [{ listingId: "lst_1", newPriceAmount: "11.00" }];
    const counts = async () =>
      (
        await pool.query<{ jobs: number; inputs: number }>(
          `SELECT (SELECT count(*)::int FROM pricing_bulk_reprice_jobs WHERE payload->>'accountId' = 'acc_seller') AS jobs,
                  (SELECT count(*)::int FROM pricing_bulk_reprice_job_inputs WHERE account_id = 'acc_seller') AS inputs`,
        )
      ).rows[0];

    const first = await runtime.enqueueJob(
      { accountId: "acc_seller", rows, idempotencyKey: attempt },
      eventContext("acc_seller"),
    );
    // Commit-then-loss: the identical retry, even from another replica, returns the first job and no second input.
    const retried = await createBulkRepriceIngestionRuntime({ db: pool }).enqueueJob(
      { accountId: "acc_seller", rows: rows.map((row) => ({ ...row })), idempotencyKey: attempt },
      eventContext("acc_seller"),
    );
    expect(retried.jobId).toBe(first.jobId);
    await expect(counts()).resolves.toEqual({ jobs: 1, inputs: 1 });

    // Changed-row mutant: the same attempt with different parsed rows conflicts and leaves nothing behind.
    await expect(
      runtime.enqueueJob(
        { accountId: "acc_seller", rows: [{ listingId: "lst_1", newPriceAmount: "12.00" }], idempotencyKey: attempt },
        eventContext("acc_seller"),
      ),
    ).rejects.toBeInstanceOf(BulkRepriceAttemptConflictError);
    await expect(counts()).resolves.toEqual({ jobs: 1, inputs: 1 });

    // Cancel-then-loss mutant: a cancel retried after its response was lost converges on the one cancellation.
    const cancelled = await runtime.cancelJob(first.jobId, "acc_seller");
    await expect(runtime.cancelJob(first.jobId, "acc_seller")).resolves.toMatchObject({
      jobId: cancelled.jobId,
      status: "failed",
      errorMessage: cancelled.errorMessage,
    });
    // The identical attempt still names the one cancelled job instead of starting a second one.
    await expect(
      runtime.enqueueJob({ accountId: "acc_seller", rows, idempotencyKey: attempt }, eventContext("acc_seller")),
    ).resolves.toMatchObject({ jobId: first.jobId, status: "failed" });
    await expect(counts()).resolves.toEqual({ jobs: 1, inputs: 1 });

    const marketplaceGateway = fakeMarketplaceGateway();
    await expect(
      runtime.processNextBulkRepriceJob({
        claimOwnerId: "worker_1",
        claimTtlMs: 30_000,
        marketplaceListingGatewayForAccount: () => marketplaceGateway,
        inventorySkuGatewayForAccount: () => fakeInventoryGateway(),
      }),
    ).resolves.toBe(0);
    expect(marketplaceGateway.calls).toBe(0);
  });

  it("rejects an upload with more rows than the policy allows", async () => {
    const pool = pools.pricing;
    const runtime = createBulkRepriceIngestionRuntime({ db: pool });
    const rows = Array.from({ length: 5 }, (_, index) => ({ listingId: `lst_${index}`, newPriceAmount: "1.00" }));

    // The launch default caps at 250k rows -- a tiny policy override proves the guard reads live policy, not a hardcoded constant.
    await pool.query(
      `UPDATE platform_policy_documents
       SET value = $1::jsonb, updated_at = now()
       WHERE document_id = 'doc_bulk_reprice_enabled'`,
      [
        JSON.stringify({
          enabled: true,
          chunkSize: 200,
          yieldIntervalMs: 0,
          maxActiveJobsPerAccount: 1,
          maxRowsPerUpload: 3,
          createJobRateLimitMax: 10,
          createJobRateLimitWindowMs: 60_000,
        }),
      ],
    );

    await expect(runtime.enqueueJob({ accountId: "acc_seller", rows }, eventContext("acc_seller"))).rejects.toThrow(
      /exceeds the 3-row limit/,
    );
  });
});
