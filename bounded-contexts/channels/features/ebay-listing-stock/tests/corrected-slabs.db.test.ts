import { beforeEach, describe, expect, it } from "vitest";
import { fixture, owner } from "../../ebay-connection/tests/db-support";
import { createEbayCardOriginAuthority } from "../../ebay-card-origins/api/runtime";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { createSlabCorrectionChannelPort } from "../read-model/corrected-slabs";

const f = fixture("corrected_slabs");
const connectionId = "chn_shop";
const ebayListing = "110000000001";
const card = { accountId: owner, itemId: "inv_old", certificationNumbers: ["12345678"] };

describe("where else a graded card is for sale", () => {
  const port = () => createSlabCorrectionChannelPort(f.db());
  const query = (sql: string, values: readonly unknown[] = []) => f.db().query(sql, [...values]);
  const rows = async (sql: string) => (await query(sql)).rows.map((row) => Object.values(row));
  const refusal = async () => (await port().readChannels(card)).refusal;
  const prepare = (withdrawnListingIds = ["lst_old"], certificationNumbers = card.certificationNumbers) =>
    port().prepareItem({
      accountId: owner,
      fromItemId: "inv_old",
      toItemId: "inv_new",
      certificationNumbers,
      withdrawnListingIds,
    });
  const move = (...earlierItemIds: string[]) =>
    port().moveAddedListing({ accountId: owner, itemId: "inv_new", earlierItemIds });
  const mayGoOnSale = (inventoryItemId: string) =>
    createEbayCardOriginAuthority(f.db()).mayGoOnSale({ accountId: owner, inventoryItemId });

  /** One of the card's listings here as Channels knows it. */
  const listing = (status: string, listingId = "lst_old", accountId = owner) =>
    query(
      `INSERT INTO channels_listing_publication_facts (listing_id,account_id,inventory_item_id,catalog_item_id,quantity_cap,
         selected_options,selected_option_key,listing_status,updated_at,listing_stream_version)
       VALUES ($1,$3,'inv_old','cat_1',1,'[]','',$2,now(),1)
       ON CONFLICT (listing_id) DO UPDATE SET listing_status=$2`,
      [listingId, status, accountId],
    );
  const connection = (id: string, provider: string) =>
    query(
      `INSERT INTO channel_connections (connection_id,account_id,provider_key,environment,status,created_at,
         created_at_instant,projection_updated_at,last_stream_version)
       VALUES ($1,$2,$3,'sandbox','active','2026-12-01T00:00:00Z',now(),now(),1)`,
      [id, owner, provider],
    );
  const link = (publishState: string, external: string | null = ebayListing, connected = connectionId) =>
    query(
      `INSERT INTO channels_channel_listing_links (connection_id,listing_id,channel_listing_id,external_listing_id,
         last_desired_intent,publish_state,updated_at,last_stream_version)
       VALUES ($1,'lst_old','chl_' || $1,$2,'publish',$3,now()-interval '30 minutes',1)
       ON CONFLICT (connection_id,listing_id) DO UPDATE SET external_listing_id=$2,publish_state=$3`,
      [connected, external, publishState],
    );
  const added = (listingId = ebayListing, accountId = owner, itemId = "inv_old") =>
    query(
      `INSERT INTO channels_ebay_listing_stock (connection_id,listing_id,account_id,listing,catalog_item_id,grade_id,
         storage_location_id,status,item_id,draft_id,position) VALUES ($1,$2,$3,'{}','cat_1','opt_1','loc_1','added',$4,'lst_old',1)`,
      [connectionId, listingId, accountId, itemId],
    );
  /** What the last listing check knew of the eBay listing the card was added from. */
  const origin = (change: { seen?: number; missing?: number; confirmed?: number } = {}) => {
    const ago = (minutes?: number) => (minutes === undefined ? null : new Date(Date.now() - minutes * 60_000));
    return query(
      `INSERT INTO channels_ebay_card_origins (account_id,item_id,binding_id,external_listing_id,added_at,seen_at,missing_at,confirmed_at)
       VALUES ($1,'inv_old','ebs_shop',$2,now()-interval '2 days',$3,$4,$5)
       ON CONFLICT (account_id,item_id) DO UPDATE SET seen_at=$3,missing_at=$4,confirmed_at=$5`,
      [owner, ebayListing, ago(change.seen), ago(change.missing), ago(change.confirmed)],
    );
  };
  /** A listing that the last check still has as this card's. */
  const assigned = (externalListingId = ebayListing) => ({
    connectionId,
    externalListingId,
    variation: "sku",
    inventoryItemId: "inv_old",
  });
  const saleLink = (variation: string) =>
    query(
      `INSERT INTO channels_ebay_sale_links (connection_id,external_listing_id,variation,account_id,listing_id,inventory_item_id,
         counted_from,sales_from) VALUES ($1,$2,$3,$4,'lst_old','inv_old',now(),now())`,
      [connectionId, ebayListing, variation, owner],
    );
  const orderLine = (state: string) =>
    query(
      `INSERT INTO channels_ebay_order_lines (connection_id,order_id,line_item_id,account_id,external_listing_id,variation,
         quantity,unit_price_amount,sold_at,state) VALUES ($1,'order','line',$4,$2,'added',1,'10.00',now(),$3)
       ON CONFLICT (connection_id,order_id,line_item_id) DO UPDATE SET state=$3`,
      [connectionId, ebayListing, state, owner],
    );
  /** A listing check that began this many minutes ago, the items it held, and the listings it showed. */
  const check = async (
    minutes: number,
    held: readonly string[] = [],
    change: {
      state?: string;
      legacy?: string;
      failed?: true;
      rows?: object[];
      outside?: object[];
      assigned?: Record<string, string>[];
    } = {},
  ) => {
    await query(
      `INSERT INTO channels_ebay_listing_checks (binding_id,account_id,connection_id,fence,state,deadline_at,result)
       VALUES ('ebs_shop',$1,$2,'fence',$3,now()-make_interval(mins => $4)+interval '15 minutes',$5)
       ON CONFLICT (binding_id) DO UPDATE SET state=EXCLUDED.state,deadline_at=EXCLUDED.deadline_at,result=EXCLUDED.result`,
      [
        owner,
        connectionId,
        change.state ?? "complete",
        minutes,
        JSON.stringify({
          rows: change.rows ?? [],
          legacy: { census: change.legacy ?? "complete", rows: change.outside ?? [] },
          ...(change.failed ? { state: "failed", reason: "incomplete" } : {}),
        }),
      ],
    );
    const streamId = "channels.ebay-listing-scan-ebs_shop";
    const store = createPostgresEventStore({ pool: f.db() });
    await store.appendToStream({
      streamId,
      expectedVersion: (await store.readStream({ streamId })).length || "no_stream",
      context: {
        tenantId: "tnt_shop" as never,
        audit: { performedByUserId: "usr_shop" as never, forAccountId: owner as never },
      },
      events: [
        {
          eventType: "channels.ebay-listing-scan.completed",
          payload: {
            connectionId,
            legacy: change.legacy ?? "complete",
            heldItems: [...held],
            assigned: change.assigned ?? [],
          },
        },
      ],
    });
  };

  beforeEach(async () => {
    await query(`TRUNCATE channels_listing_publication_facts,channels_channel_listing_links,channel_outbound_lanes,channel_outbound_operations,
      channels_ebay_new_listings,channels_ebay_listing_photos,channels_ebay_order_reads,
      channels_ebay_listing_stock,channels_ebay_card_origins,channels_ebay_sale_links,channels_ebay_order_lines CASCADE`);
    await connection(connectionId, "ebay");
    await query(
      `INSERT INTO channels_ebay_seller_bindings (binding_id,account_id,environment,subject_fingerprint,subject_key_id,iv,
         ciphertext,tag,current_connection_id,credential_reference,capabilities)
       VALUES ('ebs_shop',$1,'sandbox','v1:ebay-subject-root-v1:' || repeat('a',64),'key',decode(repeat('00',12),'hex'),
         '\\x00',decode(repeat('00',16),'hex'),$2,'ref_shop','[]')`,
      [owner, connectionId],
    );
    await listing("withdrawn");
  });

  it("lets a card go that no channel has, also another seller's listing of it or an unfinished link aside", async () => {
    expect(await port().readChannels(card)).toEqual({ refusal: null, ownListing: false, ebayConnectionId: null });
    await added(ebayListing, "acc_other", "inv_old");
    await link("pending", null);
    expect(await port().readChannels(card)).toEqual({ refusal: null, ownListing: false, ebayConnectionId: null });
    expect(await prepare()).toBeNull();
    expect(await mayGoOnSale("inv_new")).toBe(true);
  });

  it("refuses while another channel sells it, until that is off sale or disconnected", async () => {
    await connection("chn_tcg", "tcgplayer");
    for (const state of ["pending", "published", "failed", "blocked"]) {
      await link(state, "tcg-1", "chn_tcg");
      expect(await refusal()).toBe("channel");
    }
    expect(await prepare()).toBe("channel");
    await link("delisted", "tcg-1", "chn_tcg");
    expect(await refusal()).toBeNull();
    await link("published", "tcg-1", "chn_tcg");
    await query("UPDATE channel_connections SET status='disconnected' WHERE connection_id='chn_tcg'");
    expect(await refusal()).toBeNull();
  });

  it("refuses while a change is on its way, or nobody knows whether the channel got it", async () => {
    await link("pending", null);
    const operation = (kind: string, status: string) =>
      query(
        `INSERT INTO channel_outbound_operations (operation_id,connection_id,channel_listing_id,listing_id,operation_kind,
           listing_revision,source_desired_state_sequence,payload,payload_digest,status,revision,next_attempt_at,source_event_id,
           source_stream_id,source_stream_version,source_global_position,source_desired_state_hash,source_occurred_at,enqueued_at,
           attempt_id,claimant_kind,claim_owner_id,claimed_until)
         VALUES ('op_1',$1,'chl_' || $1,'lst_old',$2,1,1,'{}',repeat('a',64),$3,1,now(),'evt_1','s',1,1,repeat('b',64),now(),now(),'att_1','inline','worker',now())
         ON CONFLICT (operation_id) DO UPDATE SET operation_kind=$2,status=$3`,
        [connectionId, kind, status],
      );
    for (const kind of ["publish", "delist"])
      for (const status of ["pending", "in-flight"]) {
        await operation(kind, status);
        expect(await refusal()).toBe("unconfirmed");
      }
    await query("DELETE FROM channel_outbound_operations");
    expect(await refusal()).toBeNull();
    await query(
      `INSERT INTO channel_outbound_lanes (connection_id,channel_listing_id,blocked_operation_id,blocked_reason,blocked_at)
       VALUES ($1,'chl_' || $1,'op_1','outcome-unknown',now())`,
      [connectionId],
    );
    expect(await refusal()).toBe("unconfirmed");
  });

  it("refuses for a new eBay listing once a worker has it", async () => {
    await query(
      `INSERT INTO channels_ebay_new_listings (connection_id,listing_id,account_id,photos,context,due_at)
       VALUES ($1,'lst_old',$2,'[]','{}',now())`,
      [connectionId, owner],
    );
    expect(await refusal()).toBeNull();
    for (const held of ["lease_id=gen_random_uuid()", "lease_id=NULL,publishing_at=now()"]) {
      await query("UPDATE channels_ebay_new_listings SET " + held);
      expect(await refusal()).toBe("unconfirmed");
    }
    await query("UPDATE channels_ebay_new_listings SET due_at=NULL,publishing_at=NULL,reason='refused'");
    expect(await refusal()).toBeNull();
  });

  it("refuses until the channels have heard that its listing here ended", async () => {
    await listing("active");
    expect(await refusal()).toBeNull();
    expect(await prepare()).toBe("unconfirmed");
    expect(await prepare(["lst_unheard"])).toBe("unconfirmed");
    expect(await rows("SELECT item_id FROM channels_ebay_card_origins")).toEqual([]);
    await listing("withdrawn");
    expect(await prepare()).toBeNull();
  });

  it("refuses for a managed eBay listing until a whole reading after its end finds the card nowhere", async () => {
    await saleLink("sku");
    await link("published");
    await check(1);
    expect(await refusal()).toBe("ebay-managed");
    // The link alone, and the sale link alone, say so too.
    await link("blocked", null);
    expect(await refusal()).toBe("ebay-managed");
    await query("UPDATE channels_ebay_sale_links SET ended_at=now()-interval '20 minutes'");
    await link("published");
    expect(await refusal()).toBe("ebay-managed");
    await link("blocked", null);
    expect(await refusal()).toBeNull();
    for (const [minutes, change, why] of [
      [30, {}, "ebay-unclear"],
      [61, {}, "ebay-unread"],
      [61, { state: "failed" }, "ebay-unread"],
      [1, { state: "failed" }, "ebay-unclear"],
      [1, { legacy: "deferred" }, "ebay-unclear"],
      // A confirmation that failed keeps the earlier list beside it.
      [1, { failed: true }, "ebay-unclear"],
    ] as const) {
      await check(minutes, [], change);
      expect(await refusal()).toBe(why);
    }
    await check(1, [], { state: "checking" });
    expect(await refusal()).toBe("unconfirmed");
    // It is up again under another number, which Chase Sets does not manage.
    await check(1, ["inv_old"]);
    expect(await refusal()).toBe("ebay-live");
    expect(await prepare()).toBe("ebay-live");
    await check(1, ["inv_other"]);
    expect(await prepare()).toBeNull();
  });

  it("counts a listing on eBay as the card's unless the reading rules that out", async () => {
    await saleLink("sku");
    await query("UPDATE channels_ebay_sale_links SET ended_at=now()-interval '20 minutes'");
    const answer = async (change: Parameters<typeof check>[2], numbers = card.certificationNumbers) => {
      await check(1, [], change);
      const read = (await port().readChannels({ ...card, certificationNumbers: numbers })).refusal;
      expect(await prepare(["lst_old"], numbers)).toBe(read);
      return read;
    };
    const offer = (row: object) => ({
      rows: [{ certificate: null, quantity: 1, status: "unknown", leaveKey: null, ...row }],
    });
    const outside = (row: object) => ({
      outside: [{ certificate: null, quantity: 1, match: "unknown", blocker: "unmatched", ...row }],
    });
    for (const change of [
      // Listed again with its number, whatever the seller answered about it.
      offer({ certificate: "12345678", status: "unmatched" }),
      outside({ certificate: "12345678", match: "unmatched" }),
      // Nothing says which card these are.
      offer({}),
      offer({ status: "unsupported" }),
      offer({ certificate: "N/A" }),
      offer({ status: "unmatched", leaveKey: "ask" }),
      outside({}),
      outside({ match: "missing" }),
      outside({ match: "matched", blocker: "stock" }),
      { assigned: [assigned("110000000009")] },
    ])
      expect(await answer(change), JSON.stringify(change)).toBe("ebay-live");
    for (const change of [
      offer({ certificate: "87654321" }),
      offer({ certificate: "12345678", ended: true }),
      offer({ status: "managed" }),
      offer({ status: "unmatched" }),
      outside({ match: "unmatched" }),
      outside({ match: "matched", blocker: null }),
      // The listing that ended can still be the one the last answer was about.
      { assigned: [assigned()] },
    ])
      expect(await answer(change), JSON.stringify(change)).toBeNull();
    // The number it is about to get is as good as the one it has. Without any, every listing nobody knows can be it.
    expect(await answer(offer({ certificate: "87654321" }), ["12345678", "# 8765 4321"])).toBe("ebay-live");
    expect(await answer(offer({ certificate: "87654321" }), [])).toBe("ebay-live");
  });

  it("lets a card go on sale that came from eBay, was managed there and ended", async () => {
    await added();
    await saleLink("sku");
    await origin({ seen: 90 });
    await query("UPDATE channels_ebay_sale_links SET ended_at=now()-interval '20 minutes'");
    await check(5);
    expect(await prepare()).toBeNull();
    await move("inv_old");
    expect(await mayGoOnSale("inv_new")).toBe(true);
  });

  it("asks for a reading after Chase Sets ended the listing itself", async () => {
    await saleLink("sku");
    await link("delisted");
    await check(40);
    expect(await refusal()).toBe("ebay-unclear");
    await check(20);
    expect(await refusal()).toBeNull();
    // The seller put its quantity up again there. Taking it off sale here says nothing about that.
    await check(20, [], {
      rows: [{ certificate: null, quantity: 1, status: "managed" }],
      assigned: [assigned()],
    });
    expect(await refusal()).toBe("ebay-live");
    // The link of a card that was added from it has an end from the start.
    await saleLink("added");
    await query("UPDATE channels_ebay_sale_links SET ended_at='epoch' WHERE variation='added'");
    expect(await refusal()).toBe("ebay-live");
  });

  it("lets the seller's own eBay listing stay, while the last hour's reading shows it", async () => {
    await added();
    // Nothing read it since it was added.
    expect(await refusal()).toBe("ebay-unread");
    await origin();
    expect(await refusal()).toBe("ebay-unread");
    await origin({ seen: 61 });
    await check(61);
    expect(await refusal()).toBe("ebay-unread");
    // The last reading was not clear about it.
    await origin({ seen: 30 });
    await check(5, ["inv_old"]);
    expect(await refusal()).toBe("ebay-unclear");
    await origin({ seen: 4 });
    await check(5, ["inv_old"], { failed: true });
    expect(await refusal()).toBe("ebay-unclear");
    // Its number is on two listings.
    const same = { certificate: "12345678", status: "duplicate" };
    await check(5, ["inv_old"], { rows: [same, same] });
    expect(await refusal()).toBe("ebay-live");
    // It lost its number there, and another listing has it.
    await query(`UPDATE channels_ebay_listing_stock SET listing='{"title":"Dragonite PSA 9"}'`);
    await check(5, ["inv_old"], { rows: [same, { certificate: null, title: "Dragonite PSA 9" }] });
    expect(await refusal()).toBe("ebay-live");
    await check(5, ["inv_old"], { rows: [same, { certificate: null, title: "Charizard" }] });
    expect(await port().readChannels(card)).toEqual({
      refusal: null,
      ownListing: true,
      ebayConnectionId: connectionId,
    });
    expect(await mayGoOnSale("inv_new")).toBe(true);
    for (let time = 0; time < 2; time += 1) expect(await prepare()).toBeNull();
    // Its lock is there before the item is.
    expect(await mayGoOnSale("inv_old")).toBe(false);
    expect(await mayGoOnSale("inv_new")).toBe(false);
  });

  it("refuses for the seller's own listing once it is gone, until they say the card is still there", async () => {
    await added();
    await origin({ seen: 90, missing: 30 });
    await check(5);
    expect(await refusal()).toBe("ebay-ended");
    await origin({ seen: 90, missing: 30, confirmed: 20 });
    expect(await refusal()).toBeNull();
    // It is for sale there again under another number.
    await check(5, ["inv_old"]);
    expect(await refusal()).toBe("ebay-live");
    await check(40);
    expect(await refusal()).toBe("ebay-unclear");
  });

  it("refuses when the eBay account is disconnected, also after another one was connected", async () => {
    await added();
    await origin({ seen: 4 });
    await check(5);
    const disconnect = () =>
      query("UPDATE channels_ebay_seller_bindings SET current_connection_id=NULL,credential_reference=NULL");
    await disconnect();
    expect(await refusal()).toBe("ebay-disconnected");
    await query("TRUNCATE channels_ebay_listing_stock,channels_ebay_card_origins");
    expect(await refusal()).toBeNull();
    // One that Chase Sets published there leaves only its link.
    await link("published");
    await query("UPDATE channel_connections SET status='disconnected'");
    expect(await refusal()).toBe("ebay-disconnected");
    await query(
      `INSERT INTO channels_ebay_disconnect_records (connection_id,binding_id,account_id,remote_revocation,seller_instruction,disconnected_at)
       VALUES ($1,'ebs_shop',$2,'confirmed','remove-chase-sets-access',now()-interval '20 minutes')`,
      [connectionId, owner],
    );
    expect(await refusal()).toBe("ebay-disconnected");
  });

  it("refuses while an order of it is being recorded or waits for an answer, and moves nothing then", async () => {
    await added();
    await saleLink("added");
    await origin({ seen: 4 });
    await check(5);
    for (const state of ["pending", "recording", "unmapped", "refused", "in-check"]) {
      await orderLine(state);
      expect(await refusal()).toBe("order");
      expect(await prepare()).toBe("order");
    }
    // One that came after the last look stays with the item it is being recorded for.
    for (const state of ["pending", "recording", "unmapped"]) {
      await orderLine(state);
      expect(await move("inv_old")).toEqual({ behind: true });
      expect(await rows("SELECT inventory_item_id FROM channels_ebay_sale_links")).toEqual([["inv_old"]]);
    }
    await orderLine("recorded");
    expect(await refusal()).toBeNull();
    expect(await move("inv_old")).toEqual({ behind: false });
    expect(await rows("SELECT inventory_item_id FROM channels_ebay_sale_links")).toEqual([["inv_new"]]);
  });

  it("moves the eBay listing a card was added from, once and only for its seller", async () => {
    await added();
    await added("110000000002", owner, "inv_other");
    await added("110000000003", "acc_other", "inv_old");
    await query(
      "INSERT INTO channels_ebay_listing_photos (connection_id,listing_id,account_id,authority,status) VALUES ($1,$2,$3,'{}','done')",
      [connectionId, ebayListing, owner],
    );
    const past = { accountId: owner, earlierItemIds: ["inv_between", "inv_old"] };
    expect(await port().readEarlierItems(past)).toEqual({ behind: true });
    for (let time = 0; time < 2; time += 1) expect(await move("inv_between", "inv_old")).toEqual({ behind: false });
    expect(await port().readEarlierItems(past)).toEqual({ behind: false });
    expect(await rows("SELECT listing_id,item_id FROM channels_ebay_listing_stock ORDER BY listing_id")).toEqual([
      [ebayListing, "inv_new"],
      ["110000000002", "inv_other"],
      ["110000000003", "inv_old"],
    ]);
    expect(await rows("SELECT 1 FROM channels_ebay_listing_photos")).toEqual([]);
  });

  it("leaves an eBay listing that Chase Sets came to manage with the item it sold", async () => {
    await added();
    await saleLink("sku");
    await move("inv_old");
    expect(await rows("SELECT item_id FROM channels_ebay_listing_stock")).toEqual([["inv_old"]]);
    expect(await rows("SELECT inventory_item_id FROM channels_ebay_sale_links")).toEqual([["inv_old"]]);
  });
});
