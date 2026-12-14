import { describe, expect, it } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { centsToSignedMoneyAmount } from "@chase-sets/primitives/money";
import { receiptFact, parseReceiptCost } from "../domain/receipt-cost";
import { decideInventoryItem, evolveInventoryItem, initialInventoryItemState } from "../domain/domain";
import { correctReceiptCost, readReceiptHistory } from "./receipt-history";

const context: EventStoreContext = {
  tenantId: "tnt_receipts" as never,
  audit: { performedByUserId: "usr_seller" as never, forAccountId: "acc_seller" as never },
};
const acquisition = { acquisitionOccurrence: { kind: "unknown" as const }, commandOccurredAt: "2026-10-01T00:00:00Z" };
const itemId = "inv_receipts";
const accountId = context.audit.forAccountId;
const actual = (totalAmount: string) => ({ kind: "actual" as const, totalAmount, currencyCode: "USD" });

describe("Inventory receipt lots", () => {
  it("distributes both signs exactly, including tiny totals and large quantities", () => {
    for (const quantity of [1, 2, 3, 7, 1000, 2_147_483_647]) {
      for (const cents of [-999999999999n, -100n, -2n, -1n, 0n, 1n, 2n, 100n, 999999999999n]) {
        const { allocation, totalCents } = receiptFact(quantity, actual(centsToSignedMoneyAmount(cents)));
        expect(totalCents).toBe(String(cents));
        expect(allocation).toHaveLength(cents % BigInt(quantity) === 0n ? 1 : 2);
        expect(allocation.reduce((n, run) => n + run.quantity, 0)).toBe(quantity);
        expect(allocation.reduce((n, run) => n + BigInt(run.unitCents) * BigInt(run.quantity), 0n)).toBe(cents);
      }
    }
    expect(receiptFact(3, actual("-1.00")).allocation).toEqual([
      { quantity: 1, unitCents: "-34" },
      { quantity: 2, unitCents: "-33" },
    ]);
    expect(
      receiptFact(2_147_483_647, { kind: "actual", unitAmount: "9999999999.99", currencyCode: "CAD" }).totalCents,
    ).toBe(String(2_147_483_647n * 999999999999n));
  });

  it("estimates only by explicit choice, rounding before deduction and retaining the selected rate", () => {
    expect(receiptFact(3)).toEqual({
      quantity: 3,
      status: "unknown",
      totalCents: null,
      currencyCode: null,
      allocation: [],
    });
    expect(receiptFact(3, { kind: "market-rate-v2", marketUnitAmount: "0.02" })).toMatchObject({
      status: "estimated",
      totalCents: "-84",
      allocation: [{ quantity: 3, unitCents: "-28" }],
      estimate: { rateBps: 7500, deductionCents: 30, marketUnitAmount: "0.02" },
    });
    expect(
      receiptFact(3, { kind: "market-rate-v2", marketUnitAmount: "1.00", rateBps: 6050, deductionCents: 50 }),
    ).toMatchObject({ totalCents: "33" });
  });

  it.each([
    null,
    { kind: "unknown", totalAmount: "1.00" },
    actual("0.005"),
    { ...actual("2.00"), unitAmount: "1.00" },
    { ...actual("1"), currencyCode: "usd" },
    { kind: "market-rate-v2", marketUnitAmount: "-1" },
    { kind: "market-rate-v2", marketUnitAmount: "1", rateBps: 10001 },
  ])("rejects invalid cost input %j", (value) => {
    expect(() => parseReceiptCost(value)).toThrow("Invalid receipt cost");
  });

  it("keeps receipts on their own stock events and appends only linked, current-entry cost replacements", async () => {
    const { eventStore } = createInMemoryEventStore();
    const streamId = `inventory.item-${itemId}`;
    const created = decideInventoryItem(initialInventoryItemState, {
      type: "CreateInventoryItem",
      itemId: itemId as never,
      accountId,
      storageLocationId: "loc_1",
      catalogItemId: "cat_1" as never,
      productId: "cat_1::" as never,
      totalQuantity: 2,
      acquisitionCostAmount: "1.20",
      acquisitionCostCurrencyCode: "CAD",
      ...acquisition,
    });
    const item = created.reduce(evolveInventoryItem, initialInventoryItemState);
    const intake = decideInventoryItem(item, {
      type: "AdjustInventoryItemQuantity",
      quantityDelta: 3,
      heldQuantity: 0,
      reason: "Intake",
      ...acquisition,
      receiptCost: actual("1.00"),
    });
    expect(intake).toHaveLength(1);
    expect(intake.reduce(evolveInventoryItem, item)).toMatchObject({ totalQuantity: 5, acquisitionCostAmount: "1.20" });
    const stock = await eventStore.appendToStream({
      streamId,
      expectedVersion: "no_stream",
      context,
      events: [...created, ...intake].map((event) => ({ eventType: event.type, payload: event.data })),
    });
    const receiptId = stock[1]!.eventId;
    const correct = (correctsEntryId: string, total: string) =>
      correctReceiptCost(
        eventStore,
        {
          itemId,
          accountId,
          correctsEntryId,
          receiptCost: actual(total),
          reason: "Invoice",
          note: "  vendor credit  ",
        },
        context,
      );
    const first = await correct(receiptId, "-0.02");
    expect((await eventStore.readStream({ streamId: `inventory.receipt-cost-${itemId}` }))[0]?.payload.note).toBe(
      "vendor credit",
    );
    await expect(correct(receiptId, "2.00")).rejects.toThrow("current cost entry");
    await correct(first.receiptEntryId, "2.00");
    await expect(readReceiptHistory(eventStore, itemId, "acc_other")).rejects.toThrow("unavailable");
    const { entries, current } = await readReceiptHistory(eventStore, itemId, accountId);
    expect(entries).toMatchObject([
      { receipt: { currencyCode: "CAD", totalCents: "240" } },
      { receiptId, correctsEntryId: null, receipt: { totalCents: "100" } },
      {
        receiptId,
        correctsEntryId: receiptId,
        receipt: {
          totalCents: "-2",
          allocation: [
            { quantity: 2, unitCents: "-1" },
            { quantity: 1, unitCents: "0" },
          ],
        },
      },
      {
        receiptId,
        correctsEntryId: first.receiptEntryId,
        receipt: {
          totalCents: "200",
          allocation: [
            { quantity: 2, unitCents: "67" },
            { quantity: 1, unitCents: "66" },
          ],
        },
      },
    ]);
    expect([...current.values()]).toEqual([entries[0], entries[3]]);
    expect(await eventStore.readStream({ streamId })).toEqual(stock);
  });
});
