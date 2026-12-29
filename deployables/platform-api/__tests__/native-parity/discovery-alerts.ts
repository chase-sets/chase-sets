import { CHASE_SETS_COMMIT_RECEIPT_HEADER, decodeCommitReceipt } from "@chase-sets/http/responses";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { strike, type Caught } from "./collections-failures";
import type { Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { alerts } from "./discovery-reads";
import * as fresh from "./freshness";
import { committing, inserted } from "./identity-attempts";
import { ago, day } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** Items that alerts are set for: one with options, and one without. */
export const wanted = { card: id("cit", 801), bare: id("cit", 802), odd: id("cit", 803) } as const;

/** The dimensions in the order of the Catalog, which is not that of their names. */
const dimensions = ["dim_form", "Dim_condition", "dim_company", "dim_grade", "dim_none"] as const;
const when = (dimensionId: string, ...optionIds: string[]) => [{ dimensionId, optionIds }];
const option = (optionId: string, change: Row = {}) => ({
  optionId,
  code: optionId,
  label: `“${optionId}” é`,
  displayOrder: 1,
  numericValue: null,
  ...change,
});
const dimension = (dimensionId: string, appliesWhen: unknown, allowedOptions: readonly Row[], required = true) => ({
  dimensionId,
  dimensionName: `Name of ${dimensionId}`,
  valueKind: "categorical",
  required,
  appliesWhen,
  allowedOptions,
});
const schema = {
  canonicalDimensionOrder: dimensions.map((dimensionId, displayOrder) => ({ dimensionId, displayOrder })),
  dimensions: [
    dimension("dim_grade", when("dim_form", "graded"), [
      option("ten", { appliesWhen: when("dim_company", "psa") }),
      option("nine", { label: "" }),
    ]),
    dimension("Dim_condition", when("dim_form", "raw"), [option("mint"), option("played")], false),
    dimension("dim_company", when("dim_form", "graded"), [option("psa"), option("cgc")]),
    dimension("dim_form", [], [option("raw"), option("graded")]),
  ],
};

/** Puts the items there, on both sides. */
export async function wantedItems({ databases }: Bench) {
  for (const side of sides)
    for (const [catalogItemId, product_schema] of [
      [wanted.card, schema],
      [wanted.bare, null],
      [wanted.odd, { canonicalDimensionOrder: [{}], dimensions: [{ dimensionId: 5 }] }],
    ] as const)
      await insert(databases.on(side, "discovery"), "discovery_item_detail_pages", {
        catalog_item_id: catalogItemId,
        slug: `wanted-${catalogItemId}`,
        title: "Wanted",
        status: "active",
        product_schema,
        updated_at: ago(day),
      });
}

/** The product of the card with these options, and what a caller chose for it. */
export function chosen(options: Readonly<Record<string, string>> = { dim_form: "raw", Dim_condition: "mint" }) {
  const places = dimensions.map((name) => `${name}:${options[name] ?? "-"}`);
  return {
    catalogItemId: wanted.card,
    productId: `${wanted.card}::${places.join("|")}`,
    selectedOptions: Object.entries(options).map(([dimensionId, optionId]) => ({ dimensionId, optionId })),
  };
}
const raw = chosen({ dim_form: "raw" });
const graded = chosen({ dim_grade: "ten", dim_form: "graded", dim_company: "psa" });
export const bare = { catalogItemId: wanted.bare, productId: `${wanted.bare}::`, selectedOptions: [] };

/** What an alert may not be asked for, whoever asks. */
export const refusedAsks: readonly (readonly [name: string, change: Row])[] = [
  ["no item", { catalogItemId: undefined }],
  ["an item of spaces", { catalogItemId: " \ufeff" }],
  ["no product", { productId: null }],
  ["no such item", { catalogItemId: id("cit", 899) }],
  ["an item that is a draft", { catalogItemId: id("cit", 3), productId: `${id("cit", 3)}::`, selectedOptions: [] }],
  ["an item with a zero", { catalogItemId: "a\u0000b" }],
  ["a product with a zero", { productId: "a\u0000b" }],
  ["an option with a zero", chosen({ dim_form: "raw\u0000" })],
  ["an amount with a zero", { thresholdAmount: "1\u00002" }],
  ["another product of the item", { productId: raw.productId }],
  ["the product of another item", { productId: bare.productId }],
  ["a product without its options", { productId: wanted.card }],
  ["no options", { selectedOptions: undefined }],
  ["options that are no list", { selectedOptions: { dimensionId: "dim_form", optionId: "raw" } }],
  ["options for an item without any", { ...bare, selectedOptions: raw.selectedOptions }],
  ["an option nobody knows", chosen({ dim_form: "raw", Dim_condition: "none" })],
  ["a dimension nobody knows", chosen({ dim_form: "raw", dim_other: "mint" })],
  ["an option of what does not apply", chosen({ dim_form: "raw", dim_grade: "nine" })],
  ["an option that does not go with another", chosen({ dim_form: "graded", dim_company: "cgc", dim_grade: "ten" })],
  ["too few options", chosen({ dim_form: "graded", dim_company: "cgc" })],
  ["an option twice", { ...raw, selectedOptions: [...raw.selectedOptions, ...raw.selectedOptions] }],
  ["an amount alone", { thresholdCurrencyCode: null }],
  ["a currency alone", { thresholdAmount: " " }],
  ["less than nothing", { thresholdAmount: "-1" }],
  ["a third of a cent", { thresholdAmount: "1.333" }],
  ["an amount without its whole", { thresholdAmount: ".50" }],
  ["an amount with a power of ten", { thresholdAmount: "1e3" }],
  ["an amount in another script", { thresholdAmount: "\u0661" }],
  ["more than money can be", { thresholdAmount: "10000000000.00" }],
  ["an amount nobody can count", { thresholdAmount: "9".repeat(30) }],
  ["a currency with two letters", { thresholdCurrencyCode: "us" }],
  ["a currency with a number", { thresholdCurrencyCode: "us1" }],
  ["a currency in another script", { thresholdCurrencyCode: "\u00fcsd" }],
];

const odd = { toString: 1, valueOf: 1 };
/** What fails, because it cannot become a text. */
export const failingAsks: readonly (readonly [name: string, change: Row])[] = [
  ["an item that is no text", { catalogItemId: odd }],
  ["a product that is no text", { productId: odd }],
  ["an option that is no text", { selectedOptions: [{ dimensionId: "dim_form", optionId: odd }] }],
  ["words that are no text", { productSummary: odd }],
  ["an amount that is no text", { thresholdAmount: odd }],
  ["a currency that is no text", { thresholdCurrencyCode: odd }],
];

/** What an alert may be asked for, with the product it is of. */
export const goodAsks: readonly (readonly [name: string, change: Row])[] = [
  ["a card", {}],
  ["offers", { marketSide: "offer" }],
  ["a side nobody knows", { marketSide: "Offer" }],
  ["a card without its condition", raw],
  ["a graded card", graded],
  ["a grade that is told by its code", chosen({ dim_form: "graded", dim_company: "cgc", dim_grade: "nine" })],
  [
    "options with spaces, halves and more",
    {
      catalogItemId: ` ${wanted.card}\n`,
      productId: `\ufeff${chosen().productId} `,
      selectedOptions: [
        null,
        5,
        "dim_form",
        { dimensionId: "dim_form" },
        { dimensionId: null, optionId: "raw" },
        { dimensionId: " Dim_condition ", optionId: "mint\t", more: 1 },
        { dimensionId: "dim_grade", optionId: " " },
        { dimensionId: "dim_form", optionId: ["raw"] },
      ],
    },
  ],
  ["an item without options", bare],
  ["any price", { thresholdAmount: null, thresholdCurrencyCode: undefined }],
  ["any price, in empty texts", { thresholdAmount: "", thresholdCurrencyCode: " " }],
  ["nothing", { thresholdAmount: 0 }],
  ["a price that is a number", { thresholdAmount: 7.5 }],
  ["a price with zeros and spaces", { thresholdAmount: " 0007.1 ", thresholdCurrencyCode: " eUr " }],
  ["the most money can be", { thresholdAmount: "9999999999.99" }],
  ["words of its own", { productSummary: "Not the Catalog's", accountId: accounts.stranger, status: "paused" }],
];

const asked = (change: Row = {}) => ({
  marketSide: "listing",
  ...chosen(),
  thresholdAmount: "12.5",
  thresholdCurrencyCode: "usd",
  ...change,
});
const post = ({ at }: Bench, path: string, body?: unknown, caller: CallerName = "owner"): Ask =>
  at(path, caller, { method: "POST", body });
const set = (bench: Bench, change: Row = {}, caller?: CallerName) => post(bench, alerts, asked(change), caller);
const attempt = (word: string) => `attempt_${word}`.padEnd(22, "-");

type Verb = "pause" | "resume" | "delete";
type Told = Readonly<{ id: string; version: number; status: string }>;
const idOf = (answers: Answers) => (side: Side) => answers[side].json<Told>().id;
const change = (bench: Bench, of: string, verb: Verb, caller?: CallerName) =>
  post(bench, `${alerts}/${of}/${verb}`, undefined, caller);

export const count = async ({ databases }: Bench, table: string, where = "true", side: Side = "native") =>
  Number(
    (await databases.on(side, "discovery").query<{ count: string }>(`SELECT count(*) FROM ${table} WHERE ${where}`))
      .rows[0]!.count,
  );
const events = "event_store_events";
const ofStream = (of: string) => `stream_id = 'discovery.product-alert-${of}'`;

export async function writers(bench: Bench) {
  await wantedItems(bench);
  await everyCaller(bench, "accounts.view", [
    ["POST", alerts, 400],
    // What is stored says who asked.
    ["POST", alerts, 201, { body: asked() }],
    ["POST", `${alerts}/${id("pal", 999)}/pause`, 400],
    ["POST", `${alerts}/${id("pal", 999)}/resume`, 400],
    ["POST", `${alerts}/${id("pal", 999)}/delete`, 400],
  ]);
}

/** Alerts that are set, once by whoever asks once more. */
export async function created(bench: Bench) {
  const { compare } = bench;
  const before = await count(bench, events);
  for (const [name, body] of [
    ["no body", ""],
    ["no JSON", "{"],
    ["null", "null"],
    ["a list", []],
    ["a text", '"x"'],
  ] as const)
    await compare.same(`an alert of ${name}`, 400, post(bench, alerts, body));
  for (const [status, asks] of [
    [400, refusedAsks],
    [500, failingAsks],
  ] as const)
    for (const [name, own] of asks)
      for (const attemptId of [undefined, attempt("refused")])
        await compare.same(`an alert for ${name}, ${attemptId}`, status, set(bench, { ...own, attemptId }));
  for (const [name, attemptId] of [
    ["is too short", "x".repeat(21)],
    ["is too long", "x".repeat(129)],
    ["has a space", `${"x".repeat(21)} x`],
    ["has a letter of elsewhere", `${"x".repeat(21)}é`],
    ["is a number", 5],
  ] as const)
    await compare.same(`an attempt that ${name}`, 400, set(bench, { attemptId }));
  await compare.same("an attempt that is no text", 500, set(bench, { attemptId: odd }));

  await compare.alone("an item nobody can read", "native", set(bench, { catalogItemId: wanted.odd }), "front", 500);
  const stored = (await count(bench, events)) - before;
  compare.note("refused alerts", stored === 0 ? null : `stored ${stored}`);

  for (const [n, [name, own]] of goodAsks.entries()) {
    const version = async (when: string, ask: Ask, door: Door = "front") => {
      const { native } = await compare.same(`an alert for ${name}, ${when}`, 201, ask, { door });
      const { version, status } = native.json<Told>();
      compare.note(name, version === 1 && status === "active" ? null : `is ${status} at ${version}`);
    };
    await version("without an attempt", set(bench, own));
    const once = set(bench, { ...own, attemptId: attempt(`good${n}`) });
    // What one host stored is what the other answers from.
    const doors = n % 2 ? (["front", "back", "front"] as const) : (["back", "front", "back"] as const);
    for (const door of doors) await version(`by ${door}`, once, door);
  }
  for (const attemptId of [null, "", " \n"])
    await compare.same(`an attempt of ${JSON.stringify(attemptId)}`, 201, set(bench, { attemptId }));

  const known = attempt("known");
  const first = idOf(await compare.same("an attempt", 201, set(bench, { attemptId: known })))("native");
  const told = async (name: string, own: Row, isSame: boolean, caller?: CallerName) => {
    const again = idOf(await compare.same(name, 201, set(bench, { attemptId: known, ...own }, caller)))("native");
    compare.note(name, (again === first) === isSame ? null : `is ${isSame ? "another" : "the same"} alert`);
  };
  await told("the attempt with spaces", { attemptId: ` ${known}\n` }, true);
  await told("the attempt in another order", { selectedOptions: [...chosen().selectedOptions].reverse() }, true);
  await told("the attempt with other words", { productSummary: "Other", thresholdAmount: "12.50" }, true);
  await told("the attempt by another member", {}, true, "viewer");
  await told("the attempt for another price", { thresholdAmount: "12.51" }, false);
  await told("the attempt for another side", { marketSide: "offer" }, false);
  await told("the attempt by a stranger", {}, false, "stranger");

  const shelve = async (status: string) => {
    for (const side of sides)
      await bench.databases
        .on(side, "discovery")
        .query("UPDATE discovery_item_detail_pages SET status = $1 WHERE catalog_item_id = $2", [status, wanted.card]);
  };
  await shelve("archived");
  await told("the attempt for what is no longer there", {}, true);
  await compare.same("a new attempt for it", 400, set(bench, { attemptId: attempt("late") }));
  await shelve("active");
}

/** What becomes of an alert once its page is there. */
export async function changed(bench: Bench) {
  const { compare, sync } = bench;
  const attemptId = attempt("changed");
  const made = await compare.same("an alert to change", 201, set(bench, { attemptId }));
  const own = idOf(made)("native");
  await compare.same("a change before its page is there", 400, change(bench, own, "pause"));

  const page = (side: Side): Ask => {
    const [source] = decodeCommitReceipt(made[side].headers[CHASE_SETS_COMMIT_RECEIPT_HEADER.toLowerCase()]);
    if (!source) throw new Error("an alert has no receipt");
    const { maxGlobalPosition, eventIds } = source;
    return fresh.after(bench, alerts, { discovery: { position: Number(maxGlobalPosition), events: eventIds } });
  };
  await compare.same("the alerts, before it is there", 503, page);
  await sync();
  await compare.same("the alerts, with it", 200, page);

  const step = async (name: string, status: number, verb: Verb, version = 0, door: Door = "front") => {
    const { native } = await compare.same(name, status, change(bench, own, verb), { door });
    if (status !== 200) return;
    const told = native.json<Told>().version;
    compare.note(name, told === version ? null : `is at ${told}, not ${version}`);
  };
  await compare.same("paused by a stranger", 400, change(bench, own, "pause", "stranger"));
  await step("resumed as it is", 200, "resume", 1);
  await step("paused", 200, "pause", 2);
  await step("paused again", 200, "pause", 2, "back");
  await step("paused once more", 200, "pause", 2);
  const later = await compare.same("the attempt of what is paused", 201, set(bench, { attemptId }));
  const { status, version } = later.native.json<Told>();
  compare.note("the attempt of what is paused", status === "paused" && version === 2 ? null : `is ${status}`);
  await step("resumed at the other host", 200, "resume", 3, "back");
  await step("resumed again", 200, "resume", 3);
  await step("paused at the other host", 200, "pause", 4, "back");
  await step("deleted", 200, "delete", 5);
  await step("deleted again", 200, "delete", 5, "back");
  // Its page still says otherwise.
  await step("paused when it is deleted", 400, "pause");
  await step("resumed when it is deleted", 400, "resume", 0, "back");
  await compare.same("the attempt of what is deleted", 201, set(bench, { attemptId }));
  await sync();
  await step("deleted when its page is gone", 400, "delete");
  await compare.same("the alerts, without it", 200, bench.at(alerts, "owner"));

  const viewers = idOf(
    await compare.same("another alert", 201, set(bench, { attemptId: attempt("viewer") }, "viewer")),
  );
  await sync();
  await compare.same("a member's alert, by another", 200, change(bench, viewers("native"), "pause", "manager"));
  // Seeded pages, which no event made.
  for (const [n, verb] of [
    [1, "pause"],
    [3, "resume"],
    [4, "delete"],
    [8, "delete"],
  ] as const)
    await compare.same(`${verb} of the page ${n}`, 400, change(bench, id("alr", n), verb));
  for (const of of ["PAL_1", "%F0%9F%90%89", "a%2Fb", "'--"])
    await compare.same(`a change of ${of}`, 400, change(bench, of, "pause"));
  await compare.same("a change of a zero", 400, change(bench, "pal%00", "pause"), { relayed: true });
}

const crowded = 12;
const times = <T>(one: (n: number) => T) => Array.from({ length: crowded }, (_, n) => one(n));

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function crowds(bench: Bench) {
  const { compare, databases, sync } = bench;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const once = times(() => set(bench, { attemptId: attempt("crowd") }));
  const ids = async (name: string, asks: readonly Ask[]) =>
    new Set((await atOnce(bench, name, [201], asks)).map((answer) => answer.json<Told>().id));
  const [own] = [...(await ids("an attempt many times", once))];
  must("the events of an attempt", await count(bench, events, ofStream(own!)), 1);
  must(
    "alerts at once",
    (
      await ids(
        "alerts at once",
        times(() => set(bench)),
      )
    ).size,
    crowded,
  );

  await sync();
  for (const [verb, version] of [
    ["pause", 2],
    ["resume", 3],
    ["delete", 4],
  ] as const) {
    const answers = await atOnce(
      bench,
      `${verb} many times`,
      [200, 409],
      times(() => change(bench, own!, verb)),
    );
    const overtaken = "Expected stream version does not match current version.";
    for (const { status, text } of answers) {
      const isRight = status === 409 ? text.includes(overtaken) : JSON.parse(text).version === version;
      compare.note(`${verb} many times`, isRight ? null : `is told ${status} and something else`);
    }
    must(`the events after ${verb}`, await count(bench, events, ofStream(own!)), version);
  }
  const gaps = await databases.on("native", "discovery").query<{ count: string }>(
    `SELECT count(*) FROM (SELECT stream_id FROM event_store_events GROUP BY stream_id
        HAVING max(stream_version) <> count(*)
          OR max(stream_version) <> (SELECT current_version FROM event_store_streams s WHERE s.stream_id = event_store_events.stream_id)) AS gaps`,
  );
  must("gaps in a stream", Number(gaps.rows[0]!.count), 0);
}

/** The host dies before a change is committed, or as it is, and the caller asks again. */
export async function failures(bench: Bench) {
  const { compare, sync } = bench;
  const strikeAt = (event: string, isStored: boolean): Caught => (isStored ? committing(event) : inserted(event));
  const holds = async (name: string, of: string, expected: number) => {
    const found = await count(bench, events, ofStream(of));
    compare.note(name, found === expected ? null : `${found} events, not ${expected}`);
  };
  for (const isStored of [false, true]) {
    const name = `${isStored ? "as" : "before"} an alert is stored`;
    const ask = set(bench, { attemptId: attempt(`struck-${isStored}`) });
    const all = await count(bench, events);
    await strike(bench, "discovery", name, ask, strikeAt("discovery.product-alert.created", isStored), isStored);
    const stored = (await count(bench, events)) - all;
    compare.note(name, stored === Number(isStored) ? null : `stored ${stored}`);
    for (const door of ["front", "back"] as const) {
      const again = await compare.alone(`${name}, again`, "native", ask, door, 201);
      const { id: of, version } = again.json<Told>();
      compare.note(`${name}, again`, version === 1 ? null : `is at ${version}`);
      await holds(`${name}, again`, of, 1);
    }
    const twice = (await count(bench, events)) - all;
    compare.note(`${name}, after all`, twice === 1 ? null : `stored ${twice}`);
  }

  const of = (
    await compare.alone("an alert to lose", "native", set(bench, { attemptId: attempt("lose") }), "front", 201)
  ).json<Told>().id;
  await sync();
  let version = 1;
  for (const [verb, event, isStored] of [
    ["pause", "paused", false],
    ["pause", "paused", true],
    ["delete", "deleted", true],
  ] as const) {
    const name = `${isStored ? "as" : "before"} it is ${event}`;
    const ready = await compare.alone(`resumed, ${name}`, "native", change(bench, of, "resume"), "front", 200);
    version = ready.json<Told>().version;
    const write = strikeAt(`discovery.product-alert.${event}`, isStored);
    await strike(bench, "discovery", name, change(bench, of, verb), write, isStored);
    await holds(name, of, isStored ? version + 1 : version);
    version += 1;
    for (const door of ["front", "back"] as const) {
      const again = await compare.alone(`${name}, again`, "native", change(bench, of, verb), door, 200);
      const told = again.json<Told>().version;
      compare.note(`${name}, again`, told === version ? null : `is at ${told}, not ${version}`);
    }
    await holds(`${name}, after all`, of, version);
  }
}
