import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { accounts } from "./callers";
import type { Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { contextOf } from "./marketplace-histories";
import * as own from "./marketplace-listing-changes";
import { account, elsewhere, listed, onSale, pausedFor, seller, sha, withdrawn } from "./marketplace-listing-changes";
import { begin } from "./marketplace-listing-stock";
import { inForce } from "./marketplace-offer-changes";
import { held as termsHeld, schedule } from "./marketplace-previews";
import { all } from "./marketplace-reads";
import { align, attempt, context, doors, refused, storing, whyNot } from "./marketplace-review-told";
import { changed } from "./marketplace-seller-settings";
import { listing, type Row } from "./marketplace-words";

export type Path = "batch" | "batch/prepare" | "batch/retry" | "prices/bulk";
type Named = Readonly<Record<string, string>>;
export const send = ({ at }: Bench, path: Path, body?: unknown, headers: Named = {}): Ask => {
  const ask = at(`${all}/${path}`, seller, { method: "POST", ...(body === undefined ? {} : { body }) });
  return { ...ask, headers: { ...ask.headers, ...headers } };
};
export const [pause, withdraw] = ["listing.pause", "listing.withdraw"] as const;
export const [pausing, ending] = ["bulk-pause-listings", "bulk-withdraw-listings"] as const;
export const [error, succeeded, applied] = ["error", "succeeded", "applied"] as const;
export const [noField, noAddress, unnamed] = [
  "listing_request_unknown_field",
  "listing_request_id_invalid",
  "invalid_attempt",
] as const;
export const bodies = [undefined, "", "{", "[]", "7", '"text"', "null", '{"batchId":'] as const;

const pace = "marketplace.listing-bulk-price-update";

export const many = (family: string, listingIds: unknown, more: Row = {}): Row => ({
  batchId: attempt(),
  family,
  listingIds,
  ...more,
});
export const price = (listingId: unknown, priceAmount: unknown, more: Row = {}): Row => ({
  listingId,
  priceAmount,
  priceCurrencyCode: "USD",
  ...more,
});
export const prices = (updates: unknown, more: Row = {}): Row => ({ batchId: attempt(), updates, ...more });

/** Whether an answer has these outcomes, in this order. */
export function comes({ compare }: Bench, name: string, text: string, outcomes: readonly string[]) {
  const { items = [] } = JSON.parse(text) as { items?: readonly Readonly<{ outcome: string }>[] };
  const told = items.map(({ outcome }) => outcome).join();
  compare.note(name, told === outcomes.join() ? null : `comes to ${told}`);
}
/** Sends a batch that stores this many events, and sends it again, which stores none and is told the same. */
export async function sent(
  bench: Bench,
  name: string,
  count: number,
  ask: Ask,
  outcomes: readonly string[],
  door: Door = "front",
) {
  const { native } = await changed(bench, name, count, ask, {}, door);
  comes(bench, name, native.text, outcomes);
}

export async function batchCallers(bench: Bench) {
  await everyCaller(
    bench,
    "listings.manage",
    (["batch", "batch/prepare", "batch/retry", "prices/bulk"] as const).map(
      (path) => ["POST", `${all}/${path}`, 400] as const,
    ),
  );
}

/** Nothing is stored for what cannot be, and what is wrong first is told first. */
export async function batchRefusals(bench: Bench) {
  const { compare } = bench;
  const one = await listed(bench, [onSale]);
  const none = undefined;
  await storing(bench, "batches that are refused", 0, async () => {
    for (const body of bodies)
      for (const path of ["batch", "prices/bulk"] as const)
        await refused(bench, `${path} of ${body}`, whyNot(body, unnamed), send(bench, path, body));
    for (const [path, reason, wrongs] of [
      [
        "batch",
        noField,
        [
          many(pause, [one], { note: 1 }),
          { batchId: 7, listings: [one] },
          many("listing.publish", [one]),
          many("pause", []),
          many(pause, [one], { family: null }),
        ],
      ],
      ["batch", unnamed, [7, "short", null, `${attempt()} `].map((batchId) => many("x", [one], { batchId }))],
      [
        "batch",
        noAddress,
        [
          ...[none, null, [], one, { 0: one }, [one, ""], [one, " "], [7], [null]].map((ids) => many(pause, ids)),
          many(
            withdraw,
            Array.from({ length: 501 }, () => one),
          ),
        ],
      ],
      [
        "prices/bulk",
        noField,
        [
          prices([], { note: 1 }),
          prices([price(one, "9", { price: 1 })]),
          prices([[one]]),
          prices([price(one, "9"), price(one, "9", { expectedVersion: 1 })]),
        ],
      ],
      [
        "prices/bulk",
        unnamed,
        [
          ...["short", null, 7].map((batchId) => prices([price(one, "9")], { batchId })),
          ...[null, "", "short", 7].map((idempotencyKey) => prices([price(one, "9", { idempotencyKey })])),
          ...[null, "", "x", 7].map((requestHash) => prices([price(one, "9", { requestHash })])),
          prices([price("", "9", { requestHash: "x" })]),
        ],
      ],
      [
        "prices/bulk",
        "listing_price_currency_invalid",
        [none, "", "US", "U$D", null, 7].map((priceCurrencyCode) => prices([price(one, "9", { priceCurrencyCode })])),
      ],
    ] as const satisfies readonly (readonly [Path, string, readonly unknown[]])[])
      for (const [n, body] of wrongs.entries())
        await refused(bench, `${path} ${reason} ${n}`, reason, send(bench, path, body));

    const spaced = send(bench, "batch", many(pause, [one, "lst 1"]));
    await compare.alone("an id with a space", "typescript", spaced, "front", 500);
    const told = await compare.alone("an id with a space", "native", spaced, "front", 400);
    const { code } = told.json<{ error: Readonly<{ code: string }> }>().error;
    compare.note("an id with a space", code === noAddress ? null : `is told ${told.text}`);

    const silent = { toString: 1, valueOf: 1 };
    for (const more of [{ listingId: silent }, { priceAmount: silent }, { priceCurrencyCode: silent }])
      await compare.same("a price that has no text", 500, send(bench, "prices/bulk", prices([price(one, "9", more)])));
    const nothing = [null, 7, "x", true, [], {}, price(" ", "x", { priceCurrencyCode: "" })];
    for (const updates of [none, null, {}, "x", [], nothing])
      await compare.same(`prices of ${JSON.stringify(updates)}`, 200, send(bench, "prices/bulk", prices(updates)));
    const beside = { "idempotency-key": attempt() };
    await compare.same("no prices beside their name", 200, send(bench, "prices/bulk", {}, beside));
  });
  await align(bench);
}

/** Listings taken off sale at one host and again at the other, under a name a form gives and one it does not. */
export async function offTogether(bench: Bench) {
  for (const [here, there] of doors)
    for (const isForm of [false, true]) {
      const of = (what: string) => `${what}, ${here}${isForm ? ", of a form" : ""}`;
      const nameFor = (command: string) => (isForm ? `${attempt()}_${command}` : attempt());
      // What a form sends is recorded before any of it is changed.
      const extra = isForm ? 1 : 0;
      const ids = [
        await listed(bench, [onSale]),
        await listed(bench, [onSale, pausedFor("inventory-capacity")]),
        await listed(bench, [onSale, pausedFor("seller")]),
        await listed(bench),
        await listed(bench, [withdrawn]),
        await listed(bench, [], { accountId: accounts.owner }),
        listing(999),
      ];
      const batchId = nameFor(pausing);
      const first = send(bench, "batch", many(pause, [...ids, ids[0]], { batchId }));
      const paused = [succeeded, succeeded, succeeded, error, error, error, error];
      await sent(bench, of("a pause of many"), 3 + extra, first, paused, here);
      // The same name for others takes the new one, and changes none of the rest again.
      const another = await listed(bench, [onSale]);
      const more = send(bench, "batch", many(pause, [` ${another} `, ids[0], ids[3]], { batchId }));
      await sent(bench, of("the same with one more"), 2 + extra, more, [succeeded, succeeded, error], there);
      const single = await listed(bench, [], elsewhere);
      const beside = { "idempotency-key": nameFor(ending) };
      const end = send(bench, "batch", { family: withdraw, listingIds: [...ids.slice(0, 5), single] }, beside);
      const ended = [succeeded, succeeded, succeeded, succeeded, error, succeeded];
      await sent(bench, of("the end of many"), 6 + extra, end, ended, there);
      // A name is of one family at a time.
      const other = send(bench, "batch", many(withdraw, [another], { batchId }));
      await sent(bench, of("its name for the end of one"), 2, other, [succeeded], here);
    }
  const odd = send(bench, "batch", many(pause, [`${listing(998)}.x`, `${listing(998)}:x`]));
  await sent(bench, "ids no listing has", 1, odd, [error, error]);
  await align(bench);
  await bench.sync();
}

/** Prices of many listings, each told by its own row. */
export async function pricedTogether(bench: Bench) {
  await begin(bench);
  const ask = bench.at(`${all}/preview`, seller, { method: "POST", body: { priceAmount: "9.50" } });
  const quoted = await bench.compare.same("the fee of a price", 200, ask);
  const fee = quoted.native.json<{ fee_quote_fingerprint: string }>().fee_quote_fingerprint;
  for (const [here, there] of doors) {
    const of = (name: string) => `${name}, ${here}`;
    const sell = () => listed(bench, [onSale]);
    const [one, two, three, draft] = [await sell(), await sell(), await sell(), await listed(bench)];
    const others = [
      await listed(bench, [withdrawn]),
      await listed(bench, [], elsewhere),
      await listed(bench, [], { accountId: accounts.owner }),
      listing(999),
    ];
    const updates = [
      price(one, "9.50", { feeQuoteFingerprint: fee }),
      { listing_id: ` ${two} `, price_amount: 12.5, price_currency_code: " usd " },
      price(three, "25.00"),
      price(draft, "7", { priceCurrencyCode: "EUR" }),
      ...others.map((id) => price(id, "7")),
      null,
    ];
    const outcomes = [applied, applied, "no_op", applied, ...others.map(() => error)];
    await sent(bench, of("many prices"), 4, send(bench, "prices/bulk", prices(updates)), outcomes, here);
    // Of a listing that comes twice the first row counts.
    const twice = prices([price(one, "11"), price(one, "11.0"), price(one, "12"), price(two, "11")]);
    const told = [applied, applied, "conflict", applied];
    await sent(bench, of("prices that come twice"), 3, send(bench, "prices/bulk", twice), told, there);
    const reused = send(bench, "prices/bulk", { ...twice, updates: [price(one, "13"), price(three, "13")] });
    await sent(bench, of("their name for other prices"), 2, reused, ["conflict", applied], here);
    // Each can have a name of its own, and the hash of what it asks.
    const requestHash = sha({ listingId: two, priceAmount: "14.5", priceCurrencyCode: "USD" });
    const idempotencyKey = attempt();
    const mine = [
      price(one, "14.50", { idempotencyKey }),
      price(two, "014.50", { requestHash }),
      price(three, "14.50", { requestHash }),
    ];
    const known = send(bench, "prices/bulk", prices(mine));
    await sent(bench, of("prices with names"), 3, known, [applied, applied, "conflict"], there);
    const again = send(bench, "prices/bulk", prices([price(one, "14.5", { idempotencyKey })]));
    await sent(bench, of("a name of its own again"), 1, again, [applied], here);
    const alone = own.post(bench, one, "price", { idempotencyKey, priceAmount: "14.50", priceCurrencyCode: "USD" });
    await changed(bench, of("its price alone"), 0, alone, { id: one, status: "price-updated" }, there);
  }
  await align(bench);
  await bench.sync();
}

export async function pricesNotTaken(bench: Bench) {
  const stale = await begin(bench);
  const one = await listed(bench, [onSale]);
  const amounts = ["", " ", "ten", "0", "0.00", "-1", "1.005", "1e3", "10000000000", null, true, {}, []];
  for (const [n, amount] of amounts.entries()) {
    const ask = send(bench, "prices/bulk", prices([price(one, amount)]));
    await sent(bench, `price ${n}, ${JSON.stringify(amount)}`, 1, ask, [error]);
  }
  const other = send(bench, "prices/bulk", prices([price(one, "9", { feeQuoteFingerprint: stale })]));
  await sent(bench, "a price with the fee of another", 1, other, [error]);
  const unshown = send(bench, "prices/bulk", prices([price(one, "9", { feeQuoteFingerprint: 7 })]));
  await sent(bench, "a price without a fee", 2, unshown, [applied]);
  const odd = send(bench, "prices/bulk", prices([price("lst 1", "9"), price("\u{1f409}", "9"), price(one, "8")]));
  await sent(bench, "ids no attempt can name", 2, odd, ["unknown", "unknown", applied]);
  await termsHeld(bench, []);
  const without = send(bench, "prices/bulk", prices([price(one, "6"), price(one, "7")]));
  await sent(bench, "a price without terms", 1, without, [error, "conflict"]);
  await termsHeld(bench, [schedule(1)]);
  await align(bench);
  await bench.sync();
}

/** A policy says how many prices go without a break. One that cannot be read keeps all of them open. */
export async function pricesPaced(bench: Bench) {
  const { compare } = bench;
  await begin(bench);
  const ids: string[] = [];
  for (let n = 0; n < 5; n += 1) ids.push(await listed(bench, [onSale]));
  const all = ids.map(() => applied);
  for (const [n, [name, value, isRead]] of (
    [
      ["none", null, true],
      ["two at a time", { chunkSize: 2, yieldIntervalMs: 200 }, true],
      ["as digits", { chunkSize: "3", yieldIntervalMs: "0" }, true],
      ["none at a time", { chunkSize: 0, yieldIntervalMs: 0 }, false],
      ["without a break", { chunkSize: 2 }, false],
    ] as const
  ).entries()) {
    const of = `prices at a pace of ${name}`;
    const ask = send(bench, "prices/bulk", prices(ids.map((id) => price(id, `${30 + n}`))));
    await inForce(bench, pace, value);
    if (!isRead) {
      const { native } = await storing(bench, of, 1, () => compare.same(of, 200, ask));
      const open = ids.map(() => "unknown");
      comes(bench, of, native.text, open);
      await inForce(bench, pace, null);
    }
    await sent(bench, isRead ? of : `${of}, once there is none`, 6, ask, all, "back");
  }
  await inForce(bench, pace, null);
  await align(bench);
  await bench.sync();
}

/** Requests that rest on a listing of a batch are settled before it changes. */
export async function batchesDecidedOn(bench: Bench) {
  await begin(bench);
  // Each price goes by itself, so that one that has to wait keeps no other from being stored.
  await inForce(bench, pace, { chunkSize: 1, yieldIntervalMs: 0 });
  const { both, outcome } = await own.requests(bench);
  for (const [here, there] of doors)
    for (const [name, held, good, make] of [
      ["a pause", "conflict", succeeded, (ids: readonly string[]) => send(bench, "batch", many(pause, ids))],
      ["an end", "conflict", succeeded, (ids: readonly string[]) => send(bench, "batch", many(withdraw, ids))],
      [
        "a price",
        "unknown",
        applied,
        (ids: readonly string[]) => send(bench, "prices/bulk", prices(ids.map((id) => price(id, "22")))),
      ],
    ] as const) {
      const ids = [await listed(bench, [onSale]), await listed(bench, [onSale])];
      const request = `a request before ${name} of two, ${here}`;
      for (const open of await both(ids[1]!, request)) await open();
      await sent(bench, `${name} of two after a request, ${here}`, 3, make(ids), [good, good], here);
      await outcome(request, "ABORTED");

      const others = [await listed(bench, [onSale]), await listed(bench, [onSale])];
      const lost = `a request nobody can say the end of before ${name} of two, ${here}`;
      const opening = await both(others[0]!, lost);
      const ask = make(others);
      await sent(bench, `${name} of two and ${lost}`, 2, ask, [held, good], here);
      await align(bench);
      for (const open of opening) await open();
      if (held === "conflict") {
        await sent(bench, `${name} of two after ${lost}`, 0, ask, [held, good], there);
        await sent(bench, `${name} of one after ${lost}`, 2, make([others[0]!]), [good], there);
      } else await sent(bench, `${name} of two after ${lost}`, 2, ask, [good, good], there);
      await outcome(lost, "ABORTED");
      await align(bench);
    }
  await inForce(bench, pace, null);
  await align(bench);
  await bench.sync();
}

/** Somebody else changes a listing between the read of a batch and its write. */
export async function batchesHeldUp(bench: Bench) {
  const { compare, databases } = bench;
  await begin(bench);
  type Hold = (client: PgPoolClient, side: Side) => Promise<unknown>;
  const behind = async (name: string, hold: Hold, ask: Ask, outcomes: readonly string[]) => {
    // Two changes and their record, or one of somebody else, one change and the record.
    await storing(bench, name, 3, () =>
      held.blocking(
        bench,
        hold,
        async (release) => {
          const answer = compare.same(name, 200, ask);
          await held.waiting(bench, context);
          await release();
          comes(bench, name, (await answer).native.text, outcomes);
        },
        context,
      ),
    );
    await align(bench);
    await storing(bench, `${name}, again`, 0, async () => {
      const again = await compare.same(`${name}, again`, 200, ask, { door: "back" });
      comes(bench, `${name}, again`, again.native.text, outcomes);
    });
  };
  const waits =
    (one: string): Hold =>
    (client) =>
      client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [`marketplace.listing-${one}`]);
  const changes =
    (one: string): Hold =>
    (client, side) => {
      const store = createPostgresEventStore({ pool: databases.on(side, context) });
      return store.appendToStreamsInTransaction(client, [
        {
          streamId: `marketplace.listing-${one}`,
          expectedVersion: 2,
          context: contextOf(account),
          events: [
            {
              eventType: "marketplace.listing.evidence-requirements-refreshed",
              payload: { evidenceRequirements: null },
            },
          ],
        } as unknown as Parameters<typeof store.appendToStreamsInTransaction>[1][number],
      ]);
    };
  const pair = async () => [await listed(bench, [onSale]), await listed(bench, [onSale])];
  for (const [name, ask, good] of [
    ["a pause", (ids: readonly string[]) => send(bench, "batch", many(pause, ids)), succeeded],
    [
      "a price",
      (ids: readonly string[]) => send(bench, "prices/bulk", prices(ids.map((id) => price(id, "21")))),
      applied,
    ],
  ] as const) {
    const first = await pair();
    await behind(`${name} that waits for a moment`, waits(first[0]!), ask(first), [good, good]);
    const second = await pair();
    await behind(`${name} behind somebody else`, changes(second[0]!), ask(second), ["conflict", good]);
    // There a price that was not stored has closed what rests on the listing all the same.
    if (good === applied)
      for (const side of sides) {
        const { rowCount } = await databases
          .on(side, context)
          .query("DELETE FROM event_owner_stream_invalidations WHERE strpos(owner_stream_id, $1) > 0", [second[0]]);
        const is = rowCount === (side === "typescript" ? 1 : 0);
        compare.note(`${name} behind somebody else, ${side}`, is ? null : `closes ${rowCount}`);
      }
  }
  await bench.sync();
}
