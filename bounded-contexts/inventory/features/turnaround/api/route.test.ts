import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { InventoryApiEnv } from "../../../api";
import type { TurnaroundFacts } from "../domain/compose";
import { inventoryTurnaroundRoutes } from "./route";
import { createTurnaroundRuntime } from "./runtime";

const db = {} as PgQueryable;

const facts: TurnaroundFacts = {
  sales: [
    {
      eventId: "evt_sale_a",
      accountId: "acc_a",
      itemId: "inv_0",
      currencyCode: "USD",
      grossCents: "1000",
      appliedQuantity: 2,
      refusedQuantity: 0,
      feeCents: null,
      soldAt: "2026-01-01T00:00:00.000Z",
      recordedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      eventId: "evt_sale_b",
      accountId: "acc_b",
      itemId: "inv_9",
      currencyCode: "USD",
      grossCents: "5000",
      appliedQuantity: 1,
      refusedQuantity: 0,
      feeCents: null,
      soldAt: "2026-01-01T00:00:00.000Z",
      recordedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  receiptEntries: [
    {
      entryId: "evt_receipt_a",
      receiptId: "evt_receipt_a",
      correctsEntryId: null,
      itemId: "inv_1",
      accountId: "acc_a",
      quantity: 1,
      costStatus: "actual",
      currencyCode: "USD",
      totalCents: "600",
      occurredAt: "2026-01-02T00:00:00.000Z",
      occurrenceSource: "import-supplied",
      recordedAt: "2026-01-02T00:00:00.000Z",
    },
  ],
  listingStates: [],
};

function app(accountId: string, load = vi.fn(async () => facts)) {
  const runtime = createTurnaroundRuntime({ db }, load);
  const hono = new Hono<InventoryApiEnv>();
  hono.use("*", async (c, next) => {
    c.set("actor", { accountId, permissions: ["inventory.view"] });
    await next();
  });
  hono.route("/turnaround", inventoryTurnaroundRoutes(runtime));
  return { hono, load, runtime };
}

describe("turnaround route", () => {
  it("reports the signed-in seller's waiting, in-lot and published cents", async () => {
    const { hono, load } = app("acc_a");
    const response = await hono.request("/turnaround");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { accountId: string; currencies: { waitingCents: string }[] };
    expect(load).toHaveBeenCalledWith(db, "acc_a");
    expect(body).toMatchObject({
      accountId: "acc_a",
      salesWithoutPrice: 0,
      lotsNotAttributable: 0,
      currencies: [
        {
          currencyCode: "USD",
          waitingCents: "400",
          inLotsUnpublishedCents: "600",
          publishedCents: "0",
          hops: { saleToReceipt: { medianDays: 1 }, receiptToPublication: { medianDays: null } },
        },
      ],
    });
  });

  it("never reads another seller from the request (red control: a query accountId is ignored)", async () => {
    const { hono, load } = app("acc_a");
    const response = await hono.request("/turnaround?accountId=acc_b&sellerAccountId=acc_b");
    const body = (await response.json()) as { accountId: string; currencies: { waitingCents: string }[] };
    expect(load).toHaveBeenCalledWith(db, "acc_a");
    expect(load).not.toHaveBeenCalledWith(db, "acc_b");
    expect(body.accountId).toBe("acc_a");
    expect(body.currencies[0]?.waitingCents).toBe("400");
  });

  it("registers the Inventory-owned projection for the turnaround facts", () => {
    const { runtime } = app("acc_a");
    expect(runtime.projectors.map((set) => set.projectionName)).toEqual(["inventory-turnaround-projection"]);
  });
});
