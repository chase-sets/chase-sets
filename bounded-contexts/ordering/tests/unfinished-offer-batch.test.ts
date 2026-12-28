import { describe, expect, it, vi } from "vitest";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { module as orderingModule } from "../index";
import type { OrderingServices } from "../support/runtime-support/services";

const batchId = "ofb_1";
const now = () => new Date().toISOString();

type InputRow = {
  offer_id: string;
  seller_account_id: string;
  acceptance_batch_id: string | null;
  acceptance_batch_size: number | null;
  currency: string | null;
};

/** The two reactions that decide when an Offer batch is ordered, over one in-memory input table. */
function createOrdering() {
  const inputs = new Map<string, InputRow>();
  const endedBatches = new Map<string, number>();
  const orders: { source: string; offerIds: string[] }[] = [];
  const statements: string[] = [];
  const query = vi.fn(async (text: string, values: readonly unknown[] = []) => {
    const rows = answer(text, values);
    return { rows, rowCount: rows.length };
  });

  function answer(text: string, values: readonly unknown[]): object[] {
    if (text.includes("pg_advisory_xact_lock")) {
      statements.push(`lock ${String(values[0])}`);
      return [];
    }
    if (text.includes("INSERT INTO ordering_offer_acceptance_inputs")) {
      const offerId = String(values[0]);
      if (inputs.has(offerId)) return [];
      inputs.set(offerId, {
        offer_id: offerId,
        seller_account_id: String(values[2]),
        currency: values[13] as string | null,
        acceptance_batch_id: values[32] as string | null,
        acceptance_batch_size: values[33] as number | null,
      });
      return [{ offer_id: offerId }];
    }
    if (text.includes("INSERT INTO ordering_ended_offer_batches")) {
      statements.push("end batch");
      if (endedBatches.has(String(values[0]))) return [];
      endedBatches.set(String(values[0]), Number(values[1]));
      return [{ acceptance_batch_id: values[0] }];
    }
    if (text.includes("FROM ordering_ended_offer_batches")) {
      statements.push("read end");
      const size = endedBatches.get(String(values[0]));
      return size === undefined ? [] : [{ offer_count: size }];
    }
    if (text.includes("WITH accepted AS")) {
      const shown = orders.filter((order) => order.source === values[0]).flatMap((order) => order.offerIds);
      return [{ ordered: (values[1] as string[]).every((offerId) => shown.includes(offerId)) }];
    }
    if (text.includes("FROM ordering_offer_acceptance_inputs")) {
      statements.push("read batch");
      const onlyOrderable = text.includes("AND price_currency_code = 'USD'");
      return [...inputs.values()]
        .filter(
          (row) =>
            row.acceptance_batch_id === values[0] &&
            (values.length < 2 || row.seller_account_id === values[1]) &&
            (!onlyOrderable || row.currency === "USD"),
        )
        .map((row) => ({
          ...row,
          orderable: row.currency === null ? null : row.currency === "USD",
          recorded_at: new Date(),
          selected_options: [],
          inventory_item_version: null,
        }));
    }
    if (text.includes("FROM ordering_order_pages")) {
      return orders.filter((order) => order.source === values[1]).map((order) => ({ order_id: `ord_${order.source}` }));
    }
    if (text.includes("AS ready")) return [{ ready: true }];
    throw new Error(`Unexpected query: ${text}`);
  }

  const services = {
    db: { query },
    orders: {
      createOrdersFromAcceptedOffer: async ({ offerId }: { offerId: string }) => {
        orders.push({ source: offerId, offerIds: [offerId] });
      },
      createOrdersFromAcceptedOfferBatch: async (params: {
        acceptanceBatchId: string;
        offers: readonly { offerId: string }[];
      }) => {
        orders.push({ source: params.acceptanceBatchId, offerIds: params.offers.map((offer) => offer.offerId) });
      },
    },
    postagePolicies: {},
    policies: {},
    projectors: [],
    pool: {},
  } as unknown as OrderingServices;
  const subscriptions = orderingModule.buildSubscriptions?.(services) ?? [];
  const handler = (subscriptionName: string, eventType: string) => {
    const found = subscriptions.find((entry) => entry.subscriptionName === subscriptionName)?.handlers[eventType];
    if (!found) throw new Error(`${subscriptionName} does not handle ${eventType}.`);
    return found;
  };
  const deliver = (subscriptionName: string, type: string, streamId: string, data: Record<string, unknown>) =>
    handler(
      subscriptionName,
      type,
    )(
      buildTransportEvent(type, data, {
        id: `evt_${streamId}`,
        streamId,
        tenantId: "tnt_1",
        audit: { performedByUserId: "usr_seller", forAccountId: "acc_seller" },
        trace: { traceId: "trace_1" },
        timing: { occurredAt: now(), recordedAt: now() },
      }),
    );

  return {
    orders,
    statements,
    accept: (
      offerId: string,
      {
        priceCurrencyCode = "USD" as string | null,
        acceptanceBatchId = batchId,
        acceptanceBatchSize = 3 as number | null,
      } = {},
    ) =>
      deliver("ordering.marketplace-offer-acceptance", "marketplace.offer.accepted", `marketplace.offer-${offerId}`, {
        offerId,
        buyerAccountId: "acc_buyer",
        sellerAccountId: "acc_seller",
        listingId: `lst_${offerId}`,
        inventoryItemId: `inv_${offerId}`,
        listingVersion: 1,
        selectedOptions: [],
        priceAmount: "10.00",
        priceCurrencyCode,
        quantityRequested: 1,
        acceptanceBatchId,
        acceptanceBatchSize,
        acceptedAt: now(),
      }),
    finishSale: (lineOutcomes: readonly object[] | undefined) =>
      deliver(
        "ordering.unfinished-offer-batch",
        "checkout.sell-list.checkout-confirmed",
        "checkout.sell-list-acc_seller",
        {
          sellerAccountId: "acc_seller",
          confirmationId: "conf_1",
          confirmedAt: now(),
          completedLineIds: [],
          remainingLineQuantities: [],
          handoffSummary: { lineOutcomes },
        },
      ),
  };
}

const unfinishedBatch = (unfinishedOfferBatchId: string, ...offerIds: string[]) => [
  { lineId: "sll_1", references: { offerIds, unfinishedOfferBatchId } },
];
const unfinished = (...offerIds: string[]) => unfinishedBatch(batchId, ...offerIds);

describe("ordering an Offer batch whose sale ended early", () => {
  it("orders the accepted Offers once the sale is recorded, and only once", async () => {
    const ordering = createOrdering();
    await ordering.accept("off_a");
    await ordering.accept("off_b");
    expect(ordering.orders).toEqual([]);

    await ordering.finishSale(unfinished("off_a", "off_b"));
    expect(ordering.orders).toEqual([{ source: batchId, offerIds: ["off_a", "off_b"] }]);

    // Ordering's own order page may still be catching up when either fact is delivered again.
    ordering.orders.length = 0;
    await ordering.finishSale(unfinished("off_a", "off_b"));
    await ordering.accept("off_a");
    await ordering.accept("off_b");
    expect(ordering.orders).toEqual([]);
  });

  it("holds the batch's lock before it reads or ends the batch", async () => {
    const ordering = createOrdering();
    await ordering.accept("off_a");
    expect(ordering.statements).toEqual([`lock ordering.accepted-offer-batch:${batchId}`, "read batch", "read end"]);

    ordering.statements.length = 0;
    await ordering.finishSale(unfinished("off_a"));
    expect(ordering.statements).toEqual([
      `lock ordering.accepted-offer-batch:${batchId}`,
      "read batch",
      "end batch",
      "read batch",
    ]);
  });

  it("orders the accepted Offers together when the last of them arrives after the sale ended", async () => {
    const ordering = createOrdering();
    await ordering.accept("off_a");
    await ordering.finishSale(unfinished("off_a", "off_b"));
    expect(ordering.orders).toEqual([]);

    await ordering.accept("off_b");
    await ordering.finishSale(unfinished("off_a", "off_b"));
    expect(ordering.orders).toEqual([{ source: batchId, offerIds: ["off_a", "off_b"] }]);
  });

  it("orders the accepted Offers together when the sale ended before any of them arrived", async () => {
    const ordering = createOrdering();
    await ordering.finishSale(unfinished("off_a", "off_b"));
    await ordering.accept("off_a");
    expect(ordering.orders).toEqual([]);

    await ordering.accept("off_b");
    expect(ordering.orders).toEqual([{ source: batchId, offerIds: ["off_a", "off_b"] }]);
  });

  it("does not hold up another sale while Offers of the first are missing", async () => {
    const ordering = createOrdering();
    await ordering.accept("off_other", { acceptanceBatchId: "ofb_other" });
    await ordering.finishSale(unfinished("off_a", "off_b"));
    await ordering.finishSale(unfinishedBatch("ofb_other", "off_other"));

    expect(ordering.orders).toEqual([{ source: "ofb_other", offerIds: ["off_other"] }]);
  });

  it("orders every Offer once when one the sale did not name arrives before one it did", async () => {
    const ordering = createOrdering();
    await ordering.accept("off_a");
    await ordering.finishSale(unfinished("off_a", "off_b"));
    await ordering.accept("off_unnamed");
    await ordering.accept("off_b");

    expect(ordering.orders).toEqual([
      { source: batchId, offerIds: ["off_a", "off_unnamed"] },
      { source: "off_b", offerIds: ["off_b"] },
    ]);
  });

  it.each(["EUR", null])("does not order or wait for an Offer priced in %s", async (priceCurrencyCode) => {
    const ordering = createOrdering();
    await ordering.accept("off_a");
    await ordering.accept("off_b", { priceCurrencyCode });
    await ordering.finishSale(unfinished("off_a", "off_b"));
    expect(ordering.orders).toEqual([{ source: batchId, offerIds: ["off_a"] }]);

    const nothingToOrder = createOrdering();
    await nothingToOrder.accept("off_b", { priceCurrencyCode });
    await nothingToOrder.finishSale(unfinished("off_b"));
    expect(nothingToOrder.orders).toEqual([]);
  });

  it("orders an Offer accepted after its batch ended on its own", async () => {
    const ordering = createOrdering();
    await ordering.accept("off_a");
    await ordering.finishSale(unfinished("off_a"));
    await ordering.accept("off_b");
    await ordering.accept("off_c");

    expect(ordering.orders).toEqual([
      { source: batchId, offerIds: ["off_a"] },
      { source: "off_b", offerIds: ["off_b"] },
      { source: "off_c", offerIds: ["off_c"] },
    ]);
  });

  it("leaves a batch alone when every Offer in it was accepted after all", async () => {
    const ordering = createOrdering();
    for (const offerId of ["off_a", "off_b", "off_c"]) await ordering.accept(offerId);
    await ordering.finishSale(unfinished("off_a", "off_b"));

    expect(ordering.orders).toEqual([{ source: batchId, offerIds: ["off_a", "off_b", "off_c"] }]);
    expect(ordering.statements).not.toContain("end batch");
  });

  it("orders the accepted part of every batch under an id once a sale under it ends", async () => {
    const ordering = createOrdering();
    await ordering.accept("off_a");
    await ordering.accept("off_other", { acceptanceBatchSize: 2 });
    await ordering.finishSale(unfinished("off_a"));
    await ordering.accept("off_late", { acceptanceBatchSize: 2 });

    expect(ordering.orders).toEqual([
      { source: batchId, offerIds: ["off_a"] },
      { source: batchId, offerIds: ["off_other"] },
      { source: "off_late", offerIds: ["off_late"] },
    ]);
  });

  it("orders each Offer that names a batch without a size on its own", async () => {
    const ordering = createOrdering();
    await ordering.accept("off_a", { acceptanceBatchSize: null });
    await ordering.accept("off_b", { acceptanceBatchSize: null });

    expect(ordering.orders).toEqual([
      { source: batchId, offerIds: ["off_a"] },
      { source: "off_b", offerIds: ["off_b"] },
    ]);
  });

  it("ignores sales recorded without an unfinished batch", async () => {
    const ordering = createOrdering();
    await ordering.accept("off_a");
    await ordering.finishSale(undefined);
    await ordering.finishSale([{ lineId: "sll_1" }, { lineId: "sll_2", references: { offerIds: ["off_a"] } }]);

    expect(ordering.orders).toEqual([]);
  });
});
