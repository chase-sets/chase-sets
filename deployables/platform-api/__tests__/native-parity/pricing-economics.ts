import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { sides } from "./databases";
import { words } from "./pricing-words";
import { ago, day, hour } from "./times";

type Row = Readonly<Record<string, unknown>>;
type Told = Readonly<{ kind: string; reason?: string; economics?: Readonly<{ facts: Row }> }>;

const path = "/account/economics/resolve";
const unnamed = "c".repeat(128);
/** Items `pricing-health-fixtures.ts` has: whose cost is known, whose is not, and one bought in another currency. */
const known = 7_000;
const unknown = 7_001;
const foreign = 7_002;

/** What each connection is to. The last two are of somebody else, and of an id as long as one may be. */
export async function seedConnections(channels: PgQueryable) {
  for (const [connection, account, provider, environment] of [
    ["ccn_1", accounts.owner, "ebay", "production"],
    ["ccn_2", accounts.recovery, "tcgplayer", "sandbox"],
    ["ccn_3", accounts.stranger, "ebay", "production"],
    [unnamed, accounts.owner, "somewhere-else", "sandbox"],
  ] as const)
    await insert(channels, "channel_connections", {
      connection_id: connection,
      account_id: account,
      provider_key: provider,
      environment,
      status: "active",
      created_at: "2026-11-01T10:00:00.000Z",
      created_at_instant: "2026-11-01T10:00:00.000Z",
      credential_reference: `${connection.slice(0, 5)}-credential`,
      projection_updated_at: ago(day),
      last_stream_version: 1,
    });
}

const at = (milliseconds: number) => ago(milliseconds).replace("456Z", "Z");
const price = (amount: unknown, currency: unknown = "usd") => ({ amount, currency });
const channel = (connectionId: unknown) => ({ kind: "channel-connection", connectionId });
const asking = (change: Row = {}) => ({
  scope: { kind: "native-marketplace" },
  catalogItemId: id("cat", 7_000),
  inventoryItemId: id("inv", known),
  marketUnitPrice: price("12.34"),
  quantity: 1,
  effectiveAt: at(hour),
  ...change,
});

export async function resolved(bench: Bench) {
  const { compare, databases } = bench;
  const ask = (body: unknown, caller: CallerName = "recovery") => bench.at(path, caller, { method: "POST", body });
  const told = async (name: string, body: Row, caller?: CallerName) =>
    (await compare.same(name, 200, ask(body, caller))).native.json<Told>();
  const expect = (name: string, found: unknown, expected: unknown) =>
    compare.note(name, found === expected ? null : `${String(found)}, not ${String(expected)}`);

  await everyCaller(bench, "pricing.view", [
    ["POST", path, 400],
    ["POST", path, 200, { body: asking() }],
  ]);

  // The seller's items are of the cards the shelf has them on, which the rows say.
  const stock = await databases.on("native", "pricing").query<{
    item_id: string;
    catalog_catalog_item_id: string;
  }>("SELECT item_id, catalog_catalog_item_id FROM pricing_inventory_item_inputs WHERE seller_account_id = $1 ORDER BY 1", [accounts.recovery]);
  const item = (n: number) => ({
    inventoryItemId: id("inv", n),
    catalogItemId: stock.rows.find((row) => row.item_id === id("inv", n))?.catalog_catalog_item_id,
  });

  const whole = await told("one whose cost is known", asking(item(known)));
  expect("one whose cost is known", whole.kind, "resolved");
  for (const [name, change] of [
    ["one whose cost nobody knows", item(unknown)],
    ["one bought in another currency", item(foreign)],
    ["one of another card", { ...item(known), catalogItemId: id("cat", 1) }],
    ["one nobody has", { inventoryItemId: "inv_nobody" }],
    ["an odd id", { inventoryItemId: words.trim(), catalogItemId: words.trim() }],
    ["at no price", { ...item(known), marketUnitPrice: price("0.00") }],
    ["at the highest price", { ...item(known), marketUnitPrice: price("9999999999.99") }],
    ["in another currency", { ...item(known), marketUnitPrice: price("12.34", "eur") }],
    ["many of one", { ...item(known), quantity: 1_000 }],
    ["yesterday", { ...item(known), effectiveAt: at(day + hour) }],
    ["to the microsecond", { ...item(known), effectiveAt: ago(2 * hour) }],
    ["in another zone", { ...item(known), effectiveAt: at(hour).replace("Z", "+05:30") }],
    ["tomorrow", { ...item(known), effectiveAt: at(-day) }],
  ] as const satisfies readonly (readonly [string, Row])[])
    await told(name, asking(change));

  const other = await told("one of a seller without terms", asking(), "stranger");
  expect("one of a seller without terms", other.reason, "terms-unavailable");
  for (const [connection, caller] of [
    ["ccn_1", "owner"],
    ["ccn_2", "recovery"],
    [unnamed, "owner"],
  ] as const) {
    const name = `on a channel by ${caller}`;
    const change = caller === "recovery" ? item(known) : {};
    const answer = await told(name, asking({ ...change, scope: channel(connection) }), caller);
    expect(name, answer.reason, "provider-unavailable");
  }

  for (const [name, status, body] of [
    ["on another's channel", 404, asking({ scope: channel("ccn_3") })],
    ["on a channel nobody has", 404, asking({ scope: channel("ccn_4") })],
    [
      "on a channel nobody has at no such day",
      404,
      asking({ scope: channel("ccn_4"), effectiveAt: "2026-02-30T10:00:00Z" }),
    ],
    ["on a channel with too long an id", 500, asking({ scope: channel(`${unnamed}c`) })],
    ["on no such day", 500, asking({ effectiveAt: "2026-02-30T10:00:00Z" })],
    ["on no such day on a channel", 500, asking({ scope: channel("ccn_2"), effectiveAt: "2026-02-30T10:00:00Z" })],
    ["before there was a policy", 500, asking({ effectiveAt: "2020-01-01T00:00:00Z" })],
    ["more than money counts", 500, asking({ ...item(known), quantity: 9_007_199_254_740_991 })],
    ["with an id no row can have", 500, asking({ inventoryItemId: "inv\u0000" })],
    ["with a card no row can have", 500, asking({ catalogItemId: "cat\u0000" })],
    ["without a body", 400, ""],
    ["what is no JSON", 400, "{"],
    ["null", 400, "null"],
    ["a list", 400, []],
    ["with an account", 400, asking({ accountId: accounts.stranger })],
    ["with a provider", 400, asking({ providerKey: "ebay" })],
    ["without a place", 400, asking({ scope: undefined })],
    ["with a place that says more", 400, asking({ scope: { ...channel("ccn_2"), providerKey: "ebay" } })],
    ["with a place of another kind", 400, asking({ scope: { kind: "shop" } })],
    ["on a channel nobody named", 400, asking({ scope: channel("") })],
    ["with spaces around an id", 400, asking({ inventoryItemId: "inv_1\ufeff" })],
    ["with a card that is a number", 400, asking({ catalogItemId: 1 })],
    ["with a price that is a number", 400, asking({ marketUnitPrice: price(12.34) })],
    ["with a price of one decimal", 400, asking({ marketUnitPrice: price("12.3") })],
    ["with a price below nothing", 400, asking({ marketUnitPrice: price("-1.00") })],
    ["with a price above what counts", 400, asking({ marketUnitPrice: price("10000000000.00") })],
    ["with a currency in capitals", 400, asking({ marketUnitPrice: price("12.34", "USD") })],
    ["with none", 400, asking({ quantity: 0 })],
    ["with half of one", 400, asking({ quantity: 0.5 })],
    ["with more than can be counted", 400, asking({ quantity: 9_007_199_254_740_992 })],
    ["with a day", 400, asking({ effectiveAt: "2026-12-01" })],
    ["without a zone", 400, asking({ effectiveAt: "2026-12-01T10:00:00" })],
    ["at the 61st second", 400, asking({ effectiveAt: "2026-12-01T10:00:61Z" })],
  ] as const satisfies readonly (readonly [string, number, unknown])[])
    await compare.same(`one ${name}`, status, ask(body));

  // More than the host has room for goes to the TypeScript API, and nothing after it does.
  const many = "ord_many_";
  for (const side of sides)
    await databases.on(side, "pricing").query(
      `INSERT INTO pricing_market_trades (order_id, line_id, inventory_item_id, seller_account_id, buyer_account_id,
         catalog_catalog_item_id, product_id, unit_price_amount, currency_code, quantity, sale_channel, order_created_at,
         sold_at, updated_at)
       SELECT $1::text || n, 'oln_1', $2, $3, $4, $5, 'near-mint', 4.99, 'USD', 1, 'listing', $6, $6, $6
         FROM generate_series(1, 40000) AS n`,
      [many, id("inv", known), accounts.recovery, accounts.stranger, item(known).catalogItemId, ago(7 * day)],
    );
  await compare.same("one of a seller with many sales", 200, ask(asking(item(known))), { relayed: true });
  for (const side of sides)
    await databases
      .on(side, "pricing")
      .query("DELETE FROM pricing_market_trades WHERE starts_with(order_id, $1)", [many]);
  await told("one of a seller with as many as before", asking(item(known)));
}
