import { expect, it, vi } from "vitest";
import { withPgTransaction } from "@chase-sets/event-core-postgres";
import type { HistoryResult, HistoryWork } from "../../tcgplayer-orders/domain/history";
import { setSaleAbsorption } from "../../tcgplayer-orders/read-model/absorption";
import { describeDb, target, transportDatabase } from "./transport-test-support";
import { sellerDigest as seller } from "./seller-market-evidence-test-support";

// Issue: https://github.com/chase-sets/chase-sets/issues/12495
describeDb("TCGplayer orders before listing changes", () => {
  const h = transportDatabase("orders_before_changes_12495");
  const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
  const automaticSales = (enabled = true) =>
    withPgTransaction(h.db, (tx) => setSaleAbsorption(tx, { ...target, enabled }, new Date()));
  async function claim(input: Record<string, unknown> = {}) {
    const response = await h.request("claim", {
      history: "granted",
      newOrders: true,
      capabilities: ["publish", "update", "delist"],
      ...input,
    });
    expect(response.status).toBe(200);
    const { reservation } = (await response.json()) as {
      reservation: { operations: { listingId: string }[] } | null;
    };
    const header = response.headers.get("X-Channel-History");
    return {
      changes: reservation?.operations.map((operation) => operation.listingId) ?? null,
      read: header ? (JSON.parse(header) as HistoryWork) : null,
    };
  }
  async function answer(read: HistoryWork | null, result: HistoryResult) {
    expect(read).not.toBeNull();
    later(1);
    const value = { inboundKind: "order-history/v1", lease: read!.lease, result };
    expect((await h.request("ingest", value)).status).toBe(202);
    later(1);
  }
  const page = (references: string[]): HistoryResult => ({
    kind: "page",
    seller,
    references,
    total: references.length,
  });
  const sold = (orderNumber: string): HistoryResult => ({
    kind: "detail",
    seller,
    order: {
      orderNumber,
      soldAt: new Date().toISOString(),
      status: "ready",
      lines: [{ productId: "202", skuId: "101", quantity: 1, unitPriceAmount: "10.00" }],
      gross: 1000,
      fees: null,
      shipping: null,
      refund: null,
    },
  });
  /** The first look at an account with no orders, after which the next list is due in five minutes. */
  async function readOnce() {
    await answer((await claim()).read, page([]));
    await answer((await claim()).read, page([]));
  }
  const recorded = () => h.db.query("UPDATE channel_order_observations SET state='completed'");

  it("reads the orders waiting to ship, and records their sales, before it hands out a listing change", async () => {
    await automaticSales();
    await readOnce();
    await h.enqueue("card");
    // The browser was closed for longer than the list waits; meanwhile a copy sold on TCGplayer.
    later(600);
    const list = await claim();
    expect(list).toMatchObject({ changes: null, read: { newOrders: true } });
    await answer(list.read, page(["SOLD"]));
    const detail = await claim();
    expect(detail).toMatchObject({ changes: null, read: { orderNumber: "SOLD" } });
    await answer(detail.read, sold("SOLD"));
    // The sale is read, and Inventory has not recorded it yet.
    expect(await claim()).toEqual({ changes: null, read: null });
    await recorded();
    expect(await claim()).toEqual({ changes: ["card"], read: null });
  });

  it("hands out changes between two lists, and does not wait for the rest of a long import", async () => {
    await automaticSales();
    await answer((await claim()).read, page(["OLD-1", "OLD-2"]));
    await answer((await claim()).read, page([]));
    await h.enqueue("card");
    expect(await claim()).toEqual({ changes: ["card"], read: null });
  });

  it("asks again before a change when the browser closed during the read", async () => {
    await automaticSales();
    await readOnce();
    await h.enqueue("card");
    later(301);
    expect((await claim()).read).toMatchObject({ newOrders: true });
    later(200);
    expect(await claim()).toEqual({ changes: null, read: null });
    later(101);
    const again = await claim();
    expect(again).toMatchObject({ changes: null, read: { newOrders: true } });
    await answer(again.read, page([]));
    expect((await claim()).changes).toEqual(["card"]);
  });

  it.each(["sign-in", "unavailable", "unreadable"] as const)(
    "hands out changes after TCGplayer answered the list with %s, until the list is due again",
    async (kind) => {
      await automaticSales();
      await readOnce();
      await h.enqueue("card");
      later(301);
      await answer((await claim()).read, { kind });
      expect((await claim()).changes).toEqual(["card"]);
    },
  );

  it("stops waiting for a sale that could not be recorded in ten minutes", async () => {
    await automaticSales();
    await readOnce();
    later(301);
    await answer((await claim()).read, page(["SOLD"]));
    await answer((await claim()).read, sold("SOLD"));
    await h.enqueue("card");
    expect((await claim()).changes).toBeNull();
    later(601);
    await answer((await claim()).read, page([]));
    expect((await claim()).changes).toEqual(["card"]);
  });

  it("reads the orders again before a change when automatic sales were off meanwhile", async () => {
    await automaticSales();
    await readOnce();
    await h.enqueue("card");
    // A copy sells on TCGplayer between these two, so the list read before them can't show it.
    await automaticSales(false);
    await automaticSales();
    const list = await claim();
    expect(list).toMatchObject({ changes: null, read: { newOrders: true } });
    await answer(list.read, page([]));
    expect((await claim()).changes).toEqual(["card"]);
  });

  it("starts the list again when automatic sales were turned off and on while it was read", async () => {
    await automaticSales();
    await readOnce();
    await h.enqueue("card");
    later(301);
    const list = await claim();
    await automaticSales(false);
    await automaticSales();
    await answer(list.read, page([]));
    const again = await claim();
    expect(again).toMatchObject({ changes: null, read: { newOrders: true, offset: 0 } });
    await answer(again.read, page([]));
    expect((await claim()).changes).toEqual(["card"]);
  });

  const read = async () =>
    (await h.db.query("SELECT new_orders_read FROM channel_order_history_scans")).rows[0]?.new_orders_read;

  it("does not count the list as read once a new pass forgets an order on it that was never read", async () => {
    await automaticSales();
    await readOnce();
    later(301);
    await answer((await claim()).read, page(["LOST"]));
    const detail = await claim();
    expect(detail.read).toMatchObject({ orderNumber: "LOST" });
    await answer(detail.read, { kind: "missing" });
    // The list itself was read to its end; only the roster still knows that one of its orders was not.
    expect(await read()).toBe(true);
    // The next pass over every order starts before the list is due again.
    await h.db.query(
      "UPDATE channel_order_history_scans SET due_at=$1,rescan_at=$1,new_orders_due_at=$1::timestamptz+interval '5 minutes'",
      [new Date()],
    );
    const pass = await claim();
    expect(pass.read).toMatchObject({ orderNumber: null, offset: 0 });
    expect(pass.read).not.toHaveProperty("newOrders");
    expect(await read()).toBe(false);
    await answer(pass.read, page([]));
    expect(await read()).toBe(false);
    later(301);
    const list = await claim();
    expect(list.read).toMatchObject({ newOrders: true });
    await answer(list.read, page([]));
    expect(await read()).toBe(true);
  });

  it("does not count a list that ends before its last order as read", async () => {
    await automaticSales();
    await readOnce();
    expect(await read()).toBe(true);
    later(301);
    await answer((await claim()).read, { kind: "page", seller, references: [], total: 3 });
    expect(await read()).toBe(false);
  });

  it("never waits with a listing that goes off sale", async () => {
    await automaticSales();
    await h.enqueue("gone", undefined, "delist");
    expect((await claim()).changes).toEqual(["gone"]);
  });

  it("changes nothing for a seller without automatic sales or a connector that does not read new orders", async () => {
    await h.enqueue("first");
    expect((await claim()).changes).toEqual(["first"]);
    await automaticSales();
    await h.enqueue("second");
    expect((await claim({ newOrders: undefined })).changes).toEqual(["second"]);
    await h.enqueue("third");
    expect((await claim({ history: undefined, newOrders: undefined })).changes).toEqual(["third"]);
  });
});
