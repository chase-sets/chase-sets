import { createHash } from "node:crypto";
import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { accounts } from "./callers";
import { readable, type Ask, type Door } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import * as held from "./identity-attempts";
import { contextOf } from "./marketplace-histories";
import { availability, capacity } from "./marketplace-reads";
import { broken } from "./marketplace-review-states";
import {
  align,
  attempt,
  context,
  doors,
  events,
  last,
  refused,
  says,
  storing,
  tell,
  whyNot,
} from "./marketplace-review-told";
import type { Row } from "./marketplace-words";
import * as strikes from "./marketplace-strikes";

const seller = "stranger";
const leave = `${availability}/disable`;
const back = `${availability}/enable`;
const window = `${availability}/away-window`;
const away = "marketplace.seller-listing-availability";
const limit = "marketplace.seller-order-capacity";
const streams = { away: `${away}-${accounts[seller]}`, limit: `${limit}-${accounts[seller]}` } as const;
type Named = Readonly<Record<string, string>>;

const post = ({ at }: Bench, path: string, body?: unknown, headers: Named = {}): Ask => {
  const ask = at(path, seller, { method: "POST", ...(body === undefined ? {} : { body }) });
  return { ...ask, headers: { ...ask.headers, ...headers } };
};
const drop = ({ at }: Bench, path: string, headers: Named = { "idempotency-key": attempt() }): Ask => {
  const ask = at(path, seller, { method: "DELETE" });
  return { ...ask, headers: { ...ask.headers, ...headers } };
};
const named = (more: Row = {}): Row => ({ idempotencyKey: attempt(), ...more });
/** Where the next case begins: here, without a window and without a limit. */
const beginning = (bench: Bench) => [post(bench, back, named()), drop(bench, window), drop(bench, capacity)];
async function fresh(bench: Bench) {
  for (const ask of beginning(bench)) await bench.compare.same("before the next case", 200, ask);
}

export async function settingCallers(bench: Bench) {
  await everyCaller(bench, "listings.manage", [
    ["POST", capacity, 400],
    ["DELETE", capacity, 400],
    ["POST", leave, 400, { needs: "listings.manage", body: { reasonCategory: "sun" } }],
    ["POST", back, 400],
    ["POST", window, 400],
    ["DELETE", window, 400],
  ]);
}

const far = "2050-06-01T08:00:00.000Z";
const farther = "2050-06-09T08:00:00.000Z";
const planned = (more: Row = {}) => named({ startsAt: far, reasonCategory: "audit", ...more });
const [noLimit, noReason, reasonNeeded, startNeeded, no, unnamed] = [
  "order_capacity_invalid",
  "listing_availability_reason_invalid",
  "away_window_reason_required",
  "away_window_instant_required",
  "listing_command_rejected",
  "invalid_attempt",
] as const;

/** Nothing is stored for what cannot be, and what is wrong first is told first. */
export async function settingRefusals(bench: Bench) {
  await fresh(bench);
  await storing(bench, "settings that are refused", 0, async () => {
    for (const [path, reason, bodies] of [
      [
        capacity,
        noLimit,
        [
          undefined,
          "",
          "{",
          "[]",
          "7",
          '"text"',
          {},
          ...[0, -1, 1.5, 2_147_483_648, "", " ", "ten", null, false, [], {}, [1, 2], "Infinity"].map((maxOpenOrders) =>
            named({ maxOpenOrders }),
          ),
          named({ maxOpenOrders: 0, max_open_orders: 5 }),
        ],
      ],
      [leave, noReason, ["sun", "Travel", "travel,audit"].map((reasonCategory) => named({ reasonCategory, scope: 7 }))],
      [
        leave,
        no,
        [
          ...[null, "", "Both", 7, [], ["both"]].map((scope) => ({ scope })),
          ...["2026-02-29", "2050-1-01", "2050-13-01", "2050-06-00", "soon", "2050-06-01T00:00:00Z"].map(
            (availableAgainOn) => named({ availableAgainOn }),
          ),
          ...["soon", "2026-12-01", "2026-12-01T00:00:00Z", "2050-02-30T25:00:00Z"].map((availableAgainAt) =>
            named({ availableAgainAt, availableAgainOn: "2050-06-01" }),
          ),
        ],
      ],
      [window, startNeeded, [undefined, "{", "[]", {}, ...[null, " ", 7].map((startsAt) => named({ startsAt }))]],
      [window, reasonNeeded, [null, " ", 7].map((reasonCategory) => planned({ reasonCategory, scope: 7 }))],
      [window, noReason, [planned({ reasonCategory: "sun" })]],
      [
        window,
        no,
        [
          planned({ scope: null }),
          ...["soon", "2026-12-01T00:00:00Z"].map((startsAt) => planned({ startsAt })),
          ...["soon", far, "2050-05-01"].map((endsAt) => planned({ endsAt })),
        ],
      ],
    ] as const satisfies readonly (readonly [string, string, readonly unknown[]])[])
      for (const [n, body] of bodies.entries())
        await refused(bench, `${path} ${reason} ${n}`, whyNot(body, reason), post(bench, path, body));

    // The name, and the hash of what is asked for, wherever they are said.
    const good = { maxOpenOrders: 5 };
    const key = attempt();
    for (const [n, [body, headers]] of (
      [
        [good],
        ...[null, "", 7, [key], "a".repeat(21), "a".repeat(129), `${key}:`, ` ${key}`].map(
          (idempotencyKey) => [{ ...good, idempotencyKey }] as const,
        ),
        [{ ...good, idempotencyKey: "" }, { "idempotency-key": key }],
        [good, { "idempotency-key": "short" }],
        ...["", "x", 7, "A".repeat(64)].map((requestHash) => [{ ...good, idempotencyKey: key, requestHash }] as const),
        [good, { "idempotency-key": key, "chase-sets-request-hash": "x" }],
      ] as readonly (readonly [Row, Named?])[]
    ).entries())
      await refused(bench, `a limit that is not named ${n}`, unnamed, post(bench, capacity, body, headers));
    const other = { "idempotency-key": key, "chase-sets-request-hash": "0".repeat(64) };
    for (const [n, ask] of [
      post(bench, capacity, good, other),
      post(bench, leave, {}, other),
      post(bench, back, {}, other),
      post(bench, window, { startsAt: far, reasonCategory: "audit" }, other),
      drop(bench, capacity, other),
      drop(bench, window, other),
    ].entries())
      await refused(bench, `another hash ${n}`, "attempt_conflict", ask, { status: 409 });
    for (const path of [capacity, window]) await refused(bench, `no name ${path}`, unnamed, drop(bench, path, {}));
    // A body that breaks off is not taken for one that asks for less.
    for (const path of [capacity, leave, back, window])
      for (const body of ["null", "[1]", '{"reasonCategory":"travel","availableAg'])
        await refused(
          bench,
          `${body} to ${path}`,
          whyNot(body, unnamed),
          post(bench, path, body, { "idempotency-key": attempt() }),
        );
  });
  await align(bench);
}

/** One change on one host, and the same one again on both. */
export async function changed(
  bench: Bench,
  name: string,
  count: number,
  ask: Ask,
  right: Row = {},
  door: Door = "front",
  status = 200,
) {
  const { compare } = bench;
  const first = await storing(bench, name, count, () => compare.same(name, status, ask, { door }));
  says(bench, name, first, right);
  if (count > 0)
    await storing(bench, `${name}, again`, 0, async () => {
      for (const door of ["front", "back"] as const) {
        const again = await compare.same(`${name}, again, ${door}`, status, ask, { door });
        compare.note(
          `${name}, again, ${door}`,
          readable(again.native.text) === readable(first.native.text) ? null : "is told otherwise",
        );
      }
    });
  return first;
}

/** `marketplaceListingCanonicalRequest` of a limit, hashed. */
const hashOf = (maxOpenOrders: number | null) =>
  createHash("sha256").update(JSON.stringify({ maxOpenOrders })).digest("hex");

/** How many open orders a seller takes, set at one host and changed at the other. */
export async function limitsSet(bench: Bench) {
  const { compare, at } = bench;
  await fresh(bench);
  for (const [here, there] of doors) {
    const of = (name: string) => `${name}, ${here}`;
    const set = (more: Row, headers: Named = {}) => post(bench, capacity, named(more), headers);
    const first = set({ maxOpenOrders: 7 });
    await changed(bench, of("a limit"), 1, first, { maxOpenOrders: 7 }, here);
    for (const [n, more] of [{ maxOpenOrders: 8 }, { max_open_orders: "0x8" }].entries()) {
      const body = { ...(first.body as Row), maxOpenOrders: undefined, ...more };
      const other = post(bench, capacity, body);
      await refused(bench, of(`its name for another ${n}`), "attempt_conflict", other, { status: 409, door: there });
    }
    await changed(bench, of("the same limit under another name"), 0, set({ maxOpenOrders: " 7 " }), {}, there);
    const hashed = set({ max_open_orders: [9], maxOpenOrders: null }, { "chase-sets-request-hash": hashOf(9) });
    await changed(bench, of("a limit with its hash"), 1, hashed, { maxOpenOrders: 9 }, there);
    // The first is told as it was, whatever came after it.
    says(bench, of("the first again"), await compare.same(of("the first again"), 200, first, { door: here }), {
      maxOpenOrders: 7,
    });

    const position = await last(bench);
    const read = after(bench, capacity, { [context]: position }, seller);
    await compare.same(of("a limit before its page"), 503, read);
    await bench.sync();
    says(bench, of("a limit at last"), await compare.same(of("a limit at last"), 200, read), { max_open_orders: 9 });

    const key = { "idempotency-key": attempt() };
    await changed(bench, of("no limit"), 1, drop(bench, capacity, key), { maxOpenOrders: null }, there);
    await changed(bench, of("no limit twice"), 0, drop(bench, capacity), { maxOpenOrders: null }, here);
    // The name of what takes a limit away is not that of one that sets it.
    const taken = post(bench, capacity, { maxOpenOrders: 7 }, key);
    await refused(bench, of("the name of no limit"), "attempt_conflict", taken, { status: 409 });
    await changed(bench, of("a limit under a name in both places"), 1, set({ maxOpenOrders: 2_147_483_647 }, key));
    await bench.sync();
    await compare.same(of("the largest limit"), 200, at(capacity, seller));
    await fresh(bench);
  }
  await bench.sync();
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const account = accounts[seller];
/** What a form says it will send under a name, before it does: the hash of a limit, or of nothing known. */
export async function prepare(
  { databases }: Bench,
  batch: string,
  origin: string | null,
  {
    hash = hashOf(5),
    target = account as string,
    outcome = "unknown",
    kind = "recorded",
    family = "seller.order-capacity",
    of = "seller",
  } = {},
) {
  const fact = {
    schemaVersion: 1,
    family,
    batchKeyFingerprint: sha(JSON.stringify(["listing-batch", account, family, batch])),
    entries: [
      {
        targetId: target,
        attemptKeyFingerprint: sha(JSON.stringify([account, family, { id: target, kind: of }, batch])),
        requestHash: hash,
        outcome,
        version: 0,
      },
    ],
  };
  for (const side of sides) {
    const store = createPostgresEventStore({ pool: databases.on(side, context) });
    await store.appendToStream({
      streamId: `marketplace.listing-batch-v1-${fact.batchKeyFingerprint}`,
      expectedVersion: "no_stream",
      context: contextOf(account),
      events: [
        {
          eventType: `marketplace.listing-batch.${kind}`,
          payload: fact,
          metadata: origin === null ? {} : { listingBatchOrigin: origin },
        },
      ],
    } as unknown as Parameters<typeof store.appendToStream>[0]);
  }
}

/** A name under which a form said what it would send is of that alone, at either host. */
export async function settingsPrepared(bench: Bench) {
  const conflict = { status: 409 };
  for (const [here, there] of doors) {
    const of = (name: string) => `${name}, ${here}`;
    for (const origin of ["prepared", null]) {
      await fresh(bench);
      const idempotencyKey = `${attempt()}_setSellerOrderCapacity`;
      const limited = post(bench, capacity, { maxOpenOrders: 5, idempotencyKey });
      await prepare(bench, idempotencyKey, origin);
      await storing(bench, of("what was not prepared"), 0, async () => {
        for (const [n, ask] of [
          post(bench, capacity, { maxOpenOrders: 6, idempotencyKey }),
          drop(bench, capacity, { "idempotency-key": idempotencyKey }),
          post(bench, leave, { reasonCategory: "travel", idempotencyKey }),
          post(bench, back, { idempotencyKey }),
          post(bench, window, planned({ idempotencyKey })),
          drop(bench, window, { "idempotency-key": idempotencyKey }),
        ].entries())
          await refused(bench, of(`what was not prepared ${n}`), "attempt_conflict", ask, { ...conflict, door: there });
      });
      await changed(bench, of("what was prepared"), 1, limited, { maxOpenOrders: 5 }, here);
    }
    for (const [n, [origin, more, reason]] of (
      [
        ["prepared", { hash: hashOf(null) }, "attempt_conflict"],
        ["prepared", { target: accounts.owner }, "attempt_conflict"],
        ["prepared", { hash: hashOf(null), outcome: "error" }, "attempt_conflict"],
        ["elsewhere", {}, "history_incomplete"],
        ["prepared", { kind: "begun" }, "history_incomplete"],
        ["prepared", { hash: "none" }, "history_incomplete"],
        // Sent and not prepared, so it holds nothing.
        ["direct", { hash: hashOf(null) }, null],
        [null, { hash: hashOf(null), outcome: "error" }, null],
      ] as const
    ).entries()) {
      await fresh(bench);
      const idempotencyKey = `${attempt()}_setSellerOrderCapacity`;
      await prepare(bench, idempotencyKey, origin, more);
      const ask = post(bench, capacity, { maxOpenOrders: 5, idempotencyKey });
      const name = of(`a limit after ${n}`);
      if (reason === null) await changed(bench, name, 1, ask, { maxOpenOrders: 5 }, there);
      else await storing(bench, name, 0, () => refused(bench, name, reason, ask, { ...conflict, door: there }));
    }
    // Names that end so and that no form prepared, and ends that are no command's.
    for (const end of ["_setSellerOrderCapacity", "_bulk-pause-listings", "_setsellerordercapacity", "_"]) {
      await fresh(bench);
      const ask = post(bench, capacity, { maxOpenOrders: 5, idempotencyKey: `${attempt()}${end}` });
      await changed(bench, of(`a limit under a name with ${end}`), 1, ask, { maxOpenOrders: 5 }, here);
    }
  }
  await fresh(bench);
  await bench.sync();
}

/** A seller who leaves, comes back and plans, on both hosts by turns. */
export async function timeAway(bench: Bench) {
  const { compare, at } = bench;
  for (const [here, there] of doors) {
    await fresh(bench);
    let n = 0;
    const step = async (name: string, count: number, path: string, body: Row = {}, right: Row = {}) => {
      const door = (n += 1) % 2 ? here : there;
      await changed(bench, `${n}. ${name}, ${door}`, count, post(bench, path, named(body)), right, door);
    };
    const gone = { status: "unavailable" };
    await step("away for good", 1, leave, {}, gone);
    await step("away for good twice", 0, leave, { scope: "listings" }, gone);
    await step("away for a reason", 1, leave, { reasonCategory: " travel ", availableAgainOn: " 2050-06-01 " }, gone);
    await step("away until a moment", 1, leave, {
      reasonCategory: "travel",
      availableAgainAt: "2050-06-01T10:00+02:00",
    });
    await step("the offers alone", 2, leave, { scope: "offers", reasonCategory: "travel" }, gone);
    await step("the offers until a day", 1, leave, { scope: "offers", availableAgainAt: "2050-06-02" });
    await step("the offers for another reason", 1, leave, { scope: "offers", reasonCategory: "audit" });
    await step("the offers as they are", 0, leave, { scope: "offers", reasonCategory: "audit" });
    await step("both", 2, leave, { scope: "both", reasonCategory: "other", availableAgainAt: farther });
    await step("both as they are", 0, leave, { scope: "both", reasonCategory: "other", availableAgainAt: farther });
    await step("the listings, which keep their day", 2, leave, { reasonCategory: "operations" });
    await step("the listings, which keep none", 1, leave, { reasonCategory: "travel" });
    await refused(bench, "a window of one who is away", no, post(bench, window, planned()), { door: here });
    await step("both again", 2, leave, { scope: "both" });
    await step("back", 2, back, {}, { status: "available" });
    await step("back twice", 0, back, {}, { status: "available" });

    await step("a window", 1, window, planned({ startsAt: ` ${far} ` }));
    await refused(bench, "a second window", no, post(bench, window, planned()), { door: there });
    await bench.sync();
    await compare.same("a window on its page", 200, at(availability, seller));
    await changed(bench, "no window", 1, drop(bench, window), {}, there);
    await changed(bench, "no window twice", 0, drop(bench, window), {}, here);
    await step("a window of both", 1, window, planned({ scope: "both", endsAt: "2050-06-09 08:00Z" }));
    await step("back within a window", 0, back);
    await step("away before a window", 2, leave, { reasonCategory: "travel" }, gone);
    await step("back after it", 1, back);
    await step("a window of the offers", 1, window, planned({ scope: "offers" }));
    await step("the offers before a window", 2, leave, { scope: "offers" }, gone);
    await bench.sync();
    await compare.same("the offers on their page", 200, at(availability, seller));
  }
  // What the worker stored of a window that has come, and of a side whose day is over.
  await fresh(bench);
  const version = async (side: Side) => {
    const sql = "SELECT current_version::int AS version FROM event_store_streams WHERE stream_id = $1";
    const { rows } = await bench.databases.on(side, context).query<{ version: number }>(sql, [streams.away]);
    return rows[0]!.version;
  };
  const past = {
    accountId: accounts[seller],
    reasonCategory: "travel",
    availableAgainOn: "2026-12-02",
    availableAgainAt: "2026-12-02T00:00:00.000Z",
    disabledAt: "2026-12-01T00:00:00.000Z",
    disabledBy: "scheduled",
  };
  const length = await version("native");
  compare.note("the length of both streams", length === (await version("typescript")) ? null : "differs");
  await tell(bench, streams.away, [[`${away}.offers-disabled`, past]], length);
  const late = { scope: "offers", reasonCategory: "audit" };
  await changed(bench, "the offers, whose day is over", 0, post(bench, leave, named(late)), { version: length + 1 });
  const legacy = { ...past, availableAgainAt: undefined, disabledBy: undefined };
  await tell(bench, streams.away, [[`${away}.disabled`, legacy]], length + 1);
  const same = { availableAgainOn: "2026-12-02", reasonCategory: "travel" };
  await changed(bench, "the listings as they were long ago", 1, post(bench, leave, named(same)));
  await fresh(bench);
  await bench.sync();
}

/** A stream nobody wrote so, somebody else who is first, and a host that dies. */
export async function settingsBroken(bench: Bench) {
  const { compare, databases } = bench;
  await fresh(bench);
  const ask = post(bench, capacity, named({ maxOpenOrders: 4 }));
  await compare.same("a limit before the damage", 200, ask);
  const incomplete = "history_incomplete";
  for (const [name, set, reason] of [
    [
      "another request",
      "metadata = jsonb_set(metadata, '{marketplaceAttempt,requestHash}', '\"0\"')",
      "attempt_conflict",
    ],
    ["no attempt", "metadata = '{}'", "attempt_conflict"],
    ["another account", `for_account_id = '${accounts.owner}'`, "attempt_conflict"],
    ["another kind", "event_type = 'marketplace.seller-order-capacity.begun'", incomplete],
  ] as const) {
    const metadata = await Promise.all(
      sides.map((side) =>
        databases.on(side, context).query<{
          event_id: string;
          metadata: string;
        }>("SELECT event_id, metadata::text AS metadata FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version DESC LIMIT 1", [streams.limit]),
      ),
    );
    await broken(bench, `${limit}.set`, set, async () => {
      for (const door of ["front", "back"] as const)
        await refused(bench, `a limit with ${name}, ${door}`, reason, ask, { status: 409, door });
      if (reason === incomplete)
        await compare.same(
          "a limit after what no command writes",
          500,
          post(bench, capacity, named({ maxOpenOrders: 5 })),
        );
    });
    for (const [n, side] of sides.entries()) {
      const { event_id, metadata: right } = metadata[n]!.rows[0]!;
      await databases
        .on(side, context)
        .query("UPDATE event_store_events SET metadata = $2::jsonb WHERE event_id = $1", [event_id, right]);
    }
  }
  await compare.same("a limit with nothing wrong", 200, ask);

  const store = (side: Side) => createPostgresEventStore({ pool: databases.on(side, context) });
  /** Another change of the stream, which says once more what its last event said. */
  const beside = (stream: string) => async (client: PgPoolClient, side: Side) => {
    const sql = `SELECT stream_version::int AS version, event_type AS kind, payload FROM event_store_events
      WHERE stream_id = $1 ORDER BY stream_version DESC LIMIT 1`;
    type Last = Readonly<{ version: number; kind: string; payload: Row }>;
    const { version, kind, payload } = (await databases.on(side, context).query<Last>(sql, [stream])).rows[0]!;
    return store(side).appendToStreamsInTransaction(client, [
      {
        streamId: stream,
        expectedVersion: version,
        context: contextOf(accounts[seller]),
        events: [{ eventType: kind, payload }],
      } as unknown as Parameters<ReturnType<typeof store>["appendToStreamsInTransaction"]>[1][number],
    ]);
  };
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streams.limit]);
  const blocked = (hold: (client: PgPoolClient, side: Side) => Promise<unknown>, asking: () => Promise<unknown>) =>
    held.blocking(
      bench,
      hold,
      async (release) => {
        const asked = asking();
        await held.waiting(bench, context);
        await release();
        await asked;
      },
      context,
    );
  await blocked(row, () =>
    compare.same("a limit that waits for a moment", 200, post(bench, capacity, named({ maxOpenOrders: 6 }))),
  );
  await align(bench);
  // Whoever is overtaken is told so, nothing of it is stored, and the same request can be sent again.
  const [five, plan, gone] = [
    () => post(bench, capacity, named({ maxOpenOrders: 5 })),
    () => post(bench, window, planned()),
    () => post(bench, leave, named({ reasonCategory: "travel" })),
  ];
  for (const [name, stream, before, ask] of [
    ["a limit", streams.limit, five, post(bench, capacity, named({ maxOpenOrders: 6 }))],
    ["no limit", streams.limit, five, drop(bench, capacity)],
    ["time away", streams.away, plan, gone()],
    ["a return", streams.away, gone, post(bench, back, named())],
    ["a window", streams.away, plan, post(bench, window, planned({ startsAt: farther }))],
    ["no window", streams.away, plan, drop(bench, window)],
  ] as const) {
    await fresh(bench);
    await compare.same(`before ${name}`, 200, before());
    await storing(bench, `${name} behind somebody else`, 1, () =>
      blocked(beside(stream), () =>
        refused(bench, `${name} behind somebody else`, "listing_changed", ask, { status: 409 }),
      ),
    );
    await align(bench);
    await compare.same(`${name}, sent again`, 200, ask);
  }

  const done = 200;
  await fresh(bench);
  for (const [name, kind, make, missing] of [
    ["a limit", `${limit}.set`, () => post(bench, capacity, named({ maxOpenOrders: 3 })), 1],
    ["both sides away", `${away}.offers-disabled`, () => post(bench, leave, named({ scope: "both" })), 2],
  ] as const)
    for (const [n, death] of strikes.deaths(kind).entries()) {
      await fresh(bench);
      const ask = make();
      await strikes.dies(bench, death, ask, 500, done);
      const before = await events(bench);
      for (const door of ["front", "back"] as const) {
        const what = `${name} after a death at ${death[0]}, ${door}`;
        await compare.same(what, 200, ask, { door });
      }
      compare.note(
        name,
        (await events(bench)) === before + (n === 0 ? missing : 0) ? null : "did not store the rest once",
      );
      await align(bench);
    }
  await fresh(bench);
  const [[, inserted]] = strikes.deaths(`${limit}.set`);
  const left = post(bench, capacity, named({ maxOpenOrders: 12 }));
  await strikes.leaves(bench, inserted, left, 1, done);
  await storing(bench, "a limit of a caller who left", 0, () =>
    compare.same("a limit of a caller who left", 200, left, { door: "back" }),
  );
  await bench.sync();
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function settingRaces(bench: Bench) {
  for (let round = 0; round < 3; round += 1) {
    for (const ask of beginning(bench)) await bench.compare.alone("before the next round", "native", ask, "front", 200);
    for (const [name, make] of [
      ["one limit many times", () => post(bench, capacity, named({ maxOpenOrders: 20 + round }))],
      ["one window many times", () => post(bench, window, planned())],
    ] as const) {
      const ask = make();
      const answers = await strikes.crowd(
        bench,
        name,
        [200],
        strikes.times(() => ask),
        () => 1,
      );
      bench.compare.note(name, new Set(answers.map(({ text }) => text)).size === 1 ? null : "is told as many");
    }
    const limits = strikes.times((n) => post(bench, capacity, named({ maxOpenOrders: 100 + n })));
    await strikes.crowd(bench, "many limits", [200, 409], limits, (done) => done);
  }
  await strikes.gaps(bench, 1);
  await bench.sync();
}
