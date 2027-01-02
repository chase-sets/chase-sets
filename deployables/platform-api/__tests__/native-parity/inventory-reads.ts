import { everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Answer } from "./compare";
import { sides } from "./databases";
import { batches, batchId, jobId, jobs, runId, runs } from "./inventory-files";
import {
  attemptId,
  attempts,
  correctedCards,
  derivedId,
  entries,
  items,
  linked,
  recovered,
} from "./inventory-fixtures";
import { receiptsTold } from "./inventory-receipts";
import { card, cards, item, words } from "./inventory-words";
import { expected } from "./payments-reads";

type Line = Readonly<Record<string, unknown>>;
type Items = Readonly<{ items: readonly Line[]; total: number; count: number }>;

export const all = "/items";
export const single = (n: number) => `${all}/${item(n)}`;
export const allocation = (n: number) => `${single(n)}/channel-stock-allocation`;
export const places = "/storage-locations";
export const place = (n: number) => `${places}/${id("loc", n)}`;
export const cardAt = (n: number) => `/catalog-items/${card(n)}`;
export const intake = (...numbers: readonly number[]) =>
  `/stock-intake/cards?catalogItemIds=${numbers.map(card).join(",")}`;
export const restock = "/restock-decisions";
export const returns = "/recovered-items";
export const metrics = `${returns}/metrics`;
export const returned = (n: number) => `${returns}/${id("rci", n)}`;
export const attempt = (n: number) => `/mutation-attempts/${attemptId(n)}`;
export const skus = "/channel-skus";
export const skuItems = (words: string) => `${skus}/items?${words}`;
export const turnaround = "/turnaround";
const shown = (answer: Answer) => {
  const { items: page, total, count } = answer.json<Items>();
  return [page.length, total, count];
};

export async function stock(bench: Bench) {
  const { compare, at } = bench;
  for (const [caller, right] of [
    ["owner", [7, 7, 7]],
    ["stranger", [1, 1, 1]],
    ["recovery", [0, 0, 0]],
  ] as const) {
    const { native } = await compare.same(`the stock of ${caller}`, 200, at(all, caller));
    expected(bench, `the stock of ${caller}`, native, () => shown(native), right);
  }
  const { native } = await compare.same("the owner's stock", 200, at(all, "owner"));
  const facts = () =>
    native.json<Items>().items.map((one) => [one.item_id, one.available_quantity, one.product_summary]);
  const rawNearMint = "Form: Raw | Condition: Near Mint";
  expected(bench, "the owner's stock", native, facts, [
    [item(items.held), 7, rawNearMint],
    [item(items.alike), -2, rawNearMint],
    [item(items.graded), 1, "Form: Graded | Grade: 10"],
    [item(items.putAway), 4, null],
    [item(items.soldOut), 0, null],
    [item(items.ofUnknown), 3, null],
    [item(items.bare), 3, null],
  ]);
  const printings = () => native.json<Items>().items.map((one) => one.card_variant);
  expected(bench, "the printings in the owner's stock", native, printings, [
    "Holofoil",
    "Holofoil",
    "Holofoil",
    "Foil",
    null,
    null,
    "Foil",
  ]);
  for (const [search, count] of [
    ["glurak", 3],
    ["GLURAK  4/102", 3],
    ["pokemon ubung", 1],
    ["Poke\u0301mon", 1],
    ["100%_", 1],
    ["%", 1],
    ["_", 1],
    ["\\", 3],
    ["'", 3],
    ["card-1", 2],
    ["TOO", 1],
    // Each word may be found in another place.
    ["card 2", 5],
    ["nothing like it", 0],
    [" \0 ", 7],
    ["", 7],
    ["a b c d e f g h ij kl", 2],
    ["🐉", 3],
    ["x".repeat(500), 0],
  ] as const) {
    const title = `stock like ${JSON.stringify(search.slice(0, 20))}`;
    const { native } = await compare.same(title, 200, at(`${all}?${String(new URLSearchParams({ search }))}`, "owner"));
    expected(bench, title, native, () => native.json<Items>().total, count);
  }
  await compare.same("a search given twice", 200, at(`${all}?search=pokemon&search=glurak`, "owner"));
  for (const [query, right] of [
    ["limit=2", [2, 7, 2]],
    ["limit=2&offset=6", [1, 7, 1]],
    // Past the last item the total is still told.
    ["offset=7", [0, 7, 0]],
    ["offset=7&search=glurak", [0, 3, 0]],
    ["offset=7&search=nothing", [0, 0, 0]],
    ["limit=0", [1, 7, 1]],
    ["limit=-3&offset=-3", [1, 7, 1]],
    ["limit=251", [7, 7, 7]],
    ["limit=&offset=", [1, 7, 1]],
    ["limit=0x2&offset=1e0", [2, 7, 2]],
  ] as const) {
    const { native } = await compare.same(`stock by ${query}`, 200, at(`${all}?${query}`, "owner"));
    expected(bench, `stock by ${query}`, native, () => shown(native), right);
  }

  type Item = Readonly<Record<"holds" | "ledger" | "receiptHistory", readonly Line[]>> &
    Readonly<{ card_variant: string | null }>;
  for (const [name, holds, history, printing] of [
    ["held", 3, 50, "Holofoil"],
    ["alike", 1, 0, "Holofoil"],
    ["graded", 0, 0, "Holofoil"],
    ["putAway", 0, 0, "Foil"],
    ["soldOut", 0, 0, null],
    ["ofUnknown", 0, 0, null],
    ["bare", 0, 0, "Foil"],
  ] as const) {
    const { native } = await compare.same(`an item: ${name}`, 200, at(single(items[name]), "owner"));
    const told = () => {
      const one = native.json<Item>();
      return [one.holds.length, one.ledger.length, one.receiptHistory.length, one.card_variant];
    };
    const right = [holds, Math.min(history, entries), receiptsTold[name], printing];
    expected(bench, `an item: ${name}`, native, told, right);
    await compare.same(`where an item may be sold: ${name}`, 200, at(allocation(items[name]), "owner"));
  }
  for (const [name, path, caller] of [
    ["another's", single(items.ofStranger), "owner"],
    ["the owner's", single(items.held), "stranger"],
    ["none", single(999), "owner"],
    ["an odd one", `${all}/%F0%9F%90%89`, "owner"],
  ] as const)
    await compare.same(`an item: ${name}, asked by ${caller}`, 404, at(path, caller));
  // It says how an item would be sold, and nothing of whether there is one.
  for (const n of [items.ofStranger, 999])
    await compare.same(`where item ${n} may be sold`, 200, at(allocation(n), "owner"));

  for (const [query, right] of [
    ["", [3, 3, 3]],
    ["?includeArchived=true", [4, 4, 4]],
    ["?includeArchived=1", [3, 3, 3]],
    // A full page tells how many places there are in all.
    ["?limit=1", [1, 3, 1]],
    ["?limit=3", [3, 3, 3]],
    ["?limit=2&includeArchived=true", [2, 4, 2]],
    ["?limit=250&includeArchived=true", [4, 4, 4]],
  ] as const) {
    const { native } = await compare.same(`places${query}`, 200, at(`${places}${query}`, "owner"));
    expected(bench, `places${query}`, native, () => shown(native), right);
  }
  await compare.same("no places", 200, at(places, "recovery"));
  for (const limit of ["0", "251", "", "05", "+5", "5.0", "-1", "ten", "%205"])
    await compare.same(`places by a limit of ${limit}`, 400, at(`${places}?limit=${limit}`, "owner"));
}

export async function catalog(bench: Bench) {
  const { compare, at, databases } = bench;
  for (const [name, n] of Object.entries(cards)) await compare.same(`a card: ${name}`, 200, at(cardAt(n), "owner"));
  await compare.same("no card", 404, at(cardAt(999), "owner"));
  type Cards = Readonly<{ cards: readonly Readonly<{ choices: readonly Line[] }>[] }>;
  const { whole, plain, draft, unnamed, optional, accented, beside, awaiting } = cards;
  for (const [name, path, right] of [
    [
      "all that can be counted",
      intake(accented, whole, whole, plain, draft, unnamed, optional, beside, awaiting, 999),
      [[0], [13, 0], [7], [0], [], [0], []],
    ],
    ["none that is there", intake(999, draft), []],
    ["spaces between", `/stock-intake/cards?catalogItemIds=%20${card(plain)}%20,,%20`, [[7]]],
    ["nothing", "/stock-intake/cards", []],
    ["an empty word", "/stock-intake/cards?catalogItemIds=", []],
    // One may be asked about a hundred times.
    ["one over and over", intake(...Array.from({ length: 150 }, () => plain)), [[7]]],
    ["a hundred", intake(...Array.from({ length: 100 }, (_, n) => 1_000 + n)), []],
  ] as const) {
    const { native } = await compare.same(`what to count in: ${name}`, 200, at(path, "owner"));
    const told = () => native.json<Cards>().cards.map((one) => one.choices.map((choice) => choice.onHand));
    expected(bench, `what to count in: ${name}`, native, told, right);
  }
  await compare.same("what another has on hand", 200, at(intake(whole), "stranger"));
  // Each item has as many as one can.
  const both = (sql: string, values: readonly unknown[]) =>
    Promise.all(sides.map((side) => databases.on(side, "inventory").query(sql, [...values])));
  await both(
    `INSERT INTO inventory_items
     SELECT made.* FROM (SELECT * FROM inventory_items WHERE account_id = $1 AND catalog_catalog_item_id = $3 LIMIT 1) item,
       generate_series(1, 2) n, LATERAL jsonb_populate_record(item::inventory_items, jsonb_build_object(
         'item_id', 'most-' || n, 'account_id', $2::text, 'total_quantity', 2147483647)) made`,
    [accounts.owner, accounts.recovery, card(plain)],
  );
  const { native: most } = await compare.same("more than one item can hold", 200, at(intake(plain), "recovery"));
  const onHand = () => most.json<Cards>().cards.map((one) => one.choices.map((choice) => choice.onHand));
  expected(bench, "more than one item can hold", most, onHand, [[4_294_967_294]]);
  await both("DELETE FROM inventory_items WHERE item_id LIKE 'most-%'", []);
  await compare.same("a card that names a dimension twice", 400, at(intake(plain, cards.twice), "owner"));
  await compare.same("more than a hundred", 400, at(intake(...Array.from({ length: 101 }, (_, n) => n)), "owner"));
}

export async function returnsAndRestock(bench: Bench) {
  const { compare, at } = bench;
  for (const [query, right] of [
    ["", [3, 3, 3]],
    ["?limit=1&offset=1", [1, 3, 1]],
    ["?offset=3", [0, 3, 0]],
    ["?limit=1000", [3, 3, 3]],
    ["?offset=", [3, 3, 3]],
  ] as const) {
    const { native } = await compare.same(`decisions${query}`, 200, at(`${restock}${query}`, "owner"));
    expected(bench, `decisions${query}`, native, () => shown(native), right);
  }
  await compare.same("another's decisions", 200, at(restock, "stranger"));
  await compare.same("no decisions", 200, at(restock, "recovery"));
  for (const query of [
    "limit=0",
    "limit=",
    "limit=-1",
    "limit=1.5",
    "limit=ten",
    "offset=-1",
    "offset=0.5",
    "offset=x",
    "limit=0&offset=-1",
  ])
    await compare.same(`decisions by ${query}`, 400, at(`${restock}?${query}`, "owner"));

  const operator = "platform admin";
  for (const [query, right] of [
    ["", [4, 4, 4]],
    ["?status=sellable", [1, 1, 1]],
    ["?status=%20sellable%20", [1, 1, 1]],
    ["?status=%20", [4, 4, 4]],
    ["?status=unknown", [0, 0, 0]],
    ["?limit=2&offset=1", [2, 4, 2]],
    ["?offset=4", [0, 4, 0]],
    ["?offset=1&status=sellable", [0, 1, 0]],
    ["?offset=1&status=unknown", [0, 0, 0]],
    ["?limit=0&offset=-1", [1, 4, 1]],
  ] as const) {
    const { native } = await compare.same(`what came back${query}`, 200, at(`${returns}${query}`, operator));
    expected(bench, `what came back${query}`, native, () => shown(native), right);
  }
  type Returned = Readonly<{ audit: readonly Line[]; values: readonly Line[] }>;
  for (const [name, right] of [
    ["unknown", [0, 0]],
    ["sellable", [2, 2]],
    ["disposed", [1, 1]],
    ["quarantined", [0, 0]],
  ] as const) {
    const { native } = await compare.same(`one that came back: ${name}`, 200, at(returned(recovered[name]), operator));
    const told = () => {
      const one = native.json<Returned>();
      return [one.audit.length, one.values.length];
    };
    expected(bench, `one that came back: ${name}`, native, told, right);
  }
  await compare.same("none that came back", 404, at(returned(999), operator));

  // The hours are counted from now, on each side.
  type Counted = Readonly<Record<string, number>>;
  const hours = "average_age_hours";
  const { typescript, native } = await compare.same("how many came back", 200, at(metrics, operator), {
    told: ({ text }) => text.replace(/("average_age_hours":)[\d.]+/u, "$1"),
  });
  const [left, right] = [typescript, native].map((answer) => answer.json<Counted>()[hours] ?? Number.NaN);
  compare.note("how old they are", Math.abs(left! - right!) < 0.01 && left! > 24 ? null : `${left} is ${right}`);
  const told = () => {
    const { recovered_count, recovery_rate, net_recovered_value } = native.json<Line>();
    return [recovered_count, recovery_rate, net_recovered_value];
  };
  expected(bench, "how many came back", native, told, [1, 0.5, "6.40"]);
}

export async function results(bench: Bench) {
  const { compare, at } = bench;
  const asks = async (name: string, status: number, path: string, caller: CallerName = "owner") => {
    const { native } = await compare.same(`${name}, asked by ${caller}`, status, at(path, caller));
    const control = native.headers["cache-control"];
    compare.note(name, control === "private, no-store" ? null : `may be stored: ${control}`);
  };
  await asks("a result", 200, attempt(attempts.done));
  await asks("a result", 200, attempt(attempts.done), "owner by bearer");
  await asks("a source's result", 200, `/mutation-attempts/${derivedId}`);
  await asks("a result for another", 200, attempt(attempts.forAnother));
  await asks("a member's result", 200, attempt(attempts.ofAnotherMember), "manager");
  await asks("a guest's result", 200, attempt(attempts.ofGuest), "checkout guest");
  await asks("a result", 200, attempt(attempts.ofStranger), "stranger");
  for (const name of [
    "waiting",
    "changed",
    "ofLaterReceipt",
    "ofLaterIntent",
    "ofUnknownFamily",
    "ofAnotherMember",
    "byAnother",
    "ofGuest",
    "ofStranger",
  ] as const)
    await asks(`a result: ${name}`, 404, attempt(attempts[name]));
  await asks("a result", 404, attempt(attempts.done), "stranger");
  await asks("a result", 404, attempt(attempts.done), "checkout guest");
  for (const [name, odd] of [
    ["no result", attemptId(999)],
    ["a word", "result"],
    ["one of another version", attemptId(attempts.done).replace("-4", "-7")],
    ["one in capitals", attemptId(attempts.done).toUpperCase()],
    ["a short source", "iat_abc"],
    ["an odd word", "%F0%9F%90%89"],
  ] as const)
    await asks(name, 404, `/mutation-attempts/${odd}`);
}

export async function links(bench: Bench) {
  const { compare, at } = bench;
  type Review = Readonly<{
    review: Readonly<{ status: string; counts: unknown; needsYou: Readonly<{ items: readonly Line[] }> }>;
  }>;
  const none = { matched: 0, needsYou: 0, awaitingForm: 0, excluded: 0, matching: 0, answered: 0 };
  for (const [caller, status, counts, first] of [
    ["owner", "needs-you", linked, 4],
    ["stranger", "matching", { ...none, matching: 1 }, 0],
    ["recovery", "all-set", { ...none, matched: 1 }, 0],
  ] as const) {
    const { native } = await compare.same(`the links of ${caller}`, 200, at(skus, caller));
    const told = () => {
      const { review } = native.json<Review>();
      return [review.status, review.counts, review.needsYou.items.length];
    };
    expected(bench, `the links of ${caller}`, native, told, [status, counts, first]);
  }
  const held = "80 ignore,82 include-again,83 ignore,87 ignore,89 ignore,91 include-again,92 ignore".split(",");
  type Page = Readonly<{
    items: readonly Readonly<{ skuId: string; action: Readonly<{ kind: string }> }>[];
    nextCursor: string | null;
  }>;
  for (const [query, right] of [
    ["group=needs-you", [["77 choose-option", "78 choose-option", "1000 ignore", "1001 choose-option"], null]],
    ["group=needs-you&limit=2", [["77 choose-option", "78 choose-option"], "78"]],
    ["group=needs-you&limit=2&cursor=78", [["1000 ignore", "1001 choose-option"], "1001"]],
    ["group=needs-you&cursor=1001", [[], null]],
    ["group=needs-you&cursor=9999999999999999", [[], null]],
    ["group=excluded", [held, null]],
    ["group=excluded&limit=0", [["80 ignore"], "80"]],
    ["group=excluded&limit=-5", [["80 ignore"], "80"]],
    ["group=excluded&limit=", [held, null]],
    ["group=excluded&limit=1000", [held, null]],
    ["group=excluded&group=needs-you&limit=1", [["80 ignore"], "80"]],
  ] as const) {
    const { native } = await compare.same(`links by ${query}`, 200, at(skuItems(query), "owner"));
    const told = () => {
      const page = native.json<Page>();
      return [page.items.map((one) => `${one.skuId} ${one.action.kind}`), page.nextCursor];
    };
    expected(bench, `links by ${query}`, native, told, right);
  }
  for (const query of [
    "",
    "group=",
    "group=matched",
    "group=needs-you&cursor=0",
    "group=needs-you&cursor=",
    "group=excluded&cursor=01",
    "group=excluded&cursor=10000000000000000",
    "group=saved&cursor=x",
  ])
    await compare.same(`links by ${query}`, 400, at(skuItems(query), "owner"));
}

export async function money(bench: Bench) {
  const { compare, at } = bench;
  type Report = Readonly<{
    currencies: readonly Readonly<{
      currencyCode: string;
      inLotsUnpublishedCents: string;
      publishedCents: string;
    }>[];
    salesWithoutPrice: number;
    lotsNotAttributable: number;
  }>;
  const { native } = await compare.same("how long money is away", 200, at(turnaround, "owner"));
  const told = () => {
    const report = native.json<Report>();
    return [report.currencies.map((one) => one.currencyCode), report.salesWithoutPrice, report.lotsNotAttributable];
  };
  expected(bench, "how long money is away", native, told, [["EUR", "JPY", "USD"], 1, 3]);
  await compare.same("the money of a stranger", 200, at(turnaround, "stranger"));
  const corrected = await compare.same("the money of corrected cards", 200, at(turnaround, "recovery"));
  // What the sale paid of it, on sale or not.
  const paid = () =>
    corrected.native
      .json<Report>()
      .currencies.map((one) => [one.currencyCode, one.inLotsUnpublishedCents, one.publishedCents]);
  const cards = Object.entries(correctedCards).map(([currency, { cost, isListed }]) => {
    const cents = String(cost ?? 0);
    return isListed ? [currency, "0", cents] : [currency, cents, "0"];
  });
  // The one whose last cost is in another currency is told there, without a sale.
  expected(bench, "the money of corrected cards", corrected.native, paid, [...cards, ["XTS", "0", "0"]]);
}

export async function callers(bench: Bench) {
  await everyCaller(bench, "inventory.view", [
    ["GET", all, 200],
    ["GET", single(999), 404],
    ["GET", allocation(999), 200],
    ["GET", cardAt(cards.plain), 200],
    ["GET", "/stock-intake/cards", 200],
    ["GET", places, 200],
    ["GET", restock, 200],
    ["GET", "/import-batches", 200],
    ["GET", "/import-batches/sources", 200],
    ["GET", `/import-batches/${batchId(999)}`, 404],
    ["GET", `/import-batches/jobs/${jobId(999)}`, 404],
    ["GET", "/switching-tools?offset=x", 400],
    ["GET", skus, 200],
    ["GET", skuItems("group=excluded"), 200],
    ["GET", turnaround, 200],
    ["GET", returns, 200, { needs: "recovered-inventory.view" }],
    ["GET", returned(999), 404, { needs: "recovered-inventory.view" }],
  ]);
  // Who asks about a change is told apart only where the change is read.
  for (const name of Object.keys(bench.fixture.callers) as CallerName[]) {
    const { may } = bench.fixture.callers[name];
    const opens = ["inventory.view", "orders.manage", "guest-checkout.manage"];
    const status = may === null ? 401 : opens.some((one) => may.includes(one)) ? 404 : 403;
    await bench.compare.same(`GET a result by ${name}`, status, bench.at(attempt(999), name));
    await bench.compare.same(`HEAD a result by ${name}`, status, bench.at(attempt(999), name, { method: "HEAD" }));
  }
  const done = bench.at(attempt(attempts.ofGuest), "checkout guest", { method: "HEAD" });
  await bench.compare.same("HEAD a guest's result", 200, done);
}

/** What must never be in a log, besides what each caller sent. */
export const unspoken = [
  accounts.owner,
  item(items.held),
  attemptId(attempts.done),
  batchId(batches.partial),
  jobId(jobs.failed),
  runId(runs.whole),
  words,
];
