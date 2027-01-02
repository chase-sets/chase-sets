import { randomUUID } from "node:crypto";
import type { Bench } from "./bench";
import { accounts } from "./callers";
import { named, print, toMillisecond, type Row } from "./channels-words";
import { context, doors, everywhere } from "./channels-writes";
import { trap } from "./collections-failures";
import type { Door } from "./compare";
import { alike as standing } from "./connector-claims";
import { brings, says, takes } from "./connector-ingests";
import * as held from "./connector-pairing";
import { paired, type Both } from "./connector-pairing";
import { seller } from "./connector-orders";
import { sides, type Side } from "./databases";
import { card } from "./inventory-words";
import { ago, hour, minute } from "./times";

const kind = "seller-market-evidence/v1";
const requests = "channel_seller_market_evidence_requests";
const subjects = "channel_seller_market_evidence_subjects";
const products = "channel_seller_market_evidence_products";
const bindings = "channel_tcgplayer_seller_bindings";
const closing = "channel_tcgplayer_seller_binding_accounts";
const issued = toMillisecond(minute);
const seen = toMillisecond(minute / 2);
const base = ago(0);

type Of = Awaited<ReturnType<typeof paired>>;
const posture = (pages: number) => ({
  salesOffset: 0,
  salesLimit: 100,
  salesPageSize: 25,
  salesPageBudget: pages,
  salesConditions: [],
  salesLanguages: [],
  salesVariants: [],
  salesListingType: "ListingWithoutPhotos",
  listingsVerifiedOnly: true,
  listingsPageSize: 50,
  listingsPageBudget: 2,
  listingsDeliveredCeiling: "10000.00",
  historyRange: "annual",
  timeoutMs: 15_000,
});
type Wish = Readonly<{ request: string; pages: number; cards: readonly number[] }>;

/** Asks the last pairing of a connection for the prices of some cards, as a claim of it does. */
async function wants(
  bench: Bench,
  { connection }: Of,
  {
    pages = 4,
    cards = [101, 202],
    more = {},
  }: Readonly<{ pages?: number; cards?: readonly number[]; more?: Row }> = {},
): Promise<Wish> {
  const request = randomUUID();
  const asked = {
    contractVersion: 1,
    requestId: request,
    phase: "secondary",
    issuedAt: issued,
    products: cards.map((id) => ({ productId: id, skuIds: [id * 10, id * 10 + 1], skuTargetCount: 2 })),
    posture: posture(pages),
  };
  const items = Object.fromEntries(cards.map((id) => [`${id}`, card(id)]));
  await everywhere(
    bench,
    `INSERT INTO ${requests} (request_id, connection_id, account_id, pairing_id, grant_id, request, catalog_items,
         currency_code, issued_at, expires_at, first_read)
       SELECT $2::uuid, connection_id, $3, pairing_id, grant_id, $4::jsonb, $5::jsonb, 'USD', $6, $7, true
       FROM channel_connector_pairings WHERE connection_id = $1 AND state = 'paired'`,
    [named(connection), request, accounts.owner, JSON.stringify(asked), JSON.stringify(items), issued, ago(-hour)],
  );
  for (const [name, is] of Object.entries(more))
    await everywhere(bench, `UPDATE ${requests} SET ${name} = $2 WHERE request_id = $1::uuid`, [request, is]);
  return { request, pages, cards };
}

const answered = {
  status: "observed",
  httpStatusClass: "none",
  credentialsMode: "include",
  requestedAt: issued,
  responseObservedAt: seen,
  rejectedRows: 0,
};
const long = (of: string) => of.padEnd(64, "-");
type Read = Readonly<{
  /** How many hours ago each was sold. */
  sold?: readonly number[];
  listed?: number;
  /** There is more than was read. */
  isCut?: boolean;
  isLong?: boolean;
  sales?: Row;
  listings?: Row;
}>;
/** What was read of a card. */
function shown(
  id: number,
  { sold = [], listed = 2, isCut = false, isLong = false, sales = {}, listings = {} }: Read = {},
) {
  const word = (of: string) => (isLong ? long(of) : of);
  const total = isCut ? 400 : sold.length;
  return {
    productId: id,
    sales: {
      ...answered,
      rows: sold.map((hours, index) => ({
        condition: word("Near Mint"),
        variant: word("Holofoil"),
        language: word("English"),
        listingType: word("ListingWithoutPhotos"),
        quantity: index + 1,
        purchasePrice: "4.25",
        shippingPrice: "0.99",
        orderDate: toMillisecond(hours * hour),
      })),
      coverage: isCut ? "page-budget-truncated" : "complete",
      pagesFetched: Math.max(1, Math.ceil(sold.length / 25)),
      returnedCount: sold.length,
      firstReportedTotal: total,
      lastReportedTotal: total,
      firstResultCount: Math.min(25, sold.length),
      lastResultCount: Math.min(25, sold.length),
      lastNextPage: isCut ? "Yes" : "",
      ...sales,
    },
    listings: {
      ...answered,
      rows: Array.from({ length: listed }, (_, index) => ({
        sellerOrdinal: index + 1,
        condition: word("Near Mint"),
        printing: word("Holofoil"),
        language: word("English"),
        price: `${index}.50`,
        sellerShippingPrice: "1.25",
      })),
      coverage: "complete",
      pagesFetched: 1,
      // One of them was the seller's own.
      returnedCount: listed + 1,
      reportedTotal: listed + 1,
      ...listings,
    },
    history: {
      status: "not-requested",
      httpStatusClass: "none",
      credentialsMode: null,
      requestedAt: null,
      responseObservedAt: null,
      rejectedRows: 0,
      rows: [],
      coverage: "unknown",
      resultCount: 0,
      bucketCount: 0,
    },
  };
}
const silent: Row = {
  status: "unavailable",
  httpStatusClass: "4xx",
  responseObservedAt: null,
  rows: [],
  coverage: "unknown",
  pagesFetched: 0,
  returnedCount: 0,
  reportedTotal: null,
};
const batch = ({ request, pages }: Wish, cards: readonly unknown[], more: Row = {}) =>
  JSON.stringify({
    contractVersion: 1,
    requestId: request,
    phase: "secondary",
    posture: posture(pages),
    products: cards,
    ...more,
  });
const sent = (wish: Wish, text: unknown, more: Row = {}) => ({
  inboundKind: kind,
  requestId: wish.request,
  seller,
  ownListingsExcluded: true,
  batch: text,
  ...more,
});

async function is(bench: Bench, name: string, right: string, sql: string, values: readonly unknown[]) {
  for (const side of sides) {
    const { rows } = await bench.databases.on(side, context).query<{ stands: string }>(sql, [...values]);
    const stands = rows[0]?.stands;
    bench.compare.note(`${name}, ${side}`, stands === right ? null : `is "${stands}", not "${right}"`);
  }
}
/** When the next prices may be asked for, and of which cards an answer said all. */
const stands = (bench: Bench, name: string, { request }: Wish, right: string) =>
  is(
    bench,
    name,
    right,
    `SELECT concat_ws(' ', CASE WHEN admitted_digest IS NULL THEN 'asked' ELSE 'answered' END,
        'next in ' || round(extract(epoch FROM next_request_at - admitted_at)),
        (SELECT 'of ' || string_agg(key, ' ' ORDER BY key) FROM jsonb_object_keys(product_checks) AS one (key))) AS stands
      FROM ${requests} WHERE request_id = $1::uuid`,
    [request],
  );
/** What is remembered of the cards: how many hours ago the last was sold, and in how many days all of it is read again. */
const knows = (bench: Bench, name: string, { connection }: Of, right: string) =>
  is(
    bench,
    `what is known, ${name}`,
    right,
    `SELECT coalesce(string_agg(concat_ws(' ', provider_product_id,
        'sold ' || round(extract(epoch FROM $2::timestamptz - latest_sale_at) / 3600),
        'whole in ' || round(extract(epoch FROM full_read_after - read_at) / 86400)), ', ' ORDER BY provider_product_id), '')
        AS stands FROM ${products} WHERE connection_id = $1`,
    [named(connection), base],
  );
/** The sales and the listings of each card that Pricing is told, by event. */
const tells = (bench: Bench, name: string, { request }: Wish, right: string) =>
  is(
    bench,
    `what is told, ${name}`,
    right,
    `SELECT coalesce(string_agg(cards, '; ' ORDER BY stream_version), '') AS stands FROM (
        SELECT stream_version, (SELECT string_agg(concat(one->>'providerProductId', ': ',
            jsonb_array_length(one#>'{sales,rows}'), '+', jsonb_array_length(one#>'{listings,rows}')), ', ')
          FROM jsonb_array_elements(payload->'products') AS one) AS cards
        FROM event_store_events WHERE stream_id = 'channels.seller-market-evidence-' || $1) AS each`,
    [request],
  );

/** How far the sales and the listings of each card are told to be all, and which listings they are of. */
const scoped = (bench: Bench, name: string, { request }: Wish, right: string) =>
  is(
    bench,
    `what is told of ${name}`,
    right,
    `SELECT string_agg(concat_ws(' ', one->>'providerProductId', one#>>'{sales,coverage}', one#>>'{listings,coverage}',
        one#>>'{listings,printing}', one#>>'{listings,language}'), '; ' ORDER BY stream_version, place) AS stands
      FROM event_store_events, jsonb_array_elements(payload->'products') WITH ORDINALITY AS each (one, place)
      WHERE stream_id = 'channels.seller-market-evidence-' || $1`,
    [request],
  );

/** What both sides have stored. */
async function alike(bench: Bench, when: string) {
  await standing(bench, when);
  for (const [table, key] of [
    [subjects, "connection_id"],
    [requests, "connection_id, request_id"],
    [products, "connection_id, provider_product_id"],
    [bindings, "connection_id"],
    [closing, "account_id"],
  ] as const)
    await bench.compare.rows(
      `${table}, ${when}`,
      (side: Side) => bench.databases.on(side, context),
      `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`,
    );
}

const every = (count: number, hours: number) => Array.from({ length: count }, (_, index) => 1 + index * hours);

/** A card is read in full first and then by its newest sales, and Pricing is told only what is new. */
export async function priced(bench: Bench) {
  for (const door of doors) {
    const of = await paired(bench, door);
    const brought = (name: string, body: unknown) => takes(bench, name, brings(of.access, of.connection, body), door);
    // First asked more than a day ago, so the slower first day is over. `priced` on its first day is below.
    const whole = await wants(bench, of, { more: { issued_at: ago(25 * hour) } });
    const first = sent(whole, batch(whole, [shown(101, { sold: [24, 72] }), shown(202, { listed: 1 })]));
    await brought("the first prices", first);
    const after = async (name: string, wish: Wish, right: readonly [how: string, known: string, told: string]) => {
      await stands(bench, `${name}, ${door}`, wish, right[0]);
      await knows(bench, `${name}, ${door}`, of, right[1]);
      await tells(bench, `${name}, ${door}`, wish, right[2]);
    };
    const firstly = [
      "answered next in 40 of 101 202",
      "101 sold 24 whole in 90, 202 whole in 90",
      "101: 2+2, 202: 0+1",
    ] as const;
    await after("the first prices", whole, firstly);
    await brought("the same once more", first);
    await after("the same once more", whole, firstly);

    const newest = await wants(bench, of, { pages: 1 });
    await brought(
      "prices that go on",
      sent(newest, batch(newest, [shown(101, { sold: [2, 30, 60], isCut: true }), shown(202, { listings: silent })])),
    );
    await after("prices that go on", newest, [
      "answered next in 900 of 101",
      "101 sold 2 whole in 90, 202 whole in 90",
      "101: 2+2, 202: 0+0",
    ]);

    const gap = await wants(bench, of, { pages: 1 });
    await brought(
      "prices with some missing between",
      sent(gap, batch(gap, [shown(101, { sold: [1], isCut: true }), shown(202, { sold: [5], listed: 0 })])),
    );
    await after("prices with some missing between", gap, [
      "answered next in 40 of 101 202",
      "101 sold 1 whole in 0, 202 sold 5 whole in 90",
      "101: 1+2, 202: 1+0",
    ]);

    const crowd = await wants(bench, of);
    await brought(
      "a card that sells all day",
      sent(crowd, batch(crowd, [shown(101, { sold: every(25, 0.5) }), shown(202, { sold: every(50, 12) })])),
    );
    await after("a card that sells all day", crowd, [
      "answered next in 60 of 101 202",
      "101 sold 1 whole in 0, 202 sold 1 whole in 90",
      "101: 25+2, 202: 50+2",
    ]);

    const strange = await wants(bench, of);
    await brought(
      "a sale that is still to come and a row nobody could read",
      sent(
        strange,
        batch(strange, [
          shown(101, { sold: [-24, 12] }),
          shown(202, { sales: { rejectedRows: 1, returnedCount: 1, firstReportedTotal: 1, lastReportedTotal: null } }),
        ]),
      ),
    );
    await after("a sale that is still to come", strange, [
      "answered next in 40 of 101",
      "101 sold 1 whole in 90, 202 sold 1 whole in 0",
      "101: 2+2, 202: 0+2",
    ]);

    // Five sales are what somebody who is not signed in is shown, so they count as no read of the sales.
    const only = { 202: { printing: "Holofoil", language: "English" }, 303: { printing: "Normal" } };
    const five = await wants(bench, of, { more: { listings_only: JSON.stringify(only) } });
    await brought(
      "a card of five sales",
      sent(five, batch(five, [shown(101, { sold: [12] }), shown(202, { sold: every(5, 1) })])),
    );
    await after("a card of five sales", five, [
      "answered next in 40 of 101",
      "101 sold 1 whole in 90, 202 sold 1 whole in 0",
      "101: 1+2, 202: 5+2",
    ]);
    await scoped(
      bench,
      `a card of five sales, ${door}`,
      five,
      "101 complete complete; 202 unknown complete Holofoil English",
    );
    await is(
      bench,
      `cards of five sales, ${door}`,
      "202",
      `SELECT array_to_string(five_sales_products, ' ') AS stands FROM ${requests} WHERE request_id = $1::uuid`,
      [five.request],
    );

    const large = await wants(bench, of, { cards: [101, 202, 303] });
    const much = { sold: every(100, 24), listed: 0, isLong: true };
    await brought(
      "prices of more than one event",
      sent(
        large,
        batch(
          large,
          large.cards.map((id) => shown(id, much)),
        ),
      ),
    );
    await tells(bench, `more than one event, ${door}`, large, "101: 100+0; 202: 100+0; 303: 100+0");
    await held.shows(bench, of.connection, "paired", door);

    const begun = await paired(bench, door);
    const day = await wants(bench, begun);
    const cards = [shown(101, { sold: [24] }), shown(202)];
    await takes(bench, "the first day", brings(begun.access, begun.connection, sent(day, batch(day, cards))), door);
    await stands(bench, `the first day, ${door}`, day, "answered next in 90 of 101 202");
  }
  await alike(bench, "after the prices");
}

/** Who may not say what was read, and what is no answer to what was asked. */
export async function refusals(bench: Bench) {
  const of = await paired(bench);
  const no = (name: string, status: number, code: string, body: unknown, by: Both = of.access, door: Door = "front") =>
    says(bench, name, status, code, brings(by, of.connection, body), door);
  const wish = await wants(bench, of);
  const both = [shown(101, { sold: [24] }), shown(202)];
  const text = batch(wish, both);
  const good = sent(wish, text);

  const bodies: Readonly<Record<string, unknown>> = {
    "something else": { ...good, more: 1 },
    "no request": { ...good, requestId: undefined },
    "a request of another kind": { ...good, requestId: "11111111-2222-1333-8444-555555555555" },
    "no seller": { ...good, seller: "the seller" },
    "the seller's own listings": { ...good, ownListingsExcluded: false },
    "no text": { ...good, batch: both },
    "an empty text": { ...good, batch: "" },
    "half of JSON": { ...good, batch: "{" },
    "spaces in it": { ...good, batch: `${text} ` },
    "a number somebody else wrote": { ...good, batch: text.replace('"quantity":1,', '"quantity":1.0,') },
    "a member twice": { ...good, batch: text.replace('"phase"', '"contractVersion":1,"phase"') },
    "another order of members": {
      ...good,
      batch: text.replace(
        '"condition":"Near Mint","variant":"Holofoil"',
        '"variant":"Holofoil","condition":"Near Mint"',
      ),
    },
    "another request in it": sent(wish, batch(wish, both, { requestId: randomUUID() })),
    "another way to read": sent(wish, batch(wish, both, { posture: posture(1) })),
    "one card": sent(wish, batch(wish, both.slice(1))),
    "the cards turned": sent(wish, batch(wish, [...both].reverse())),
    "a label of another script": sent(wish, text.replace("Near Mint", "N\u00e9ar Mint")),
    "a price without cents": sent(wish, text.replace('"4.25"', '"4"')),
    "too many sold": sent(wish, text.replace('"quantity":1,', '"quantity":100001,')),
    "a seller nobody met": sent(wish, text.replace('"sellerOrdinal":2', '"sellerOrdinal":3')),
    "a day there is not": sent(wish, text.replace(/"orderDate":"[^"]+"/u, '"orderDate":"2026-02-30T10:00:00.000Z"')),
  };
  const odd: Readonly<Record<string, Read>> = {
    "fewer sales than it says": { sales: { returnedCount: 1, lastReportedTotal: 1 } },
    "fewer listings than are shown": { listings: { returnedCount: 1, reportedTotal: 1 } },
    "an answer before the request": { sales: { responseObservedAt: toMillisecond(2 * minute) } },
    "a request of long ago": { sales: { requestedAt: toMillisecond(hour) } },
    "an answer of tomorrow": { sales: { responseObservedAt: toMillisecond(-24 * hour) } },
    "no answer and some rows": { listings: { ...silent, returnedCount: 1 } },
    "too many pages": { sales: { pagesFetched: 5 } },
  };
  for (const [name, body] of Object.entries(bodies)) await no(name, 400, "invalid-input", body);
  for (const [name, read] of Object.entries(odd))
    await no(name, 400, "invalid-input", sent(wish, batch(wish, [shown(101, read), shown(202)])));
  const nothing = { sales: { ...silent, reportedTotal: undefined }, listings: silent };
  const unseen = {
    ...nothing,
    sales: {
      ...nothing.sales,
      firstReportedTotal: null,
      lastReportedTotal: null,
      firstResultCount: null,
      lastResultCount: null,
      lastNextPage: null,
    },
  };
  await no("nothing was seen", 400, "invalid-input", sent(wish, batch(wish, [shown(101, unseen), shown(202, unseen)])));

  const conflicts = (name: string, body: unknown) => no(name, 403, "authorization-refused", body);
  await conflicts("what nobody asked for", sent({ ...wish, request: randomUUID() }, text));
  const over = await wants(bench, of, { more: { expires_at: ago(1_000) } });
  await conflicts("what was asked for too long ago", sent(over, batch(over, both)));
  const broken = await wants(bench, of, { more: { request: "{}" } });
  await conflicts("what was asked for, which nobody can read", sent(broken, batch(broken, both)));
  const other = await wants(bench, of, { more: { pairing_id: "another" } });
  await no("what another pairing was asked", 403, "authorization-refused", sent(other, batch(other, both)));
  const renewed = await wants(bench, of, { more: { grant_id: "another" } });
  await no("what another grant was asked", 403, "authorization-refused", sent(renewed, batch(renewed, both)));
  await stands(bench, "after what was no answer", wish, "asked");

  for (const door of doors) {
    await no("no access", 403, "authorization-refused", good, { typescript: "cc_at_none", native: "cc_at_none" }, door);
    await held.belongs(bench, 1, "revoked");
    await no("an extension of who left", 403, "authorization-refused", good, of.access, door);
    await held.belongs(bench, 1, "active");
    await everywhere(
      bench,
      `INSERT INTO ${closing} (account_id, closed_at) VALUES ($1, ${held.past})
         ON CONFLICT (account_id) DO UPDATE SET closed_at = EXCLUDED.closed_at`,
      [accounts.owner],
    );
    await no("an account that closed", 403, "authorization-refused", good, of.access, door);
    await everywhere(bench, `UPDATE ${closing} SET closed_at = NULL WHERE account_id = $1`, [accounts.owner]);
  }
  await takes(bench, "the prices after all", brings(of.access, of.connection, good), "front");
  await conflicts("another answer", sent(wish, batch(wish, [shown(101), shown(202)])));
  await tells(bench, "another answer", wish, "101: 1+2, 202: 0+2");

  const next = await wants(bench, of);
  const theirs = sent(next, batch(next, both), { seller: print("another seller") });
  for (const door of doors) await no("another seller's", 403, "authorization-refused", theirs, of.access, door);
  await stands(bench, "after another seller's", next, "asked");
  await alike(bench, "while another seller is signed in");
  await takes(
    bench,
    "the seller's own after that",
    brings(of.access, of.connection, sent(next, batch(next, both))),
    "front",
  );
  const late = await wants(bench, of);
  await held.goesOn(bench, of.connection, "paused");
  for (const door of doors)
    await no("in a pause", 403, "authorization-refused", sent(late, batch(late, both)), of.access, door);
  await alike(bench, "after everyone who was refused");
}

/** What is not kept whole is not kept at all, and may be brought again. */
export async function unanswered(bench: Bench) {
  for (const door of doors) {
    const of = await paired(bench, door);
    const wish = await wants(bench, of);
    const body = sent(wish, batch(wish, [shown(101, { sold: [24] }), shown(202)]));
    const ask = brings(of.access, of.connection, body);
    const fails = (name: string) => says(bench, name, 503, "unavailable", ask, door);
    for (const table of [requests, bindings, closing, subjects, products])
      await held.away(bench, context, table, () => fails(`without ${table}`));
    for (const [table, on] of [
      [requests, "UPDATE"],
      [products, "INSERT"],
      ["event_store_events", "INSERT"],
    ] as const) {
      const broken = { table, on: `BEFORE ${on} ON ${table}`, when: "true" };
      const undo = await Promise.all(sides.map((side) => trap(bench.databases.on(side, context), true, broken)));
      await fails(`prices nobody can write to ${table}`);
      for (const drop of undo) await drop();
    }
    const large = {
      sold: every(100, 24),
      listed: 100,
      isLong: true,
      listings: { pagesFetched: 2, returnedCount: 100, reportedTotal: 100 },
    };
    const most = sent(wish, batch(wish, [shown(101, large), shown(202)]));
    await says(bench, "a card that no event holds", 503, "unavailable", brings(of.access, of.connection, most), door);
    await stands(bench, `after no answer, ${door}`, wish, "asked");
    await knows(bench, `after no answer, ${door}`, of, "");
    await tells(bench, `after no answer, ${door}`, wish, "");
    await takes(bench, "the prices after all", ask, door);
    await tells(bench, `after the answer, ${door}`, wish, "101: 1+2, 202: 0+2");
  }
  await alike(bench, "after everything that had no answer");
}

/** The same prices from several places at once are told once. */
export async function races(bench: Bench) {
  const of = await paired(bench);
  const wish = await wants(bench, of);
  const ask = brings(of.access, of.connection, sent(wish, batch(wish, [shown(101, { sold: [24] }), shown(202)])));
  const all = await Promise.all(Array.from({ length: 6 }, () => bench.compare.ask(ask)));
  for (const { typescript, native } of all) {
    const said = `${typescript.status}, ${native.status}`;
    bench.compare.note("the same prices at once", said === "202, 202" ? null : said);
  }
  await held.ordered(bench, of.connection);
  await tells(bench, "the same prices at once", wish, "101: 1+2, 202: 0+2");
}

/** A sale of the year 1, which goes on as it came. */
export async function early(bench: Bench) {
  const of = await paired(bench);
  const wish = await wants(bench, of);
  const text = batch(wish, [shown(101, { sold: [24, 48] }), shown(202)]);
  const old = text.replace(/"orderDate":"[^"]+"(?=.*"orderDate")/u, '"orderDate":"0001-01-01T00:00:00.000Z"');
  await bench.compare.same("a sale of the year 1", 202, brings(of.access, of.connection, sent(wish, old)), {
    relayed: true,
  });
  await tells(bench, "a sale of the year 1", wish, "101: 2+2, 202: 0+2");
}
