import { createHash } from "node:crypto";
import type { PlatformApiContextName } from "../../src/config";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id } from "./callers";
import { holding, trap, until, type Caught } from "./collections-failures";
import { send, type Ask } from "./compare";
import type { Side } from "./databases";
import { committing, inserted } from "./identity-attempts";
import { preset, scoped } from "./pricing-drafts";
import { dryRuns } from "./pricing-dry-runs";
import { health } from "./pricing-health";
import { halt, policies } from "./pricing-policies";
import { jobPath, recommendation, recommendations } from "./pricing-recommendations";
import { words } from "./pricing-words";

type Row = Readonly<Record<string, unknown>>;

const costs = "/account/economics/overrides";
const here = { kind: "native-marketplace" } as const;
const channel = (connectionId: string) => ({ kind: "channel-connection", connectionId });
const refresh = `${recommendations}/refresh`;
const apply = `${recommendations}/apply`;
const dismiss = `${recommendations}/dismiss`;
const publish = (n: number) => `${recommendation(n)}/publish`;
const rec = (n: number) => id("rec", n);

export const post = ({ at }: Bench, path: string, body?: unknown, caller: "owner" | "stranger" = "owner") =>
  at(path, caller, { method: "POST", body });

export const count = async ({ databases }: Bench, table: string, where = "true", side: Side = "native") =>
  Number(
    (await databases.on(side, "pricing").query<{ count: string }>(`SELECT count(*) FROM ${table} WHERE ${where}`))
      .rows[0]!.count,
  );

export async function writers(bench: Bench) {
  await everyCaller(bench, "pricing.manage", [
    ["POST", `${costs}/set`, 400],
    ["POST", `${costs}/clear`, 400],
    ["POST", `${costs}/clear-all`, 400],
    ["POST", refresh, 202],
    ["POST", apply, 400],
    ["POST", dismiss, 400],
    ["POST", publish(999), 400],
    ["POST", dryRuns, 400],
    ["POST", preset, 400],
    ["POST", scoped, 400],
    ["POST", `${health}/${id("rpp", 999)}/compute`, 404],
    ["POST", `${health}/${id("rpp", 999)}/compare`, 400],
    ["POST", `${health}/${id("rpp", 999)}/apply-goal`, 400],
    ["POST", policies, 409],
    ["POST", halt, 400],
    ...["revise", "shipping-terms", "pause", "resume", "delete"].map(
      (what) => ["POST", `${policies}/${id("rpp", 999)}/${what}`, 404] as const,
    ),
  ]);
}

/** One change of a cost. The next version and a time follow from `expectedVersion`. */
const set = (expectedVersion: number, factName: string, value: unknown, change: Row = {}) => ({
  scope: here,
  currency: "usd",
  expectedVersion,
  factName,
  value,
  setAt: "2026-12-01T10:00:00Z",
  ...change,
});
const clear = (expectedVersion: number, factName: string, change: Row = {}) => ({
  scope: here,
  currency: "usd",
  expectedVersion,
  factName,
  clearedAt: "2026-12-01T10:00:00Z",
  ...change,
});
const clearAll = (expectedVersion: number, change: Row = {}) => ({
  scope: here,
  currency: "usd",
  expectedVersion,
  clearedAt: "2026-12-01T10:00:00Z",
  ...change,
});

export async function ownCosts(bench: Bench) {
  const { compare } = bench;
  const before = await count(bench, "event_store_events");
  const good = set(0, "turnaroundDays", 5);
  const { value: _, ...withoutValue } = good;
  for (const [name, body] of [
    ["no body", ""],
    ["no JSON", "{"],
    ["null", "null"],
    ["a list", []],
    ["a text", '"x"'],
    ["nothing", {}],
    ["a cost without its value", withoutValue],
    ["one field more", { ...good, accountId: accounts.stranger }],
    ["no place", set(0, "turnaroundDays", 5, { scope: null })],
    ["a list of places", set(0, "turnaroundDays", 5, { scope: [here] })],
    ["another place", set(0, "turnaroundDays", 5, { scope: { kind: "elsewhere" } })],
    ["a place with more", set(0, "turnaroundDays", 5, { scope: { ...here, connectionId: "x" } })],
    ["a channel nobody named", set(0, "turnaroundDays", 5, { scope: { kind: "channel-connection" } })],
    ["a channel without a name", set(0, "turnaroundDays", 5, { scope: channel("") })],
    ["a channel with spaces around it", set(0, "turnaroundDays", 5, { scope: channel("\ufeffccn_1") })],
    ["a currency in capitals", set(0, "turnaroundDays", 5, { currency: "USD" })],
    ["no currency", set(0, "turnaroundDays", 5, { currency: null })],
    ["a longer currency", set(0, "turnaroundDays", 5, { currency: "usdt" })],
    ["a version as text", set(0, "turnaroundDays", 5, { expectedVersion: "0" })],
    ["a version below nothing", set(-1, "turnaroundDays", 5)],
    ["half a version", set(0.5, "turnaroundDays", 5)],
    ["a version too large", set(2 ** 53, "turnaroundDays", 5)],
    ["a cost nobody knows", set(0, "postage", 5)],
    ["a cost by an inherited name", set(0, "toString", 5)],
    ["a day alone", set(0, "turnaroundDays", 5, { setAt: "2026-12-01" })],
    ["a time without a zone", set(0, "turnaroundDays", 5, { setAt: "2026-12-01T10:00:00" })],
    ["a time in small letters", set(0, "turnaroundDays", 5, { setAt: "2026-12-01t10:00:00z" })],
    ["a day that is none", set(0, "turnaroundDays", 5, { setAt: "2026-02-30T10:00:00Z" })],
    ["a year too early", set(0, "turnaroundDays", 5, { setAt: "0999-01-01T10:00:00Z" })],
    ["a zone too far", set(0, "turnaroundDays", 5, { setAt: "2026-12-01T10:00:00+16:00" })],
    ["a time that is a number", set(0, "turnaroundDays", 5, { setAt: 0 })],
    ["a number too large for one", JSON.stringify(good).replace(":5,", ":1e999,")],
  ] as const)
    await compare.same(`a cost of ${name}`, 400, post(bench, `${costs}/set`, body));
  await compare.same("a cost that is cleared with a value", 400, post(bench, `${costs}/clear`, good));
  await compare.same("all costs, but one is named", 400, post(bench, `${costs}/clear-all`, clear(0, "turnaroundDays")));
  const money = (amount: unknown, currency = "usd") => ({ amount, currency });
  for (const [factName, value] of [
    ["platformFeeRelativeBps", 10_001],
    ["platformFeeRelativeBps", 1.5],
    ["shippingAllowanceBps", null],
    ["platformFeeFixedPerUnitAmount", 1],
    ["platformFeeFixedPerUnitAmount", null],
    ["platformFeeFixedPerUnitAmount", money("1")],
    ["platformFeeFixedPerUnitAmount", money("-1.00")],
    ["platformFeeFixedPerUnitAmount", money("1.00", "eur")],
    ["platformFeeFixedPerUnitAmount", { ...money("1.00"), more: 1 }],
    ["costBasisDiscountPerUnitAmount", money("-0.00")],
    ["costBasisDiscountPerUnitAmount", money("+1.00")],
    ["turnaroundDays", -1],
    ["turnaroundDays", "5"],
    ["dailyReturnHurdle", null],
  ] as const)
    await compare.same(
      `${factName} of ${JSON.stringify(value)}`,
      400,
      post(bench, `${costs}/set`, set(0, factName, value)),
    );
  await compare.same("a cost for a later version", 409, post(bench, `${costs}/set`, set(1, "turnaroundDays", 5)));
  // Which version it is for is looked at before what it says.
  await compare.same("no cost for a later version", 409, post(bench, `${costs}/set`, set(1, "turnaroundDays", null)));
  const stored = (await count(bench, "event_store_events")) - before;
  compare.note("refused costs", stored === 0 ? null : `stored ${stored}`);

  let version = 0;
  const change = async (name: string, path: string, body: (version: number) => unknown, by = 1) => {
    const ask = post(bench, `${costs}/${path}`, body(version));
    // What one host stored is what the other goes on from.
    await compare.same(name, 200, ask, { door: version % 2 ? "back" : "front" });
    for (const door of ["front", "back"] as const) await compare.same(`${name}, again`, 409, ask, { door });
    version += by;
  };
  for (const [factName, value] of [
    ["platformFeeRelativeBps", 1e3],
    ["platformFeeFixedPerUnitAmount", money("0.30")],
    ["platformFeeCapPerUnitAmount", null],
    ["platformFeeCapPerUnitAmount", money("25.00")],
    ["sellerHandlingRelativeBps", 0],
    ["sellerHandlingFixedPerUnitAmount", money("1.10")],
    ["sellerHandlingCapPerUnitAmount", money("2.00")],
    ["shippingAllowanceBps", 10_000],
    ["costBasisShareOfMarketBps", 6_500],
    ["costBasisCoverageBps", 1],
    ["costBasisDiscountPerUnitAmount", money("-0.25")],
    ["turnaroundDays", 0.1 + 0.2],
    ["dailyReturnHurdle", -1.5e-7],
    ["turnaroundDays", 1e21],
  ] as const)
    await change(`${factName} of ${JSON.stringify(value)}`, "set", (version) => set(version, factName, value));
  await change("a whole number with a part", "set", (version) =>
    JSON.stringify(set(version, "turnaroundDays", 5)).replace('"value":5', '"value":5.0'),
  );
  await change("less than nothing by nothing", "set", (version) =>
    JSON.stringify(set(version, "dailyReturnHurdle", 5)).replace('"value":5', '"value":-0.0'),
  );
  await change("a cost cleared", "clear", (version) => clear(version, "turnaroundDays"));
  await change("a cost cleared that was not said", "clear", (version) => clear(version, "turnaroundDays"));
  const later = "2026-12-01T10:00:00.123456789+05:30";
  // An earlier moment is a later text here.
  await compare.same(
    "a cost of before the last one",
    500,
    post(bench, `${costs}/set`, set(version, "turnaroundDays", null, { setAt: later })),
  );
  const next = "2026-12-01T09:00:00.123456789-05:30";
  await change("a cost with a time of elsewhere", "set", (version) =>
    set(version, "turnaroundDays", 7, { setAt: next }),
  );
  await compare.same(
    "a cost of a second before",
    500,
    post(bench, `${costs}/set`, set(version, "turnaroundDays", 5, { setAt: "2026-12-01T14:29:59.999Z" })),
  );
  await change("all costs cleared", "clear-all", (version) => clearAll(version, { clearedAt: next }), 12);

  for (const [name, scope] of [
    ["a channel", channel("ccn_1")],
    ["a channel with an odd name", channel(`${words}/\u2028é`.trim())],
  ] as const) {
    await compare.same(`a cost of ${name}`, 200, post(bench, `${costs}/set`, set(0, "turnaroundDays", 3, { scope })));
    await compare.same(
      `${name} in another currency`,
      200,
      post(bench, `${costs}/clear-all`, clearAll(0, { scope, currency: "eur" })),
    );
  }
  await compare.same("a stranger's cost", 200, post(bench, `${costs}/set`, set(0, "turnaroundDays", 4), "stranger"));
}

/** What the workers are woken with while something runs, on each side. */
export type Woken = (bench: Bench, during: () => Promise<void>) => Promise<Record<Side, string[]>>;

const price = (n: number, change: Row = {}) => ({
  recommendationId: rec(n),
  priceAmount: "5.10",
  priceCurrencyCode: "USD",
  currentPriceAmount: "4.99",
  ...change,
});

export const requested = (woken: Woken) => async (bench: Bench) => {
  const { compare, at } = bench;
  const before = await count(bench, "pricing_recommendation_jobs");
  const many = (length: number) => Array.from({ length }, (_, n) => rec(n + 1));
  for (const [name, status, path, body] of [
    ["to apply nothing", 400, apply, {}],
    ["to apply without a body", 400, apply, ""],
    ["to apply what is no JSON", 400, apply, "{"],
    ["to apply null", 500, apply, "null"],
    ["to apply a list", 400, apply, []],
    ["to apply without prices", 400, apply, { recommendationIds: [rec(1)] }],
    ["to apply for no list of prices", 400, apply, { recommendationIds: [rec(1)], approvedPrices: price(1) }],
    ["to apply for another's price", 400, apply, { recommendationIds: [rec(1)], approvedPrices: [price(2)] }],
    ["to apply for one price of two", 400, apply, { recommendationIds: [rec(1), rec(2)], approvedPrices: [price(2)] }],
    ["to apply too many", 400, apply, { recommendationIds: many(251) }],
    ["to apply for too many prices", 400, apply, { recommendationIds: [rec(1)], approvedPrices: many(251) }],
    ["to apply for prices alone", 400, apply, { approvedPrices: [price(1)] }],
    ["to dismiss nothing", 400, dismiss, {}],
    ["to dismiss without a body", 400, dismiss, ""],
    ["to dismiss null", 500, dismiss, "null"],
    ["to dismiss a text", 400, dismiss, { recommendationIds: rec(1) }],
    ["to dismiss spaces", 400, dismiss, { recommendationIds: ["", " \u00a0\ufeff"] }],
    ["to dismiss too many", 400, dismiss, { recommendationIds: many(251) }],
    ["to dismiss what no column can hold", 400, dismiss, { recommendationIds: ["a\u0000b"] }],
    ["to dismiss what cannot be a text", 400, dismiss, { recommendationIds: [{ toString: 1, valueOf: 1 }] }],
    ["to apply what cannot be a text", 500, apply, { recommendationIds: [{ toString: 1, valueOf: 1 }] }],
    [
      "to apply for a price that cannot be a text",
      500,
      apply,
      { recommendationIds: [rec(1)], approvedPrices: [price(1, { priceCurrencyCode: { toString: 1, valueOf: 1 } })] },
    ],
  ] as const)
    await compare.same(`a request ${name}`, status, post(bench, path, body));
  for (const [name, change] of [
    ["a minus", { priceAmount: "-1" }],
    ["no part after its point", { priceAmount: "1." }],
    ["a power of ten", { priceAmount: "1e3" }],
    ["a large number", { priceAmount: 1e21 }],
    ["digits of another script", { priceAmount: "\u0661" }],
    ["no currency", { priceCurrencyCode: " " }],
    ["a current price that is none", { currentPriceAmount: "none" }],
    ["no word of a current price", { currentPriceAmount: undefined }],
  ] as const)
    await compare.same(
      `a price with ${name}`,
      400,
      post(bench, apply, { recommendationIds: [rec(1)], approvedPrices: [price(1, change)] }),
    );
  const refused = (await count(bench, "pricing_recommendation_jobs")) - before;
  compare.note("refused requests", refused === 0 ? null : `added ${refused}`);

  const odd = `rec "é\u2028\\${words}`.trim();
  const asked = [
    ["to look again", refresh, undefined],
    ["to look again, with a body", refresh, "{"],
    ["to apply one", apply, { recommendationIds: [rec(1)], approvedPrices: [price(1)] }],
    [
      "to apply several",
      apply,
      {
        recommendationIds: [` ${rec(2)} `, rec(1), rec(2), "", null, 7, [rec(3)]],
        approvedPrices: [
          price(9),
          price(1, { priceAmount: " 007.500 ", priceCurrencyCode: " EUR ", currentPriceAmount: null }),
          price(2, { priceAmount: 5.1, currentPriceAmount: 4, more: words }),
          price(2, { priceAmount: ["6"] }),
          price(3),
          price(1, { recommendationId: null }),
          price(1, { recommendationId: "null" }),
          price(1, { recommendationId: 7 }),
          null,
          5,
        ],
      },
    ],
    ["to apply a page", apply, { recommendationIds: many(250), approvedPrices: many(250).map((_, n) => price(n + 1)) }],
    ["to dismiss one", dismiss, { recommendationIds: [rec(1)], approvedPrices: many(251) }],
    ["to dismiss several", dismiss, { recommendationIds: [rec(2), `${rec(1)}\n`, rec(2), true, odd] }],
    ["to dismiss a page", dismiss, { recommendationIds: many(250) }],
  ] as const;
  const heard = await woken(bench, async () => {
    for (const [name, path, body] of asked) {
      const answers = await compare.same(`a request ${name}`, 202, post(bench, path, body));
      const job = (side: Side) => at(`${jobPath}/${answers[side].json<{ jobId: string }>().jobId}`, "owner");
      for (const door of ["front", "back"] as const)
        await compare.same(`what becomes of it ${name}`, 200, job, { door });
    }
  });
  compare.note("the workers", heard.native.length === asked.length ? null : `are woken ${heard.native.length} times`);
  for (const [n, told] of heard.typescript.entries())
    compare.note(`the workers, ${n}`, compare.twins.difference(told, heard.native[n] ?? ""));
};

const publicationOf = (change: Row = {}) => ({
  recommendedListAmount: 6.25,
  reason: "Looks right",
  publishedAt: "2026-12-03T10:00:00.000Z",
  ...change,
});

export async function published(bench: Bench) {
  const { compare } = bench;
  for (const [name, status, n, body] of [
    ["without a body", 500, 1, ""],
    ["with what is no JSON", 500, 1, "{"],
    ["with null", 400, 1, "null"],
    ["that nobody has", 400, 999, publicationOf()],
    ["of another", 400, 61, publicationOf()],
    ["without a history", 400, 8, publicationOf()],
    ["whose history does not say what it is", 400, 9, publicationOf()],
    ["at no time", 400, 1, publicationOf({ publishedAt: "" })],
    ["at a day that is none", 400, 1, publicationOf({ publishedAt: "2026-02-30" })],
    [
      "with an amount that cannot be a number",
      400,
      1,
      publicationOf({ recommendedListAmount: { valueOf: 1, toString: 1 } }),
    ],
    ["with a reason that cannot be a text", 400, 1, publicationOf({ reason: { toString: 1, valueOf: 1 } })],
    ["with a reason no column can hold", 400, 1, publicationOf({ reason: "a\u0000b" })],
    ["with a reason that is too long", 400, 1, publicationOf({ reason: "é".repeat(40_000) })],
  ] as const)
    await compare.same(`one published ${name}`, status, post(bench, publish(n), body));

  for (const [name, n, body] of [
    ["as it was proposed", 1, publicationOf()],
    ["once more", 1, publicationOf()],
    ["that was applied", 2, publicationOf({ reason: words })],
    ["that failed", 3, publicationOf({ publishedAt: "2026-12-03 10:00+05:30" })],
    ["that was dismissed", 4, publicationOf({ publishedAt: undefined })],
    ["of which only the market is known", 5, publicationOf({ publishedAt: 7 })],
    ["after an event nobody knows", 6, publicationOf()],
    ["with nothing said", 6, {}],
    ["with a list", 6, []],
    ["with a number", 6, "5"],
    ["for an amount as text", 6, publicationOf({ recommendedListAmount: " 0x10 " })],
    ["for no amount", 6, publicationOf({ recommendedListAmount: null })],
    ["for an amount that is none", 6, publicationOf({ recommendedListAmount: "six" })],
    ["for a list with an amount", 6, publicationOf({ recommendedListAmount: ["6.5"] })],
    ["for less than nothing", 6, publicationOf({ recommendedListAmount: "-0" })],
    ["for a large amount", 6, publicationOf({ recommendedListAmount: 1e21, reason: 1e21 })],
    ["for a reason that is an object", 6, publicationOf({ reason: { a: 1 } })],
    ["for a reason that is a list", 6, publicationOf({ reason: [1, null, [2, "x"]] })],
  ] as const)
    await compare.same(`one published ${name}`, 200, post(bench, publish(n), body), { door: n % 2 ? "front" : "back" });
  for (const door of ["front", "back"] as const)
    await compare.same(`one of nobody, published, ${door}`, 400, post(bench, publish(7), publicationOf()), { door });
}

/** What is stored for one seller, in one currency of the marketplace. */
const streamOf = (accountId: string, currency = "usd") =>
  `pricing.economics-overrides-${createHash("sha256")
    .update(JSON.stringify({ accountId, currency, scopeKey: "native-marketplace" }))
    .digest("hex")}`;

const crowded = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function crowds(bench: Bench) {
  const { compare, databases } = bench;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const times = <T>(one: (n: number) => T) => Array.from({ length: crowded }, (_, n) => one(n));
  const of = `stream_id = '${streamOf(accounts.owner, "gbp")}'`;
  for (let version = 0; version < 4; version += 1) {
    const asks = times((n) => post(bench, `${costs}/set`, set(version, "turnaroundDays", n, { currency: "gbp" })));
    const answers = await atOnce(bench, "a cost many times", [200, 409], asks);
    must("a cost many times", answers.filter(({ status }) => status === 200).length, 1);
    must("its events", await count(bench, "event_store_events", of), version + 1);
  }

  const history = `stream_id = 'pricing.recommendation-${rec(20)}'`;
  const before = await count(bench, "event_store_events", history);
  const answers = await atOnce(
    bench,
    "one published many times",
    [200, 400],
    times((n) => post(bench, publish(20), publicationOf({ recommendedListAmount: n }))),
  );
  const made = answers.filter(({ status }) => status === 200);
  compare.note("one published many times", made.length > 0 ? null : "nobody was first");
  must("its publications", (await count(bench, "event_store_events", history)) - before, made.length);
  must("their versions", new Set(made.map((answer) => answer.json<{ version: number }>().version)).size, made.length);
  const overtaken = "Expected stream version does not match current version.";
  for (const { status, text } of answers)
    if (status === 400) compare.note("one overtaken", text.includes(overtaken) ? null : `is told ${text}`);

  const jobs = await count(bench, "pricing_recommendation_jobs");
  const asked = await atOnce(
    bench,
    "a request many times",
    [202],
    times((n) => post(bench, dismiss, { recommendationIds: [rec(1), rec(n + 1)] })),
  );
  const ids = asked.map((answer) => `'${answer.json<{ jobId: string }>().jobId}'`);
  const added = `job_id IN (${ids.join(", ")})`;
  must("requests at once", (await count(bench, "pricing_recommendation_jobs")) - jobs, crowded);
  must("their ids", await count(bench, "pricing_recommendation_jobs", added), crowded);
  must("their events", await count(bench, "pricing_recommendation_job_events", `${added} AND sequence = 1`), crowded);
  must("their work", await count(bench, "pricing_recommendation_work_units", added), 2 * crowded - 1);

  const gaps = await databases.on("native", "pricing").query<{ count: string }>(
    `SELECT count(*) FROM (SELECT stream_id FROM event_store_events GROUP BY stream_id
        HAVING max(stream_version) <> count(*)
          OR max(stream_version) <> (SELECT current_version FROM event_store_streams s WHERE s.stream_id = event_store_events.stream_id)) AS gaps`,
  );
  must("gaps in a stream", Number(gaps.rows[0]!.count), 0);
}

const work: Caught = {
  table: "pricing_recommendation_work_units",
  on: "BEFORE INSERT ON pricing_recommendation_work_units",
  when: "true",
};
/** The commit itself, once a request is written. */
const added: Caught = {
  table: "pricing_recommendation_jobs",
  on: "AFTER INSERT ON pricing_recommendation_jobs DEFERRABLE INITIALLY DEFERRED",
  when: "true",
  kind: "CONSTRAINT",
};

/** Kills the host at a write, which is lost or, once it is done with, stored. */
export async function strike(
  bench: Bench,
  name: string,
  ask: Ask,
  write: Caught,
  isStored: boolean,
  context: PlatformApiContextName = "pricing",
) {
  const native = bench.databases.on("native", context);
  const undo = await trap(native, !isStored, write);
  await holding(native, async (caught) => {
    const answer = send(bench.native().port, ask).then(
      ({ status }) => `answered ${status}`,
      () => null,
    );
    await caught();
    await bench.native().stop("SIGKILL");
    bench.compare.note(`the caller of the host that died, ${name}`, await answer);
  });
  await until("the end of the write", async () => {
    const busy = await native.query<{ busy: boolean }>(
      "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
    );
    return busy.rows[0]?.busy === false;
  });
  await undo();
  await bench.restart();
}

/** The host dies before a change is committed, or as it is, and the caller asks again. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);

  const costOf = "pricing.economics-fact-override-set";
  const of = `stream_id = '${streamOf(accounts.owner, "chf")}'`;
  for (const [version, [name, write, isStored]] of (
    [
      ["before a cost is written", inserted(costOf), false],
      ["as a cost is committed", committing(costOf), true],
    ] as const
  ).entries()) {
    const ask = post(bench, `${costs}/set`, set(version, "turnaroundDays", 9, { currency: "chf" }));
    await strike(bench, name, ask, write, isStored);
    must(name, await count(bench, "event_store_events", of), isStored ? version + 1 : version);
    // Asked for again, a cost is said once: what was stored has another version now.
    for (const door of ["front", "back"] as const) {
      const isFirst = !isStored && door === "front";
      await compare.alone(`${name}, again`, "native", ask, door, isFirst ? 200 : 409);
    }
    must(`${name}, after all`, await count(bench, "event_store_events", of), version + 1);
  }

  const said = "pricing.recommendation.published";
  for (const [n, name, write, isStored] of [
    [21, "before one is published", inserted(said), false],
    [22, "as one is published", committing(said), true],
  ] as const) {
    const ask = post(bench, publish(n), publicationOf());
    await strike(bench, name, ask, write, isStored);
    const answer = await compare.alone(`${name}, again`, "native", ask, "front", 200);
    must(name, answer.json<{ version: number }>().version, isStored ? 3 : 2);
  }

  const ask = post(bench, dismiss, { recommendationIds: [rec(1), rec(2)] });
  for (const [name, write, isStored] of [
    ["before its work is written", work, false],
    ["as a request is committed", added, true],
  ] as const) {
    const all = ["jobs", "job_events", "work_units"].map((table) => `pricing_recommendation_${table}`);
    const counts = () => Promise.all(all.map((table) => count(bench, table)));
    const before = await counts();
    await strike(bench, name, ask, write, isStored);
    const after = await counts();
    // All of a request is there, or nothing.
    for (const [index, one] of [1, 1, 2].entries())
      must(`${all[index]} ${name}`, after[index]! - before[index]!, isStored ? one : 0);
    await compare.alone(`${name}, again`, "native", ask, "front", 202);
  }
}
