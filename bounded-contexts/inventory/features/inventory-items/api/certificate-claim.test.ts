import { describe, expect, it, vi } from "vitest";
import type { AppendToStreamInput } from "@chase-sets/event-core/storage";
import { claimCertificatesInTransaction } from "./certificate-claim";

const input = (eventType: string, payload: Record<string, unknown>) =>
  ({ streamId: "inventory.item-inv_1", expectedVersion: "any", events: [{ eventType, payload }] }) as never;
const created = (gradedCard: unknown) => ({
  itemId: "inv_1",
  accountId: "acc_1",
  selectedOptions: [],
  gradedCard,
  totalQuantity: 1,
});

/** What a claim reads of the item's stream, where nothing but the item's creation is stored. */
async function readsOf(append: AppendToStreamInput, stored: Record<string, unknown> | null) {
  const readStreamInTransaction = vi.fn(async (_db: unknown, _input: unknown) =>
    stored ? [{ streamVersion: 1, eventType: "inventory.item.created", payload: stored }] : [],
  );
  const query = vi.fn(async () => ({ rows: [] }));
  await claimCertificatesInTransaction({ query } as never, { readStreamInTransaction } as never, [append]);
  expect(query).not.toHaveBeenCalled();
  return readStreamInTransaction.mock.calls.map(([, read]) => read);
}

describe("what stock without a certificate costs", () => {
  it("reads nothing for a new item that is not graded or has no number", async () => {
    for (const card of [null, { gradingCompany: "PSA", certificationNumber: null }])
      expect(await readsOf(input("inventory.item.created", created(card)), null)).toEqual([]);
  });

  it("reads only the first event of an item that is raised", async () => {
    const raised = input("inventory.item.adjusted", { itemId: "inv_1", quantityDelta: 1, reason: "Counted" });
    expect(await readsOf(raised, created(null))).toEqual([{ streamId: "inventory.item-inv_1", limit: 1 }]);
  });

  it("reads nothing for stock that goes out", async () => {
    const sold = input("inventory.item.adjusted", { itemId: "inv_1", quantityDelta: -1, reason: "Sold" });
    expect(await readsOf(sold, created(null))).toEqual([]);
  });
});
