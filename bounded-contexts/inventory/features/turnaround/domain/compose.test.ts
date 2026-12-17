import { describe, expect, it } from "vitest";
import { composeTurnaround, currentReceiptEntries, type TurnaroundFacts } from "./compose";
import type { TurnaroundReceiptEntryFact, TurnaroundSaleFact } from "./facts";

type Entry = TurnaroundReceiptEntryFact & { accountId: string };

function entry(overrides: Partial<Entry> & Pick<Entry, "entryId">): Entry {
  return {
    receiptId: overrides.entryId,
    correctsEntryId: null,
    itemId: "inv_1",
    accountId: "acc_a",
    quantity: 1,
    costStatus: "actual",
    currencyCode: "USD",
    totalCents: "600",
    occurredAt: "2026-01-03T00:00:00.000Z",
    occurrenceSource: "seller-supplied",
    recordedAt: "2026-01-03T01:00:00.000Z",
    ...overrides,
  };
}

function saleFact(overrides: Partial<TurnaroundSaleFact> & Pick<TurnaroundSaleFact, "eventId">): TurnaroundSaleFact {
  return {
    accountId: "acc_a",
    itemId: "inv_0",
    currencyCode: "USD",
    grossCents: "1000",
    feeCents: null,
    soldAt: "2026-01-01T00:00:00.000Z",
    recordedAt: "2026-01-01T00:05:00.000Z",
    ...overrides,
  };
}

const facts: TurnaroundFacts = {
  sales: [saleFact({ eventId: "evt_sale_1", feeCents: "125" })],
  receiptEntries: [entry({ entryId: "evt_receipt_1" })],
  listingStates: [
    {
      eventId: "evt_pub_1",
      listingId: "lst_1",
      streamVersion: 2,
      state: "active",
      at: "2026-01-04T01:00:00.000Z",
      itemId: "inv_1",
      accountId: "acc_a",
    },
  ],
};

describe("compose turnaround", () => {
  it("nets known channel fees and dates publication from the item's listings", () => {
    const summary = composeTurnaround("acc_a", facts);
    expect(summary.currencies).toHaveLength(1);
    expect(summary.currencies[0]).toMatchObject({
      currencyCode: "USD",
      waitingCents: "275",
      publishedCents: "600",
      sales: { feesKnown: 1 },
      hops: { receiptToPublication: { medianDays: 1 + 1 / 24 } },
    });
  });

  it("applies a cost correction as a new fact and rebuilds to the same answer", () => {
    const corrected: TurnaroundFacts = {
      ...facts,
      receiptEntries: [
        ...facts.receiptEntries,
        entry({
          entryId: "evt_fix_1",
          receiptId: "evt_receipt_1",
          correctsEntryId: "evt_receipt_1",
          totalCents: "800",
          occurredAt: null,
          occurrenceSource: null,
          recordedAt: "2026-01-09T00:00:00.000Z",
        }),
      ],
    };
    const summary = composeTurnaround("acc_a", corrected);
    expect(summary.currencies[0]).toMatchObject({ waitingCents: "75", publishedCents: "800", lots: { total: 1 } });
    expect(
      composeTurnaround("acc_a", { ...corrected, receiptEntries: [...corrected.receiptEntries].reverse() }),
    ).toEqual(summary);
    // The lot keeps its original acquisition time and evidence source.
    expect(currentReceiptEntries(corrected.receiptEntries)[0]).toMatchObject({
      original: { entryId: "evt_receipt_1", occurredAt: "2026-01-03T00:00:00.000Z" },
      current: { entryId: "evt_fix_1", totalCents: "800" },
    });
  });

  it("follows a chain of corrections to the latest one", () => {
    const chain = [
      entry({ entryId: "r1" }),
      entry({
        entryId: "c1",
        receiptId: "r1",
        correctsEntryId: "r1",
        totalCents: "700",
        recordedAt: "2026-01-05T00:00:00Z",
      }),
      entry({
        entryId: "c2",
        receiptId: "r1",
        correctsEntryId: "c1",
        totalCents: "650",
        recordedAt: "2026-01-06T00:00:00Z",
      }),
    ];
    expect(currentReceiptEntries(chain).map(({ current }) => current.entryId)).toEqual(["c2"]);
  });

  it("ignores another seller's facts even when the loader returns them (red control)", () => {
    const leaked: TurnaroundFacts = {
      sales: [...facts.sales, saleFact({ eventId: "evt_sale_b", accountId: "acc_b", grossCents: "99900" })],
      receiptEntries: [
        ...facts.receiptEntries,
        entry({ entryId: "evt_receipt_b", accountId: "acc_b", itemId: "inv_b" }),
      ],
      listingStates: [
        ...facts.listingStates,
        { ...facts.listingStates[0]!, eventId: "evt_pub_b", listingId: "lst_b", accountId: "acc_b" },
      ],
    };
    expect(composeTurnaround("acc_a", leaked)).toEqual(composeTurnaround("acc_a", facts));
    expect(composeTurnaround("acc_b", leaked).currencies[0]).toMatchObject({ waitingCents: "99300" });
  });

  it("counts unpriced sales and costless lots outside any currency", () => {
    const summary = composeTurnaround("acc_a", {
      sales: [saleFact({ eventId: "evt_free", currencyCode: null, grossCents: null })],
      receiptEntries: [entry({ entryId: "evt_unknown", currencyCode: null, totalCents: null, costStatus: "unknown" })],
      listingStates: [],
    });
    expect(summary).toEqual({ accountId: "acc_a", currencies: [], salesWithoutPrice: 1, lotsWithoutCost: 1 });
  });
});
