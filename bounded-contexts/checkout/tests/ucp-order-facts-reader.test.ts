import { describe, expect, it, vi } from "vitest";
import { createCheckoutUcpOrderFactsReader } from "../support/ucp-support/checkout";

type PurchaseLookup = NonNullable<Parameters<typeof createCheckoutUcpOrderFactsReader>[0]>;

describe("Checkout UCP order facts reader", () => {
  it("returns no facts when the purchase lookup is unavailable", async () => {
    await expect(createCheckoutUcpOrderFactsReader(undefined)(["ord_1"], "acc_buyer")).resolves.toEqual([]);
  });

  it("fans out exact IDs and account, skips nulls, and projects facts in input order", async () => {
    const getPurchase = vi
      .fn<PurchaseLookup>()
      .mockImplementationOnce(async () => {
        await Promise.resolve();
        return {
          order_id: "ord_1%2F",
          status: "pending-payment",
          ready_for_fulfillment_at: null,
          display_reference: "CS-0001",
          item_subtotal_amount: "23.00",
          shipping_charge_amount: "4.99",
          sales_tax_amount: "1.50",
          total_amount: "29.49",
          lines: [
            { listing_id: "lst_1", unit_price_amount: "20.00" },
            { listing_id: "lst_2", unit_price_amount: "3.00" },
          ],
        };
      })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        order_id: "ord_2",
        status: "fulfilled",
        ready_for_fulfillment_at: "2026-10-16T00:30:00.000Z",
        display_reference: "CS-0002",
        item_subtotal_amount: "2.00",
        shipping_charge_amount: "0.00",
        sales_tax_amount: "0.00",
        total_amount: "2.00",
        lines: [{ listing_id: "lst_3", unit_price_amount: "2.00" }],
      });

    const facts = createCheckoutUcpOrderFactsReader(getPurchase)(["ord_lookup_1", "ord_missing", "ord_2"], "acc_buyer");
    expect(getPurchase.mock.calls).toEqual([
      ["ord_lookup_1", "acc_buyer"],
      ["ord_missing", "acc_buyer"],
      ["ord_2", "acc_buyer"],
    ]);
    await expect(facts).resolves.toStrictEqual([
      {
        id: "ord_1%2F",
        status: "pending-payment",
        readyForFulfillmentAt: null,
        label: "CS-0001",
        permalinkUrl: "/account/purchases/ord_1%2F",
        totals: { itemSubtotal: "23.00", shipping: "4.99", tax: "1.50", total: "29.49" },
        lines: [
          { listingId: "lst_1", unitPrice: "20.00" },
          { listingId: "lst_2", unitPrice: "3.00" },
        ],
      },
      {
        id: "ord_2",
        status: "fulfilled",
        readyForFulfillmentAt: "2026-10-16T00:30:00.000Z",
        label: "CS-0002",
        permalinkUrl: "/account/purchases/ord_2",
        totals: { itemSubtotal: "2.00", shipping: "0.00", tax: "0.00", total: "2.00" },
        lines: [{ listingId: "lst_3", unitPrice: "2.00" }],
      },
    ]);
  });

  it("propagates a purchase lookup refusal unchanged", async () => {
    const refusal = new Error("Purchase lookup refused");
    const getPurchase = vi.fn<PurchaseLookup>().mockResolvedValueOnce(null).mockRejectedValueOnce(refusal);

    await expect(createCheckoutUcpOrderFactsReader(getPurchase)(["ord_missing", "ord_2"], "acc_buyer")).rejects.toBe(
      refusal,
    );
  });
});
