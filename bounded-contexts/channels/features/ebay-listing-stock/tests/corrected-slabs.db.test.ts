import { beforeEach, describe, expect, it } from "vitest";
import { fixture, owner } from "../../ebay-connection/tests/db-support";
import { createEbayCardOriginAuthority } from "../../ebay-card-origins/api/runtime";
import { recordOriginReading, rememberCardsOfConnection } from "../../ebay-card-origins/read-model/store";
import { createSlabCorrectionChannelPort } from "../read-model/corrected-slabs";

const f = fixture("corrected_slabs");
const connectionId = "chn_shop";
const ebayListing = "110000000001";
const card = { accountId: owner, itemId: "inv_old", withdrawnListingIds: ["lst_old"] };

describe("where else a graded card is for sale", () => {
  const port = () => createSlabCorrectionChannelPort(f.db());
  const query = (sql: string, values: readonly unknown[] = []) => f.db().query(sql, [...values]);

  /** One of the card's listings here as Channels knows it. */
  const listing = (status: string, listingId = "lst_old", accountId = owner) =>
    query(
      `INSERT INTO channels_listing_publication_facts (listing_id,account_id,inventory_item_id,catalog_item_id,quantity_cap,
         selected_options,selected_option_key,listing_status,updated_at,listing_stream_version)
       VALUES ($1,$3,'inv_old','cat_1',1,'[]','',$2,now(),1)
       ON CONFLICT (listing_id) DO UPDATE SET listing_status=$2`,
      [listingId, status, accountId],
    );
  const link = (publishState: string, change: { external?: string | null } = {}) =>
    query(
      `INSERT INTO channels_channel_listing_links (connection_id,listing_id,channel_listing_id,external_listing_id,
         last_desired_intent,publish_state,updated_at,last_stream_version)
       VALUES ($1,'lst_old','chl_old',$2,$3,$4,now(),1)
       ON CONFLICT (connection_id,listing_id) DO UPDATE SET external_listing_id=$2,publish_state=$4`,
      [connectionId, change.external === undefined ? ebayListing : change.external, "delist", publishState],
    );
  const managed = async () => (await port().readChannels(card)).managed;
  const added = (listingId: string, accountId: string, itemId: string) =>
    query(
      `INSERT INTO channels_ebay_listing_stock (connection_id,listing_id,account_id,listing,catalog_item_id,grade_id,
         storage_location_id,status,item_id,draft_id,position) VALUES ($1,$2,$3,'{}','cat_1','opt_1','loc_1','added',$4,'lst_old',1)`,
      [connectionId, listingId, accountId, itemId],
    );
  const saleLink = (variation: string) =>
    query(
      `INSERT INTO channels_ebay_sale_links (connection_id,external_listing_id,variation,account_id,listing_id,inventory_item_id,
         counted_from,sales_from) VALUES ($1,$2,$3,$4,'lst_old','inv_old',now(),now())`,
      [connectionId, ebayListing, variation, owner],
    );
  const rows = async (sql: string) => (await query(sql)).rows.map((row) => Object.values(row));
  const move = (...earlierItemIds: string[]) =>
    port().moveAddedListing({ accountId: owner, itemId: "inv_new", earlierItemIds });
  const prepare = () => port().prepareItem({ accountId: owner, fromItemId: "inv_old", toItemId: "inv_new" });
  const mayGoOnSale = (inventoryItemId: string) =>
    createEbayCardOriginAuthority(f.db()).mayGoOnSale({ accountId: owner, inventoryItemId });

  beforeEach(async () => {
    await query("TRUNCATE channels_listing_publication_facts,channels_channel_listing_links,channel_outbound_lanes");
    await query(
      `INSERT INTO channel_connections (connection_id,account_id,provider_key,environment,status,created_at,
         created_at_instant,projection_updated_at,last_stream_version)
       VALUES ($1,$2,'ebay','sandbox','active','2026-12-01T00:00:00Z',now(),now(),1)`,
      [connectionId, owner],
    );
    await listing("withdrawn");
  });

  it("waits for every listing Chase Sets put up, until it is off sale or the channel is disconnected", async () => {
    expect(await managed()).toBe(false);
    for (const state of ["pending", "published", "failed", "blocked"]) {
      await link(state);
      expect(await managed()).toBe(true);
    }
    // Also before the caller knows the listing: the card's own listings are looked up.
    expect((await port().readChannels({ ...card, withdrawnListingIds: [] })).managed).toBe(true);
    await link("delisted");
    expect(await managed()).toBe(false);
    // A product link that never put the card up for sale.
    await link("pending", { external: null });
    expect(await managed()).toBe(false);
    await link("published");
    await query("UPDATE channel_connections SET status='disconnected'");
    expect(await managed()).toBe(false);
  });

  it("waits while a change is on its way, or nobody knows whether the channel got it", async () => {
    await link("pending", { external: null });
    const operation = (kind: string, status: string) =>
      query(
        `INSERT INTO channel_outbound_operations (operation_id,connection_id,channel_listing_id,listing_id,operation_kind,
           listing_revision,source_desired_state_sequence,payload,payload_digest,status,revision,next_attempt_at,source_event_id,
           source_stream_id,source_stream_version,source_global_position,source_desired_state_hash,source_occurred_at,enqueued_at)
         VALUES ('op_1',$1,'chl_old','lst_old',$2,1,1,'{}',repeat('a',64),$3,1,now(),'evt_1','s',1,1,repeat('b',64),now(),now())
         ON CONFLICT (operation_id) DO UPDATE SET operation_kind=$2,status=$3`,
        [connectionId, kind, status],
      );
    await operation("publish", "pending");
    expect(await managed()).toBe(true);
    await operation("delist", "pending");
    expect(await managed()).toBe(false);
    await query(
      `INSERT INTO channel_outbound_lanes (connection_id,channel_listing_id,blocked_operation_id,blocked_reason,blocked_at)
       VALUES ($1,'chl_old','op_1','outcome-unknown',now())`,
      [connectionId],
    );
    expect(await managed()).toBe(true);
  });

  it("waits for a new eBay listing once a worker has it", async () => {
    await query(
      `INSERT INTO channels_ebay_new_listings (connection_id,listing_id,account_id,photos,context,due_at)
       VALUES ($1,'lst_old',$2,'[]','{}',now())`,
      [connectionId, owner],
    );
    expect(await managed()).toBe(false);
    await query("UPDATE channels_ebay_new_listings SET lease_id=gen_random_uuid()");
    expect(await managed()).toBe(true);
    await query("UPDATE channels_ebay_new_listings SET lease_id=NULL,publishing_at=now()");
    expect(await managed()).toBe(true);
    await query("UPDATE channels_ebay_new_listings SET due_at=NULL,publishing_at=NULL,reason='refused'");
    expect(await managed()).toBe(false);
  });

  it("says when it has not heard of a withdrawal", async () => {
    const knows = async (...withdrawnListingIds: string[]) =>
      (await port().readChannels({ ...card, withdrawnListingIds })).knowsWithdrawn;
    expect(await knows()).toBe(true);
    expect(await knows("lst_old")).toBe(true);
    expect(await knows("lst_old", "lst_unheard")).toBe(false);
    await listing("active");
    expect(await knows("lst_old")).toBe(false);
  });

  it("gives the seller's own eBay listing to the corrected item, again without harm, and leaves others alone", async () => {
    await added(ebayListing, owner, "inv_old");
    await added("110000000002", owner, "inv_other");
    await added("110000000003", "acc_other", "inv_old");
    await saleLink("added");
    for (const listingId of [ebayListing, "110000000002"])
      await query(
        `INSERT INTO channels_ebay_listing_photos (connection_id,listing_id,account_id,authority,status)
         VALUES ($1,$2,$3,'{}','done')`,
        [connectionId, listingId, owner],
      );
    expect(await port().readChannels(card)).toMatchObject({ ownListing: true, managed: false });

    const past = { accountId: owner, earlierItemIds: ["inv_between", "inv_old"] };
    expect(await port().readEarlierItems(past)).toEqual({ behind: true });
    for (let time = 0; time < 2; time += 1) expect(await move("inv_between", "inv_old")).toEqual({ behind: false });
    expect(await port().readEarlierItems(past)).toEqual({ behind: false });
    expect(await rows("SELECT listing_id,item_id FROM channels_ebay_listing_stock ORDER BY listing_id")).toEqual([
      [ebayListing, "inv_new"],
      ["110000000002", "inv_other"],
      ["110000000003", "inv_old"],
    ]);
    expect(await rows("SELECT inventory_item_id FROM channels_ebay_sale_links")).toEqual([["inv_new"]]);
    expect(await rows("SELECT listing_id FROM channels_ebay_listing_photos")).toEqual([["110000000002"]]);
    expect(await port().readChannels(card)).toMatchObject({ ownListing: false });
    expect(await port().readChannels({ ...card, itemId: "inv_new" })).toMatchObject({ ownListing: true });
  });

  const bind = () =>
    query(
      `INSERT INTO channels_ebay_seller_bindings (binding_id,account_id,environment,subject_fingerprint,subject_key_id,iv,
         ciphertext,tag,current_connection_id,capabilities)
       VALUES ('ebs_shop',$1,'sandbox','v1:ebay-subject-root-v1:' || repeat('a',64),'key',decode(repeat('00',12),'hex'),
         '\\x00',decode(repeat('00',16),'hex'),$2,'[]')`,
      [owner, connectionId],
    );

  it("does not wait for a managed eBay listing, and keeps every later item off sale until it is over", async () => {
    await bind();
    await saleLink("sku");
    // Right after it was made its link is not known here. Later it is, whatever became of changes to it.
    expect(await port().readChannels(card)).toMatchObject({ managed: false, listed: true });
    await prepare();
    await port().prepareItem({ accountId: owner, fromItemId: "inv_new", toItemId: "inv_newer" });
    for (const state of ["blocked", "published", "failed"]) {
      await link(state);
      expect(await port().readChannels(card)).toMatchObject({ managed: false, listed: true });
      for (const item of ["inv_new", "inv_newer"]) expect(await mayGoOnSale(item)).toBe(false);
    }
    await link("delisted");
    for (const item of ["inv_new", "inv_newer"]) expect(await mayGoOnSale(item)).toBe(true);
    await link("blocked");
    expect(await mayGoOnSale("inv_new")).toBe(false);
    await query("UPDATE channels_ebay_sale_links SET ended_at=now()");
    expect(await mayGoOnSale("inv_new")).toBe(true);
    expect(await port().readChannels(card)).toMatchObject({ listed: false });
  });

  it("counts the managed listing before an answer about an earlier one, through checks and a disconnect", async () => {
    await bind();
    await query(
      `INSERT INTO channels_ebay_card_origins (account_id,item_id,binding_id,external_listing_id,added_at,confirmed_at)
       VALUES ($1,'inv_old','ebs_shop','110000000009',now()-interval '2 days',now()-interval '1 day')`,
      [owner],
    );
    await saleLink("sku");
    await link("blocked");
    await prepare();
    expect(await mayGoOnSale("inv_old")).toBe(true);
    expect(await mayGoOnSale("inv_new")).toBe(false);
    await link("delisted");
    expect(await mayGoOnSale("inv_new")).toBe(true);
    // A check that no longer finds it, and a disconnect, don't make it a card that may have sold unseen.
    const later = new Date(Date.now() + 60_000);
    await recordOriginReading(f.db(), "ebs_shop", { live: [], unclear: [] }, later);
    await rememberCardsOfConnection(f.db(), connectionId);
    const state =
      "SELECT missing_at IS NULL,managed_at IS NOT NULL FROM channels_ebay_card_origins WHERE item_id='inv_new'";
    expect(await rows(state)).toEqual([[true, true]]);
  });

  it("leaves an eBay listing that Chase Sets came to manage with the item it sold", async () => {
    await bind();
    await added(ebayListing, owner, "inv_old");
    await saleLink("sku");
    await link("delisted");
    expect(await port().readChannels(card)).toMatchObject({ managed: false, listed: true, ownListing: false });
    await prepare();
    await move("inv_old");
    expect(await rows("SELECT item_id FROM channels_ebay_listing_stock")).toEqual([["inv_old"]]);
    expect(await mayGoOnSale("inv_new")).toBe(true);
  });

  it("keeps the new item off sale like the old one from before it exists", async () => {
    await bind();
    await added(ebayListing, owner, "inv_old");
    expect(await mayGoOnSale("inv_new")).toBe(true);
    for (let time = 0; time < 2; time += 1) await prepare();
    expect(await mayGoOnSale("inv_new")).toBe(false);
    expect(await rows("SELECT item_id,external_listing_id FROM channels_ebay_card_origins ORDER BY item_id")).toEqual([
      ["inv_new", ebayListing],
      ["inv_old", ebayListing],
    ]);
    // The seller said the card is still there, and that answer stays.
    await query("DELETE FROM channels_ebay_card_origins WHERE item_id='inv_new'");
    await query(
      "UPDATE channels_ebay_card_origins SET missing_at=now(),confirmed_at=now(),hold_ids=ARRAY[gen_random_uuid()]",
    );
    await prepare();
    expect(await mayGoOnSale("inv_new")).toBe(true);
    expect(await rows("SELECT cardinality(hold_ids) FROM channels_ebay_card_origins WHERE item_id='inv_new'")).toEqual([
      [0],
    ]);
  });

  it("leaves a sale that is being recorded with the item it began with", async () => {
    await added(ebayListing, owner, "inv_old");
    await saleLink("added");
    await query(
      `INSERT INTO channels_ebay_order_lines (connection_id,order_id,line_item_id,account_id,external_listing_id,variation,
         quantity,unit_price_amount,sold_at,state) VALUES ($1,'order','line',$2,$3,'added',1,'10.00',now(),'pending')`,
      [connectionId, owner, ebayListing],
    );
    for (const state of ["pending", "recording", "unmapped"]) {
      await query("UPDATE channels_ebay_order_lines SET state=$1", [state]);
      expect(await move("inv_old")).toEqual({ behind: true });
      expect(await rows("SELECT inventory_item_id FROM channels_ebay_sale_links")).toEqual([["inv_old"]]);
    }
    await query("UPDATE channels_ebay_order_lines SET state='recorded'");
    expect(await move("inv_old")).toEqual({ behind: false });
    expect(await rows("SELECT inventory_item_id FROM channels_ebay_sale_links")).toEqual([["inv_new"]]);
  });
});
