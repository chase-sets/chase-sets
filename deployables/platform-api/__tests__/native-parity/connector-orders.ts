import { randomUUID } from "node:crypto";
import type { Bench } from "./bench";
import { accounts, insert } from "./callers";
import { named, print, toMillisecond, type Row } from "./channels-words";
import { context, doors } from "./channels-writes";
import { alike as standing } from "./connector-claims";
import type { Door } from "./compare";
import { brings, takes } from "./connector-ingests";
import { paired } from "./connector-pairing";
import { sides, type Side } from "./databases";
import { ago, day, hour } from "./times";

export const scans = "channel_order_history_scans";
export const members = "channel_order_history_members";
export const observations = "channel_order_observations";
const then = "2026-12-20T10:00:00.000Z";
const later = ago(-hour);
/** Whose orders they are, as TCGplayer's pages tell. */
export const seller = print("the seller");

export type Reader = Awaited<ReturnType<typeof reader>>;
/** An extension that may read a seller's orders, and the pass it reads them in. */
export async function reader(bench: Bench, door: Door = "front") {
  return { ...(await paired(bench, door)), door, scan: randomUUID() };
}
/** The next pass over the same orders. */
export const again = (of: Reader): Reader => ({ ...of, scan: randomUUID() });
/** An order's number, which no other connection has: they all are one seller's. */
export const number = ({ connection }: Reader, name: string) => `${connection}-${name}`;

/** How a pass begins. */
export const begun: Row = {
  listing: true,
  page_offset: 0,
  page_gap: false,
  page_failures: 0,
  last_list_total: null,
  total: null,
  checked: 0,
  new_orders_offset: 0,
  new_orders_read: false,
};
/** One order is asked for while others of the pass wait. */
export const asked = (of: Reader, name: string, more: Row = {}): Row => ({
  listing: false,
  requested_order: number(of, name),
  ...more,
});

/** Asks the last pairing of a connection for one read of the orders, as a claim of it does. */
export async function asks(bench: Bench, of: Reader, more: Row = {}) {
  const lease = randomUUID();
  const set = { requested_order: null, new_orders_requested: false, asks_shipping: false, ...more };
  const names = Object.keys(set);
  for (const side of sides) {
    const db = bench.databases.on(side, context);
    await db.query(
      `INSERT INTO ${scans} (connection_id, account_id, scan_id, pairing_id, status, due_at, last_attempt)
       SELECT connection_id, $2::text, $3::uuid, pairing_id, 'importing', $4::timestamptz, $4::timestamptz
       FROM channel_connector_pairings WHERE connection_id = $1 AND state = 'paired' ON CONFLICT DO NOTHING`,
      [named(of.connection), accounts.owner, of.scan, then],
    );
    await db.query(
      `UPDATE ${scans} s SET lease = $2::uuid, scan_id = $3::uuid, due_at = $4::timestamptz,
           pairing_id = coalesce((SELECT p.pairing_id FROM channel_connector_pairings p
             WHERE p.connection_id = $1 AND p.state = 'paired'), s.pairing_id)
         ${names.map((name, index) => `, ${name} = $${index + 5}`).join("")} WHERE connection_id = $1`,
      [named(of.connection), lease, of.scan, later, ...Object.values(set)],
    );
    await db.query(
      `INSERT INTO channel_connector_dispatch_windows
         (connection_id, pairing_id, reservation_id, nonce, cooldown_ms, not_before, completed)
       SELECT connection_id, pairing_id, 'history:' || $2::text, $2::uuid, 10000, $3::timestamptz, false
       FROM channel_connector_pairings WHERE connection_id = $1 AND state = 'paired'
       ON CONFLICT (connection_id) DO UPDATE SET pairing_id = EXCLUDED.pairing_id, nonce = EXCLUDED.nonce,
         reservation_id = EXCLUDED.reservation_id, not_before = EXCLUDED.not_before, completed = false`,
      [named(of.connection), lease, later],
    );
  }
  return lease;
}

export const sent = (lease: string, result: unknown, more: Row = {}) => ({
  inboundKind: "order-history/v1",
  lease,
  result,
  ...more,
});
export const just = (kind: string) => ({ kind });
const look = (of: string) => print(`how ${of} looks`);
/** A page of the list, with some orders that look otherwise than they did. */
export const page = (of: Reader, names: readonly string[], total = names.length, changed: readonly string[] = []) => ({
  kind: "page",
  seller,
  references: names.map((name) => number(of, name)),
  signatures: names.map((name) => look(changed.includes(name) ? `${name} now` : name)),
  total,
});
export const line = (more: Row = {}) => ({
  productId: "7",
  skuId: "70",
  quantity: 2,
  unitPriceAmount: "1.50",
  ...more,
});
export const address = {
  name: "A Buyer \u{1f0cf}",
  line1: "1 Road",
  line2: "Flat 2",
  city: "Town",
  state: "NY",
  postalCode: "10001",
  country: "US",
};
const sold = toMillisecond(day);
/** One order as TCGplayer shows it. */
export const detail = (of: Reader, name: string, order: Row = {}, more: Row = {}) => ({
  kind: "detail",
  seller,
  order: {
    orderNumber: number(of, name),
    soldAt: sold,
    status: "ready",
    lines: [line()],
    gross: 431,
    fees: null,
    shipping: 131,
    refund: 0,
    ...order,
  },
  ...more,
});

/** One read: it is asked for and brought. */
export async function reads(bench: Bench, of: Reader, name: string, result: unknown, more: Row = {}) {
  const lease = await asks(bench, of, more);
  await takes(bench, name, brings(of.access, of.connection, sent(lease, result)), of.door);
}

const telling = `SELECT concat_ws(' ', status, CASE WHEN lease IS NOT NULL THEN 'asked' END,
    CASE WHEN listing THEN 'lists' END, 'at ' || page_offset, CASE WHEN page_gap THEN 'gap' END,
    CASE WHEN page_failures > 0 THEN 'failed ' || page_failures END, checked || ' of ' || coalesce(total::text, 'none'),
    CASE WHEN lease IS NULL THEN 'due ' || round(extract(epoch FROM due_at - last_attempt) / 60) END,
    CASE WHEN new_orders_offset > 0 THEN 'new at ' || new_orders_offset END,
    CASE WHEN new_orders_read THEN 'all new' END) AS stands FROM ${scans} WHERE connection_id = $1`;
const roster = `SELECT coalesce(string_agg(concat_ws(' ', regexp_replace(order_number, '^[0-9]+-', ''),
    CASE WHEN checked THEN 'read' WHEN missing THEN 'missing' ELSE 'waits' END, CASE WHEN new_order THEN 'new' END,
    CASE WHEN shipping_read THEN 'shipped' END, CASE WHEN scan_id <> $2::uuid THEN 'old' END), ', ' ORDER BY order_number), '')
    AS stands FROM ${members} WHERE connection_id = $1`;
async function is(bench: Bench, name: string, right: string, sql: string, values: readonly unknown[]) {
  for (const side of sides) {
    const { rows } = await bench.databases.on(side, context).query<{ stands: string }>(sql, [...values]);
    const stands = rows[0]?.stands;
    bench.compare.note(`${name}, ${side}`, stands === right ? null : `is "${stands}", not "${right}"`);
  }
}
/** The reading of a connection's orders stands like this on both sides. */
export const stands = (bench: Bench, name: string, of: Reader, right: string) =>
  is(bench, name, right, telling, [named(of.connection)]);
/** So does each order that is to be read or was. */
export const lists = (bench: Bench, name: string, of: Reader, right: string) =>
  is(bench, `the orders, ${name}`, right, roster, [named(of.connection), of.scan]);
/** So often was an order told to be a sale. */
export const sales = (bench: Bench, name: string, of: Reader, order: string, right: number) =>
  is(
    bench,
    `the sales of ${name}`,
    `${right}`,
    `SELECT count(*)::text AS stands FROM ${observations} WHERE order_reference = $1 AND provider_event_id LIKE 'tcgh.%'`,
    [number(of, order)],
  );
/** What was handed to packing of an order. */
export const packages = (bench: Bench, name: string, of: Reader, order: string, right: string) =>
  is(
    bench,
    `what is packed of ${name}`,
    right,
    `SELECT coalesce(string_agg(concat_ws(' ', record->>'variant', record->'providerOrderStatus'->>'value'), ', '
         ORDER BY received_at, record->>'variant'), '') AS stands
       FROM (SELECT received_at, payload->'records'->0 AS record FROM channel_connector_inbound_payloads) one
       WHERE record->>'externalOrderReference' = $1`,
    [number(of, order)],
  );

/** An order that was listed before. */
export async function member(bench: Bench, of: Reader, name: string, more: Row = {}) {
  const row = { connection_id: named(of.connection), order_number: number(of, name), scan_id: of.scan, ...more };
  for (const side of sides) await insert(bench.databases.on(side, context), members, row);
}
const known = (name: string): Row => ({ checked: true, signature: look(name), recorded_signature: look(name) });
/** An order that was brought before by something else than its history. */
export async function observed(bench: Bench, of: Reader, name: string, record: unknown = null) {
  for (const side of sides)
    await insert(bench.databases.on(side, context), observations, {
      provider_event_id: `seeded:${number(of, name)}`,
      connection_id: named(of.connection),
      account_id: accounts.owner,
      sequence: 1,
      pull_id: "pull-1",
      order_reference: number(of, name),
      record,
      state: "completed",
      received_at: then,
    });
}

/** What both sides have stored of the orders. */
export async function alike(bench: Bench, when: string) {
  await standing(bench, when);
  for (const [table, key] of [
    [scans, "connection_id"],
    [members, "connection_id, order_number"],
    ["channel_order_history", "order_number"],
    ["channel_order_history_revisions", "order_number, revision"],
    [observations, "provider_event_id"],
    ["channel_tcgplayer_seller_bindings", "connection_id"],
    ["channel_tcgplayer_seller_binding_accounts", "account_id"],
    ["channel_connector_inbound_events", "provider_event_id"],
    ["channel_connector_inbound_payloads", "provider_event_id"],
  ] as const) {
    const row = table.includes("inbound") ? "to_jsonb(row) - 'received_at'" : "to_jsonb(row)";
    await bench.compare.rows(
      `${table}, ${when}`,
      (side: Side) => bench.databases.on(side, context),
      `SELECT (${row})::text AS row FROM ${table} row ORDER BY ${key}`,
    );
  }
}

/** A pass reads the list and then each order, and the next one what is another by then. */
export async function passes(bench: Bench) {
  for (const door of doors) {
    const of = await reader(bench, door);
    const old = again(of);
    await member(bench, old, "C", known("C"));
    // Orders that sold here are asked for again once the list has them no more, until they are over.
    for (const [name, since, status, readAt, isSale] of [
      ["OLD-1", 40 * day, "shipped", null, true],
      ["OLD-2", 40 * day, "ready", ago(2 * day), true],
      ["OLD-3", 40 * day, "other", ago(hour), true],
      ["OLD-4", 40 * day, "delivered", null, true],
      ["OLD-5", 200 * day, "shipped", null, true],
      ["OLD-6", 40 * day, "shipped", null, false],
    ] as const) {
      await member(bench, old, name, { ...known(name), read_at: readAt });
      const { order } = detail(of, name, { soldAt: toMillisecond(since), status });
      for (const side of sides)
        await insert(bench.databases.on(side, context), "channel_order_history", {
          account_id: accounts.owner,
          order_number: number(of, name),
          sold_at: order.soldAt,
          revision: 1,
          source: "connector",
          facts: order,
        });
      if (isSale) await observed(bench, of, name);
    }

    await reads(bench, of, "a page", page(of, ["A", "B"], 3), begun);
    await stands(bench, "after a page", of, "importing lists at 1 0 of none due 0");
    await reads(bench, of, "the last page", page(of, ["B", "C"], 3));
    await stands(bench, "after the last page", of, "importing at 1 1 of 5 due 0");
    await lists(
      bench,
      "once they are listed",
      of,
      "A waits, B waits, C read, OLD-1 waits, OLD-2 waits, OLD-3 read old, OLD-4 read old, OLD-5 read old, OLD-6 read old",
    );
    await reads(bench, of, "an order", detail(of, "A"), asked(of, "A"));
    await stands(bench, "after an order", of, "importing at 1 2 of 5 due 0");
    await reads(
      bench,
      of,
      "another order",
      detail(of, "B", { soldAt: "2026-12-01T23:30:00.25-05:00" }),
      asked(of, "B"),
    );
    const ended = detail(of, "OLD-1", { soldAt: toMillisecond(40 * day), status: "delivered" });
    await reads(bench, of, "an order that sold here", ended, asked(of, "OLD-1"));
    await reads(bench, of, "an order that is gone", just("missing"), asked(of, "OLD-2"));
    await stands(bench, "after the pass", of, "gaps at 1 4 of none due 60");
    await lists(bench, "after the pass", of, "A read, B read, C read, OLD-1 read, OLD-2 missing, OLD-3 read old");

    const next = again(of);
    await reads(bench, next, "the list again", page(of, ["A", "B"], 2, ["B"]), begun);
    await stands(bench, "after the list again", next, "importing at 0 1 of 2 due 0");
    await reads(bench, next, "what is another", detail(of, "B", { status: "cancelled", refund: 300 }), asked(of, "B"));
    await stands(bench, "after the next pass", next, "sampled at 0 2 of none due 60");
    await lists(bench, "after the next pass", next, "A read, B read, OLD-2 missing old, OLD-3 read old");
    const last = again(of);
    await reads(bench, last, "a list of nothing", page(of, []), begun);
    await stands(bench, "after a list of nothing", last, "sampled at 0 0 of none due 60");
    await lists(bench, "after a list of nothing", last, "OLD-2 missing old, OLD-3 read old");
  }
  await alike(bench, "after every pass");
}

/** The orders that wait to ship have a list of their own, between passes and in one. */
export async function waiting(bench: Bench) {
  const of = await reader(bench);
  const turn: Row = {
    listing: false,
    new_orders_requested: true,
    new_orders_due_at: then,
    rescan_at: later,
    asks_shipping: true,
  };
  await member(bench, of, "K1", known("K1"));
  await member(bench, of, "K2", { ...known("K2"), shipping_read: true });
  await member(bench, of, "K3", { ...known("K3"), shipping_read: true });
  await member(bench, again(of), "K4", { ...known("K4"), shipping_read: true });
  await reads(bench, of, "new orders", page(of, ["K1", "K2", "K3", "K4", "K5"], 7, ["K3"]), turn);
  await stands(bench, "after new orders", of, "sampled at 0 2 of none due 0 new at 3");
  await lists(
    bench,
    "after new orders",
    of,
    "K1 waits new, K2 read shipped, K3 waits new shipped, K4 read new shipped, K5 waits new",
  );
  await reads(bench, of, "the last new orders", page(of, ["K6"], 4), turn);
  await stands(bench, "after the last new orders", of, "sampled at 0 2 of none due 0 all new");
  for (const [name, result, more] of [
    ["no orders where there are some", page(of, [], 9), {}],
    ["a list that is to begin again", page(of, ["K6"]), { new_orders_due_at: null }],
    ["new orders nobody can read", just("unreadable"), { new_orders_offset: 3 }],
    ["new orders that are not there", just("unavailable"), { new_orders_offset: 3 }],
  ] as const) {
    await reads(bench, of, name, result, { ...turn, ...more });
    await stands(bench, `after ${name}`, of, "sampled at 0 2 of none due 0");
  }
  await reads(bench, of, "nobody at the list", just("sign-in"), { ...turn, new_orders_read: true });
  await stands(bench, "after nobody at the list", of, "sign-in at 0 2 of none due 5");

  // In a pass, which goes on where it was.
  await member(bench, of, "K7");
  const within = { ...turn, listing: true, page_offset: 20, asks_shipping: false };
  await reads(bench, of, "new orders in a pass", page(of, ["K2", "K7"]), within);
  await stands(bench, "after new orders in a pass", of, "importing lists at 20 2 of none due 0 all new");
  await reads(bench, of, "a new order", detail(of, "K1"), asked(of, "K1", { asks_shipping: true }));
  await stands(bench, "after a new order", of, "sampled at 20 3 of none due 0 all new");
  await lists(
    bench,
    "after a new order",
    of,
    "K1 read new shipped, K2 read shipped, K3 waits new shipped, K4 read new shipped, K5 waits new, K6 waits new, K7 waits new",
  );
  await alike(bench, "after every new order");
}

/** What could not be read is asked for again, and passed by after some time. */
export async function failed(bench: Bench) {
  const all = await reader(bench);
  const begins = async (of: Reader, name: string, result: unknown, right: string, more: Row = begun) => {
    await reads(bench, of, name, result, more);
    await stands(bench, `after ${name}`, of, right);
  };
  await begins(again(all), "nobody signed in", just("sign-in"), "sign-in lists at 0 0 of none due 5");

  let of = again(all);
  const nothing = just("unavailable");
  const fifty = { ...begun, last_list_total: 50 };
  await begins(of, "no page", nothing, "unavailable lists at 0 failed 1 0 of none due 5", fifty);
  await begins(of, "no page again", nothing, "unavailable lists at 0 failed 2 0 of none due 5", {});
  await begins(of, "no page at all", nothing, "importing lists at 20 gap 0 of none due 0", {});
  await begins(of, "a page nobody can read", just("unreadable"), "importing lists at 40 gap 0 of none due 0", {});
  await begins(of, "the last nobody can read", just("unreadable"), "gaps at 60 gap 0 of none due 60", {});
  of = again(all);
  await begins(of, "a first page nobody can read", just("unreadable"), "importing lists at 20 gap 0 of none due 0");
  await begins(of, "nor the second", just("unreadable"), "gaps at 40 gap 0 of none due 60", {});
  await begins(again(all), "a page that ends too early", page(all, [], 5), "gaps at 0 gap 0 of none due 60");

  of = again(all);
  await begins(of, "two orders", page(of, ["X1", "X2"]), "importing at 0 0 of 2 due 0");
  const first = asked(of, "X1");
  await begins(of, "no order", nothing, "unavailable at 0 0 of 2 due 5", first);
  await begins(of, "no order again", nothing, "unavailable at 0 0 of 2 due 5", first);
  await begins(of, "no order at all", nothing, "importing at 0 0 of 2 due 0", first);
  await begins(of, "an order nobody can read", just("unreadable"), "gaps at 0 0 of none due 60", asked(of, "X2"));
  await lists(bench, "that were not read", of, "X1 missing, X2 missing");

  const other = { ...page(all, ["Y"]), seller: print("another seller") };
  of = again(all);
  await begins(of, "another seller", just("wrong-seller"), "wrong-seller lists at 0 0 of none due 5");
  await begins(of, "the orders of another", other, "wrong-seller lists at 0 0 of none due 5");
  await lists(bench, "after those of another", of, "X1 missing old, X2 missing old");
  await begins(of, "the seller again", page(all, []), "sampled at 0 0 of none due 60");
  await lists(bench, "of the seller", of, "");
  const more = asked(all, "Y");
  await begins(
    again(all),
    "an order of another",
    { ...detail(all, "Y"), seller: other.seller },
    "wrong-seller at 0 0 of none due 5",
    more,
  );
  await alike(bench, "after everything that could not be read");
}
