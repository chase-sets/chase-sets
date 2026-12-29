import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { BcContextManifest } from "@chase-sets/bounded-context-module";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { buildListingQuantityReactionHandlers } from "./listing-quantity-reaction";

const reactionName = "marketplace-listing-quantity-reaction";
const manifest = JSON.parse(
  readFileSync(new URL("../../../../context.json", import.meta.url), "utf8"),
) as BcContextManifest;
const ordered = [
  { reservationRequestId: "rrq_1", listingId: "lst_1", units: 2 },
  { reservationRequestId: "rrq_2", listingId: "lst_2", units: 1 },
];
const reservation = { orderId: "ord_1", reservationRequestId: "rrq_1", holdId: "hld_1" };

function setup({
  counts = true,
  listings = ordered as typeof ordered | null,
  hold = "active" as string | null,
}: { counts?: boolean; listings?: typeof ordered | null; hold?: string | null } = {}) {
  const calls: unknown[][] = [];
  const record =
    (name: string) =>
    async (...args: unknown[]) =>
      void calls.push([name, ...args]);
  const query = vi.fn(async (text: string, _values?: readonly unknown[]) => {
    const row = text.includes("marketplace_listing_quantity_start")
      ? { counts }
      : text.includes("marketplace_supply_holds")
        ? hold && { item_id: "inv_1", status: hold }
        : text.startsWith("SELECT listings") && listings && { listings };
    return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
  });
  const handlers = buildListingQuantityReactionHandlers(
    { query } as unknown as PgQueryable,
    {
      sellListingQuantity: record("sell"),
      returnListingQuantity: record("return"),
      reconcileInventoryCapacity: record("reconcile"),
    } as never,
  );
  const apply = (type: string, data: Record<string, unknown>) =>
    handlers[type]!(buildTransportEvent(type, data, { id: "evt_1", streamId: "stream-1" }));
  return { handlers, query, calls, apply };
}

describe("listing quantity reaction", () => {
  it("records what an Order takes from each Listing, and nothing for a line it can't match", async () => {
    const { apply, query } = setup();
    await apply("ordering.order.created", {
      orderId: "ord_1",
      lines: [
        { listingId: "lst_1", inventoryItemId: "inv_1", quantity: 1 },
        { listingId: "lst_1", inventoryItemId: "inv_1", quantity: 1 },
        { listingId: "lst_2", inventoryItemId: "inv_2", quantity: 1 },
        { listingId: "lst_3", inventoryItemId: "inv_unreserved", quantity: 1 },
        { quantity: 4 },
      ],
      reservationRequests: [
        { reservationRequestId: "rrq_1", inventoryItemId: "inv_1", quantity: 2 },
        { reservationRequestId: "rrq_2", inventoryItemId: "inv_2", quantity: 1 },
      ],
    });
    const [, values] = query.mock.calls[0]!;
    expect(values?.[0]).toBe("ord_1");
    expect(JSON.parse(String(values?.[1]))).toEqual(ordered);
  });

  it("uses up the reserved Listing's units, then checks the item's other Listings", async () => {
    const { apply, calls } = setup();
    await apply("inventory.reservation.confirmed", reservation);
    expect(calls).toEqual([
      ["sell", { listingId: "lst_1", orderId: "ord_1", units: 2 }],
      ["reconcile", "inv_1"],
    ]);
  });

  it.each(["order-cancelled", "payment-deadline"])("gives the units back after %s", async (releaseReason) => {
    const { apply, calls } = setup({ hold: "released" });
    await apply("inventory.reservation.released", { ...reservation, releaseReason });
    expect(calls).toEqual([
      ["return", { listingId: "lst_1", orderId: "ord_1" }],
      ["reconcile", "inv_1"],
    ]);
  });

  it("leaves the quantity alone when a release doesn't put the Order's units back on the shelf", async () => {
    const { apply, calls, query } = setup({ hold: "released" });
    await apply("inventory.reservation.released", { ...reservation, releaseReason: "some-other-reason" });
    expect(calls).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it("ignores sales from before it first ran, and Orders without a Listing of ours", async () => {
    const before = setup({ counts: false });
    await before.apply("inventory.reservation.confirmed", reservation);
    await before.apply("inventory.reservation.released", { ...reservation, releaseReason: "order-cancelled" });
    const unmatched = setup({ listings: [] });
    await unmatched.apply("inventory.reservation.confirmed", reservation);
    expect([...before.calls, ...unmatched.calls]).toEqual([]);
  });

  it.each([
    ["the Order", { listings: null }, "inventory.reservation.confirmed", "Order ord_1 is not recorded yet."],
    ["the hold", { hold: null }, "inventory.reservation.confirmed", "hold hld_1 is not projected yet."],
    [
      "the end of the hold",
      { hold: "active" },
      "inventory.reservation.released",
      "the end of hold hld_1 is not projected yet.",
    ],
  ])("waits for %s before changing a Listing", async (_what, state, type, reason) => {
    const { apply, calls } = setup(state);
    await expect(apply(type, { ...reservation, releaseReason: "order-cancelled" })).rejects.toMatchObject({
      message: `${type} evt_1 waits: ${reason}`,
    });
    expect(calls).toEqual([]);
  });

  it("subscribes to exactly the facts it handles", () => {
    const declared = manifest.eventReactions?.filter(({ reactionName: name }) => name === reactionName) ?? [];
    expect(declared.flatMap(({ eventTypes }) => eventTypes).sort()).toEqual(Object.keys(setup().handlers).sort());
    expect(manifest.projectionGroups?.find(({ projectionName }) => projectionName === reactionName)).toMatchObject({
      handlerKind: "reaction",
      resetStrategy: "replay-only",
    });
  });
});
