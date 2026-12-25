import { describe, expect, it, vi } from "vitest";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { module as orderingModule } from "../index";
import type { OrderingServices } from "../support/runtime-support/services";

const batchId = "ofb_1";
const now = () => new Date().toISOString();
const sixteenMinutesAgo = () => new Date(Date.now() - 16 * 60_000).toISOString();

type InputRow = { offer_id: string; acceptance_batch_id: string | null; acceptance_batch_size: number | null };

/** The two reactions that decide when an Offer batch is ordered, over one in-memory input table. */
function createOrdering() {
  const inputs = new Map<string, InputRow>();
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
        acceptance_batch_id: values[32] as string | null,
        acceptance_batch_size: values[33] as number | null,
      });
      return [{ offer_id: offerId }];
    }
    if (text.includes("UPDATE ordering_offer_acceptance_inputs")) {
      statements.push("end batch");
      for (const row of inputs.values()) {
        if (row.acceptance_batch_id === values[0]) row.acceptance_batch_size = Number(values[1]);
      }
      return [];
    }
    if (text.includes("FROM ordering_offer_acceptance_inputs")) {
      statements.push("read batch");
      return [...inputs.values()]
        .filter((row) => row.acceptance_batch_id === values[0])
        .map((row) => ({ ...row, recorded_at: new Date(), selected_options: [], inventory_item_version: null }));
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
  const deliver = (
    subscriptionName: string,
    type: string,
    streamId: string,
    data: Record<string, unknown>,
    recordedAt = now(),
  ) =>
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
        timing: { occurredAt: recordedAt, recordedAt },
      }),
    );

  return {
    orders,
    inputs,
    statements,
    accept: (offerId: string, acceptanceBatchSize: number | null = 3, acceptanceBatchId: string | null = batchId) =>
      deliver("ordering.marketplace-offer-acceptance", "marketplace.offer.accepted", `marketplace.offer-${offerId}`, {
        offerId,
        buyerAccountId: "acc_buyer",
        sellerAccountId: "acc_seller",
        listingId: `lst_${offerId}`,
        inventoryItemId: `inv_${offerId}`,
        listingVersion: 1,
        selectedOptions: [],
        priceAmount: "10.00",
        priceCurrencyCode: "USD",
        quantityRequested: 1,
        acceptanceBatchId,
        acceptanceBatchSize,
        acceptedAt: now(),
      }),
    finishSale: (lineOutcomes: readonly object[] | undefined, recordedAt?: string) =>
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
        recordedAt,
      ),
  };
}

const unfinished = (...offerIds: string[]) => [
  { lineId: "sll_1", references: { offerIds, unfinishedOfferBatchId: batchId } },
];
const outcome = async (work: PromiseLike<unknown> | unknown) =>
  Promise.resolve(work).then(
    () => null,
    (error: unknown) => error,
  );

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
    expect(ordering.statements).toEqual([`lock ordering.accepted-offer-batch:${batchId}`, "read batch"]);

    ordering.statements.length = 0;
    await ordering.finishSale(unfinished("off_a"));
    expect(ordering.statements).toEqual([
      `lock ordering.accepted-offer-batch:${batchId}`,
      "read batch",
      "end batch",
      "read batch",
    ]);
  });

  it("waits for an accepted Offer it has not recorded yet", async () => {
    const ordering = createOrdering();
    await ordering.accept("off_a");
    const early = await outcome(ordering.finishSale(unfinished("off_a", "off_b")));
    expect(isTransientProjectionError(early)).toBe(true);
    expect(ordering.orders).toEqual([]);

    await ordering.accept("off_b");
    await ordering.finishSale(unfinished("off_a", "off_b"));
    expect(ordering.orders).toEqual([{ source: batchId, offerIds: ["off_a", "off_b"] }]);
  });

  it("waits when the sale is recorded before any of its Offers arrive, then orders them together", async () => {
    const ordering = createOrdering();
    const early = await outcome(ordering.finishSale(unfinished("off_a", "off_b")));
    expect(isTransientProjectionError(early)).toBe(true);

    await ordering.accept("off_a");
    await ordering.accept("off_b");
    expect(ordering.orders).toEqual([]);
    await ordering.finishSale(unfinished("off_a", "off_b"));
    expect(ordering.orders).toEqual([{ source: batchId, offerIds: ["off_a", "off_b"] }]);
  });

  it("orders what it has when an Offer is still missing after 15 minutes, and that Offer on its own later", async () => {
    const ordering = createOrdering();
    await ordering.accept("off_a");
    await ordering.finishSale(unfinished("off_a", "off_b"), sixteenMinutesAgo());
    expect(ordering.orders).toEqual([{ source: batchId, offerIds: ["off_a"] }]);

    await ordering.accept("off_b");
    await ordering.finishSale(unfinished("off_a", "off_b"), sixteenMinutesAgo());
    expect(ordering.orders).toEqual([
      { source: batchId, offerIds: ["off_a"] },
      { source: "off_b", offerIds: ["off_b"] },
    ]);
  });

  it("fails after 15 minutes when no Offer of the batch was recorded, because nothing can mark it ended", async () => {
    const ordering = createOrdering();
    const late = await outcome(ordering.finishSale(unfinished("off_a", "off_b"), sixteenMinutesAgo()));
    expect(late).toMatchObject({ message: "Accepted Offer off_a is not available in Ordering." });
    expect(isTransientProjectionError(late)).toBe(false);

    await ordering.accept("off_a");
    await ordering.finishSale(unfinished("off_a", "off_b"), sixteenMinutesAgo());
    expect(ordering.orders).toEqual([{ source: batchId, offerIds: ["off_a"] }]);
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
    expect([...ordering.inputs.values()].map((row) => row.acceptance_batch_size)).toEqual([3, 3, 3]);
  });

  it("ignores sales recorded without an unfinished batch", async () => {
    const ordering = createOrdering();
    await ordering.accept("off_a");
    await ordering.finishSale(undefined);
    await ordering.finishSale([{ lineId: "sll_1" }, { lineId: "sll_2", references: { offerIds: ["off_a"] } }]);

    expect(ordering.orders).toEqual([]);
  });
});
