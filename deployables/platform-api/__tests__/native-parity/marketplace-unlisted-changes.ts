import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import type { Caught } from "./collections-failures";
import type { Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { everywhere } from "./marketplace-offer-changes";
import { context, doors, refused, says, storing } from "./marketplace-review-told";
import { unlisted } from "./marketplace-unlisted";
import type { Row } from "./marketplace-words";
import * as strikes from "./platform-operations-feedback";
import { ago, day, hour } from "./times";

const seller = "stranger";
const account_id = accounts[seller];
const [prices, confirm] = [`${unlisted}/prices`, `${unlisted}/confirm`];
const reviews = "marketplace_unlisted_stock_reviews";
const items = "marketplace_unlisted_stock_review_items";
const [pricing_id, before] = ["pricing-changes-2", "pricing-changes-1"];

const post = ({ at }: Bench, path: string, body?: unknown): Ask =>
  at(path, seller, { method: "POST", ...(body === undefined ? {} : { body }) });
const inventory = (n: number) => id("inv", 1_300 + n);
const item = (n: number, more: Row = {}): Row => ({
  account_id,
  inventory_item_id: inventory(n),
  pricing_id,
  item_title: `Thing ${n}`,
  quantity: n,
  updated_at: ago(hour),
  ...more,
});
/** One of each: with a price, without one, one that cannot be listed, one left out, and one of the last time. */
const usual: readonly Row[] = [
  item(1, { price_amount: "1.25", price_currency_code: "USD", price_basis: "rules" }),
  item(2, { reason: "no-market-price" }),
  item(3, { reason: "rules-set-no-price", price_currency_code: "EUR" }),
  item(4, { blocked: true, reason: "shipping-measure-missing" }),
  item(5, { price_basis: "seller", price_currency_code: "USD" }),
  item(6, { price_amount: "6", price_currency_code: "USD", price_basis: "rules", pricing_id: before }),
];
const by = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 1), forAccountId: account_id },
  trace: {},
};
const listing: Row = { status: "listing", confirmed_revision: 2, event_context: JSON.stringify(by) };

/** The seller's review as the next case finds it, or none. */
async function begin(bench: Bench, change: Row | null = {}, own: readonly Row[] = usual) {
  for (const table of [items, reviews])
    await everywhere(bench, `DELETE FROM ${table} WHERE account_id = $1`, [account_id]);
  if (change === null) return;
  const review = { account_id, pricing_id, revision: 3, status: "ready", priced_at: ago(hour), updated_at: ago(hour) };
  for (const side of sides) {
    const db = bench.databases.on(side, context);
    await insert(db, reviews, { ...review, ...change });
    for (const row of own) await insert(db, items, row);
  }
}

/** Both sides keep the same review, with everything in it. */
async function kept({ compare, databases }: Bench, name: string) {
  const on = (side: Side) => databases.on(side, context);
  for (const [table, key] of [
    [reviews, "account_id"],
    [items, "inventory_item_id"],
  ] as const) {
    const own = `FROM ${table} row WHERE account_id = '${account_id}' ORDER BY ${key}`;
    await compare.rows(`${name}, ${table}`, on, `SELECT to_jsonb(row)::text AS row ${own}`);
  }
}

/** One change on one host that is made, or is so already, and what is kept of it. */
async function changed(bench: Bench, name: string, ask: Ask, right: Row, door: Door = "front") {
  const { native } = await bench.compare.same(name, 200, ask, { door });
  const { review } = native.json<{ review: Row }>();
  for (const [part, value] of Object.entries(right))
    bench.compare.note(name, review[part] === value ? null : `${part} is ${String(review[part])}`);
  await kept(bench, name);
}

/** A change that is refused, after which everything is as it was. */
async function not(bench: Bench, name: string, reason: string, ask: Ask, status = 409, door: Door = "front") {
  await refused(bench, name, reason, ask, { status, door });
  await kept(bench, name);
}

export async function reviewCallers(bench: Bench) {
  await everyCaller(bench, "listings.manage", [
    ["POST", unlisted, 400, { needs: "listings.manage", body: { revision: 1 } }],
    ["POST", prices, 400],
    ["POST", confirm, 400],
  ]);
}

const priced = (inventoryItemId: unknown, priceAmount: unknown) => ({ inventoryItemId, priceAmount });
const good = [priced(inventory(1), "4.99")];

/** What cannot be read is refused whatever the review is. */
export async function reviewRefusals(bench: Bench) {
  await begin(bench);
  const unread = [undefined, "", "{", "null", "[]", "7", '"text"'];
  for (const [path, bodies] of [
    [unlisted, [...unread, { revision: 3 }, '{"__proto__": 1}']],
    [
      confirm,
      [
        ...unread,
        {},
        ...[0, -1, 1.5, "3", null, true, [3], 2 ** 53].map((revision) => ({ revision })),
        '{"revision": 1e400}',
        { revision: 3, accountId: account_id },
      ],
    ],
    [
      prices,
      [
        ...unread,
        { revision: 3 },
        { prices: good },
        { revision: 0, prices: good },
        { revision: 3, prices: good, currency: "USD" },
        ...[[], {}, null, [null], ["text"], [[]]].map((given) => ({ revision: 3, prices: given })),
        ...[
          priced("", "1"),
          priced(7, "1"),
          priced(null, "1"),
          priced(inventory(1), ""),
          priced(inventory(1), 4.99),
          { inventoryItemId: inventory(1) },
          { priceAmount: "1" },
          { ...good[0], quantity: 1 },
        ].map((price) => ({ revision: 3, prices: [price] })),
      ],
    ],
  ] as const satisfies readonly (readonly [string, readonly unknown[]])[])
    for (const [n, body] of bodies.entries())
      await refused(bench, `${path} ${n}`, "invalid-request", post(bench, path, body));

  const [count, amount] = [
    "Send 1 to 100 prices, one for each item.",
    "A price must be an amount above zero, such as 4.99.",
  ];
  const many = (length: number, priceAmount: string) =>
    Array.from({ length }, (_, n) => priced(inventory(n), priceAmount));
  for (const [n, [given, reason]] of (
    [
      [[...good, ...good], count],
      [[...good, priced(inventory(1), "ten")], count],
      [many(101, "1"), count],
      [many(100, "0"), amount],
      ...["0", "0.00", "-1", "+1", "1.005", "1.", ".5", "1,00", "1e2", "ten", " ", "10000000000"].map(
        (text) => [[priced(inventory(1), text)], amount] as const,
      ),
      [many(100, "1"), "Some of these items are not in this review."],
    ] as const
  ).entries())
    await refused(bench, `prices that are none ${n}`, reason, post(bench, prices, { revision: 3, prices: given }));
  // A revision no column holds, which the TypeScript route asks the database for.
  for (const [path, body] of [
    [prices, { revision: 2 ** 31, prices: good }],
    [confirm, { revision: 2 ** 31 }],
  ] as const) {
    await bench.compare.alone(`a revision too large to ${path}`, "typescript", post(bench, path, body), "front", 500);
    await bench.compare.alone(`a revision too large to ${path}`, "native", post(bench, path, body), "front", 409);
  }
  await kept(bench, "a review nobody could change");
}

/** Prices are asked for, set and confirmed, on both hosts by turns. Nothing is stored as an event. */
export async function reviewsChanged(bench: Bench) {
  const { compare } = bench;
  await storing(bench, "a review of stock", 0, async () => {
    for (const [here, there] of doors) {
      const of = (name: string) => `${name}, ${here}`;
      const start = post(bench, unlisted, {});
      await begin(bench, null);
      await changed(bench, of("a first review"), start, { status: "pricing", revision: 1, pricedAt: null }, here);
      await changed(bench, of("a review that is being priced"), start, { status: "pricing", revision: 1 }, there);
      await begin(bench);
      await changed(
        bench,
        of("a review priced again"),
        start,
        { status: "pricing", revision: 4, pricedAt: null },
        here,
      );
      await begin(bench, { ...listing, status: "completed", after_item_id: inventory(5) });
      await changed(bench, of("a review after another"), start, { status: "pricing", revision: 4 }, here);
      await begin(bench, listing);
      await changed(bench, of("a review that is being listed"), start, { status: "listing", revision: 3 }, here);
      await begin(bench, { revision: 2 ** 31 - 1 });
      await compare.same(of("one review too many"), 500, start, { door: here });
      await kept(bench, of("one review too many"));

      const set = (revision: number, ...given: readonly unknown[]) =>
        post(bench, prices, { revision, prices: given.length ? given : good });
      const all = [
        priced(inventory(1), null),
        priced(inventory(2), " 4.5 "),
        priced(inventory(3), "003"),
        priced(inventory(4), "9999999999.99"),
        priced(inventory(5), "0.01"),
      ];
      await begin(bench);
      await changed(bench, of("a price for everything"), set(3, ...all), { status: "ready", revision: 4 }, here);
      const changedSince = "review-changed";
      await not(bench, of("the same prices again"), changedSince, set(3, ...all), 409, there);
      await changed(bench, of("a price over a price"), set(4), { revision: 5 }, there);
      const strange = "Some of these items are not in this review.";
      for (const [name, n] of [
        ["an item nobody has", 99],
        ["an item of the last time", 6],
      ] as const)
        await not(bench, of(name), strange, set(5, ...good, priced(inventory(n), "1")), 400, here);
      await not(bench, of("a strange item of an old review"), changedSince, set(4, priced("inv", "1")), 409, here);
      for (const change of [
        null,
        { status: "pricing", priced_at: null },
        listing,
        { ...listing, status: "completed" },
      ]) {
        const is = change === null ? "none" : String(change.status);
        await begin(bench, change);
        await not(bench, of(`a price for a review that is ${is}`), changedSince, set(3), 409, here);
        const sure = post(bench, confirm, { revision: 3 });
        await not(bench, of(`a confirmation of one that is ${is}`), changedSince, sure, 409, here);
      }
      // A price more than a day old can still be changed.
      const old = { priced_at: ago(day + 60_000) };
      await begin(bench, old);
      await changed(bench, of("a price in an old review"), set(3), { revision: 4, pricesExpired: true }, here);

      const sure = (revision: number) => post(bench, confirm, { revision });
      await not(bench, of("an old review"), "prices-expired", sure(4), 409, here);
      await begin(bench, {}, usual.slice(1));
      await not(bench, of("a review without a price"), "nothing-ready", sure(3), 409, here);
      await begin(bench, old, usual.slice(1));
      await not(bench, of("an old review without a price"), "prices-expired", sure(3), 409, here);
      await begin(bench);
      await not(bench, of("another revision"), changedSince, sure(2), 409, here);
      await changed(bench, of("a confirmation"), sure(3), { status: "listing", revision: 4 }, here);
      await changed(bench, of("a confirmation again"), sure(3), { status: "listing", revision: 4 }, there);
      await not(bench, of("what a confirmation made"), changedSince, sure(4), 409, here);
      await everywhere(bench, `UPDATE ${reviews} SET status = 'completed', revision = 5 WHERE account_id = $1`, [
        account_id,
      ]);
      await changed(bench, of("a confirmation of what is done"), sure(3), { status: "completed", revision: 5 }, there);
      const read = await compare.same(of("the review at last"), 200, bench.at(unlisted, seller), { door: there });
      says(bench, of("the review at last"), read, { unlisted: { items: 0, units: 0 } });
    }
  });
}

/** Somebody else who holds the review, and a host that dies while it changes one. */
export async function reviewsBroken(bench: Bench) {
  const { compare } = bench;
  const sure = post(bench, confirm, { revision: 3 });
  for (const [name, sql, status] of [
    ["that waits for a moment", `SELECT FROM ${reviews} WHERE account_id = $1 FOR UPDATE`, 200],
    ["behind another change", `UPDATE ${reviews} SET revision = revision + 1 WHERE account_id = $1`, 409],
  ] as const) {
    await begin(bench);
    await held.blocking(
      bench,
      (client) => client.query(sql, [account_id]),
      async (release) => {
        const asked = compare.same(`a confirmation ${name}`, status, sure);
        await held.waiting(bench, context);
        await release();
        await asked;
      },
      context,
    );
    await kept(bench, `a confirmation ${name}`);
  }

  const write: Caught = { table: reviews, on: `BEFORE UPDATE ON ${reviews}`, when: "NEW.status = 'listing'" };
  const on = `AFTER UPDATE ON ${reviews} DEFERRABLE INITIALLY DEFERRED`;
  for (const death of [
    ["the event", write, false],
    ["the commit", { ...write, kind: "CONSTRAINT", on }, true],
  ] as const) {
    await begin(bench);
    await strikes.dies(bench, death, sure, 500, { of: context, status: 200 });
    for (const door of ["front", "back"] as const) {
      const right = { status: "listing", revision: 4 };
      await changed(bench, `a confirmation after a death at ${death[0]}, ${door}`, sure, right, door);
    }
  }
}

/** Many at once, half of them at either host. One of them changes the review. */
export async function reviewRaces(bench: Bench) {
  const revision = async () => {
    const sql = `SELECT revision FROM ${reviews} WHERE account_id = $1`;
    const { rows } = await bench.databases.on("native", context).query<{ revision: number }>(sql, [account_id]);
    return rows[0]?.revision;
  };
  for (let round = 0; round < 3; round += 1)
    for (const [name, first, last, allowed, make] of [
      ["many first reviews", null, 1, [200], () => post(bench, unlisted, {})],
      ["one review priced again many times", {}, 4, [200], () => post(bench, unlisted, {})],
      ["one confirmation many times", {}, 4, [200], () => post(bench, confirm, { revision: 3 })],
      [
        "many prices for one item",
        {},
        4,
        [200, 409],
        (n: number) => post(bench, prices, { revision: 3, prices: [priced(inventory(1), `${n + 1}`)] }),
      ],
    ] as const) {
      await begin(bench, first);
      const answers = await atOnce(bench, name, allowed, strikes.times(make));
      const is = await revision();
      bench.compare.note(name, is === last ? null : `revision ${is}`);
      const taken = answers.filter(({ status }) => status === 200).length;
      const right = allowed.length === 1 ? answers.length : 1;
      bench.compare.note(name, taken === right ? null : `${taken} were taken`);
    }
  // Both sides are the same again for what is looked at after this.
  await begin(bench);
}
