import { atOnce, type Bench } from "./bench";
import { accounts } from "./callers";
import { strike, trap, type Caught } from "./collections-failures";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { scan } from "./ebay-new-listings-seed";
import { connectionNames, connectionOf, readable, type ConnectionName } from "./ebay-sellers-subject";

export const matchesOf = (name: ConnectionName) => `/ebay/connections/${connectionOf(name)}/listing-matches`;
const sends = (body: unknown): Omit<Ask, "path"> => ({
  method: "POST",
  body,
  headers: { "content-type": "application/json" },
});
const digit = (n: number) => n.toString(16).padStart(64, "0");
const proof = "a".repeat(64);
const look = sends({ intent: "scan" });
export const review = (choices: unknown = [digit(1)], more: object = {}) =>
  sends({ intent: "review", proof, choices, ...more });
const manage = sends({ intent: "manage", proof, choices: [] });
const adopt = (choices: unknown = [digit(1), digit(2)], more: object = { confirm: true }) =>
  sends({ intent: "adopt", proof, choices, ...more });

/** What a check found, as its seller is shown it. */
const screen = (adoptable: number) => ({
  state: "matched",
  proof,
  rows: [{ key: digit(1), title: "parity-title \u00e9", state: "choose", quantity: 1, priceUsd: "2.50" }],
  legacy: { census: "complete", adoptable, rows: [{ title: null, adoptKey: digit(2) }] },
});

const change = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "channels").query(sql, values);
};
const binding = "(SELECT binding_id FROM channels_ebay_seller_bindings WHERE current_connection_id = $1)";
/** Changes the check of the seller whose listings are matched. */
const check = (bench: Bench, set: string, ...values: readonly unknown[]) =>
  change(bench, `UPDATE channels_ebay_listing_checks SET ${set} WHERE connection_id = $1`, [
    connectionOf("matched"),
    ...values,
  ]);
/** Ends it as the worker would. */
const end = (bench: Bench, result: unknown, state: "complete" | "failed" = "complete") =>
  check(
    bench,
    "state = $2, result = $3, request = NULL, lease_id = NULL",
    state,
    result === null ? null : JSON.stringify(result),
  );

type Reserved = readonly [count: number, calls: number, secondsAgo: number, intent?: "scan" | "review" | "adopt"];
/** Gives both sides the same checks of the last day, at the same moments. Tells when one of them was. */
async function reserve(bench: Bench, of: "matched" | "another seller", ...all: readonly Reserved[]) {
  const whose = of === "matched" ? binding : "$1 || '-of-another'";
  await change(bench, `DELETE FROM channels_ebay_listing_census_reservations WHERE binding_id = ${whose}`, [
    connectionOf("matched"),
  ]);
  const now = Date.now();
  for (const [count, calls, secondsAgo, intent = "scan"] of all)
    await change(
      bench,
      `INSERT INTO channels_ebay_listing_census_reservations (reservation_id, binding_id, intent, reserved_at, calls)
        SELECT gen_random_uuid(), ${whose}, $2, $3::timestamptz + n * interval '1 second' + interval '123456 microseconds',
          $4::integer
          FROM generate_series(0, $5::integer - 1) n`,
      [connectionOf("matched"), intent, new Date(now - secondsAgo * 1000), calls, count],
    );
  return (secondsAgo: number, n: number) => now - secondsAgo * 1000 + n * 1000 + 123;
}

const day = 86_400;

export async function listingMatches(bench: Bench) {
  const { compare, at } = bench;
  const asks = (ask: Omit<Ask, "path"> = {}, name: ConnectionName = "matched") => at(matchesOf(name), "owner", ask);
  /** Asks both, and sees that the answer has this in it. */
  const tells = async (name: string, ask: Omit<Ask, "path">, ...parts: readonly string[]) => {
    const { native } = await compare.same(name, 200, asks(ask));
    const missing = parts.filter((part) => !native.text.includes(part));
    compare.note(name, missing.length ? `does not say ${missing.join(", ")} but ${native.text}` : null);
  };
  // Those whose last check is of use to others here, or is asked for when a host dies.
  const left: readonly ConnectionName[] = ["matched", "shop", "slabs", "pictured", "busy", "stopped"];
  for (const name of connectionNames) {
    const status = readable.includes(name) ? 200 : 409;
    await compare.same(`matches of ${name}`, status, asks({}, name));
    if (!left.includes(name)) await compare.same(`a check of ${name}`, status, asks(look, name));
    await compare.same(`a choice for ${name} without a list`, 409, asks(review([], { proof: digit(7) }), name));
  }
  await compare.same("a check of nobody's", 409, at("/ebay/connections/nobody-knows/listing-matches", "owner", look));
  await compare.same("a check of somebody else's", 409, at(matchesOf("matched"), "stranger", look));

  const shop = { connectionId: connectionOf("matched"), accountId: accounts.owner };
  const finds = async (name: string, found: Readonly<Record<string, unknown>>, ...parts: readonly string[]) => {
    for (const side of sides) await scan(bench.databases.on(side, "channels"), shop, found);
    await tells(name, {}, '"summary":true', ...parts);
  };
  const free = { heldItems: [], heldProducts: [], assigned: [] };
  await finds("a list with much to look at", {}, '"linked":2', '"held":true');
  await finds("one with nothing in it", free, '"linked":0', '"held":false');
  await finds("one with an item that is held", { ...free, heldItems: ["itm_held"] }, '"held":true');
  await finds("one with a product that is held", { ...free, heldProducts: ["product"] }, '"held":true');
  await finds("one with something unknown", { ...free, unidentified: true }, '"held":true');
  await finds("one that is not whole", { ...free, legacy: "incomplete" }, '"held":true');
  await finds("one from before all were read", { ...free, legacy: undefined }, '"held":true');
  await finds("one of an earlier choice", { ...free, setupGeneration: 2 }, '"linked":0', '"held":true');
  await finds("one of an earlier connection", { ...free, connectionId: connectionOf("open") }, '"held":true');
  await finds("the newest one", {}, '"linked":2');

  for (const [name, ask] of [
    ["another wish", sends({ intent: "write" })],
    ["no wish", sends({})],
    ["a wish to look and more", sends({ intent: "scan", proof })],
    ["a list", sends([])],
    ["null", sends("null")],
    ["a proof that is none", sends({ intent: "review", proof: "a", choices: [] })],
    ["another list's proof", sends({ intent: "review", proof: digit(7), choices: [] })],
    ["one choice twice", review([digit(1), digit(1)])],
    ["a choice that is a number", review([1])],
    ["more choices than at once", review(Array.from({ length: 1001 }, (_, n) => digit(n)))],
    ["a word that is no answer", review([], { confirmUnknown: "yes" })],
    ["a choice of what to manage", sends({ intent: "manage", proof, choices: [digit(1)] })],
    ["nothing to move", adopt([])],
    ["more to move than at once", adopt(Array.from({ length: 51 }, (_, n) => digit(n)))],
    ["a move nobody confirmed", adopt([digit(1)], {})],
    ["a move they did not want", adopt([digit(1)], { confirm: false })],
  ] as const)
    await compare.same(`a command with ${name}`, 409, asks(ask));
  await compare.same("a command that is no JSON", 409, asks(sends("{")), { relayed: true });
  await tells("a choice before a check", review(), '"state":"checking"');
  await end(bench, screen(2));
  await reserve(bench, "matched");

  await tells("a check", look, '"state":"checking"');
  await tells("a check that goes on", {}, '"checked":0', '"total":null');
  await tells("the same again", look, '"state":"checking"');
  await compare.same("another wish meanwhile", 409, asks(review()));
  await compare.same("the same at the other host", 200, asks(look), { door: "back" });
  await check(bench, "checked = 25, total = 60");
  await tells("one that got somewhere", {}, '"checked":25', '"total":60');

  // What is being moved, and what was asked of eBay already.
  const move = {
    listings: [1, 2, 3, 4].map((n) => ({ id: `10${n}`, title: null })),
    sent: [],
    moved: ["101"],
    refused: [{ listingId: "102", errorId: 7100 }],
    unclear: ["103"],
    unclearRequests: 1,
    stopped: false,
    looks: 0,
  };
  for (const looks of [0, 1]) {
    await check(bench, "request = request || $2::jsonb", JSON.stringify({ move: { ...move, looks } }));
    await tells(`a move that eBay was looked at ${looks} times for`, {}, looks ? '"total":60}' : '"done":3,"of":4');
  }

  await reserve(bench, "matched");
  await end(bench, screen(2));
  await tells("what a check found", {}, '"moveRefused":null', '"choose"');
  await end(bench, screen(0));
  await compare.same("one with nothing to move", 200, asks());
  await reserve(bench, "matched", [1, 5, 60]);
  await end(bench, screen(2));
  await tells("a look too soon", look, '"deferred":"seller-cooldown"', '"managementAvailable":true', '"deferredAt"');
  await reserve(bench, "matched", [1, 5, 121]);
  await tells("a look that is not too soon", look, '"state":"checking"');

  // A seller's day, which is long while their checks cost little.
  for (const [name, used, wish, parts] of [
    ["22 checks that cost little", [22, 1, 7200], look, ['"state":"checking"']],
    ["94 that cost little", [94, 1, 7200], look, ['"deferred":"seller-daily"', '"managementAvailable":true']],
    ["22 that cost much", [22, 11, 7200], look, ['"deferred":"seller-daily"', '"managementAvailable":true']],
    ["22 and a move", [22, 11, 7200], adopt(), ['"state":"checking"']],
    ["23 and a move", [23, 11, 7200], adopt(), ['"deferred":"seller-daily"', '"reason":"seller-daily"']],
    ["23 and a choice", [23, 11, 7200], review(), ['"deferred":"seller-daily"']],
    ["23 and what is managed", [23, 11, 7200], manage, ['"state":"checking"']],
    ["24 and what is managed", [24, 11, 7200], manage, ['"deferred":"seller-daily"', '"managementAvailable":false']],
    ["30 of the day before", [30, 11, day + 60], look, ['"state":"checking"']],
  ] as const) {
    await end(bench, screen(2));
    await reserve(bench, "matched", used);
    await tells(`a wish after ${name}`, wish, ...parts);
  }
  await end(bench, screen(2));
  await reserve(bench, "matched", [12, 11, 80_000], [12, 11, 7200, "review"]);
  await tells("a day of two halves", {}, '"reason":"seller-daily"', '"at"');
  await reserve(bench, "matched");
  await reserve(bench, "another seller", [20, 100, 7200]);
  await tells("a day of all sellers", look, '"deferred":"app-daily"', '"managementAvailable":false');

  // Several limits at once: the first is named, with the time at which the last of them leaves room. 2,000 calls of
  // others and 264 of the seller are 297 too many for one more check. The checks of other sellers above count too, so they
  // are moved out of the day.
  await change(
    bench,
    "UPDATE channels_ebay_listing_census_reservations SET reserved_at = reserved_at - interval '2 days'",
  );
  for (const [name, others, own, last] of [
    ["the seller's", 80_000, 7200, "own"],
    ["that of all sellers", 7200, 80_000, "others"],
  ] as const) {
    const of = {
      others: await reserve(bench, "another seller", [20, 100, others]),
      own: await reserve(bench, "matched", [24, 11, own, "review"]),
    };
    // To be managed one of the seller's checks has to go, and two before a move, which leaves one for later.
    for (const [what, wish, word, goes] of [
      ["managing", manage, "deferredAt", 0],
      ["a move", {}, "at", 1],
    ] as const) {
      const from = last === "own" ? of.own(own, goes) : of.others(others, 0);
      const time = `"${word}":"${new Date(from + day * 1000).toISOString()}"`;
      await tells(`both days, ${name} ending last, ${what}`, wish, '"app-daily"', time);
    }
  }
  await reserve(bench, "another seller", [20, 100, day - 90]);
  const scanned = await reserve(bench, "matched", [1, 5, 5]);
  const soon = `"deferredAt":"${new Date(scanned(5, 0) + 120_000).toISOString()}"`;
  await tells("a day of all sellers that ends before a look is not too soon", look, '"app-daily"', soon);
  await reserve(bench, "matched");
  await reserve(bench, "another seller");

  for (const [name, wish] of [
    ["a choice", review()],
    ["a choice of something unknown", review([digit(3)], { confirmUnknown: true })],
    ["what is to be managed", manage],
    ["a move", adopt()],
  ] as const) {
    await end(bench, { ...screen(2), adoption: { moved: 1 }, reason: "incomplete" });
    await reserve(bench, "matched");
    await tells(name, wish, '"state":"checking"');
    await tells(`${name}, again`, wish, '"state":"checking"');
    await compare.rows(
      `${name}, stored`,
      (side) => bench.databases.on(side, "channels"),
      "SELECT request::text AS row FROM channels_ebay_listing_checks WHERE connection_id = '" +
        `${connectionOf("matched")}'`,
    );
  }

  await end(bench, { state: "failed", reason: "rate-limited", checked: 3, total: 9 }, "failed");
  await tells("a check that failed", {}, '"rate-limited"');
  await compare.same("a choice after it", 409, asks(review()));
  await end(bench, null, "failed");
  await compare.same("one that failed without a reason", 409, asks());
  await end(bench, [1]);
  await check(bench, "fence = 'another'");
  await tells("one of something that changed since", {}, '"summary":true');
  await check(bench, "state = 'checking', result = NULL");
  await tells("one that goes on though it changed", {}, '"generation-conflict"', '"failed"');
  await reserve(bench, "matched");
  await tells("a new one after it", look, '"state":"checking"', '"checked":0');

  await end(bench, screen(2));
  await reserve(bench, "matched");
  const one = asks(look);
  await atOnce(bench, "one check at once", [200], [one, one, one, one]);
  await compare.alone("the same for the TypeScript API", "typescript", one, "front", 200);
  await end(bench, screen(2));
  await reserve(bench, "matched");
  const both = [asks(review([digit(1)])), asks(review([digit(2)]))];
  const told = await atOnce(bench, "two choices at once", [200, 409], [...both, ...both]);
  const taken = told.filter(({ status }) => status === 200).length;
  // Each of them was asked for twice.
  compare.note("two choices at once", taken === 2 ? null : `are taken ${taken} times`);
  await end(bench, screen(2));
  await reserve(bench, "matched");
  await compare.same("one choice after them", 200, asks(review([digit(3)])));
}

const writes = (table: string): Caught => ({ table, on: `BEFORE INSERT OR UPDATE ON ${table}`, when: "true" });

/** A check is there with the calls it may make, or neither is. */
export async function failingMatches(bench: Bench) {
  const { compare, at, databases } = bench;
  for (const table of ["channels_ebay_listing_checks", "channels_ebay_listing_census_reservations"]) {
    const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "channels"), true, writes(table))));
    try {
      await compare.same(`a check while ${table} cannot be stored`, 409, at(matchesOf("busy"), "owner", look));
    } finally {
      for (const one of undo) await one();
    }
  }
  for (const [name, isStored] of [
    ["busy", false],
    ["stopped", true],
  ] as const) {
    const table = "channels_ebay_listing_checks";
    const on = `AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED`;
    const write: Caught = isStored ? { table, on, when: "true", kind: "CONSTRAINT" } : writes(table);
    const what = `a check ${isStored ? "after" : "before"} the write`;
    const ask = at(matchesOf(name), "owner", look);
    await strike(bench, "channels", what, ask, write, isStored);
    await compare.alone(`${what}, again`, "native", ask, "front", 200);
    await compare.alone(`${what}, TypeScript`, "typescript", ask, "front", 200);
    await compare.same(`${what}, shown`, 200, at(matchesOf(name), "owner"));
  }
}

/** What the worker is asked to do, and what it may spend. */
export async function storedMatches({ compare, databases }: Bench) {
  for (const [table, order, left, least] of [
    [
      "channels_ebay_listing_checks",
      "binding_id",
      `- 'census_reservation' || jsonb_build_object('due_at', due_at <= now(), 'census_reservation',
        (SELECT jsonb_build_array(intent, calls, used) FROM channels_ebay_listing_census_reservations
          WHERE reservation_id = census_reservation),
        'deadline_at', CASE WHEN state = 'checking' THEN deadline_at - due_at END)`,
      7,
    ],
    [
      "channels_ebay_listing_census_reservations",
      "binding_id, intent, calls, used",
      "- ARRAY['reservation_id', 'reserved_at']",
      4,
    ],
  ] as const) {
    const found = await compare.rows(
      table,
      (side) => databases.on(side, "channels"),
      `SELECT (to_jsonb(told) ${left})::text AS row FROM ${table} AS told ORDER BY ${order}`,
    );
    compare.note(table, found >= least ? null : `has only ${found} rows`);
  }
}
