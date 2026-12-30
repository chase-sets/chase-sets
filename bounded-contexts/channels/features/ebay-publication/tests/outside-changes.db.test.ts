import { describe, expect, it } from "vitest";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createEbayListingMatches, recordEbayLink } from "../../ebay-connection/api/listing-matches";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import type { Scan } from "../../ebay-connection/domain/listing-matches";
import { ebayVariation } from "../../ebay-connection/domain/sku";
import { context, fixture, owner } from "../../ebay-connection/tests/db-support";
import { choice, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import { forgetEbayOrders, startEbayListingSales } from "../../ebay-orders/read-model/store";
import { resolveChannelPublishableQuantity } from "../../listing-composition/read-model/queries";
import { createOutboundSyncRuntime } from "../../outbound-sync/api/runtime";
import type { ChannelReconciliationServices } from "../../reconciliation/domain/contracts";
import { readConnectionAttention } from "../../connection-attention/read-model/query";
import { accountScopedWorkerContext } from "../../../support/runtime-support/worker-jobs";
import { createEbayOutsideChanges } from "../api/outside-changes";
import { createEbayPublicationRuntime } from "../api/runtime";
import { fakeEbay } from "./fake-ebay";

const f = fixture("outside_changes");
const variation = ebayVariation("test");
const listingStream = "channels.channel-listing-channel-a";
const usd = (amountMinor: number) => ({ amountMinor, currency: "USD" });

/** A seller with one card for sale here and on eBay: listing 123, two for $15.00. */
async function shop({ enabled = true, delisted = false } = {}) {
  const db = f.db();
  await db.query(
    `TRUNCATE channels_channel_listing_links,channel_outbound_lanes,channels_inventory_item_facts,
     channels_listing_publication_facts,channels_connection_publication_settings CASCADE`,
  );
  const r = f.runtime();
  const { authorizationUrl } = await r.service.start(owner, true);
  const state = new URL(authorizationUrl).searchParams.get("state")!;
  const { connectionId } = await r.service.callback(owner, state, "synthetic-code", context());
  const target = { accountId: owner, connectionId };
  await createEbaySellerSetupRuntime({
    db,
    eventStore: r.eventStore,
    ebayConnection: r.service,
    read: setupRead,
    storageLocationAuthority: {
      resolve: async (location) => ({ ...location, revision: 1, status: "active" }),
    },
  }).select(target, choice(0), context());
  await db.query(
    `INSERT INTO channel_connections
     (connection_id,account_id,provider_key,environment,status,created_at,created_at_instant,projection_updated_at,last_stream_version)
     VALUES($1,$2,'ebay','sandbox','active','2026-12-22T00:00:00Z',now(),now(),1)`,
    [connectionId, owner],
  );
  await db.query(
    `INSERT INTO channels_inventory_item_facts
     (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
     VALUES ('item-a',$1,'printing','storage-1',2,now(),1)`,
    [owner],
  );
  await db.query(
    `INSERT INTO channels_listing_publication_facts
     (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,selected_options,
      selected_option_key,listing_status,item_title,item_subtitle,updated_at,listing_stream_version)
     VALUES ('listing-a',$1,'item-a','printing','15.00','USD',2,'[]','near-mint','active','Umbreon','Neo Discovery',now(),1)`,
    [owner],
  );
  const { rows: bindings } = await db.query<{ binding_id: string }>(
    "SELECT binding_id FROM channels_ebay_seller_bindings WHERE current_connection_id=$1",
    [connectionId],
  );
  const link = {
    connectionId,
    bindingId: bindings[0]!.binding_id,
    channelListingId: "channel-a",
    listingId: "listing-a",
    inventoryItemId: "item-a",
    externalListingId: "123",
    externalOfferId: "900",
    variation,
  };
  await recordEbayLink(r.eventStore, db, context(), link, false);
  const scan: Scan = {
    connectionId,
    bindingId: link.bindingId,
    setupGeneration: 1,
    heldItems: [],
    heldProducts: [],
    unidentified: false,
    assigned: [{ ...link, managed: true }],
    dismissed: [],
    proof: "a".repeat(64),
    legacy: "complete",
  };
  const scanStream = "channels.ebay-listing-scan-" + link.bindingId;
  await r.eventStore.appendToStream({
    streamId: scanStream,
    expectedVersion: "no_stream",
    context: context(),
    events: [{ eventType: "channels.ebay-listing-scan.completed", payload: scan }],
  });
  await startEbayListingSales(
    db,
    {
      ...link,
      accountId: owner,
      countedFrom: new Date(Date.now() - 86_400_000),
      salesFrom: new Date(Date.now() - 86_400_000),
      soldBefore: 0,
    },
    new Date().toISOString(),
  );
  await db.query(
    `INSERT INTO channels_channel_listing_links
     (connection_id,listing_id,channel_listing_id,external_listing_id,external_offer_id,publish_state,updated_at,last_stream_version)
     VALUES($1,'listing-a','channel-a','123','900','published',now(),1)`,
    [connectionId],
  );
  /** The seller's price or stock changes here, and the change reached eBay unless a test says otherwise. */
  async function wants(sequence: number, price: number | null, quantity = 2) {
    const listingRevision = 6 + sequence;
    const desiredStateHash = String(sequence).repeat(64);
    const payload = {
      connectionId,
      channelListingId: "channel-a",
      listingId: "listing-a",
      listingRevision,
      desiredStateSequence: sequence,
      desiredStateHash,
      ...(price === null
        ? {
            intent: "delist",
            delist: {
              channelListingId: "channel-a",
              listingRevision,
              lastPublishedPrice: usd(1500),
              lastPublishedQuantity: 2,
              delistReasons: ["listing-not-active"],
            },
          }
        : {
            intent: "update",
            draft: {
              channelListingId: "channel-a",
              listingRevision,
              title: "Umbreon",
              description: "synthetic",
              categoryKey: "category",
              conditionKey: "condition",
              price: usd(price),
              quantity,
              attributes: [],
            },
          }),
    };
    await r.eventStore.appendToStream({
      streamId: listingStream,
      expectedVersion: sequence - 1,
      context: context(),
      events: [{ eventType: "channels.channel-listing.desired-state-changed", payload }],
    });
    await db.query(
      `UPDATE channels_channel_listing_links SET last_desired_state_sequence=$1::bigint,last_desired_listing_revision=$2,
         last_desired_state_hash=$3,last_desired_intent=$4,last_desired_payload=$5::jsonb,publish_state=$6,last_stream_version=$1::bigint`,
      [
        sequence,
        listingRevision,
        desiredStateHash,
        payload.intent,
        JSON.stringify(payload),
        price === null ? "delisted" : "published",
      ],
    );
  }
  // The first event of the listing says that Chase Sets manages it.
  await wants(2, 1500);
  if (delisted) await wants(3, null);
  const ebay = fakeEbay(delisted ? { quantity: 0 } : {});
  const outboundSync = createOutboundSyncRuntime(
    { db, readAdditionalOutboundHold: async () => ({ held: false, sources: [] }) },
    { assertDelistDirective: () => undefined },
  );
  const service = createEbayOutsideChanges({
    db,
    eventStore: r.eventStore,
    ebayConnection: r.service,
    listingComposition: { resolveChannelPublishableQuantity: (input) => resolveChannelPublishableQuantity(db, input) },
    outboundSync,
    enabled,
    context: accountScopedWorkerContext,
    transport: ebay.transport,
  });
  const look = async () => {
    await db.query("UPDATE channels_ebay_listing_looks SET due_at=now()");
    return service.compareListings();
  };
  return {
    db,
    ...r,
    service,
    ebay,
    target,
    wants,
    look,
    /** Sends the delist as the outbound worker does, to an eBay that does not let a listing stay at zero. */
    endFromHere: async () => {
      ebay.set({ quantity: 2 });
      ebay.fail("change", { status: 400, body: { errors: [{ errorId: 25002 }] } });
      const { descriptors } = createEbayPublicationRuntime({
        db,
        ebayConnection: r.service,
        listingComposition: {
          resolveChannelPublishableQuantity: (input) => resolveChannelPublishableQuantity(db, input),
        },
        outboundSync,
        transport: ebay.transport,
      });
      const publication = descriptors[0]?.publication;
      if (!publication || !("delistListing" in publication)) throw new Error("eBay publication is missing");
      const sent = await publication.delistListing({
        operationId: "operation",
        connectionId,
        channelListingId: "channel-a",
        listingRevision: 9,
      });
      ebay.fail("change", null);
      return sent;
    },
    /** Two looks, which is what it takes before anyone is told. */
    lookTwice: async () => {
      await look();
      await look();
    },
    differences: async (reader = owner) => (await service.readDifferences({ accountId: reader, connectionId }))!,
    settle: (decision: "keep" | "restore", keys: readonly string[], seller = owner) =>
      service.settleDifferences({ connectionId, decision, keys }, seller),
    operations: async () =>
      (
        await db.query<{ operation_origin: string; status: string }>(
          "SELECT operation_origin,status FROM channel_outbound_operations ORDER BY enqueued_at,operation_id",
        )
      ).rows.map((row) => `${row.operation_origin} ${row.status}`),
    waits: async () =>
      (
        await db.query<{ minutes: number }>(
          "SELECT round(extract(epoch FROM due_at-now())/60)::int AS minutes FROM channels_ebay_listing_looks",
        )
      ).rows.map(({ minutes }) => minutes),
    scan: async () => (await readCompleteStream(r.eventStore, { streamId: scanStream })).at(-1)!.payload as Scan,
    lastEvent: async () => (await readCompleteStream(r.eventStore, { streamId: listingStream })).at(-1)!.eventType,
    order: (state: string) =>
      db.query(
        `INSERT INTO channels_ebay_order_lines (connection_id,order_id,line_item_id,account_id,external_listing_id,
           variation,quantity,unit_price_amount,sold_at,state,cancelled)
         VALUES($1,'order-1','1',$2,'123',$3,2,'15.00',now(),$4,false)
         ON CONFLICT(connection_id,order_id,line_item_id) DO UPDATE SET state=EXCLUDED.state`,
        [connectionId, owner, variation, state],
      ),
    startCheck: () =>
      createEbayListingMatches({
        db,
        eventStore: r.eventStore,
        ebayConnection: r.service,
        read: async () => ({ total: 0 }),
      }).listingMatches(target, { context: context(), value: { intent: "scan" } }),
  };
}

describe("a price or quantity someone changed on eBay", () => {
  it("is shown once two looks agree, with both sides and the listing to change here", async () => {
    const s = await shop();
    expect(await s.differences()).toMatchObject({ comparedAt: null, incomplete: true, total: 0 });
    expect(await s.look()).toBe(1);
    expect(await s.differences()).toMatchObject({ comparedAt: expect.any(String), incomplete: false, total: 0 });
    expect(await s.waits()).toEqual([360]);
    s.ebay.set({ price: "12.00" });
    await s.look();
    expect(await s.differences()).toMatchObject({ total: 0, rows: [] });
    expect(await s.waits()).toEqual([15]);
    await s.look();
    const { rows, total, providerKey } = await s.differences();
    expect({ total, providerKey }).toEqual({ total: 1, providerKey: "ebay" });
    expect(rows).toEqual([
      {
        key: expect.any(String),
        title: "Umbreon",
        detail: "Neo Discovery",
        currency: "USD",
        onChannel: { price: "12.00", quantity: 2 },
        inChaseSets: { price: "15.00", quantity: 2 },
        maybeSold: false,
        listingId: "listing-a",
      },
    ]);
    expect(await readConnectionAttention(s.db, { accountId: owner })).toMatchObject([
      {
        connectionId: s.target.connectionId,
        drift: { affectedListingCount: 1, hasMore: 0, observedAt: expect.any(String) },
      },
    ]);
    expect(await readConnectionAttention(s.db, { accountId: "acc_other" })).toEqual([]);
    // Reading never changes anything on eBay.
    expect(s.ebay.changes()).toEqual([]);
    expect(await s.operations()).toEqual([]);
    s.ebay.set({ price: "15.00" });
    await s.look();
    expect(await s.differences()).toMatchObject({ total: 0 });
    expect(await readConnectionAttention(s.db, { accountId: owner })).toEqual([]);
  });

  it("is not a sale eBay counted", async () => {
    const s = await shop();
    s.ebay.sell();
    await s.lookTwice();
    expect(await s.differences()).toMatchObject({ total: 0, incomplete: false });
  });

  it("is not an answer from eBay that leaves the quantity out", async () => {
    const s = await shop();
    s.ebay.set({ extra: { availableQuantity: undefined } });
    await s.lookTwice();
    expect(await s.differences()).toMatchObject({ comparedAt: null, incomplete: true, total: 0, rows: [] });
    expect(await s.waits()).toEqual([360]);
    s.ebay.set({ extra: {}, quantity: 0 });
    await s.lookTwice();
    expect((await s.differences()).rows).toMatchObject([{ onChannel: { quantity: 0 }, inChaseSets: { quantity: 2 } }]);
  });

  it("is also noticed on a listing Chase Sets took off sale", async () => {
    const s = await shop({ delisted: true });
    await s.lookTwice();
    expect(await s.differences()).toMatchObject({ total: 0 });
    s.ebay.set({ quantity: 3 });
    await s.lookTwice();
    const { rows } = await s.differences();
    expect(rows).toMatchObject([{ onChannel: { quantity: 3 }, inChaseSets: { quantity: 0 } }]);
    expect(await s.settle("restore", [rows[0]!.key])).toEqual({ settled: 1, changed: 0, sending: true });
    const { rows: queued } = await s.db.query("SELECT operation_kind,status FROM channel_outbound_operations");
    expect(queued).toEqual([{ operation_kind: "delist", status: "pending" }]);
  });

  it("stays on eBay when the seller keeps it, until either side changes again", async () => {
    const s = await shop();
    s.ebay.set({ price: "12.00" });
    await s.lookTwice();
    const [row] = (await s.differences()).rows;
    expect(await s.settle("keep", [row!.key])).toEqual({ settled: 1, changed: 0 });
    // The same answer again changes nothing and is no error.
    expect(await s.settle("keep", [row!.key])).toEqual({ settled: 1, changed: 0 });
    await s.lookTwice();
    expect(await s.differences()).toMatchObject({ total: 0, incomplete: false });
    expect(await s.operations()).toEqual([]);
    s.ebay.set({ price: "11.00" });
    await s.lookTwice();
    expect((await s.differences()).rows).toMatchObject([{ onChannel: { price: "11.00" } }]);
    expect(await s.settle("keep", [row!.key])).toEqual({ settled: 0, changed: 1 });
  });

  it("is replaced once when the seller wants Chase Sets' values back, and asked again if that did not help", async () => {
    const s = await shop();
    s.ebay.set({ price: "12.00", quantity: 5 });
    await s.lookTwice();
    const [row] = (await s.differences()).rows;
    expect(await s.settle("restore", [row!.key])).toEqual({ settled: 1, changed: 0, sending: true });
    expect(await s.settle("restore", [row!.key])).toEqual({ settled: 1, changed: 0, sending: true });
    expect(await s.operations()).toEqual(["reconciliation-repair pending"]);
    expect(await s.differences()).toMatchObject({ total: 0 });
    // What eBay shows says nothing while the change is on its way.
    const reads = s.ebay.calls.length;
    await s.look();
    expect(s.ebay.calls).toHaveLength(reads);
    expect(await s.waits()).toEqual([15]);
    await s.db.query("UPDATE channel_outbound_operations SET status='succeeded',terminal_at=now(),revision=revision+1");
    await s.look();
    expect(await s.differences()).toMatchObject({ total: 0 });
    await s.look();
    const [again] = (await s.differences()).rows;
    expect(again).toMatchObject({ onChannel: { price: "12.00", quantity: 5 } });
    expect(await s.settle("restore", [again!.key])).toEqual({ settled: 1, changed: 0, sending: true });
    expect(await s.operations()).toHaveLength(2);
  });

  it("refuses an answer to values that changed here since, and anyone else's", async () => {
    const s = await shop();
    s.ebay.set({ price: "12.00" });
    await s.lookTwice();
    const [row] = (await s.differences()).rows;
    expect(await s.service.readDifferences({ ...s.target, accountId: "acc_other" })).toBeNull();
    expect(await s.settle("restore", [row!.key], "acc_other")).toBeNull();
    await expect(s.settle("keep", [])).rejects.toMatchObject({ code: "invalid-command" });
    await expect(s.settle("keep", [row!.key, row!.key])).rejects.toMatchObject({ code: "invalid-command" });
    await s.wants(3, 1400);
    expect(await s.differences()).toMatchObject({ total: 0 });
    for (const decision of ["keep", "restore"] as const)
      expect(await s.settle(decision, [row!.key])).toEqual({ settled: 0, changed: 1 });
    expect(await s.operations()).toEqual([]);
  });
});

describe("a listing that ended on eBay", () => {
  it("is recorded as ended once two looks agree, shown until the seller has seen it, and never put back", async () => {
    const s = await shop();
    s.ebay.set({ status: "UNPUBLISHED", listingStatus: "ENDED" });
    await s.look();
    expect(await s.lastEvent()).toBe("channels.channel-listing.desired-state-changed");
    expect((await s.differences()).ended).toEqual({ total: 0, rows: [] });
    await s.look();
    expect(await s.lastEvent()).toBe("channels.channel-listing.existing-ended");
    const scan = await s.scan();
    expect(scan).toMatchObject({ assigned: [], heldItems: [] });
    expect(scan.proof).not.toBe("a".repeat(64));
    const { ended, rows } = await s.differences();
    expect(rows).toEqual([]);
    expect(ended).toEqual({
      total: 1,
      rows: [{ key: expect.any(String), title: "Umbreon", detail: "Neo Discovery", endedAt: expect.any(String) }],
    });
    expect(await s.look()).toBe(0);
    expect(s.ebay.changes()).toEqual([]);
    expect(await s.operations()).toEqual([]);
    expect(await readConnectionAttention(s.db, { accountId: owner })).toMatchObject([
      { drift: { affectedListingCount: 1, hasMore: 0 } },
    ]);
    const { key } = ended!.rows[0]!;
    expect(await s.settle("restore", [key])).toEqual({ settled: 0, changed: 1 });
    expect(await s.settle("keep", [key])).toEqual({ settled: 1, changed: 0 });
    expect((await s.differences()).ended).toEqual({ total: 0, rows: [] });
    expect(await readConnectionAttention(s.db, { accountId: owner })).toEqual([]);
  });

  it("is not one Chase Sets ended itself, until the item is for sale here again", async () => {
    const s = await shop({ delisted: true });
    // With stock left the listing stays up, and only a sold out one is ended.
    expect(await s.endFromHere()).toMatchObject({ kind: "rejected", code: "validation" });
    expect(s.ebay.offer).toMatchObject({ status: "PUBLISHED", quantity: 2 });
    await s.db.query("UPDATE channels_inventory_item_facts SET total_quantity=0");
    expect(await s.endFromHere()).toMatchObject({ kind: "succeeded" });
    await s.db.query("UPDATE channels_inventory_item_facts SET total_quantity=2");
    expect(s.ebay.offer).toMatchObject({ status: "UNPUBLISHED", listingStatus: "ENDED" });
    await s.lookTwice();
    expect(await s.lastEvent()).toBe("channels.channel-listing.desired-state-changed");
    expect((await s.scan()).assigned).toHaveLength(1);
    const { rows: sales } = await s.db.query("SELECT ended_at FROM channels_ebay_sale_links");
    expect(sales).toEqual([{ ended_at: null }]);
    expect(await s.differences()).toMatchObject({ total: 0, incomplete: false, ended: { total: 0 } });
    expect(await readConnectionAttention(s.db, { accountId: owner })).toEqual([]);
    // Stock is back, and eBay answered the change that there is no such listing.
    await s.wants(4, 1500);
    await s.db.query("UPDATE channels_channel_listing_links SET publish_state='failed',failure_reason='not-found'");
    await s.lookTwice();
    expect(await s.lastEvent()).toBe("channels.channel-listing.existing-ended");
    expect((await s.differences()).ended).toMatchObject({ total: 1 });
  });

  it("is noticed when the seller relists one that Chase Sets ended", async () => {
    const s = await shop({ delisted: true });
    await s.db.query("UPDATE channels_inventory_item_facts SET total_quantity=0");
    expect(await s.endFromHere()).toMatchObject({ kind: "succeeded" });
    await s.lookTwice();
    s.ebay.set({ status: "PUBLISHED", listingStatus: "ACTIVE", listingId: "456", quantity: 1 });
    await s.lookTwice();
    expect(await s.lastEvent()).toBe("channels.channel-listing.existing-ended");
    expect(await s.scan()).toMatchObject({ assigned: [], heldItems: ["item-a"] });
  });

  it("waits while its last sale has not been read", async () => {
    const s = await shop();
    s.ebay.set({ status: "UNPUBLISHED", listingStatus: "ENDED", quantity: 0, sold: 2 });
    await s.order("pending");
    await s.lookTwice();
    expect(await s.lastEvent()).toBe("channels.channel-listing.desired-state-changed");
    await s.order("recorded");
    await s.lookTwice();
    expect(await s.lastEvent()).toBe("channels.channel-listing.existing-ended");
  });

  it("keeps the card from being listed twice when it is up again under another number", async () => {
    const s = await shop();
    s.ebay.set({ listingId: "456" });
    await s.lookTwice();
    expect(await s.lastEvent()).toBe("channels.channel-listing.existing-ended");
    expect(await s.scan()).toMatchObject({ assigned: [], heldItems: ["item-a"] });
    expect(s.ebay.changes()).toEqual([]);
  });

  it("leaves it to a listing check that runs now", async () => {
    const s = await shop();
    s.ebay.set({ status: "UNPUBLISHED" });
    await s.startCheck();
    await s.lookTwice();
    expect(await s.lastEvent()).toBe("channels.channel-listing.desired-state-changed");
    expect(await s.waits()).toEqual([15]);
    await s.db.query("DELETE FROM channels_ebay_listing_checks");
    await s.look();
    expect(await s.lastEvent()).toBe("channels.channel-listing.existing-ended");
  });
});

describe("how often eBay is asked", () => {
  it("leaves the seller's listings alone for an hour when eBay asks for fewer calls", async () => {
    const s = await shop();
    s.ebay.fail("read", { status: 429 });
    await s.look();
    expect(await s.waits()).toEqual([60]);
    expect(await s.service.compareListings()).toBe(0);
    s.ebay.fail("read", { status: 503 });
    await s.look();
    expect(await s.waits()).toEqual([60]);
    expect(await s.differences()).toMatchObject({ comparedAt: null, incomplete: true });
  });

  it("asks nothing while it is off", async () => {
    const off = await shop({ enabled: false });
    expect(await off.look()).toBe(0);
    expect(await off.waits()).toEqual([]);
    expect(off.ebay.calls).toEqual([]);
  });

  it("asks nothing with access that cannot be used, or after a disconnect", async () => {
    const s = await shop();
    await f.damage(s.target.connectionId);
    expect(await s.look()).toBe(1);
    expect(s.ebay.calls).toEqual([]);
    expect(await s.waits()).toEqual([60]);
    await forgetEbayOrders(s.db, s.target.connectionId);
    expect(await s.waits()).toEqual([]);
  });

  it("leaves the listings of other channels to their own comparison", async () => {
    const s = await shop();
    const other = { rows: [], providerKey: "tcgplayer" };
    const reconciliation = {
      readListingDifferences: async () => other,
      settleListingDifferences: async () => ({ settled: 7, changed: 0 }),
    } as unknown as ChannelReconciliationServices;
    const both = s.service.withEbayDifferences(reconciliation);
    expect(await both.readListingDifferences(s.target)).toMatchObject({ providerKey: "ebay" });
    const elsewhere = { accountId: owner, connectionId: "tcgplayer-connection" };
    expect(await both.readListingDifferences(elsewhere)).toBe(other);
    expect(
      await both.settleListingDifferences(
        { connectionId: elsewhere.connectionId, decision: "keep", keys: ["key"] },
        context(),
      ),
    ).toEqual({ settled: 7, changed: 0 });
  });
});
