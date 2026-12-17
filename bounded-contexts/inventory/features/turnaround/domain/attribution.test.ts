import { describe, expect, it } from "vitest";
import { attributeTurnaround, type TurnaroundLot, type TurnaroundSale } from "./attribution";

function sale(
  id: string,
  cents: string | null,
  at: string | null,
  overrides: Partial<TurnaroundSale> = {},
): TurnaroundSale {
  return {
    saleId: id,
    sellerAccountId: "acc_a",
    currencyCode: "USD",
    proceedsCents: cents,
    fee: "netted",
    refusedUnits: 0,
    occurredAt: at,
    ...overrides,
  };
}

function lot(
  id: string,
  cents: string | null,
  at: string | null,
  overrides: Partial<TurnaroundLot> = {},
): TurnaroundLot {
  return {
    lotId: id,
    sellerAccountId: "acc_a",
    currencyCode: "USD",
    costCents: cents,
    costStatus: "actual",
    occurredAt: at,
    occurrenceSource: "seller-supplied",
    publicationAt: null,
    ...overrides,
  };
}

describe("turnaround attribution", () => {
  it("splits proceeds into waiting, in unpublished lots and published lots in exact cents", () => {
    const report = attributeTurnaround(
      "acc_a",
      "USD",
      [sale("s1", "1000", "2026-01-01T00:00:00Z"), sale("s2", "500", "2026-01-02T00:00:00Z")],
      [
        lot("l1", "700", "2026-01-03T00:00:00Z", { publicationAt: "2026-01-05T00:00:00Z" }),
        lot("l2", "400", "2026-01-04T00:00:00Z"),
      ],
    );
    expect(report).toMatchObject({
      waitingCents: "400",
      inLotsUnpublishedCents: "400",
      publishedCents: "700",
      untimedCents: "0",
      publication: { fundedLots: 2, publishedLots: 1 },
    });
    // 700 from s1 at 2 days; then 300 from s1 at 3 days and 100 from s2 at 2 days.
    expect(report.hops.saleToReceipt).toEqual({ medianDays: 2, observations: 3 });
    expect(report.hops.receiptToPublication).toEqual({ medianDays: 2, observations: 1 });
    expect(report.hops.saleToPublication).toEqual({ medianDays: 4, observations: 1 });
  });

  it("never funds a lot with proceeds from a later sale", () => {
    const report = attributeTurnaround(
      "acc_a",
      "USD",
      [sale("s1", "1000", "2026-01-05T00:00:00Z")],
      [lot("l1", "600", "2026-01-03T00:00:00Z", { publicationAt: "2026-01-04T00:00:00Z" })],
    );
    expect(report.waitingCents).toBe("1000");
    expect(report.publishedCents).toBe("0");
    expect(report.publication.fundedLots).toBe(0);
    expect(report.hops.saleToReceipt.medianDays).toBeNull();
  });

  it("isolates sellers and currencies (red control: another seller's sale and a EUR lot change nothing)", () => {
    const own = [sale("s1", "1000", "2026-01-01T00:00:00Z")];
    const ownLots = [lot("l1", "600", "2026-01-03T00:00:00Z")];
    const baseline = attributeTurnaround("acc_a", "USD", own, ownLots);
    const allSales = [...own, sale("s9", "90000", "2026-01-01T00:00:00Z", { sellerAccountId: "acc_b" })];
    const allLots = [
      ...ownLots,
      lot("l9", "50000", "2026-01-02T00:00:00Z", { sellerAccountId: "acc_b" }),
      lot("l8", "600", "2026-01-02T00:00:00Z", { currencyCode: "EUR" }),
    ];
    expect(attributeTurnaround("acc_a", "USD", allSales, allLots)).toEqual(baseline);
    expect(baseline).toMatchObject({ waitingCents: "400", inLotsUnpublishedCents: "600" });
    // The other seller's facts are real and attribute only to that seller.
    expect(attributeTurnaround("acc_b", "USD", allSales, allLots)).toMatchObject({
      waitingCents: "40000",
      inLotsUnpublishedCents: "50000",
    });
    expect(attributeTurnaround("acc_a", "EUR", allSales, allLots)).toMatchObject({
      waitingCents: "0",
      lots: { total: 1, usable: 1 },
    });
  });

  it("replays the same facts in any order to the same report", () => {
    const sales = [
      sale("s1", "300", "2026-01-01T00:00:00Z"),
      sale("s2", "300", "2026-01-01T00:00:00Z"),
      sale("s3", "300", "2026-01-02T00:00:00Z"),
    ];
    const lots = [lot("l1", "450", "2026-01-02T12:00:00Z"), lot("l2", "450", "2026-01-03T00:00:00Z")];
    const forward = attributeTurnaround("acc_a", "USD", sales, lots);
    expect(attributeTurnaround("acc_a", "USD", [...sales].reverse(), [...lots].reverse())).toEqual(forward);
    expect(attributeTurnaround("acc_a", "USD", sales, lots)).toEqual(forward);
  });

  it("keeps unknown sale times and unpaid or untimed lots out of the allocation and in coverage", () => {
    const report = attributeTurnaround(
      "acc_a",
      "USD",
      [
        sale("s1", "1000", "2026-01-01T00:00:00Z", { fee: "not-reported" }),
        sale("s2", "250", null, { refusedUnits: 2 }),
        sale("s3", null, null),
      ],
      [
        lot("l1", "100", null),
        lot("l2", "100", "2026-01-02T00:00:00Z", { costStatus: "estimated" }),
        lot("l3", null, "2026-01-02T00:00:00Z", { costStatus: "unknown" }),
        lot("l4", "100", "2026-01-02T00:00:00Z", { occurrenceSource: "import-supplied" }),
      ],
    );
    expect(report).toMatchObject({
      waitingCents: "900",
      inLotsUnpublishedCents: "100",
      untimedCents: "250",
      sales: {
        total: 3,
        withAmount: 2,
        timed: 1,
        feesKnown: 1,
        feesNotReported: 1,
        feesNotAllocated: 0,
        refusedUnits: 2,
      },
      lots: { total: 4, usable: 1, sellerSupplied: 3, importSupplied: 1 },
    });
    expect(report.hops.receiptToPublication).toEqual({ medianDays: null, observations: 0 });
  });
});
