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
    appliedQuantity: 1,
    refusedQuantity: 0,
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
      sales: { feesKnown: 1, feesNotReported: 0, feesNotAllocated: 0 },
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

  it("follows a card that was corrected twice, from the lot it was bought in", () => {
    const later = { occurredAt: null, occurrenceSource: null } as const;
    const lot = [
      entry({ entryId: "r1", quantity: 2, totalCents: "1000" }),
      // One of the two became another item, then that one did, and its cost was changed after each.
      entry({
        ...later,
        entryId: "r2",
        receiptId: "r1",
        correctsEntryId: "r1",
        itemId: "inv_2",
        totalCents: "500",
        recordedAt: "2026-01-05T00:00:00Z",
      }),
      entry({
        ...later,
        entryId: "c2",
        receiptId: "r2",
        correctsEntryId: "r2",
        itemId: "inv_2",
        totalCents: "600",
        recordedAt: "2026-01-06T00:00:00Z",
      }),
      entry({
        ...later,
        entryId: "r3",
        receiptId: "r2",
        correctsEntryId: "c2",
        itemId: "inv_3",
        totalCents: "600",
        recordedAt: "2026-01-07T00:00:00Z",
      }),
      entry({
        ...later,
        entryId: "c3",
        receiptId: "r3",
        correctsEntryId: "r3",
        itemId: "inv_3",
        totalCents: "700",
        recordedAt: "2026-01-08T00:00:00Z",
      }),
      // Another receipt's entry never counts here.
      entry({
        ...later,
        entryId: "x",
        receiptId: "other",
        correctsEntryId: "c3",
        totalCents: "1",
        recordedAt: "2026-01-09T00:00:00Z",
      }),
    ];
    for (const entries of [lot, [...lot].reverse()]) {
      const [found, ...more] = currentReceiptEntries(entries);
      expect(more).toEqual([]);
      expect(found).toMatchObject({
        original: { entryId: "r1" },
        current: { entryId: "c3", quantity: 2, totalCents: "1200" },
      });
      expect([...found!.itemIds].sort()).toEqual(["inv_1", "inv_2", "inv_3"]);
    }
    const unknown = lot.map((fact) =>
      fact.entryId === "c3" ? { ...fact, costStatus: "unknown" as const, totalCents: null } : fact,
    );
    expect(currentReceiptEntries(unknown)[0]!.current).toMatchObject({ costStatus: "unknown", totalCents: null });
  });

  it.each([
    // The card was the whole receipt, so only its own cost counts.
    { quantity: 1, bought: "1000", carried: "1000", total: "1500" },
    // The other card keeps what the changed receipt leaves for it.
    { quantity: 2, bought: "2000", carried: "1000", total: "1700" },
  ])("keeps a corrected card's cost when the earlier item's is changed afterwards ($quantity)", (of) => {
    const later = { occurredAt: null, occurrenceSource: null } as const;
    const card = { ...later, itemId: "inv_2", quantity: 1 };
    const entries = [
      entry({ entryId: "r1", quantity: of.quantity, totalCents: of.bought }),
      entry({
        ...card,
        entryId: "r2",
        receiptId: "r1",
        correctsEntryId: "r1",
        totalCents: of.carried,
        recordedAt: "2026-01-05T00:00:00Z",
      }),
      entry({
        ...later,
        entryId: "c1",
        receiptId: "r1",
        correctsEntryId: "r1",
        quantity: of.quantity,
        totalCents: "1200",
        recordedAt: "2026-01-06T00:00:00Z",
      }),
      entry({
        ...card,
        entryId: "c2",
        receiptId: "r2",
        correctsEntryId: "r2",
        totalCents: "1500",
        recordedAt: "2026-01-07T00:00:00Z",
      }),
    ];
    for (const facts of [entries, [...entries].reverse()])
      expect(currentReceiptEntries(facts).map(({ current }) => current)).toMatchObject([
        { quantity: of.quantity, totalCents: of.total, costStatus: "actual" },
      ]);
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

  it("counts unpriced sales and unattributable lots outside any currency", () => {
    const summary = composeTurnaround("acc_a", {
      sales: [saleFact({ eventId: "evt_free", currencyCode: null, grossCents: null })],
      receiptEntries: [entry({ entryId: "evt_unknown", currencyCode: null, totalCents: null, costStatus: "unknown" })],
      listingStates: [],
    });
    expect(summary).toEqual({ accountId: "acc_a", currencies: [], salesWithoutPrice: 1, lotsNotAttributable: 1 });
  });

  it("counts every lot that cannot fund attribution, including USD lots without an actual cost or date", () => {
    const summary = composeTurnaround("acc_a", {
      ...facts,
      receiptEntries: [
        entry({ entryId: "evt_receipt_1" }),
        entry({ entryId: "evt_estimated", costStatus: "estimated" }),
        entry({ entryId: "evt_unknown_cost", costStatus: "unknown", totalCents: null }),
        entry({ entryId: "evt_no_total", totalCents: null }),
        entry({ entryId: "evt_no_currency", currencyCode: null }),
        entry({ entryId: "evt_no_date", occurredAt: null, occurrenceSource: null }),
      ],
    });
    expect(summary.lotsNotAttributable).toBe(5);
    // Only the actual, dated USD lot is funded, so the money matches the single-lot case.
    expect(summary.currencies[0]).toMatchObject({
      waitingCents: "275",
      publishedCents: "600",
      lots: { total: 5, usable: 1 },
    });
  });

  it("dates publication from when stock was acquired, not when it was recorded", () => {
    // Acquired Jan 3, listed Jan 4, entered into Inventory Jan 5.
    const summary = composeTurnaround("acc_a", {
      ...facts,
      receiptEntries: [entry({ entryId: "evt_receipt_1", recordedAt: "2026-01-05T00:00:00.000Z" })],
      listingStates: [{ ...facts.listingStates[0]!, at: "2026-01-04T00:00:00.000Z" }],
    });
    expect(summary.currencies[0]).toMatchObject({
      publishedCents: "600",
      hops: {
        saleToReceipt: { medianDays: 2 },
        receiptToPublication: { medianDays: 1 },
        saleToPublication: { medianDays: 3 },
      },
    });
  });

  it("leaves publication unknown when the lot has no acquisition time", () => {
    const summary = composeTurnaround("acc_a", {
      ...facts,
      receiptEntries: [entry({ entryId: "evt_receipt_1", occurredAt: null, occurrenceSource: null })],
    });
    expect(summary.currencies[0]).toMatchObject({ publishedCents: "0", publication: { fundedLots: 0 } });
    expect(summary.lotsNotAttributable).toBe(1);
  });

  it("tells a fee the channel never reported apart from one that could not be split", () => {
    const summary = composeTurnaround("acc_a", {
      ...facts,
      sales: [
        saleFact({ eventId: "evt_netted", feeCents: "100" }),
        saleFact({ eventId: "evt_missing" }),
        saleFact({ eventId: "evt_split", appliedQuantity: 1, refusedQuantity: 1, feeCents: "100" }),
      ],
    });
    expect(summary.currencies[0]?.sales).toMatchObject({
      withAmount: 3,
      feesKnown: 1,
      feesNotReported: 1,
      feesNotAllocated: 1,
    });
  });

  it("prices only applied units and keeps a partly refused line's fee unknown", () => {
    const summary = composeTurnaround("acc_a", {
      ...facts,
      // Three requested at 5.00: two applied (1000 cents), one refused as oversold. The line fee
      // covers all three, so it cannot be netted against the two that left stock.
      sales: [saleFact({ eventId: "evt_partial", appliedQuantity: 2, refusedQuantity: 1, feeCents: "150" })],
    });
    expect(summary.currencies[0]).toMatchObject({
      waitingCents: "400",
      publishedCents: "600",
      sales: { total: 1, withAmount: 1, feesKnown: 0, feesNotReported: 0, feesNotAllocated: 1, refusedUnits: 1 },
    });
  });
});
