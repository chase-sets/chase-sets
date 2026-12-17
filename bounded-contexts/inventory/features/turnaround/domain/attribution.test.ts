import { describe, expect, it } from "vitest";
import { attributeTurnaround } from "./attribution";

describe("turnaround attribution", () => {
  it("keeps seller and currency isolated and reports unknown publication coverage", () => {
    const report = attributeTurnaround(
      "acc_a",
      "USD",
      [
        { sellerAccountId: "acc_a", currencyCode: "USD", proceedsAmount: "10.00", occurredAt: "2026-01-01T00:00:00Z" },
        { sellerAccountId: "acc_b", currencyCode: "USD", proceedsAmount: "90.00", occurredAt: "2026-01-01T00:00:00Z" },
      ],
      [
        {
          sellerAccountId: "acc_a",
          currencyCode: "USD",
          totalCents: "600",
          quantity: 1,
          occurredAt: "2026-01-03T00:00:00Z",
          publicationAt: null,
        },
        {
          sellerAccountId: "acc_a",
          currencyCode: "EUR",
          totalCents: "600",
          quantity: 1,
          occurredAt: "2026-01-03T00:00:00Z",
          publicationAt: null,
        },
      ],
    );
    expect(report.waitingCents).toBe("400");
    expect(report.inLotsUnpublishedCents).toBe("600");
    expect(report.publishedCents).toBe("0");
    expect(report.publicationCoverage).toBe(0);
    expect(report.saleToReceiptMedianDays).toBe(2);
  });

  it("replays the same facts to the same report and keeps publication unknown", () => {
    const sales = [
      { sellerAccountId: "acc_a", currencyCode: "USD", proceedsAmount: "5.00", occurredAt: "2026-01-01T00:00:00Z" },
    ];
    const receipts = [
      {
        sellerAccountId: "acc_a",
        currencyCode: "USD",
        totalCents: "500",
        quantity: 1,
        occurredAt: "2026-01-02T00:00:00Z",
        publicationAt: null,
      },
    ];
    expect(attributeTurnaround("acc_a", "USD", sales, receipts)).toEqual(
      attributeTurnaround("acc_a", "USD", sales, receipts),
    );
  });
});
