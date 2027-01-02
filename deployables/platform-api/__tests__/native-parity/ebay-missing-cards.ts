import { atOnce, type Bench } from "./bench";
import { accounts, insert } from "./callers";
import { strike, trap, type Caught } from "./collections-failures";
import type { Answers, Ask } from "./compare";
import { sides } from "./databases";
import { connectionOf } from "./ebay-sellers-subject";

export const missingCards = "/ebay/missing-cards";
const at = "2026-12-31T10:00:00.123456Z";
const earlier = "2026-12-30T10:00:00.123456Z";
/** `at` as the seller's answer repeats it. */
const seenAt = `${Date.parse("2026-12-31T10:00:00Z") / 1000}123456`;

type Listing = readonly [status: string, more?: Readonly<Record<string, unknown>>];
type Card = Readonly<{
  /** When its listing at eBay was first seen sold or ended. */
  missing?: string;
  /** No check can say what became of it: eBay is not connected any more. */
  isCutOff?: true;
  origin?: Readonly<Record<string, unknown>>;
  /** What is in stock of it, and whose that is. Null for an item Channels knows nothing of. */
  stock?: number | null;
  owner?: string;
  listings?: readonly Listing[];
  /** What a sale at eBay counts for, and the order that is there. */
  link?: "" | "added";
  order?: Readonly<Record<string, unknown>>;
  isTold?: true;
}>;
const slab = { gradingCompany: "psa", grade: "9", certificationNumber: "12345678" };
const sold = (state: string, more: object = {}): Card => ({ missing: at, link: "added", order: { state, ...more } });
const cards = {
  ended: {
    missing: at,
    isTold: true,
    listings: [["active", { item_title: "parity-title \u00e9", item_subtitle: "", graded_card: slab }]],
  },
  "ended-too": { missing: at, isTold: true },
  "ended-first": { missing: earlier, isTold: true, listings: [["auto-unlisted", { graded_card: {} }]] },
  "ended-later": { missing: "2199-01-01T00:00:00.5Z", isTold: true },
  several: { missing: earlier, isTold: true, listings: [["draft"], ["paused"], ["active"], ["active"], ["withdrawn"]] },
  paused: { missing: earlier, isTold: true, listings: [["withdrawn"], ["paused"], ["draft"]] },
  withdrawn: { missing: earlier, isTold: true, listings: [["withdrawn"]] },
  "listed-by-others": { missing: earlier, isTold: true, listings: [["active", { account_id: accounts.owner }]] },
  "once-managed": { missing: earlier, isTold: true, origin: { managed_at: earlier } },
  "cut-off": { isCutOff: true, isTold: true, listings: [["active"]] },
  "cut-off-managed": { isCutOff: true, isTold: true, origin: { managed_at: earlier } },
  nameless: { isTold: true, origin: { external_listing_id: null } },
  watched: {},
  managed: { missing: at, link: "" },
  "still-there": { missing: at, origin: { confirmed_at: at } },
  "sold-out": { missing: at, stock: 0 },
  "without-item": { missing: at, stock: null },
  "item-of-others": { missing: at, owner: accounts.owner },
  "without-order": { missing: earlier, link: "added", isTold: true },
  "order-waits": sold("pending"),
  "order-goes-on": sold("recording"),
  "order-nobody-knows": sold("unmapped"),
  "order-cancelled": sold("recorded", { cancelled: true }),
  "order-refunded": sold("recorded", { detail: "refunded" }),
  "order-recorded": { ...sold("recorded", { detail: "nothing to look at" }), missing: earlier, isTold: true },
  "order-seen-to": { ...sold("unmapped", { checked_at: at }), missing: earlier, isTold: true },
  raced: { missing: earlier, isTold: true },
  failed: { missing: earlier, isTold: true },
  lost: { missing: earlier, isTold: true },
  kept: { missing: earlier, isTold: true },
} as const satisfies Readonly<Record<string, Card>>;
type CardName = keyof typeof cards;
const itemOf = (name: string) => `gone-${name}`;

async function put({ databases }: Bench, name: string, card: Card) {
  const { missing = null, isCutOff, origin, stock = 1, owner = accounts.stranger, listings = [], link, order } = card;
  const account = { account_id: accounts.stranger };
  const connection = { connection_id: connectionOf("foreign"), ...account };
  const sale = { ...connection, external_listing_id: itemOf(name) };
  for (const side of sides) {
    const db = databases.on(side, "channels");
    const { rows } = await db.query<{ binding_id: string }>(
      "SELECT binding_id FROM channels_ebay_seller_bindings WHERE current_connection_id = $1",
      [connection.connection_id],
    );
    await insert(db, "channels_ebay_card_origins", {
      ...account,
      item_id: itemOf(name),
      binding_id: isCutOff ? "nobody-knows" : rows[0]!.binding_id,
      external_listing_id: itemOf(name),
      added_at: earlier,
      missing_at: missing,
      // A word makes it due at once.
      retry_at: "2199-01-01T00:00:00Z",
      attempts: 3,
      ...origin,
    });
    if (stock !== null)
      await insert(db, "channels_inventory_item_facts", {
        item_id: itemOf(name),
        account_id: owner,
        catalog_item_id: "catalog-card",
        total_quantity: stock,
        updated_at: at,
        item_stream_version: 1,
      });
    for (const [n, [status, more]] of listings.entries())
      await insert(db, "channels_listing_publication_facts", {
        ...account,
        listing_id: `${itemOf(name)}-${n}`,
        inventory_item_id: itemOf(name),
        catalog_item_id: "catalog-card",
        quantity_cap: 1,
        selected_options: [],
        selected_option_key: "none",
        listing_status: status,
        updated_at: at,
        listing_stream_version: 1,
        ...more,
      });
    if (link !== undefined)
      await insert(db, "channels_ebay_sale_links", {
        ...sale,
        variation: link,
        listing_id: `${itemOf(name)}-0`,
        inventory_item_id: itemOf(name),
        counted_from: earlier,
        sales_from: earlier,
      });
    if (order)
      await insert(db, "channels_ebay_order_lines", {
        ...sale,
        order_id: itemOf(name),
        line_item_id: "1",
        variation: link,
        quantity: 1,
        sold_at: at,
        ...order,
      });
  }
}

const change = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "channels").query(sql, [...values]);
};
const forget = async (bench: Bench) => {
  for (const [table, name] of [
    ["channels_ebay_card_origins", "item_id"],
    ["channels_inventory_item_facts", "item_id"],
    ["channels_listing_publication_facts", "inventory_item_id"],
    ["channels_ebay_sale_links", "inventory_item_id"],
    ["channels_ebay_order_lines", "external_listing_id"],
  ] as const)
    await change(bench, `DELETE FROM ${table} WHERE ${name} LIKE 'gone-%'`);
};

const says = (body: unknown): Omit<Ask, "path"> => ({
  method: "POST",
  body,
  headers: { "content-type": "application/json" },
});
const stays = (name: CardName, seen: unknown, more: object = {}) =>
  says({ itemId: itemOf(name), seen, confirm: true, ...more });
type Told = Readonly<{ total: number; cards: readonly Readonly<{ itemId: string; seen: string | null }>[] }>;

export async function cardsThatMayBeGone(bench: Bench) {
  const { compare, at: path } = bench;
  const asks = (ask: Omit<Ask, "path"> = {}) => path(missingCards, "stranger", ask);
  const told = ({ native }: Answers) => (native.status === 200 ? native.json<Told>() : { total: 0, cards: [] });
  await compare.same("nothing yet", 200, asks());
  try {
    for (const [name, card] of Object.entries<Card>(cards)) await put(bench, name, card);
    const all = told(await compare.same("the cards", 200, asks()));
    const expected = Object.entries<Card>(cards).filter(([, { isTold }]) => isTold);
    const names = (found: readonly string[]) => [...found].sort().join();
    const isWhole =
      all.total === expected.length &&
      names(all.cards.map(({ itemId }) => itemId)) === names(expected.map(([name]) => itemOf(name)));
    compare.note("the cards", isWhole ? null : `are ${names(all.cards.map(({ itemId }) => itemId))}`);
    await compare.same("the cards at the other host", 200, asks(), { door: "back" });
    await compare.same("nobody else's", 200, path(missingCards, "owner"));

    for (const [name, body] of [
      ["no card", says({ seen: seenAt, confirm: true })],
      ["an empty name", stays("ended", seenAt, { itemId: "" })],
      ["a name that is a number", stays("ended", seenAt, { itemId: 1 })],
      ["a name that is too long", stays("ended", seenAt, { itemId: "a".repeat(257) })],
      ["a name of too many halves", stays("ended", seenAt, { itemId: "\ud83d\ude00".repeat(129) })],
      ["no word", says({ itemId: itemOf("ended"), seen: seenAt })],
      ["another word", stays("ended", seenAt, { confirm: "true" })],
      ["nothing seen", says({ itemId: itemOf("ended"), confirm: true })],
      ["a time that is a number", stays("ended", Number(seenAt))],
      ["a time that is none", stays("ended", at)],
      ["a time before all", stays("ended", "-1")],
      ["a time of too many digits", stays("ended", "1".repeat(19))],
      ["a time in other digits", stays("ended", "\u0661")],
      ["a time and a line", stays("ended", `${seenAt}\n`)],
      ["a name PostgreSQL cannot keep", stays("ended", seenAt, { itemId: "a\u0000b" })],
      ["a list", says([stays("ended", seenAt).body])],
      ["null", says("null")],
      ["another time", stays("ended", "1")],
      ["no time", stays("ended", null)],
      ["a card nobody has", stays("ended", seenAt, { itemId: "nobody-knows" })],
      ["one that may still be selling", stays("watched", null)],
      ["one with an order that waits", stays("order-waits", seenAt)],
      ["one with an order that goes on", stays("order-goes-on", seenAt)],
      ["one with an order nobody knows", stays("order-nobody-knows", seenAt)],
      ["one whose order was cancelled", stays("order-cancelled", seenAt)],
      ["one whose order was refunded", stays("order-refunded", seenAt)],
    ] as const)
      await compare.same(`the word with ${name}`, 409, asks(body));
    await compare.same("the word that is no JSON", 409, asks(says("{")), { relayed: true });
    await compare.same("the word of somebody else", 409, path(missingCards, "owner", stays("ended", seenAt)));

    const seen = (name: CardName) => all.cards.find(({ itemId }) => itemId === itemOf(name))?.seen ?? null;
    compare.note("what was seen", seen("ended") === seenAt ? null : `is ${seen("ended")}`);
    for (const name of [
      "ended",
      "ended-later",
      "several",
      "once-managed",
      "cut-off",
      "cut-off-managed",
      "nameless",
      "order-recorded",
      "order-seen-to",
    ] as const)
      await compare.same(`the word about ${name}`, 200, asks(stays(name, seen(name), { more: 1 })));
    for (const name of ["managed", "still-there", "sold-out", "without-item", "item-of-others"] as const)
      await compare.same(`the word about ${name}`, 200, asks(stays(name, seenAt)));
    await compare.same("the same again", 200, asks(stays("ended", seenAt)));
    await compare.same("one at the other host", 200, asks(stays("ended-too", seenAt)), { door: "back" });
    await compare.same("the same here", 200, asks(stays("ended-too", seenAt)));
    await change(
      bench,
      `UPDATE channels_ebay_card_origins SET missing_at = missing_at + interval '1 microsecond', confirmed_at = NULL
        WHERE item_id = $1`,
      [itemOf("ended")],
    );
    await compare.same("what was seen before it went anew", 409, asks(stays("ended", seenAt)));
    const anew = told(await compare.same("the cards with the one that went anew", 200, asks())).cards;
    const last = anew.find(({ itemId }) => itemId === itemOf("ended"))?.seen;
    await compare.same("what is seen now", 200, asks(stays("ended", last)));

    await kept(bench, asks, seen);
    await many(bench, asks);
    await compare.rows(
      "what is kept of the cards",
      (side) => bench.databases.on(side, "channels"),
      `SELECT (to_jsonb(origin) - ARRAY['confirmed_at', 'retry_at'] || jsonb_build_object(
          'confirmed', CASE WHEN confirmed_at IN ('${at}', '2199-01-01T00:00:00.5Z') THEN confirmed_at::text
            ELSE (confirmed_at > now() - interval '1 hour')::text END,
          'due', retry_at <= now()))::text AS row
        FROM channels_ebay_card_origins origin WHERE item_id LIKE 'gone-%' ORDER BY item_id`,
    );
  } finally {
    await forget(bench);
  }
}

/** Words that come at once, that cannot be kept and that a host dies over. */
async function kept(bench: Bench, asks: (ask: Omit<Ask, "path">) => Ask, seen: (name: CardName) => string | null) {
  const { compare, databases } = bench;
  const word = (name: CardName) => asks(stays(name, seen(name)));
  await atOnce(bench, "one word at once", [200], [word("raced"), word("raced"), word("raced"), word("raced")]);
  await compare.alone("the same for the TypeScript API", "typescript", word("raced"), "front", 200);
  const table = "channels_ebay_card_origins";
  const write: Caught = { table, on: `BEFORE UPDATE ON ${table}`, when: "true" };
  const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "channels"), true, write)));
  try {
    await compare.same("a word that cannot be kept", 409, word("failed"));
  } finally {
    for (const one of undo) await one();
  }
  await compare.same("the same once it can be", 200, word("failed"));
  for (const name of ["lost", "kept"] as const) {
    const isStored = name === "kept";
    const on = `AFTER UPDATE ON ${table} DEFERRABLE INITIALLY DEFERRED`;
    const what = `a word, ${isStored ? "after" : "before"} the write`;
    await strike(
      bench,
      "channels",
      what,
      word(name),
      isStored ? { table, on, when: "true", kind: "CONSTRAINT" } : write,
      isStored,
    );
    await compare.alone(`${what}, again`, "native", word(name), "front", 200);
    await compare.alone(`${what}, TypeScript`, "typescript", word(name), "front", 200);
  }
}

/** More than are told at once. */
async function many(bench: Bench, asks: (ask?: Omit<Ask, "path">) => Ask) {
  const { compare } = bench;
  await change(
    bench,
    `INSERT INTO channels_inventory_item_facts
        (item_id, account_id, catalog_item_id, total_quantity, updated_at, item_stream_version)
      SELECT 'gone-many-' || n, $1, 'catalog-card', 1, $2, 1 FROM generate_series(1, 120) n`,
    [accounts.stranger, at],
  );
  await change(
    bench,
    `INSERT INTO channels_ebay_card_origins(account_id, item_id, binding_id, added_at, missing_at, retry_at)
      SELECT $1, 'gone-many-' || n, 'nobody-knows', $2, $2::timestamptz + n / 3 * interval '1 second', $2
        FROM generate_series(1, 120) n`,
    [accounts.stranger, earlier],
  );
  const { native } = await compare.same("more than are told", 200, asks());
  const { total, cards: shown } = native.json<Told>();
  compare.note("more than are told", total > 120 && shown.length === 100 ? null : `${shown.length} of ${total}`);
}
