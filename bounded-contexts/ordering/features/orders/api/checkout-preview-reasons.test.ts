import { afterEach, describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { OrderingDomainError } from "../domain/common";
import {
  createCheckpointStore,
  createOrderingOrderRuntimeForTest,
  createSupplyDb,
  shippingAddress,
} from "./runtime-test-harness";

function preview(resolver: Parameters<typeof createSupplyDb>[0], line: Record<string, unknown> = {}) {
  return createOrderingOrderRuntimeForTest({
    eventStore: createInMemoryEventStore().eventStore,
    checkpointStore: createCheckpointStore(),
    db: createSupplyDb(resolver) as never,
    shippingQuotePolicy: {
      quote: () => ({ shippingOption: "standard", baseAmount: "4.99", discountAmount: "0.00", chargeAmount: "4.99" }),
    },
  }).previewCheckoutFulfillment({
    buyerAccountId: "acc_buyer" as never,
    checkoutSessionId: "chk_reasons",
    sourceType: "buy-now",
    shippingOption: "standard",
    shippingAddress,
    lines: [
      {
        listingId: null,
        cartLineId: "cli_1",
        catalogItemId: "cat_1",
        productId: "cat_1::",
        itemTitle: "Charizard",
        itemSubtitle: null,
        selectedOptions: [],
        productSummary: null,
        quantity: 1,
        ...line,
      } as never,
    ],
  });
}

const FIXED = "We couldn't check this item right now. Try again shortly.";

describe("why a checkout line can't be sold", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["any listing", {}],
    ["one listing", { lockedListingId: "lst_1", fulfillmentMode: "locked-listing" }],
  ])("gives fixed words when the supply of %s can't be read, and logs the cause", async (_, line) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { unavailableLines } = await preview(() => {
      throw new Error('relation "ordering_marketplace_supply" does not exist');
    }, line);

    expect(unavailableLines.map(({ reason }) => reason)).toEqual([FIXED]);
    expect(warn.mock.calls).toEqual([
      [
        "[ordering] a checkout line could not be checked",
        {
          checkoutSessionId: "chk_reasons",
          lineKey: "cli_1",
          error: 'relation "ordering_marketplace_supply" does not exist',
        },
      ],
    ]);
  });

  it("gives the same words for options it can't read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { unavailableLines } = await preview(() => [], { selectedOptions: [null] });
    expect(unavailableLines.map(({ reason }) => reason)).toEqual([FIXED]);
  });

  it("keeps the words of a refusal", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const refused = await preview(() => {
      throw new OrderingDomainError("Product id is required.");
    });
    const short = await preview(() => []);

    expect(refused.unavailableLines.map(({ reason }) => reason)).toEqual(["Product id is required."]);
    expect(short.unavailableLines.map(({ reason }) => reason)).toEqual(["No active supply can fulfill this product."]);
    expect(warn).not.toHaveBeenCalled();
  });
});
