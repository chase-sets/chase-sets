import { afterAll, beforeAll, beforeEach, expect, it, describe } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import { module as inventoryModule } from "../../..";
import { composeTurnaround } from "../domain/compose";
import {
  buildInventoryTurnaroundProjectionHandlers,
  buildInventoryTurnaroundPublicationHandlers,
} from "../read-model/projection";
import { loadTurnaroundFacts } from "../read-model/queries";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["inventory"] as const;
const OWNED_TABLES = [
  "inventory_turnaround_items",
  "inventory_turnaround_sales",
  "inventory_turnaround_receipt_entries",
  "inventory_turnaround_listings",
  "inventory_turnaround_listing_states",
];

function event(type: string, data: Record<string, unknown>, id: string, streamId: string, at: string): TransportEvent {
  return buildTransportEvent(type, data, {
    id,
    streamId,
    streamVersion: 1,
    timing: { occurredAt: at, recordedAt: at },
  });
}

function sellerEvents(accountId: string, suffix: string, unitPrice: string, appliedQuantity = 2): TransportEvent[] {
  const itemId = `inv_${suffix}`;
  return [
    event(
      "inventory.external-channel-sale.recorded",
      {
        eventVersion: 1,
        accountId,
        inventoryItemId: `inv_sold_${suffix}`,
        requestedQuantity: 2,
        unitPriceAmount: unitPrice,
        currencyCode: "USD",
        soldAt: "2026-01-01T00:00:00.000Z",
        result: { requestedQuantity: 2, appliedQuantity, refusedQuantity: 2 - appliedQuantity },
      },
      `evt_sale_${suffix}`,
      `inventory.external-channel-sale-${suffix}`,
      "2026-01-01T00:00:00.000Z",
    ),
    event(
      "inventory.item.created",
      {
        itemId,
        accountId,
        catalogItemId: "cat_1",
        productId: "cat_1::",
        totalQuantity: 1,
        acquisitionCostAmount: "6.00",
        acquisitionOccurrence: { kind: "occurred", occurredAt: "2026-01-03T00:00:00.000Z", source: "seller-supplied" },
        receipt: { quantity: 1, status: "actual", currencyCode: "USD", totalCents: "600", allocation: [] },
      },
      `evt_receipt_${suffix}`,
      `inventory.item-${itemId}`,
      "2026-01-03T00:00:00.000Z",
    ),
    event(
      "inventory.receipt.cost-corrected",
      {
        itemId,
        receiptId: `evt_receipt_${suffix}`,
        correctsEntryId: `evt_receipt_${suffix}`,
        reason: "invoice",
        receipt: { quantity: 1, status: "actual", currencyCode: "USD", totalCents: "700", allocation: [] },
      },
      `evt_fix_${suffix}`,
      `inventory.receipt-cost-${itemId}`,
      "2026-01-04T00:00:00.000Z",
    ),
  ];
}

function publicationEvents(accountId: string, suffix: string): TransportEvent[] {
  const streamId = `marketplace.listing-lst_${suffix}`;
  return [
    buildTransportEvent(
      "marketplace.listing.created",
      { listingId: `lst_${suffix}`, accountId, inventoryItemId: `inv_${suffix}` },
      { id: `evt_listing_${suffix}`, streamId, streamVersion: 1 },
    ),
    buildTransportEvent(
      "marketplace.listing.published",
      { listingId: `lst_${suffix}`, sellerAccountId: accountId, publishedAt: "2026-01-05T00:00:00.000Z" },
      { id: `evt_published_${suffix}`, streamId, streamVersion: 2 },
    ),
  ];
}

describeDb("Inventory turnaround facts", () => {
  let pools: Readonly<Record<"inventory", PgTransactionalPool>>;
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "inventory_turnaround");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.inventory;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pool);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  async function project(events: readonly TransportEvent[]): Promise<void> {
    const own = buildInventoryTurnaroundProjectionHandlers(pool);
    const marketplace = buildInventoryTurnaroundPublicationHandlers(pool);
    for (const fact of events) await (own[fact.type] ?? marketplace[fact.type])!(fact);
  }

  const all = [
    ...sellerEvents("acc_a", "a", "5.00"),
    // acc_b's second unit was already gone, so Inventory refused it.
    ...sellerEvents("acc_b", "b", "90.00", 1),
    ...publicationEvents("acc_a", "a"),
  ];

  it("persists facts that attribute the seller's corrected receipt and publication", async () => {
    await project(all);
    const summary = composeTurnaround("acc_a", await loadTurnaroundFacts(pool, "acc_a"));
    expect(summary.currencies).toEqual([
      expect.objectContaining({
        currencyCode: "USD",
        waitingCents: "300",
        publishedCents: "700",
        inLotsUnpublishedCents: "0",
        hops: {
          saleToReceipt: { medianDays: 2, observations: 1 },
          receiptToPublication: { medianDays: 2, observations: 1 },
          saleToPublication: { medianDays: 4, observations: 1 },
        },
      }),
    ]);
  });

  const correctedCard = (more: Record<string, unknown> = {}) =>
    event(
      "inventory.item.created",
      {
        itemId: "inv_a_corrected",
        correctedFromItemId: "inv_a",
        accountId: "acc_a",
        catalogItemId: "cat_1",
        productId: "cat_1::",
        totalQuantity: 1,
        acquisitionCostAmount: "7.00",
        acquisitionOccurrence: { kind: "occurred", occurredAt: "2026-01-03T00:00:00.000Z", source: "seller-supplied" },
        receipt: { quantity: 1, status: "actual", currencyCode: "USD", totalCents: "700", allocation: [] },
        ...more,
      },
      "evt_receipt_a_corrected",
      "inventory.item-inv_a_corrected",
      "2026-01-06T00:00:00.000Z",
    );

  it("counts the purchase of a card once when its details were corrected", async () => {
    await project(all);
    const before = composeTurnaround("acc_a", await loadTurnaroundFacts(pool, "acc_a"));
    await project([correctedCard()]);
    expect(composeTurnaround("acc_a", await loadTurnaroundFacts(pool, "acc_a"))).toEqual(before);
    await pool.query(`TRUNCATE ${OWNED_TABLES.join(", ")}`);
    await project([...all, correctedCard(fromReceipt)]);
    expect(composeTurnaround("acc_a", await loadTurnaroundFacts(pool, "acc_a"))).toEqual(before);
  });

  const fromReceipt = { correctedFromReceipt: { receiptId: "evt_receipt_a", entryId: "evt_fix_a" } };

  it("follows a cost that is changed on the corrected card", async () => {
    await project([
      ...all,
      correctedCard(fromReceipt),
      event(
        "inventory.receipt.cost-corrected",
        {
          itemId: "inv_a_corrected",
          receiptId: "evt_receipt_a_corrected",
          correctsEntryId: "evt_receipt_a_corrected",
          reason: "invoice",
          receipt: { quantity: 1, status: "actual", currencyCode: "USD", totalCents: "800", allocation: [] },
        },
        "evt_fix_a_corrected",
        "inventory.receipt-cost-inv_a_corrected",
        "2026-01-07T00:00:00.000Z",
      ),
    ]);
    const summary = composeTurnaround("acc_a", await loadTurnaroundFacts(pool, "acc_a"));
    expect(summary.currencies[0]).toMatchObject({ waitingCents: "200", publishedCents: "800", lots: { total: 1 } });
  });

  it("finds when a card first went on sale that only did so after it was corrected", async () => {
    await project([
      ...sellerEvents("acc_a", "a", "5.00"),
      correctedCard(fromReceipt),
      ...publicationEvents("acc_a", "a_corrected"),
    ]);
    const summary = composeTurnaround("acc_a", await loadTurnaroundFacts(pool, "acc_a"));
    expect(summary.currencies[0]).toMatchObject({
      publishedCents: "700",
      inLotsUnpublishedCents: "0",
      hops: { receiptToPublication: { medianDays: 2, observations: 1 } },
    });
  });

  it("isolates sellers at the read model (red control: the other seller's facts exist)", async () => {
    await project(all);
    const facts = await loadTurnaroundFacts(pool, "acc_a");
    expect(facts.sales.map((sale) => sale.eventId)).toEqual(["evt_sale_a"]);
    expect(facts.receiptEntries.every((entry) => entry.accountId === "acc_a")).toBe(true);
    const otherFacts = await loadTurnaroundFacts(pool, "acc_b");
    expect(otherFacts.sales).toEqual([
      expect.objectContaining({ grossCents: "9000", appliedQuantity: 1, refusedQuantity: 1 }),
    ]);
    const other = composeTurnaround("acc_b", otherFacts);
    expect(other.currencies[0]).toMatchObject({
      waitingCents: "8300",
      inLotsUnpublishedCents: "700",
      sales: { refusedUnits: 1 },
    });
  });

  it("replays and rebuilds to identical rows and the same report", async () => {
    await project(all);
    const snapshot = async () =>
      Promise.all(OWNED_TABLES.map(async (table) => (await pool.query(`SELECT * FROM ${table} ORDER BY 1`)).rows));
    const first = await snapshot();
    const report = composeTurnaround("acc_a", await loadTurnaroundFacts(pool, "acc_a"));
    await project(all);
    expect(await snapshot()).toEqual(first);
    await pool.query(`TRUNCATE ${OWNED_TABLES.join(", ")}`);
    await project([...all].reverse());
    expect(await snapshot()).toEqual(first);
    expect(composeTurnaround("acc_a", await loadTurnaroundFacts(pool, "acc_a"))).toEqual(report);
  });
});
