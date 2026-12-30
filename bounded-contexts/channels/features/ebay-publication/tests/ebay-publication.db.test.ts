import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { fixture, owner } from "../../ebay-connection/tests/db-support";
import { startEbayListingSales } from "../../ebay-orders/read-model/store";
import { createEbayPublicationRuntime } from "../api/runtime";
import {
  carryEbaySoldCounts,
  clearEbayStockCheck,
  readDueEbayStockChecks,
  readEbayListingStock,
  readManagedEbayListing,
  readStoppedEbayListings,
  recordEbaySoldCount,
} from "../read-model/store";

const f = fixture("publication");
const variation = createHash("sha256").update("test").digest("hex");
const day = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms);

/** One active eBay connection whose listing 123 sells "listing-a", and had sold four before. */
async function shop(managedFor = day) {
  const db = f.db();
  await db.query(
    `TRUNCATE channels_channel_listing_links,channel_outbound_lanes,channels_listing_publication_facts,
       channels_inventory_item_facts,channels_inventory_hold_facts CASCADE`,
  );
  const { connectionId } = await f.connect(f.runtime());
  await db.query(
    `INSERT INTO channel_connections
     (connection_id,account_id,provider_key,environment,status,created_at,created_at_instant,projection_updated_at,last_stream_version)
     VALUES($1,$2,'ebay','sandbox','active','2026-12-22T00:00:00Z',now(),now(),1)`,
    [connectionId, owner],
  );
  const target = { connectionId, channelListingId: "channel-a" };
  await db.query(
    `INSERT INTO channels_channel_listing_links
     (connection_id,listing_id,channel_listing_id,external_listing_id,external_offer_id,publish_state,updated_at,last_stream_version)
     VALUES($1,'listing-a','channel-a','123','900','published',now(),1)`,
    [connectionId],
  );
  await startEbayListingSales(
    db,
    {
      connectionId,
      accountId: owner,
      externalListingId: "123",
      variation,
      listingId: "listing-a",
      inventoryItemId: "item-a",
      countedFrom: ago(managedFor),
      salesFrom: ago(managedFor),
      soldBefore: 4,
    },
    new Date().toISOString(),
  );
  const listing = (await readManagedEbayListing(db, target))!;
  return {
    db,
    connectionId,
    target,
    listing,
    line: (orderId: string, state: string, changes: Readonly<Record<string, unknown>> = {}) => {
      const line = { variation, quantity: 1, sold_at: ago(1000), cancelled: false, checked_at: null, ...changes };
      return db.query(
        `INSERT INTO channels_ebay_order_lines (connection_id,order_id,line_item_id,account_id,external_listing_id,
           variation,quantity,unit_price_amount,sold_at,state,cancelled,checked_at)
         VALUES($1,$2,'1',$3,'123',$4,$5,'15.00',$6,$7,$8,$9)
         ON CONFLICT(connection_id,order_id,line_item_id) DO UPDATE SET state=EXCLUDED.state,checked_at=EXCLUDED.checked_at`,
        [
          connectionId,
          orderId,
          owner,
          line.variation,
          line.quantity,
          line.sold_at,
          state,
          line.cancelled,
          line.checked_at,
        ],
      );
    },
    link: async () =>
      (
        await db.query<{
          sold_base: number;
          unexplained: number | null;
          check_due_at: Date | null;
          sold_from: Date | null;
        }>("SELECT sold_base,unexplained,check_due_at,sold_from FROM channels_ebay_sale_links WHERE connection_id=$1", [
          connectionId,
        ])
      ).rows[0]!,
    stock: async (quantity: number) => {
      await db.query(
        `INSERT INTO channels_inventory_item_facts
         (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
         VALUES ('item-a',$1,'printing','storage-1',$2,now(),1)
         ON CONFLICT(item_id) DO UPDATE SET total_quantity=$2`,
        [owner, quantity],
      );
      await db.query(
        `INSERT INTO channels_listing_publication_facts
         (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,
          selected_options,selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
         VALUES ('listing-a',$1,'item-a','printing','15.00','USD',1,'[]','near-mint','active','Umbreon',now(),1)
         ON CONFLICT DO NOTHING`,
        [owner],
      );
    },
    hold: (holdId: string, status: string) =>
      db.query(
        `INSERT INTO channels_inventory_hold_facts(hold_id,item_id,quantity,status,updated_at,hold_stream_version)
         VALUES($1,'item-a',1,$2,now(),1) ON CONFLICT(hold_id) DO UPDATE SET status=$2`,
        [holdId, status],
      ),
    lane: (reason: string, blockedAt: Date) =>
      db.query(
        `INSERT INTO channel_outbound_lanes(connection_id,channel_listing_id,blocked_operation_id,blocked_reason,blocked_at)
         VALUES($1,'channel-a','operation-a',$2,$3)
         ON CONFLICT(connection_id,channel_listing_id) DO UPDATE SET blocked_reason=$2,blocked_at=$3`,
        [connectionId, reason, blockedAt],
      ),
  };
}

describe("eBay's sold count against the orders read", () => {
  it("holds a sale back from the moment eBay counts it until it left stock", async () => {
    const s = await shop();
    expect(await recordEbaySoldCount(s.db, s.listing, 4)).toEqual({ unread: 0, known: true });
    expect(await s.link()).toMatchObject({ sold_base: 4, unexplained: null, check_due_at: null });
    expect(await recordEbaySoldCount(s.db, s.listing, 5)).toEqual({ unread: 1, known: true });
    expect(await s.link()).toMatchObject({ unexplained: 1, check_due_at: expect.any(Date) });
    await s.line("sale", "pending");
    expect(await recordEbaySoldCount(s.db, s.listing, 5)).toEqual({ unread: 1, known: true });
    expect(await s.link()).toMatchObject({ unexplained: null, check_due_at: expect.any(Date) });
    await s.line("sale", "recorded");
    expect(await recordEbaySoldCount(s.db, s.listing, 5)).toEqual({ unread: 0, known: true });
    expect(await s.link()).toMatchObject({ sold_base: 4, check_due_at: null });
  });

  it("does not count a canceled sale, and holds back one it cannot place or the seller must answer", async () => {
    const s = await shop();
    await s.line("cancelled", "recorded", { cancelled: true });
    expect(await recordEbaySoldCount(s.db, s.listing, 4)).toEqual({ unread: 0, known: true });
    await s.line("unplaced", "refused", { variation: null });
    expect(await recordEbaySoldCount(s.db, s.listing, 5)).toEqual({ unread: 1, known: true });
    await s.line("before", "in-check", { sold_at: ago(2 * day) });
    expect(await recordEbaySoldCount(s.db, s.listing, 5)).toEqual({ unread: 2, known: true });
    await s.line("before", "in-check", { sold_at: ago(2 * day), checked_at: new Date() });
    expect(await recordEbaySoldCount(s.db, s.listing, 5)).toEqual({ unread: 1, known: true });
  });

  it("carries old sales forward before their order lines are deleted", async () => {
    const s = await shop(200 * day);
    await s.line("old", "recorded", { sold_at: ago(140 * day), quantity: 2 });
    await s.line("open", "unmapped", { sold_at: ago(130 * day) });
    await s.line("recent", "recorded", { sold_at: ago(10 * day) });
    const before = await recordEbaySoldCount(s.db, s.listing, 8);
    expect(before).toEqual({ unread: 1, known: true });
    await carryEbaySoldCounts(s.db);
    const carried = await s.link();
    expect(carried).toMatchObject({ sold_base: 7, sold_from: expect.any(Date) });
    expect(await recordEbaySoldCount(s.db, s.listing, 8)).toEqual(before);
    await carryEbaySoldCounts(s.db);
    expect(await s.link()).toMatchObject({ sold_base: 7, sold_from: carried.sold_from });
    await s.db.query("DELETE FROM channels_ebay_order_lines WHERE order_id='old'");
    expect(await recordEbaySoldCount(s.db, s.listing, 8)).toEqual(before);
    await s.line("open", "unmapped", { checked_at: new Date() });
    expect(await recordEbaySoldCount(s.db, s.listing, 8)).toEqual({ unread: 0, known: true });
  });

  it("starts over from eBay's count when a listing is managed again", async () => {
    const s = await shop();
    await s.line("earlier", "recorded", { sold_at: ago(3_600_000) });
    expect(await recordEbaySoldCount(s.db, s.listing, 5)).toEqual({ unread: 0, known: true });
    await s.db.query("UPDATE channels_ebay_sale_links SET ended_at=now()");
    const { connectionId, accountId, externalListingId, listingId } = s.listing;
    await startEbayListingSales(
      s.db,
      {
        connectionId,
        accountId,
        externalListingId,
        variation,
        listingId,
        inventoryItemId: "item-a",
        countedFrom: ago(60_000),
        salesFrom: ago(60_000),
        soldBefore: 5,
      },
      new Date().toISOString(),
    );
    // The earlier sale is part of the new starting count, so it is not subtracted a second time.
    expect(await recordEbaySoldCount(s.db, s.listing, 5)).toEqual({ unread: 0, known: true });
    expect(await recordEbaySoldCount(s.db, s.listing, 6)).toEqual({ unread: 1, known: true });
  });

  it("knows only listings the seller still manages", async () => {
    const s = await shop();
    expect(s.listing).toMatchObject({ externalListingId: "123", externalOfferId: "900", variation });
    await s.db.query("UPDATE channels_ebay_sale_links SET ended_at=now()");
    expect(await readManagedEbayListing(s.db, s.target)).toBeNull();
    expect(await recordEbaySoldCount(s.db, s.listing, 5)).toBeNull();
  });
});

describe("the stock behind a listing", () => {
  it("counts only what is in stock and not on hold", async () => {
    const s = await shop();
    const left = () => readEbayListingStock(s.db, s.listing);
    expect(await left()).toBe("unknown");
    await s.stock(1);
    expect(await left()).toBe("in-stock");
    await s.hold("hold-a", "active");
    expect(await left()).toBe("gone");
    await s.hold("hold-a", "released");
    expect(await left()).toBe("in-stock");
    await s.stock(0);
    expect(await left()).toBe("gone");
    await s.db.query("UPDATE channels_inventory_item_facts SET account_id='acc_other'");
    expect(await left()).toBe("unknown");
    await s.db.query("DELETE FROM channels_inventory_item_facts");
    expect(await left()).toBe("unknown");
  });

  it("is not decided by a pause, time away, the seller's settings or a share of the stock", async () => {
    const s = await shop();
    await s.stock(1);
    await s.db.query(
      "UPDATE channels_listing_publication_facts SET listing_status='paused',quantity_cap=0,price_amount=NULL",
    );
    expect(await readEbayListingStock(s.db, s.listing)).toBe("in-stock");
  });
});

describe("listings sent again without the seller asking", () => {
  it("sends one again when a sale held back is due for another look", async () => {
    const s = await shop();
    await recordEbaySoldCount(s.db, s.listing, 5);
    expect(await readDueEbayStockChecks(s.db, "sandbox")).toEqual([]);
    await s.db.query("UPDATE channels_ebay_sale_links SET check_due_at=now()-interval '1 second'");
    expect(await readDueEbayStockChecks(s.db, "production")).toEqual([]);
    const [due] = await readDueEbayStockChecks(s.db, "sandbox");
    expect(due).toMatchObject({ ...s.target, send: true });
    // A check set in the meantime is not lost.
    await recordEbaySoldCount(s.db, s.listing, 5);
    await clearEbayStockCheck(s.db, due!);
    expect((await s.link()).check_due_at).not.toBeNull();
    await s.db.query("UPDATE channels_ebay_sale_links SET check_due_at=now()-interval '1 second'");
    await s.db.query("UPDATE channels_channel_listing_links SET publish_state='delisted'");
    const [ended] = await readDueEbayStockChecks(s.db, "sandbox");
    expect(ended).toMatchObject({ send: false });
    await clearEbayStockCheck(s.db, ended!);
    expect((await s.link()).check_due_at).toBeNull();
  });

  it("tries a failed change again after a while, but not a listing eBay no longer has", async () => {
    const s = await shop();
    const stopped = () => readStoppedEbayListings(s.db, "sandbox");
    await s.lane("validation", ago(5 * 3_600_000));
    expect(await stopped()).toEqual([]);
    await s.lane("validation", ago(7 * 3_600_000));
    expect(await stopped()).toEqual([expect.objectContaining({ ...s.target, revision: 1, pending: false })]);
    await s.lane("outcome-unknown", ago(6 * 60_000));
    expect(await stopped()).toHaveLength(1);
    await s.lane("not-found", ago(day));
    expect(await stopped()).toEqual([]);
    await s.lane("validation", ago(day));
    await s.db.query("UPDATE channel_connections SET status='paused' WHERE connection_id=$1", [s.connectionId]);
    expect(await stopped()).toEqual([]);
  });

  it("clears what stopped a listing once, and keeps going past one that fails", async () => {
    const s = await shop();
    await s.lane("validation", ago(day));
    await recordEbaySoldCount(s.db, s.listing, 5);
    await s.db.query("UPDATE channels_ebay_sale_links SET check_due_at=now()-interval '1 second'");
    const clear = vi.fn().mockRejectedValueOnce(new Error("synthetic"));
    const runtime = createEbayPublicationRuntime({
      db: s.db,
      ebayConnection: { environment: "sandbox", withSellerSetupCredential: vi.fn() },
      listingComposition: { resolveChannelPublishableQuantity: vi.fn() },
      outboundSync: { clearOutboundOperationLane: clear, enqueueReconciliationRepair: vi.fn() },
    });
    await expect(runtime.resumeListings()).rejects.toThrow("synthetic");
    expect(clear).toHaveBeenCalledWith({ ...s.target, expectedRevision: 1 });
    expect((await s.link()).check_due_at).toBeNull();
    expect(await runtime.resumeListings()).toBe(1);
  });
});
