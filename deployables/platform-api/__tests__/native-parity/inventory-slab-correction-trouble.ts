import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { insert } from "./callers";
import { trap } from "./collections-failures";
import type { Answer } from "./compare";
import { sides, type Side } from "./databases";
import { align, blocking, committing, waiting } from "./identity-attempts";
import { contextOf } from "./marketplace-histories";
import type { Row } from "./marketplace-words";
import { onSale } from "./inventory-slab-corrections";
import {
  account,
  before,
  begin,
  binding,
  card,
  connected,
  connection,
  correct,
  corrected,
  details,
  draftOf,
  drafted,
  fresh,
  longAgo,
  offered,
  photos,
  receipt,
  refusedFor,
  remake,
  seen,
  shop,
  slabbed,
  storing,
  unlogged,
  unpaid,
  view,
} from "./slab-cards";
import { minute } from "./times";
import * as strikes from "./writes";

const inStock = strikes.writesIn("inventory");
const inListings = strikes.writesIn("marketplace");
const right = details("psa", "ten");

/** Writes the same rows on both sides. */
const rows = async ({ databases }: Bench, table: string, row: Row) => {
  for (const side of sides) await insert(databases.on(side, "channels"), table, row);
};
const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "channels").query(sql, [...values]);
};

let onEbay = 110_000_000_000;
/** The seller's own eBay listing, which a card was added from. */
async function own(bench: Bench, item: string, external = String((onEbay += 1))) {
  await rows(bench, "channels_ebay_listing_stock", {
    connection_id: connection,
    listing_id: external,
    account_id: account,
    listing: { title: `Dragonite ${external}` },
    catalog_item_id: card,
    grade_id: "opt_1",
    storage_location_id: shop,
    status: "added",
    item_id: item,
    draft_id: "lst_old",
    position: 1,
    asked_at: longAgo(),
  });
  return external;
}
/** What the last reading of eBay knew of it. */
const origin = (bench: Bench, item: string, external: string, change: Row = {}) =>
  rows(bench, "channels_ebay_card_origins", {
    account_id: account,
    item_id: item,
    binding_id: binding,
    external_listing_id: external,
    added_at: longAgo(),
    seen_at: before(0),
    ...change,
  });
/** All of the seller's listings at eBay were read, which began so long ago. */
async function read(bench: Bench, minutesAgo: number, change: Row = {}) {
  await everywhere(bench, "DELETE FROM channels_ebay_listing_checks");
  await rows(bench, "channels_ebay_listing_checks", {
    binding_id: binding,
    account_id: account,
    connection_id: connection,
    fence: "fence",
    state: "complete",
    deadline_at: before((minutesAgo - 15) * minute),
    result: { rows: [], legacy: { census: "complete", rows: [] } },
    ...change,
  });
}
const link = (bench: Bench, listing: string, connection_id: string, change: Row = {}) =>
  rows(bench, "channels_channel_listing_links", {
    connection_id,
    listing_id: listing,
    channel_listing_id: `chl_${listing}`,
    external_listing_id: `ext-${listing}`,
    last_desired_intent: "publish",
    publish_state: "published",
    updated_at: longAgo(),
    last_stream_version: 1,
    ...change,
  });
const sale = (bench: Bench, item: string, external: string, variation: string) =>
  rows(bench, "channels_ebay_sale_links", {
    connection_id: connection,
    external_listing_id: external,
    variation,
    account_id: account,
    listing_id: "lst_old",
    inventory_item_id: item,
    counted_from: longAgo(),
    sales_from: longAgo(),
  });
const order = (bench: Bench, external: string, state: string) =>
  rows(bench, "channels_ebay_order_lines", {
    connection_id: connection,
    order_id: `order-${external}`,
    line_item_id: "line",
    account_id: account,
    external_listing_id: external,
    variation: "added",
    quantity: 1,
    unit_price_amount: "10.00",
    sold_at: longAgo(),
    state,
  });

/** A card that is for sale elsewhere stays as it is, but for the seller's own listing at eBay, which goes along. */
export async function channels(bench: Bench) {
  await begin(bench);
  const nowhere = { ownListing: false, ebayConnectionId: null };
  const elsewhere = "chn_parity_elsewhere";
  await rows(bench, "channel_connections", connected(elsewhere, "tcgplayer"));

  const linked = await slabbed(bench);
  const listing = await offered(bench, linked, { told: onSale });
  await link(bench, listing, elsewhere);
  await seen(bench, "a card on another channel", linked, { refusal: "channel", channels: nowhere });
  await refusedFor(bench, "a card on another channel, corrected", correct(bench, linked, right), "channel");
  await everywhere(
    bench,
    "UPDATE channels_channel_listing_links SET publish_state = 'delisted' WHERE listing_id = $1",
    [listing],
  );
  await corrected(bench, "a card that left another channel", correct(bench, linked, right), {
    source: listing,
    stored: [2, 3],
  });

  const waits = await slabbed(bench);
  const sent = await offered(bench, waits, { told: onSale });
  await link(bench, sent, elsewhere, { publish_state: "pending", external_listing_id: null });
  await everywhere(
    bench,
    `INSERT INTO channel_outbound_lanes (connection_id, channel_listing_id, blocked_operation_id, blocked_reason, blocked_at)
      VALUES ($1, $2, 'op_1', 'outcome-unknown', now())`,
    [elsewhere, `chl_${sent}`],
  );
  await seen(bench, "a card whose channel did not answer", waits, { refusal: "unconfirmed" });
  await refusedFor(
    bench,
    "a card whose channel did not answer, corrected",
    correct(bench, waits, right),
    "unconfirmed",
  );

  // Nobody has read eBay yet, so nobody knows what is there.
  const added = await slabbed(bench);
  const external = await own(bench, added);
  const mine = { ownListing: true, ebayConnectionId: connection };
  await seen(bench, "a card of an eBay listing nobody looked at", added, { refusal: "ebay-unread", channels: mine });
  await refusedFor(
    bench,
    "a card of an eBay listing nobody looked at, corrected",
    correct(bench, added, right),
    "ebay-unread",
  );
  await origin(bench, added, external, { seen_at: before(5 * minute) });
  await read(bench, 90);
  await refusedFor(bench, "a card of an eBay listing read long ago", correct(bench, added, right), "ebay-unread");
  await read(bench, 1);
  await refusedFor(
    bench,
    "a card of an eBay listing the last reading missed",
    correct(bench, added, right),
    "ebay-unclear",
  );
  await everywhere(bench, "UPDATE channels_ebay_card_origins SET seen_at = now() WHERE item_id = $1", [added]);
  await order(bench, external, "pending");
  await refusedFor(bench, "a card with an order at eBay", correct(bench, added, right), "order");
  await everywhere(bench, "UPDATE channels_ebay_order_lines SET state = 'recorded' WHERE external_listing_id = $1", [
    external,
  ]);
  await everywhere(bench, "UPDATE channels_ebay_card_origins SET missing_at = now() WHERE item_id = $1", [added]);
  await refusedFor(bench, "a card whose eBay listing ended", correct(bench, added, right), "ebay-ended");
  await everywhere(bench, "UPDATE channels_ebay_card_origins SET missing_at = NULL WHERE item_id = $1", [added]);

  const shown = photos(1);
  const source = await offered(bench, added, { told: onSale, photos: shown });
  await sale(bench, added, external, "added");
  await rows(bench, "channels_ebay_listing_photos", {
    connection_id: connection,
    listing_id: external,
    account_id: account,
    authority: {},
    status: "done",
  });
  await seen(bench, "a card that is for sale at eBay", added, { refusal: null, channels: mine });
  const ids = await corrected(bench, "a card that is for sale at eBay, corrected", correct(bench, added, right), {
    source,
    photos: shown,
    stored: [2, 4],
  });
  await seen(bench, "the same card after it", ids, { refusal: null, channels: mine });
  await seen(bench, "what it was before", added, {
    refusal: "already-corrected",
    channels: { ownListing: false, ebayConnectionId: connection },
  });

  const managed = await slabbed(bench);
  const theirs = String((onEbay += 1));
  await sale(bench, managed, theirs, "sku");
  await seen(bench, "a card that is managed at eBay", managed, { refusal: "ebay-managed" });
  await refusedFor(bench, "a card that is managed at eBay, corrected", correct(bench, managed, right), "ebay-managed");
  await everywhere(bench, "UPDATE channels_ebay_sale_links SET ended_at = $2 WHERE external_listing_id = $1", [
    theirs,
    before(5 * minute),
  ]);
  const one = { certificate: null, quantity: 1, status: "unknown", leaveKey: null };
  await read(bench, 1, { result: { rows: [one], legacy: { census: "complete", rows: [] } } });
  await refusedFor(bench, "a card that may be at eBay again", correct(bench, managed, right), "ebay-live");
  await read(bench, 1);
  await corrected(bench, "a card that is nowhere at eBay", correct(bench, managed, right));

  // A sale of it keeps the item it was until it is recorded.
  const behind = await slabbed(bench);
  const now = await corrected(bench, "a card whose sale is recorded", correct(bench, behind, right));
  const late = await own(bench, behind);
  await order(bench, late, "pending");
  await seen(bench, "a card whose eBay listing is behind", now, { listing: { listingId: null, unfinished: true } });
  await drafted(bench, "a card whose eBay listing cannot follow yet", now, { isUnfinished: true });
  await everywhere(bench, "UPDATE channels_ebay_order_lines SET state = 'recorded' WHERE external_listing_id = $1", [
    late,
  ]);
  await drafted(bench, "a card whose eBay listing follows", now);
  await seen(bench, "a card whose eBay listing followed", now, {
    listing: { listingId: null, unfinished: false },
    channels: mine,
  });
  await bench.sync();
}

const stream = (item: string) => `inventory.item-${item}`;

/** Somebody else has the card, or changes it between the read of it and its correction. */
export async function heldUp(bench: Bench) {
  await begin(bench);
  const { compare, databases } = bench;
  const row = (item: string) => (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stream(item)]);
  const meanwhile = <T>(hold: Parameters<typeof blocking>[1], asked: () => Promise<T>) =>
    blocking(
      bench,
      hold,
      async (release) => {
        const answered = asked();
        await waiting(bench, "inventory");
        await release();
        return answered;
      },
      "inventory",
    );
  const item = await slabbed(bench);
  const ask = correct(bench, item, right);
  // Which of its two clocks is first decides what the TypeScript API tells.
  const long = "a card that is held for long";
  await blocking(
    bench,
    row(item),
    async () => {
      const { text } = await compare.alone(long, "native", ask("native"), "front", 409);
      compare.note(long, text.includes('"code":"conflict"') ? null : `says ${text}`);
    },
    "inventory",
  );
  await meanwhile(row(item), () => corrected(bench, "a card that is held for a moment", ask));
  await align(bench, "inventory");

  const storing =
    (streamId: string, expectedVersion: number, eventType: string, payload: (side: Side) => Row) =>
    (client: PgPoolClient, side: Side) => {
      const store = createPostgresEventStore({ pool: databases.on(side, "inventory") });
      return store.appendToStreamsInTransaction(client, [
        { streamId, expectedVersion, context: contextOf(account), events: [{ eventType, payload: payload(side) }] },
      ] as unknown as Parameters<typeof store.appendToStreamsInTransaction>[1]);
    };
  const joined = await slabbed(bench);
  const another = storing(stream(joined), 1, "inventory.item.adjusted", () => ({
    itemId: joined,
    quantityDelta: 1,
    reason: "Counted",
  }));
  await meanwhile(another, () =>
    refusedFor(bench, "a card that another joins first", correct(bench, joined, right), "several", { others: 1 }),
  );
  await align(bench, "inventory");

  const priced = await slabbed(bench, { more: { receipt: unpaid() } });
  const made = await Promise.all(
    sides.map(async (side) => {
      const sql = "SELECT event_id AS id FROM event_store_events WHERE stream_id = $1";
      return (await databases.on(side, "inventory").query<{ id: string }>(sql, [stream(priced)])).rows[0]!.id;
    }),
  );
  const costs = storing(`inventory.receipt-cost-${priced}`, 0, "inventory.receipt.cost-corrected", (side) => {
    const entry = made[sides.indexOf(side)]!;
    return { itemId: priced, receiptId: entry, correctsEntryId: entry, reason: "Counted again", receipt: receipt() };
  });
  await meanwhile(costs, () =>
    corrected(bench, "a card whose cost changes first", correct(bench, priced, right), {
      stored: [3, 0],
      commits: "elsewhere",
    }),
  );
  await align(bench, "inventory");
  await bench.sync();
}

/** The connection ends or the host dies while a card is corrected, and the same is asked for again. */
export async function broken(bench: Bench) {
  await begin(bench);
  const { compare, databases } = bench;
  const made = "inventory.item.created";
  const lost = "a card whose connection ends at the commit";
  const item = await slabbed(bench);
  const undo = [];
  for (const side of sides) undo.push(await trap(databases.on(side, "inventory"), "the connection", committing(made)));
  await storing(bench, lost, [0, 0], () => compare.same(lost, 500, correct(bench, item, right)));
  for (const drop of undo) await drop();
  await align(bench, "inventory");
  await corrected(bench, `${lost}, again`, correct(bench, item, right));

  for (const death of strikes.deaths(made)) {
    const [name, , isStored] = death;
    const one = await slabbed(bench);
    const source = await offered(bench, one, { told: onSale });
    const ask = correct(bench, one, right);
    await inStock.dies(bench, death, ask, 500);
    await align(bench, "marketplace");
    // Its listing ended before the host died. The draft that the other side made is still to come here.
    const rest = `the draft after a death at ${name}`;
    if (isStored) await compare.alone(rest, "native", ask("native"), "front", 200);
    const stored = isStored ? ([0, 0] as const) : ([2, 2] as const);
    const ids = await corrected(bench, `a card after a death at ${name}`, ask, { source, stored });
    // What was one request at the other side is two here: the end of the listing was the first one's, and the draft
    // with its attempt the second's.
    if (isStored)
      for (const side of sides)
        await databases.on(side, "marketplace").query(
          `UPDATE event_store_events SET trace_id = NULL, span_id = NULL, parent_span_id = NULL
              WHERE event_type <> 'marketplace.listing.withdrawn'
                AND trace_id = (SELECT min(trace_id) FROM event_store_events WHERE stream_id = $1)`,
          [`marketplace.listing-${draftOf(ids[side], source)}`],
        );
    for (const context of ["inventory", "marketplace"] as const) await align(bench, context);
  }
  for (const death of strikes.deaths("marketplace.listing.created")) {
    const [name, , isStored] = death;
    const one = await slabbed(bench);
    const source = await offered(bench, one, { told: onSale });
    const ask = correct(bench, one, right);
    await inListings.dies(bench, death, ask, 200);
    await align(bench, "inventory");
    await corrected(bench, `a draft after a death at ${name}`, ask, { source, stored: [0, isStored ? 0 : 2] });
    for (const context of ["inventory", "marketplace"] as const) await align(bench, context);
  }
  await bench.sync();
}

/** A host without the bucket cannot bring photos, and one that may not change stock corrects nothing. */
export async function relayed(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  const item = await slabbed(bench);
  const relay = { relayed: true };
  for (const [what, settings] of [
    ["without a bucket", { MARKETPLACE_LISTING_PHOTO_STORAGE_KIND: "" }],
    ["without changes", { PLATFORM_API_NATIVE_EXCEPT: "inventory:writes" }],
  ] as const) {
    await bench.restart(settings);
    await compare.same(`a card ${what}`, 200, view(bench, item), relay);
    await compare.same(`a correction ${what}`, 400, correct(bench, item, {}), relay);
    await compare.same(`a draft ${what}`, 200, remake(bench, item), relay);
  }
  await bench.restart();
  await seen(bench, "a card once the host has all again", item);
}

/** Both sides hold the same, and nothing private is in what the native host tells others. */
export async function stored(bench: Bench) {
  const { compare, databases, fixture, hosts } = bench;
  await bench.sync();
  /** An id that is made of others says nothing of when that was. Its first event does. */
  const inOrder = (context: string, key: string) =>
    `(SELECT min(global_position) FROM event_store_events WHERE stream_id = '${context}' || ${key}), ${key}`;
  const ofItem = (key: string) => inOrder("inventory.item-", key);
  for (const [context, table, key, left = ""] of [
    ["inventory", "event_store_events", "global_position", "global_position"],
    ["inventory", "event_store_streams", inOrder("", "row.stream_id")],
    ["inventory", "inventory_items", ofItem("item_id")],
    ["inventory", "inventory_item_ledger", `${inOrder("", "row.stream_id")}, stream_version, ledger_entry_id`],
    ["inventory", "inventory_certificate_holders", "account_id, grading_company, certificate"],
    ["inventory", "event_owner_stream_invalidations", inOrder("", "owner_stream_id")],
    ["inventory", "event_owner_stream_reservations", "reservation_id"],
    ["marketplace", "event_store_events", "global_position", "global_position"],
    ["marketplace", "event_store_streams", inOrder("", "row.stream_id")],
    ["marketplace", "marketplace_supply_items", "row::text"],
    ["marketplace", "event_owner_stream_invalidations", "created_at, owner_stream_id"],
    ["marketplace", "event_owner_stream_reservations", "reservation_id"],
    ["marketplace", "event_request_terminals", "request_id"],
    ["channels", "channels_ebay_listing_stock", "listing_id"],
    ["channels", "channels_ebay_card_origins", "external_listing_id, item_id"],
    ["channels", "channels_ebay_sale_links", "external_listing_id, variation"],
    ["channels", "channels_ebay_listing_photos", "listing_id"],
    ["channels", "channels_ebay_order_lines", "external_listing_id"],
    ["channels", "channels_ebay_order_reads", "connection_id"],
    ["channels", "event_store_events", "global_position", "global_position"],
  ] as readonly (readonly ["inventory" | "marketplace" | "channels", string, string, string?])[])
    await compare.rows(
      `${table} of ${context}`,
      (side) => databases.on(side, context),
      `SELECT (to_jsonb(row) - '${left}')::text AS row FROM ${table} row ORDER BY ${key}`,
      // The name of an event of a draft is a hash of what it is about.
      (row) => row.replaceAll(/\bmla_(?=[0-9a-f]{64}\b)/gu, "mla "),
    );
  // What both hosts agree on between databases. A digest is of times, so each side has its own.
  for (const context of ["inventory", "marketplace"] as const)
    for (const [table, key] of [
      ["event_configuration_store_identity", "singleton"],
      ["event_configuration_journal_heads", `role, ${inOrder("", "key")}`],
      ["event_configuration_guard_history", `role, ${inOrder("", "key")}, sequence`],
    ] as const)
      await compare.rows(
        `${table} of ${context}`,
        (side) => databases.on(side, context),
        `SELECT regexp_replace(to_jsonb(row)::text, '[0-9a-f]{64}', 'a digest', 'g') AS row FROM ${table} row ORDER BY ${key}`,
      );
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/inventory/items/{id}/slab-correction"],
    ["what was exported of drafts", hosts.exported(), "/api/inventory/items/{id}/slab-correction/draft"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of [...fixture.secrets, ...unlogged])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
  await inStock.gaps(bench);
  await inListings.gaps(bench);
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  const outcomes = (answers: readonly Answer[]) =>
    answers.filter(({ status }) => status === 200).map((answer) => answer.json<Readonly<Record<string, unknown>>>());
  const counts = () => Promise.all([inStock.stored(bench), inListings.stored(bench)]);
  for (let round = 0; round < 3; round += 1) {
    const shown = photos(1);
    const item = await slabbed(bench);
    const source = await offered(bench, item, { told: onSale, photos: shown });
    const start = await counts();
    const one = "one correction many times";
    const same = strikes.times(() => correct(bench, item, right)("native"));
    const told = outcomes(await atOnce(bench, one, [200, 409], same));
    const ids = [...new Set(told.map(({ itemId }) => String(itemId)))];
    compare.note(
      one,
      ids.length === 1 && told.every(({ outcome }) => outcome === "corrected") ? null : JSON.stringify(told),
    );
    await compare.alone(`${one}, and once more`, "native", correct(bench, item, right)("native"), "front", 200);
    const more = (await counts()).map((count, n) => count - start[n]!);
    compare.note(one, more.join() === "2,4" ? null : `stored ${more.join()} events`);
    const draft = await compare.alone("the draft of many", "native", view(bench, ids[0]!)("native"), "front", 200);
    compare.note("the draft of many", draft.text.includes(draftOf(ids[0]!, source)) ? null : `is ${draft.text}`);

    const many = "many corrections of one card";
    const other = await slabbed(bench);
    const [before] = await counts();
    const asks = strikes.times(() => correct(bench, other, details("psa", "ten", fresh()))("native"));
    const answers = outcomes(await atOnce(bench, many, [200, 409], asks));
    const won = answers.filter(({ outcome }) => outcome === "corrected").length;
    const lost = answers
      .filter(({ outcome }) => outcome !== "corrected")
      .every(({ reason }) => reason === "already-corrected");
    compare.note(many, won === 1 && lost ? null : JSON.stringify(answers));
    const [after] = await counts();
    compare.note(many, after - before === 2 ? null : `stored ${after - before} events`);
  }
  await inStock.gaps(bench);
  await inListings.gaps(bench);
  await bench.sync();
}
