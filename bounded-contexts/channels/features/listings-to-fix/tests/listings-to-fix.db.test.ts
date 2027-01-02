import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as channelsModule } from "../../../index";
import { readListingsToFix, readListingToFixCursor, type ListingsToFixPlace } from "../read-model/queries";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for Channels DB tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

describeDb("the listings a seller can fix", () => {
  let pools: Readonly<Record<"channels", PgTransactionalPool>>;
  const query = (text: string, values: unknown[] = []) => pools.channels.query(text, values);
  const read = (place: Partial<ListingsToFixPlace> = {}) =>
    readListingsToFix(pools.channels, { accountId: "acc_seller", ...place });
  const rows = async (place: Partial<ListingsToFixPlace> = {}) =>
    (await read(place)).items.map((item) => `${item.connectionId ?? "everywhere"} ${item.listingId} ${item.reason}`);

  async function connection(id: string, provider: string, settings = true, account = "acc_seller", status = "active") {
    await query("INSERT INTO channels_connection_facts VALUES ($1,$2,$3,'production',$4,now(),1)", [
      id,
      account,
      provider,
      status,
    ]);
    if (settings)
      await query(
        "INSERT INTO channels_connection_publication_settings VALUES ($1,'','','','null'::jsonb,'[]'::jsonb,now(),1)",
        [id],
      );
  }
  async function listing(id: string, status = "active", pauseReason: string | null = null, account = "acc_seller") {
    await query(
      `INSERT INTO channels_listing_publication_facts
       (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,
        selected_options,selected_option_key,listing_status,pause_reason,item_title,item_subtitle,product_summary,
        updated_at,listing_stream_version)
       VALUES ($1,$2,'item_'||$1,'cat_'||$1,'1.00','USD',5,'[]'::jsonb,'',$3,$4,'Card '||$1,'Set','Near Mint',
        '2026-12-01T00:00:00Z',1)`,
      [id, account, status, pauseReason],
    );
    await query("INSERT INTO channels_inventory_item_facts VALUES ('item_'||$1,$2,'cat_'||$1,NULL,1,now(),1)", [
      id,
      account,
    ]);
  }
  const link = (
    connectionId: string,
    listingId: string,
    state: { codes?: string[]; failure?: string; external?: string },
  ) =>
    query(
      `INSERT INTO channels_channel_listing_links
       (connection_id,listing_id,channel_listing_id,external_listing_id,publish_state,blocking_reason_codes,
        failure_reason,last_desired_state_sequence,updated_at,last_stream_version)
       VALUES ($1::text,$2::text,$1::text||':'||$2::text,$3,$4,$5::jsonb,$6,1,'2026-12-02T00:00:00Z',1)`,
      [
        connectionId,
        listingId,
        state.external ?? null,
        state.failure ? "failed" : "blocked",
        JSON.stringify(state.codes ?? []),
        state.failure ?? null,
      ],
    );
  async function operation(connectionId: string, listingId: string, change: { held?: string; unconfirmed?: number }) {
    const id = `cop_${connectionId}_${listingId}_${change.unconfirmed ?? "waiting"}`;
    const failed = change.unconfirmed !== undefined;
    await query(
      `INSERT INTO channel_outbound_operations
       (operation_id,connection_id,channel_listing_id,listing_id,operation_kind,listing_revision,
        source_desired_state_sequence,payload,payload_digest,status,revision,next_attempt_at,last_rejection_code,
        terminal_reason,source_event_id,source_stream_id,source_stream_version,source_global_position,
        source_desired_state_hash,source_occurred_at,enqueued_at,terminal_at)
       VALUES ($1,$2::text,$2::text||':'||$3::text,$3::text,'update',1,1,'{}'::jsonb,repeat('a',64),$4,1,now(),$5,$6,$1,$1,1,1,
        repeat('a',64),now(),'2026-12-03T00:00:00Z',$7)`,
      [
        id,
        connectionId,
        listingId,
        failed ? "failed" : "pending",
        change.held ?? null,
        failed ? "outcome-unknown" : null,
        failed ? "2026-12-03T00:00:00Z" : null,
      ],
    );
    return id;
  }

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["channels"], "channel_listings_to_fix");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(channelsModule, pools.channels);
    await connection("tcg", "tcgplayer");
    await connection("ebay", "ebay");
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  it("says what stops a listing for sale on each channel, until that is gone", async () => {
    for (const id of ["a", "b", "c", "d"]) await listing(id);
    await listing("dark", "paused", "channel-inbound-dark");
    await link("tcg", "a", { codes: ["provider-catalog-item-reference-unlinked"] });
    await link("ebay", "a", { codes: ["title-too-long"], external: "ebay-a" });
    // The first reason of the page's order is shown when there are several.
    await link("tcg", "b", {
      codes: ["provider-catalog-item-reference-ambiguous", "condition-unmapped", "missing-price"],
    });
    await link("tcg", "c", { failure: "policy-rejected" });
    await link("ebay", "c", { failure: "outcome-unknown", external: "ebay-c" });
    await link("tcg", "dark", { codes: ["quantity-out-of-range"] });
    expect(await read()).toEqual({
      connections: [],
      drafts: 0,
      counts: [
        { connectionId: "ebay", providerKey: "ebay", reason: "result-unknown", count: 1 },
        { connectionId: "tcg", providerKey: "tcgplayer", reason: "change-failed", count: 1 },
        { connectionId: "tcg", providerKey: "tcgplayer", reason: "price", count: 1 },
        { connectionId: "tcg", providerKey: "tcgplayer", reason: "price-or-quantity", count: 1 },
        { connectionId: "ebay", providerKey: "ebay", reason: "text", count: 1 },
        { connectionId: "tcg", providerKey: "tcgplayer", reason: "product-unknown", count: 1 },
      ],
      items: [
        ["ebay", "ebay", "c", "result-unknown"],
        ["tcg", "tcgplayer", "c", "change-failed"],
        ["tcg", "tcgplayer", "b", "price"],
        ["tcg", "tcgplayer", "dark", "price-or-quantity"],
        ["ebay", "ebay", "a", "text"],
        ["tcg", "tcgplayer", "a", "product-unknown"],
      ].map(([connectionId, providerKey, listingId, reason]) => ({
        connectionId,
        providerKey,
        listingId,
        title: `Card ${listingId}`,
        subtitle: "Set",
        detail: "Near Mint",
        reason,
        since: "2026-12-02T00:00:00.000Z",
      })),
      nextCursor: null,
    });
    await query(
      "UPDATE channels_channel_listing_links SET publish_state='published',blocking_reason_codes='[]'::jsonb,failure_reason=NULL",
    );
    expect(await read()).toEqual({ connections: [], drafts: 0, counts: [], items: [], nextCursor: null });
  });

  it("leaves out what is off a channel on purpose, still being worked out, or someone else's", async () => {
    const wrong = "provider-catalog-item-reference-unlinked";
    const off = ["listing-not-active", "seller-unavailable", "sold-out", "low-stock-withheld", "listing-excluded"];
    for (const code of [...off, "category-not-allowed"]) {
      await listing(code);
      await link("tcg", code, { codes: [wrong, code] });
    }
    await listing("catching-up");
    await link("tcg", "catching-up", { codes: ["listing-facts-unavailable", "provider-scope-not-current"] });
    for (const status of ["draft", "withdrawn"]) {
      await listing(status, status);
      await link("tcg", status, { codes: [wrong] });
    }
    await listing("paused", "paused", "seller");
    await link("tcg", "paused", { codes: [wrong] });
    // eBay listings are made by the seller, so a card that was never listed there is not stuck.
    await listing("never-on-ebay");
    await link("ebay", "never-on-ebay", { codes: [wrong] });
    await connection("gone", "tcgplayer", true, "acc_seller", "disconnected");
    await listing("old");
    await link("gone", "old", { codes: [wrong] });
    await connection("theirs", "tcgplayer", false, "acc_other");
    await listing("their-listing", "active", null, "acc_other");
    await listing("their-pause", "paused", "policy-input-missing", "acc_other");
    await link("theirs", "their-listing", { codes: [wrong] });
    expect(await read()).toEqual({ connections: [], drafts: 1, counts: [], items: [], nextCursor: null });
    expect(await rows({ connectionId: "theirs" })).toEqual([]);
    expect((await readListingsToFix(pools.channels, { accountId: "acc_other" })).items).toHaveLength(2);
  });

  it("leaves out a card that isn't meant for the channel, also when its missing product hides why", async () => {
    const wrong = "provider-catalog-item-reference-unlinked";
    for (const id of ["sold", "held", "excluded", "category", "elsewhere", "low", "wrong"]) {
      await listing(id);
      await query("UPDATE channels_inventory_item_facts SET total_quantity=5 WHERE item_id='item_'||$1", [id]);
      await link("tcg", id, { codes: [wrong] });
    }
    expect(await rows()).toHaveLength(7);
    await query("UPDATE channels_inventory_item_facts SET total_quantity=0 WHERE item_id='item_sold'");
    await query("INSERT INTO channels_inventory_hold_facts VALUES ('hold','item_held',5,'active',now(),1)");
    await query("UPDATE channels_inventory_item_facts SET total_quantity=2 WHERE item_id='item_low'");
    await query(
      `INSERT INTO channels_inventory_allocation_facts
       (item_id,account_id,mode,partitions,updated_at,allocation_stream_version)
       VALUES ('item_elsewhere','acc_seller','partitioned','[{"channelConnectionId":"ebay","units":5}]'::jsonb,now(),1)`,
    );
    await query("INSERT INTO channels_catalog_item_category_facts VALUES ('cat_category','toys',true,now(),1)");
    await query(
      `UPDATE channels_connection_publication_settings SET excluded_listing_ids='["excluded"]'::jsonb,
         category_allowlist='["cards"]'::jsonb,low_stock_withhold_units=2 WHERE connection_id='tcg'`,
    );
    expect(await rows()).toEqual(["tcg wrong product-unknown"]);
    await query("INSERT INTO channels_seller_availability_facts VALUES ('acc_seller','unavailable',NULL,NULL,now(),1)");
    expect(await rows()).toEqual([]);
  });

  it("keeps a listing that was taken off a channel for something the seller can fix", async () => {
    const takeDown = (id: string, state: string, reasons: string[], failure: string | null = null) =>
      query(
        `UPDATE channels_channel_listing_links SET publish_state=$2,blocking_reason_codes='[]'::jsonb,failure_reason=$4,
           last_desired_intent='delist',last_desired_payload=jsonb_build_object('delist',jsonb_build_object('delistReasons',$3::jsonb))
         WHERE listing_id=$1`,
        [id, state, JSON.stringify(reasons), failure],
      );
    for (const id of ["down", "going", "sold", "stuck", "lost"]) {
      await listing(id);
      await link("ebay", id, { external: `ebay-${id}` });
    }
    await takeDown("down", "delisted", ["quantity-out-of-range"]);
    await takeDown("going", "pending", ["missing-price"]);
    await takeDown("sold", "delisted", ["sold-out"]);
    // A take-down that didn't go through matters most for a listing that is off sale here.
    await query(
      "UPDATE channels_listing_publication_facts SET listing_status='paused' WHERE listing_id IN ('stuck','lost')",
    );
    await takeDown("stuck", "failed", ["listing-not-active"], "provider-unavailable");
    await takeDown("lost", "failed", ["listing-not-active"], "outcome-unknown");
    expect(await rows()).toEqual([
      "ebay lost not-removed",
      "ebay stuck not-removed",
      "ebay going price",
      "ebay down price-or-quantity",
    ]);
  });

  it("counts a listing that no market price keeps off sale once, for every channel", async () => {
    await listing("unpriced", "paused", "policy-input-missing");
    await link("tcg", "unpriced", { codes: ["listing-not-active"] });
    await link("ebay", "unpriced", { codes: ["listing-not-active"], external: "ebay-unpriced" });
    expect(await rows()).toEqual(["everywhere unpriced no-market-price"]);
  });

  it("shows a TCGplayer change held for one listing, and a sign-in that holds them all once", async () => {
    const held = { a: "staged-pending", b: "staged-invalid", c: "staged-absent", d: "staged-duplicate" };
    for (const [id, code] of Object.entries(held)) {
      await listing(id);
      await operation("tcg", id, { held: code });
    }
    for (const id of ["e", "f"]) {
      await listing(id);
      await operation("tcg", id, { held: "staged-signIn" });
    }
    await listing("g");
    await operation("tcg", "g", { held: "staged-satisfied" });
    expect(await rows()).toEqual([
      "tcg b price-or-quantity",
      "tcg a other-change-waiting",
      "tcg c not-on-channel",
      "tcg d listed-twice",
    ]);
    expect((await read()).connections).toEqual([
      { connectionId: "tcg", providerKey: "tcgplayer", problem: "sign-in", listings: 2 },
    ]);
  });

  it("asks about an unconfirmed TCGplayer change only after Chase Sets tried three times", async () => {
    await listing("lost");
    await link("tcg", "lost", { failure: "outcome-unknown", external: "sku" });
    await query(
      `INSERT INTO channel_connections
       (connection_id,account_id,provider_key,environment,status,created_at,created_at_instant,projection_updated_at,last_stream_version)
       VALUES ('tcg','acc_seller','tcgplayer','production','active','2026-12-01T00:00:00Z',now(),now(),1)`,
    );
    await operation("tcg", "lost", { unconfirmed: 1 });
    const last = await operation("tcg", "lost", { unconfirmed: 2 });
    await query(
      `INSERT INTO channel_outbound_lanes
       (connection_id,channel_listing_id,blocked_operation_id,blocked_reason,blocked_at)
       VALUES ('tcg','tcg:lost',$1,'outcome-unknown','2026-12-04T00:00:00Z')`,
      [last],
    );
    expect(await rows()).toEqual([]);
    await operation("tcg", "lost", { unconfirmed: 3 });
    expect(await rows()).toEqual(["tcg lost result-unknown"]);
    expect((await read()).items[0]?.since).toBe("2026-12-04T00:00:00.000Z");
  });

  it("says once that a channel's syncing was never started, and counts cards never put on sale", async () => {
    await connection("new", "tcgplayer", false);
    for (const id of ["a", "b"]) {
      await listing(id);
      await link("new", id, { codes: ["publication-settings-missing"] });
    }
    await listing("draft", "draft");
    await link("new", "draft", { codes: ["publication-settings-missing", "listing-not-active"] });
    await listing("draft-sold", "draft");
    await query("UPDATE channels_inventory_item_facts SET total_quantity=0 WHERE item_id='item_draft-sold'");
    // Saving the settings clears nothing about this one, so it has a row of its own too.
    await listing("c");
    await link("new", "c", { codes: ["publication-settings-missing", "provider-catalog-item-reference-unlinked"] });
    // Starting to sync does nothing for a listing with no stock.
    await listing("sold");
    await link("new", "sold", { codes: ["publication-settings-missing"] });
    await query("UPDATE channels_inventory_item_facts SET total_quantity=0 WHERE item_id='item_sold'");
    const found = await read();
    expect(found.connections).toEqual([
      { connectionId: "new", providerKey: "tcgplayer", problem: "sync-not-started", listings: 3 },
    ]);
    expect(found.drafts).toBe(1);
    expect(await rows()).toEqual(["new c product-unknown"]);
  });

  it("filters and pages the rows, and keeps the counts whole", async () => {
    await query(
      `INSERT INTO channels_listing_publication_facts
       (listing_id,account_id,inventory_item_id,catalog_item_id,quantity_cap,selected_options,selected_option_key,
        listing_status,updated_at,listing_stream_version)
       SELECT 'l'||lpad(n::text,3,'0'),'acc_seller','i'||n,'c'||n,1,'[]'::jsonb,'','active',now(),1
       FROM generate_series(1,60) AS n`,
    );
    await query(
      `INSERT INTO channels_inventory_item_facts
       SELECT 'i'||n,'acc_seller','c'||n,NULL,1,now(),1 FROM generate_series(1,60) AS n`,
    );
    for (const connectionId of ["tcg", "ebay"])
      await query(
        `INSERT INTO channels_channel_listing_links
         (connection_id,listing_id,channel_listing_id,external_listing_id,publish_state,blocking_reason_codes,
          updated_at,last_stream_version)
         SELECT $1::text,listing_id,$1::text||listing_id,'x','blocked',
           CASE WHEN listing_id<'l011' THEN '["missing-price"]'::jsonb ELSE '["title-too-long"]'::jsonb END,now(),1
         FROM channels_listing_publication_facts`,
        [connectionId],
      );
    const seen: string[] = [];
    let after: ListingsToFixPlace["after"];
    const sizes: number[] = [];
    do {
      const page = await read(after ? { after } : {});
      sizes.push(page.items.length);
      seen.push(...page.items.map((item) => `${item.reason} ${item.listingId} ${item.connectionId}`));
      after = page.nextCursor ? (readListingToFixCursor(page.nextCursor) ?? undefined) : undefined;
    } while (after && sizes.length < 5);
    expect(sizes).toEqual([50, 50, 20]);
    expect(new Set(seen).size).toBe(120);
    const narrowed = await read({ connectionId: "ebay", reason: "price" });
    expect(narrowed.items).toHaveLength(10);
    expect(new Set(narrowed.items.map((item) => `${item.connectionId} ${item.reason}`))).toEqual(
      new Set(["ebay price"]),
    );
    expect(narrowed.nextCursor).toBeNull();
    expect(narrowed.counts.map((entry) => [entry.providerKey, entry.reason, entry.count])).toEqual([
      ["ebay", "price", 10],
      ["tcgplayer", "price", 10],
      ["ebay", "text", 50],
      ["tcgplayer", "text", 50],
    ]);
  });
});
