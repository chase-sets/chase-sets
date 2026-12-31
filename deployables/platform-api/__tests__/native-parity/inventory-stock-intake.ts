import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, id, insert, refusal, type CallerName } from "./callers";
import { holding, trap, until } from "./collections-failures";
import { readable, send, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { align, blocking, committing, inserted, waiting } from "./identity-attempts";
import { again } from "./inventory-adjustments";
import { locations } from "./inventory-fixtures";
import { count, finished, says } from "./inventory-locations";
import {
  add,
  apart,
  chosen,
  crowd,
  damagedOf,
  next,
  noGaps,
  notAccepted,
  sendTo,
  some,
  type Body,
} from "./inventory-new-items";
import { all, intake as ways } from "./inventory-reads";
import { contextOf, decide, event, stockUp } from "./inventory-stock";
import { card, cards, item, product, raw } from "./inventory-words";
import { ago, day } from "./times";

const created = "inventory.item.created";
const adjusted = "inventory.item.adjusted";

const intake = sendTo("/stock-intake");
/** It changes nothing, so it needs no name. */
const preview = ({ at }: Bench, body: unknown, caller: CallerName = "owner") =>
  at("/stock-intake/cost-preview", caller, { method: "POST", body });

const main = id("loc", locations.main);
const beside = id("loc", locations.side);
const bare = id("loc", locations.bare);
const lp = [raw[0], { dimensionId: "condition", optionId: "lp" }];
const line = (rest: Body = {}): Body => ({
  catalogItemId: card(cards.plain),
  selectedOptions: [],
  quantity: 2,
  ...rest,
});
/** So many copies of a card in one of its forms. */
const of =
  (n: number, selectedOptions: unknown = []) =>
  (quantity: number, rest: Body = {}) =>
    line({ catalogItemId: card(n), selectedOptions, quantity, ...rest });
const ofPlain = of(cards.plain);
const ofPlayed = of(cards.whole, lp);
const ofMint = of(cards.whole, raw);
const ofUnnamed = of(cards.unnamed);
const ofUngraded = of(cards.slabbed, chosen("raw"));
const ofBeside = of(cards.beside, lp);
const ofAwaiting = of(cards.awaiting, raw);
const ofAccented = of(cards.accented);
const ofOptional = of(cards.optional);

const inOne = (lines: unknown, rest: Body = {}): Body => ({ storageLocationId: beside, lines, ...rest });
const total = (totalAmount: unknown, kind = "actual", currencyCode = "USD") => ({ kind, currencyCode, totalAmount });
const rate = (rateBps: unknown, deductionCents: unknown = 0) => ({ kind: "market-rate-v2", rateBps, deductionCents });
const each = (acquisitionCostAmount: unknown, acquisitionCostCurrencyCode: unknown = "USD") => ({
  acquisitionCostAmount,
  acquisitionCostCurrencyCode,
});
const worth = (marketUnitAmount: unknown) => ({ marketUnitAmount });

const ofALine = "stock_intake_line_refused";
const notClosed = "Invalid Inventory request.";
const tooDear = "These copies cost more in total than we can record.";
const most = "9999999999.99";

type Counted = Readonly<{
  lines: readonly Readonly<{ itemId: string; created: boolean }>[];
}>;

/** Counts cards in on both sides, twice with one attempt, and looks at which of them began an item. */
async function counted(bench: Bench, name: string, body: Body, began: readonly boolean[]) {
  const ask = intake(bench, body);
  const answers = await bench.compare.same(name, 201, ask);
  if (answers.native.status !== 201) return;
  const is = answers.native.json<Counted>().lines.map((one) => one.created);
  bench.compare.note(name, String(is) === String(began) ? null : `began ${is}, not ${began}`);
  await again(bench, name, 201, ask, answers);
}

export async function refused(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const full = some({ catalogItemId: card(cards.accented), storageLocationId: beside, totalQuantity: 2_147_483_647 });
  await compare.same("as many as an item holds, beside", 201, add(bench, full));
  await bench.sync();
  const unheard = item(995);
  for (const side of sides)
    await insert(bench.databases.on(side, "inventory"), "inventory_items", {
      item_id: unheard,
      account_id: accounts.owner,
      catalog_catalog_item_id: card(cards.whole),
      product_id: product(cards.whole),
      selected_options: raw,
      storage_location_id: bare,
      total_quantity: 3,
      last_stream_version: 1,
      created_at: ago(day),
      updated_at: ago(day),
    });
  const before = [await count(bench), await count(bench, "inventory_mutation_attempts")];
  const cost = total("1");
  const odd = { toString: 1 };

  // What both of them refuse before they look at a card.
  for (const [name, lines, more, word] of [
    ["cards that are none", null, {}, "Invalid stock intake lines."],
    ["cards that are a field", {}, {}, "Invalid stock intake lines."],
    ["a card that is a text", ["x"], {}, notClosed],
    ["a card that says more", [line({ more: 1 })], {}, notClosed],
    ["a card without a name", [line({ catalogItemId: undefined })], {}, "Invalid stock intake line."],
    ["a number that is a text", [line({ quantity: "2" })], {}, "Invalid stock intake line."],
    ["options in a text", [line({ selectedOptions: "[]" })], {}, "Invalid selected options."],
    ["an option that says more", [line({ selectedOptions: [{ ...raw[0], more: 1 }] })], {}, notClosed],
    ["a cost that is null", [line()], { cost: null }, notClosed],
    ["a cost that says more", [line()], { cost: { ...cost, more: 1 } }, notClosed],
    ["a cost of each", [line()], { cost: { kind: "actual", currencyCode: "USD", unitAmount: "1" } }, notClosed],
    ["an unknown cost", [line()], { cost: { kind: "unknown" } }, "Send a total cost or a rate of market value."],
    ["a cost of another kind", [line()], { cost: total("1", "free") }, "Invalid receipt cost."],
    ["a cost in no currency", [line()], { cost: total("1", "actual", "usd") }, "Invalid receipt cost."],
    ["a cost that is a number", [line()], { cost: total(1) }, "Invalid receipt cost."],
    ["a cost below zero", [line()], { cost: total("-0.01") }, "The total cost cannot be below zero."],
    ["a rate alone", [line()], { cost: { kind: "market-rate-v2", rateBps: 1 } }, "Send both the rate and"],
    ["a rate in a currency", [line()], { cost: { ...rate(1), currencyCode: "USD" } }, notClosed],
    ["a rate above the whole", [line()], { cost: rate(10_001) }, "Invalid receipt cost."],
    ["a rate in a text", [line()], { cost: rate("1") }, "Invalid receipt cost."],
    ["a deduction below zero", [line()], { cost: rate(1, -1) }, "Invalid receipt cost."],
  ] as readonly (readonly [string, unknown, Body, string])[]) {
    const asked = `the cost of ${name}`;
    says(bench, asked, await compare.same(asked, 400, preview(bench, { lines, cost, ...more })), word);
    const title = `counting in ${name}`;
    says(bench, title, await compare.same(title, 400, intake(bench, inOne(lines, more))), notAccepted);
  }
  for (const [name, body, word] of [
    ["a list", [], notClosed],
    ["null", "null", notClosed],
    ["nothing", {}, "Invalid stock intake lines."],
    ["no cost", { lines: [line()] }, notClosed],
    ["a place", { ...inOne([line()]), cost }, notClosed],
    ["a value", { lines: [line(worth("1"))], cost }, notClosed],
  ] as const) {
    const title = `the cost of cards with ${name}`;
    says(bench, title, await compare.same(title, 400, preview(bench, body)), word);
  }
  for (const [name, body] of [
    ["a body that is no JSON", "{"],
    ["a list", []],
    ["a field nobody knows", { ...inOne([line()]), accountId: accounts.owner }],
    ["a value of nothing", inOne([line(worth("0"))], { cost })],
    ["a value below nothing", inOne([line(worth("-1"))], { cost })],
    ["a value that is a number", inOne([line(worth(1))], { cost })],
  ] as const) {
    const title = `counting in with ${name}`;
    says(bench, title, await compare.same(title, 400, intake(bench, body)), notAccepted);
  }
  const unnamed = "counting in without a name";
  const nameless = intake(bench, inOne([line()]), { attempt: "" });
  says(bench, unnamed, await compare.same(unnamed, 400, nameless), notAccepted);

  // The cards themselves, of which the first that cannot be counted in is named.
  for (const [name, lines, word, itself = word] of [
    ["none", [], "Count in at least one card."],
    ["more than a hundred", Array.from({ length: 101 }, () => line()), "Count in at most 100 cards at a time."],
    ["one nobody knows", [line(), line({ catalogItemId: card(999) })], "Catalog item not found."],
    ["one with space around it", [line({ catalogItemId: ` ${card(cards.plain)}` })], "Catalog item not found."],
    ["one that is not active", [of(cards.draft, raw)(1)], "may only reference active catalog items."],
    ["too many of one", [line(), ofPlain(10_001)], "Count between 1 and 10000 copies."],
    ["none of one", [ofPlain(0)], "Count between 1 and 10000 copies.", "Inventory mutation quantity is invalid."],
    ["less than none of one", [ofPlain(-1)], "Count between 1", "Inventory mutation quantity is invalid."],
    ["half of one", [ofPlain(0.5)], "Count between 1", "safe integer"],
    ["options it does not have", [ofPlain(1, { selectedOptions: raw })], "Selected options are not allowed"],
    ["too few options", [of(cards.whole, [raw[0]])(1)], "Selected options must include Condition."],
    [
      "one choice twice",
      [of(cards.whole, [raw[0], raw[0]])(1)],
      "at most once",
      "Duplicate selected option dimension.",
    ],
    [
      "an option without an id",
      [of(cards.whole, [{ dimensionId: "form" }])(1)],
      "must include Form.",
      "text is required.",
    ],
    ["a graded one", [of(cards.slabbed, chosen("slab", "psa", "ten"))(1)], "Add a graded card on its own"],
    ["one that only sounds graded", [of(cards.slabbed, chosen("odd"))(1)], "Add a graded card on its own"],
  ] as readonly (readonly [string, readonly Body[], string, string?])[]) {
    const asked = `the cost of cards: ${name}`;
    says(bench, asked, await compare.same(asked, 400, preview(bench, { lines, cost })), word);
    const title = `counting in cards: ${name}`;
    says(bench, title, await compare.same(title, 400, intake(bench, inOne(lines))), itself);
  }
  for (const [name, one] of [
    ["choices nobody can read", of(cards.misshapen, raw)(1)],
    ["a name that cannot be looked for", line({ catalogItemId: "a\u0000b" })],
  ] as const) {
    await compare.same(`the cost of a card with ${name}`, 500, preview(bench, { lines: [one], cost }));
    await compare.same(`counting in a card with ${name}`, 500, intake(bench, inOne([one])));
  }

  const pair = "must be supplied together";
  const inPlace = (n: number) => inOne([line()], { storageLocationId: id("loc", n) });
  const alone = "only sent with a cost for all the cards";
  for (const [name, body, word, status = 400] of [
    ["no place", inOne([line()], { storageLocationId: null }), "Storage location not found."],
    ["a place nobody has", inPlace(999), "Storage location not found."],
    ["a place of another", inPlace(locations.ofStranger), "Storage location not found."],
    ["a place that was put away", inPlace(locations.left), "Archived storage locations"],
    ["a place that has no text", inOne([line()], { storageLocationId: odd }), "", 500],
    ["an amount in no currency", inOne([line()], each("1", null)), pair],
    ["an amount that is a number", inOne([line()], each(5)), pair],
    ["a currency nobody has", inOne([line()], each("1", "usd")), "Invalid receipt cost."],
    ["two costs", inOne([line()], { ...each("1"), cost }), "Send one cost for the cards"],
    ["a value and no cost", inOne([line(), line(worth("1"))]), alone],
    ["a value and a cost of each", inOne([line(worth(null))], each("1")), alone],
    ["a rate of nobody knows what", inOne([line(worth(null)), line()], { cost: rate(1) }), "or null when the card"],
    ["copies that are too dear", inOne([ofPlain(1), ofPlain(2)], each(most)), tooDear],
    ["one more than an item holds", inOne([ofAccented(1)]), ofALine],
    ["stock that no event tells of", inOne([ofMint(1)], { storageLocationId: bare }), ofALine],
  ] as readonly (readonly [string, Body, string, number?])[]) {
    const title = `counting in with ${name}`;
    says(bench, title, await compare.same(title, status, intake(bench, body)), word);
  }
  // Nothing is stored of the first either, so the answer names no event.
  const second = "counting in a card before one that cannot be";
  const both = await compare.same(second, 400, intake(bench, inOne([ofPlain(1), ofAccented(1)])));
  says(bench, second, both, '"index":1');
  const isNamed = Object.keys(both.native.headers).some((name) => name.startsWith("chase-sets-commit"));
  compare.note(second, isNamed ? "names an event" : null);
  // The TypeScript API fails on them.
  await apart(bench, "the cost of a body that is no JSON", preview(bench, "{"), 500, [400, notClosed]);
  for (const amount of ["much", "-1", "1.234"]) {
    const ask = intake(bench, inOne([line()], each(amount)));
    await apart(bench, `counting in for ${amount}`, ask, 500, [400, "Acquisition cost must be"]);
  }
  const stored = [await count(bench), await count(bench, "inventory_mutation_attempts")];
  compare.note("refused cards", String(stored) === String(before) ? null : `stored ${stored}, not ${before}`);
  for (const side of sides)
    await bench.databases.on(side, "inventory").query("DELETE FROM inventory_items WHERE item_id = $1", [unheard]);
  await align(bench, "inventory");
}

export async function callers(bench: Bench) {
  const lines = [line({ catalogItemId: card(999) })];
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const who = { caller: name as CallerName };
    const turned = refusal(caller, "inventory.manage");
    for (const [what, ask] of [
      ["cards counted in", intake(bench, inOne(lines), who)],
      ["cards counted in without a body", intake(bench, "", who)],
      ["a cost worked out", preview(bench, { lines, cost: total("1") }, who.caller)],
      ["a cost of nothing", preview(bench, {}, who.caller)],
    ] as const)
      await bench.compare.same(`${what} by ${name}`, turned ?? 400, ask);
  }
}

type Shown = Readonly<{ splitBy: string | null; lines: readonly Readonly<{ totalAmount: string | null }>[] }>;

export async function previewed(bench: Bench) {
  const { compare, databases } = bench;
  const played = `${card(cards.whole)}::form:raw|condition:lp|gone:-|grade:-`;
  for (const side of sides)
    for (const [n, productId, amount, change] of [
      [cards.plain, product(cards.plain), "3.50", {}],
      [cards.whole, product(cards.whole), "10.01", {}],
      [cards.whole, played, "4.00", { fresh_until: ago(day) }],
      [cards.accented, product(cards.accented), "5.00", { currency_code: "EUR" }],
      [cards.unnamed, product(cards.unnamed), "0.00", {}],
    ] as const)
      await insert(databases.on(side, "pricing"), "pricing_market_price_estimates", {
        catalog_catalog_item_id: card(n),
        product_id: productId,
        estimate_version: 1,
        window_started_at: ago(30 * day),
        window_ended_at: ago(day),
        amount,
        currency_code: "USD",
        confidence: "high",
        estimated_at: ago(day),
        fresh_until: ago(-30 * day),
        disclosure: "public",
        updated_at: ago(day),
        ...change,
      });
  const before = await count(bench);
  const [byValue, byCopy] = ["market-value", "quantity"];
  /** Which way a cost is split, and what it comes to for each card where that is told here. */
  const asked = async (
    name: string,
    lines: readonly Body[],
    cost: Body,
    splitBy: string | null,
    amounts?: readonly (string | null)[],
  ) => {
    const title = `the cost of ${name}`;
    const { native } = await compare.same(title, 200, preview(bench, { lines, cost }));
    if (native.status !== 200) return;
    const told = native.json<Shown>();
    const is = JSON.stringify([told.splitBy, amounts && told.lines.map(({ totalAmount }) => totalAmount)]);
    const right = JSON.stringify([splitBy, amounts]);
    compare.note(title, is === right ? null : `is ${is}, not ${right}`);
  };
  const known = [ofPlain(2), ofMint(1)];
  const unknown = [ofPlain(1), ofPlayed(3), ofAccented(1), ofUnnamed(1)];
  const mint = of(cards.whole, [...raw].reverse());
  const hundred = Array.from({ length: 100 }, (_, n) => ofPlain(n + 1));
  await asked("cards that all have a value", known, total("10"), byValue, ["4.12", "5.88"]);
  await asked("cards that cost nothing", known, total("0"), byValue, ["0.00", "0.00"]);
  await asked("one cent for two cards", known, total("0.01", "estimated", "JPY"), byValue, ["0.00", "0.01"]);
  await asked("cards of which some have a value", unknown, total("10", "estimated", "EUR"), byCopy);
  await asked("one card twice", [ofPlain(1), ofPlain(2)], total(" 10.5 "), byValue, ["3.50", "7.00"]);
  await asked("options in another order", [mint(3)], total("10"), byValue, ["10.00"]);
  await asked("as much as an amount holds", [ofPlain(3), ofMint(10_000)], total(most), byValue);
  await asked("a hundred cards", hundred, total("99.99"), byValue);
  await asked("a rate", known, rate(8_500), null, ["5.96", "8.51"]);
  await asked("a rate less something", known, rate(8_500, 30), null, ["5.36", "8.21"]);
  await asked("a rate less more than there is", known, rate(1, 1_000_000), null, ["0.00", "0.00"]);
  await asked("the whole value", known, rate(10_000), null, ["7.00", "10.01"]);
  await asked("a rate of cards without a value", unknown, rate(5_000, 1), null, ["1.74", null, null, null]);

  // Pricing does not tell. A total is shared all the same, and a rate has nothing to go by.
  const rename = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "pricing").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  await rename("pricing_market_price_estimates", "prices_nobody_finds");
  await asked("cards nobody tells the value of", known, total("10"), byCopy, ["6.67", "3.33"]);
  const ofNothing = preview(bench, { lines: known, cost: rate(1) });
  await compare.same("a rate of cards nobody tells the value of", 500, ofNothing);
  await rename("prices_nobody_finds", "pricing_market_price_estimates");
  await asked("cards once it is told again", known, total("10"), byValue, ["4.12", "5.88"]);
  compare.note("costs that were only asked for", (await count(bench)) === before ? null : "stored events");
}

export async function countedIn(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const inMain = { storageLocationId: main };
  const byRate = [ofUngraded(2, worth(" 1.5 ")), ofBeside(1, worth(null)), ofAwaiting(1, worth("0.10"))];
  const byValue = [ofAwaiting(2, worth("1.50")), ofPlain(1, worth(" 3 "))];
  for (const [name, lines, more, began] of [
    ["a card nobody has there", [ofPlain(2)], {}, [true]],
    ["the same before the worker saw it", [ofPlain(3)], {}, [false]],
    ["one card twice", [ofUnnamed(1), ofUnnamed(2)], {}, [true, false]],
    ["cards for what each cost", [ofPlayed(3), ofPlain(1)], each(" 12.5 "), [true, false]],
    ["a card for nothing", [ofUngraded(1)], each("0"), [true]],
    ["cards for a total", [ofBeside(3), ofPlain(1)], { cost: total("10") }, [true, false]],
    ["cards for a total by their value", byValue, { cost: total("10", "estimated") }, [true, false]],
    [
      "cards for a total of nothing",
      [ofPlayed(2), ofPlain(1)],
      { ...inMain, cost: total("0", "actual", "EUR") },
      [true, false],
    ],
    [
      "cards for a total where one has no value",
      [ofUnnamed(2, worth(null)), ofPlain(1, worth("1"))],
      { ...inMain, cost: total("0.02") },
      [true, false],
    ],
    ["cards for a rate", byRate, { ...inMain, cost: rate(8_000, 30) }, [true, true, true]],
    [
      "cards there are for a rate",
      [ofPlain(1, worth("2")), ofUnnamed(1, worth(null))],
      { cost: rate(5_000) },
      [false, false],
    ],
    ["a cost that is none", [ofPlain(1)], each(5, " "), [false]],
    ["as many as may be", [ofPlayed(10_000)], { storageLocationId: bare }, [true]],
  ] as readonly (readonly [string, readonly Body[], Body, readonly boolean[]])[])
    await counted(bench, `counted in: ${name}`, inOne(lines, more), began);

  await bench.sync();
  const list = bench.at(`${all}?limit=250`, "owner");
  await compare.same("the stock with what was counted in", 200, list);
  const later = inOne([ofPlain(1), ofUnnamed(1)]);
  await counted(bench, "counted in: the same once the worker saw it", later, [false, false]);

  const attempt = next();
  const [first, second] = [ofPlain(2, worth("3")), ofUnnamed(1, worth("1.50"))];
  const one = inOne([first, second], { cost: total("5") });
  const kept = await compare.same("cards with a name", 201, intake(bench, one, { attempt }));
  const conflicts = "conflicts with its accepted intent";
  const notAuthorized = "Inventory mutation is not authorized.";
  for (const door of ["front", "back"] as const) {
    for (const [name, body, caller, word] of [
      ["for more", { ...one, lines: [first, { ...second, quantity: 2 }] }, "owner", conflicts],
      ["in another order", { ...one, lines: [second, first] }, "owner", conflicts],
      ["of another value", { ...one, lines: [first, { ...second, ...worth(null) }] }, "owner", conflicts],
      ["for another cost", { ...one, cost: total("6") }, "owner", conflicts],
      ["for no cost", inOne([ofPlain(2), ofUnnamed(1)]), "owner", conflicts],
      ["in another place", { ...one, storageLocationId: main }, "owner", conflicts],
      ["by a colleague", one, "manager", notAuthorized],
      ["by a stranger", one, "stranger", notAuthorized],
    ] as const) {
      const title = `the same attempt to count in ${name}, ${door}`;
      says(bench, title, await compare.same(title, 400, intake(bench, body, { attempt, caller }), { door }), word);
    }
    const other = `the same attempt to add an item, ${door}`;
    says(bench, other, await compare.same(other, 400, add(bench, some(), { attempt }), { door }), conflicts);
    const spaced = {
      ...one,
      storageLocationId: ` ${beside} `,
      lines: [{ ...first, ...worth(" 3.00 "), catalogItemId: `${card(cards.plain)} ` }, second],
      cost: total("5.0"),
      ...each("", null),
    };
    await again(bench, `the same cards in other words, ${door}`, 201, intake(bench, spaced, { attempt }), kept);
  }
  await compare.same("what became of cards with a name", 200, bench.at(`/mutation-attempts/${attempt}`, "owner"));
  const theirs = inOne([ofPlain(1)], { storageLocationId: id("loc", locations.ofStranger) });
  await compare.same("cards of another seller", 201, intake(bench, theirs, { caller: "stranger" }));
  await bench.sync();
  await compare.same("the stock with all that was counted in", 200, list);
  const { whole, unnamed, beside: only, awaiting, slabbed } = cards;
  const there = bench.at(ways(whole, unnamed, only, awaiting, slabbed), "owner");
  await compare.same("how much there is of the cards then", 200, there);
  await align(bench, "inventory");
}

export const damaged = (bench: Bench) =>
  damagedOf(bench, [["cards that were counted in", intake, inOne([ofPlain(1), ofPlain(2)], each("2"))]]);

/** Where the plain card is counted in, which both sides call the same. */
const standing = async (bench: Bench) => {
  const answers = await bench.compare.same("the stock there is of a card", 201, intake(bench, inOne([ofPlain(1)])));
  return answers.native.json<Counted>().lines[0]!.itemId;
};

export async function heldUp(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const itemId = await standing(bench);
  const streamId = `inventory.item-${itemId}`;
  const receipts = (client: PgPoolClient) =>
    client.query("LOCK TABLE inventory_mutation_attempts IN ACCESS EXCLUSIVE MODE");
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamId]);
  for (const [name, hold] of [
    ["cards whose receipt is held", receipts],
    ["cards whose item is held", row],
  ] as const) {
    const ask = intake(bench, inOne([ofPlain(1)]));
    const late = async () => {
      const { text } = await compare.alone(`${name}, for long`, "native", ask, "front", 409);
      compare.note(`${name}, for long`, text.includes('"code":"conflict"') ? null : `says ${text}`);
    };
    await blocking(bench, hold, late, "inventory");
    await blocking(
      bench,
      hold,
      async (release) => {
        const asked = compare.same(`${name}, for a moment`, 201, ask);
        await waiting(bench, "inventory");
        await release();
        await asked;
      },
      "inventory",
    );
  }

  // Somebody else is first. The caller is told so, and the same attempt adds to what there is then.
  const another = async (client: PgPoolClient, side: Side) => {
    const sql = "SELECT current_version::int AS version FROM event_store_streams WHERE stream_id = $1";
    const { rows } = await client.query<{ version: number }>(sql, [streamId]);
    const store = createPostgresEventStore({ pool: databases.on(side, "inventory") });
    await store.appendToStreamsInTransaction(client, [
      {
        streamId,
        expectedVersion: rows[0]!.version,
        context: contextOf(accounts.owner),
        events: [event(adjusted, { itemId, quantityDelta: 1, reason: "Counted" })],
      },
    ]);
  };
  const title = "cards of an item somebody else changes first";
  const ask = intake(bench, inOne([ofPlain(1)]));
  const answers = await blocking(
    bench,
    another,
    async (release) => {
      const asked = compare.same(title, 409, ask);
      await waiting(bench, "inventory");
      await release();
      return asked;
    },
    "inventory",
  );
  says(bench, title, answers, '"code":"conflict"');
  const made = await compare.same(`${title}, asked for again`, 201, ask);
  await again(bench, title, 201, ask, made);
  await align(bench, "inventory");
  await bench.sync();
}

/** Requests of Marketplace's that rest on an item are settled before more is counted in. */
export async function decided(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const itemId = await standing(bench);
  const both = (request: string) => Promise.all(sides.map((side) => decide(bench, side, itemId, request)));
  const aborted = async (request: string) => {
    for (const side of sides) {
      const { rows } = await databases
        .on(side, "marketplace")
        .query<{ status: string }>("SELECT status FROM event_request_terminals WHERE request_id = $1", [request]);
      compare.note(`${request} of ${side}`, rows[0]?.status === "ABORTED" ? null : `is ${rows[0]?.status}`);
    }
  };
  const known = "a request before cards are counted in";
  for (const open of await both(known)) await open();
  await compare.same(`cards after ${known}`, 201, intake(bench, inOne([ofPlain(1)])));
  await aborted(known);

  const lost = "a request on counted cards nobody can say the end of";
  const opening = await both(lost);
  const ask = intake(bench, inOne([ofPlain(1)]));
  await compare.same(`cards after ${lost}`, 409, ask);
  for (const open of opening) await open();
  await compare.same(`cards once ${lost} was found`, 201, ask);
  await aborted(lost);
  await align(bench, "inventory");
  await bench.sync();
}

/** The host dies before or while cards are stored, and the same is asked for again. */
export async function failures(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const native = databases.on("native", "inventory");
  const inBare = (...lines: readonly Body[]) => intake(bench, inOne(lines, { storageLocationId: bare }));
  for (const [word, ask, write, isStored] of [
    ["cards at their first event", inBare(ofUnnamed(1), ofUnnamed(2)), inserted(created), false],
    ["cards between their events", inBare(ofUngraded(1), ofUngraded(2)), inserted(adjusted), false],
    ["cards at their receipt", inBare(ofBeside(1), ofBeside(2)), finished, false],
    ["cards at their commit", inBare(ofAwaiting(1), ofAwaiting(2)), committing(adjusted), true],
  ] as const) {
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", "inventory"), true, write));
    await compare.alone(`${word}, on the other side`, "typescript", ask, "front", isStored ? 201 : 500);
    await holding(native, async (caught) => {
      const answer = send(bench.native().port, ask).then(
        (told) => `answered ${told.status}`,
        () => null,
      );
      await caught();
      await bench.native().stop("SIGKILL");
      compare.note(`the caller of the host that died: ${word}`, await answer);
    });
    await until("the end of the write", async () => {
      const { rows } = await native.query<{ busy: boolean }>(
        "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
      );
      return rows[0]?.busy === false;
    });
    for (const drop of undo) await drop();
    await align(bench, "inventory");
    await bench.restart();
    const answers = await compare.same(`${word}, asked for again`, 201, ask);
    await again(bench, word, 201, ask, answers);
    await bench.sync();
  }
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  /** How many events were stored, and what those who were let in were told. */
  const race = async (name: string, ask: (n: number) => Ask) => {
    const before = await count(bench);
    const asks = Array.from({ length: crowd }, (_, n) => ask(n));
    const answers = (await atOnce(bench, name, [201, 409], asks)).filter(({ status }) => status === 201);
    compare.note(name, answers.length > 0 ? null : "nobody was first");
    return { answers, stored: (await count(bench)) - before };
  };

  const one = intake(bench, inOne([ofPlain(1)]));
  const same = await race("one attempt to count in", () => one);
  must("one attempt to count in: events", same.stored, 1);
  must("one attempt to count in: answers", new Set(same.answers.map(({ text }) => readable(text))).size, 1);

  const fresh = await race("a card nobody has yet", () => intake(bench, inOne([ofOptional(1)])));
  must("a card nobody has yet: events", fresh.stored, fresh.answers.length);
  const lines = fresh.answers.flatMap((answer) => answer.json<Counted>().lines);
  must("a card nobody has yet: items", new Set(lines.map(({ itemId }) => itemId)).size, 1);
  must("a card nobody has yet: beginnings", lines.filter((line) => line.created).length, 1);

  // The same two items, either of them first.
  const crossed = await race("two cards in either order", (n) =>
    intake(bench, inOne(n % 4 < 2 ? [ofPlain(1), ofOptional(1)] : [ofOptional(1), ofPlain(1)])),
  );
  must("two cards in either order: events", crossed.stored, 2 * crossed.answers.length);
  await noGaps(bench);
}
