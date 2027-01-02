import { createHash } from "node:crypto";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, id, insert, refusal, type CallerName } from "./callers";
import { trap, type Caught } from "./collections-failures";
import type { Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { blocking, waiting } from "./identity-attempts";
import { locations } from "./inventory-fixtures";
import { says } from "./inventory-locations";
import { skuItems, skus } from "./inventory-reads";
import { cutOff } from "./inventory-returns";
import { card, item, type Row } from "./inventory-words";

type Body = Readonly<Record<string, unknown>>;
type Sent = Readonly<{ caller?: CallerName }>;

export const tables = {
  links: "inventory_channel_sku_links",
  statements: "inventory_channel_sku_form_assertions",
  looks: "inventory_channel_sku_review_looks",
  fences: "inventory_channel_sku_fences",
} as const;
export const then = "2026-12-20T10:00:00.000Z";

export const post = ({ at }: Bench, path: string, body: unknown, { caller = "owner" }: Sent = {}) =>
  at(`${skus}/tcgplayer/${path}`, caller, { method: "POST", body });
/** The one answer about the form of every listing. */
const say = (bench: Bench, assertion: unknown, revision: unknown = 0, look?: unknown, sent?: Sent) =>
  post(bench, "form", { assertion, revision, look }, sent);
export const answer = (bench: Bench, sku: number | string, optionId: unknown, revision: unknown = 1, sent?: Sent) =>
  post(bench, `${sku}/answer`, { optionId, revision }, sent);
export const setAside = (
  bench: Bench,
  sku: number | string,
  ignored: unknown = true,
  revision: unknown = 1,
  sent?: Sent,
) => post(bench, `${sku}/ignore`, { ignored, revision }, sent);
const startOver = (bench: Bench, sku: number | string, revision: unknown = 1, sent?: Sent) =>
  post(bench, `${sku}/start-over`, { revision }, sent);
/** A page of the listings that wait for that one answer. */
const look = ({ at }: Bench, query = "", caller: CallerName = "owner") =>
  at(skuItems(`group=awaiting-form${query}`), caller);

type Guard = readonly Readonly<{ dimensionId: string; optionIds: readonly string[] }>[];
export const dimension = (name: string, codes: readonly string[], appliesWhen: Guard = []) => ({
  dimensionId: name.toLowerCase(),
  dimensionName: name,
  required: true,
  appliesWhen,
  allowedOptions: codes.map((code) => ({ optionId: code, code, label: `Of ${code}` })),
});
export const schema = (...dimensions: readonly ReturnType<typeof dimension>[]) => ({
  canonicalDimensionOrder: dimensions.map(({ dimensionId }) => ({ dimensionId })),
  dimensions,
});
const only = (optionId: string): Guard => [{ dimensionId: "form", optionIds: [optionId] }];
const gradable = schema(
  dimension("Form", ["raw", "graded"]),
  dimension("Condition", ["near-mint", "good"], only("raw")),
  dimension("Grade", ["ten", "nine"], only("graded")),
);
const several = schema(
  dimension("Condition", ["near-mint", "good"]),
  dimension("Printing", ["normal", "holofoil", "foil"]),
  dimension("Edition", ["first", "unlimited"]),
);

/** Cards, by what is asked about them. */
const cards = {
  proven: 901,
  printed: 902,
  unproven: 903,
  stocked: 904,
  draft: 905,
  referred: 906,
  foil: 907,
  single: 908,
} as const;
/** The number on a card that was printed in its first edition only. */
const single = "MP18-EN131";
const proof = "Premium Parallel Set - Poke Ball";
const cardRow = (n: number, change: Row = {}): Row => ({
  catalog_item_id: card(n),
  title: `Asked about ${n}`,
  status: "active",
  language_code: "en",
  product_schema: gradable,
  card_variant: proof,
  card_number: "25",
  updated_at: then,
  ...change,
});
const cardRows: readonly Row[] = [
  cardRow(cards.proven),
  cardRow(cards.printed, { product_schema: several, card_variant: null }),
  cardRow(cards.unproven, { card_variant: null }),
  cardRow(cards.stocked),
  cardRow(cards.draft, { status: "draft" }),
  cardRow(cards.referred, { product_schema: several, card_variant: null }),
  cardRow(cards.foil),
  cardRow(cards.single, {
    card_variant: null,
    card_number: single,
    blueprint_id: catalogSeedIds.blueprints.yugiohCardPrint,
  }),
];

const prepared = new WeakSet<Bench>();

/** Stores the cards a seller is asked about, on both sides, once. */
async function prepare(bench: Bench) {
  if (prepared.has(bench)) return;
  prepared.add(bench);
  for (const side of sides) {
    const db = bench.databases.on(side, "inventory");
    for (const row of cardRows) await insert(db, "inventory_catalog_items", row);
    const reference = { provider_key: "tcgplayer", updated_at: then };
    for (const n of Object.values(cards))
      await insert(db, "inventory_catalog_external_catalog_item_references", {
        ...reference,
        external_key: `product:${n}`,
        catalog_item_id: card(n),
      });
    // A foil that is listed under the product of another card.
    await insert(db, "inventory_catalog_external_catalog_item_references", {
      ...reference,
      external_key: `product:${cards.proven}1:foil`,
      catalog_item_id: card(cards.foil),
    });
    await insert(db, "inventory_catalog_external_product_references", {
      ...reference,
      external_key: "sku:7206",
      catalog_item_id: card(cards.referred),
      selected_options: JSON.stringify([
        { dimensionId: "printing", optionId: "holofoil" },
        { dimensionId: "edition", optionId: "unlimited" },
      ]),
    });
    await insert(db, "inventory_items", {
      item_id: item(904),
      account_id: accounts.owner,
      catalog_catalog_item_id: card(cards.stocked),
      product_id: `${card(cards.stocked)}::form:graded`,
      storage_location_id: id("loc", locations.main),
      graded_card: { company: "PSA", grade: "9", certificationNumber: "904" },
      total_quantity: 1,
      last_stream_version: 1,
      created_at: then,
      updated_at: then,
    });
  }
}

/** A listing whose seller is asked what form its card has. */
export const listing = (sku: number, of: number, change: Row = {}): Row => ({
  account_id: accounts.owner,
  provider_key: "tcgplayer",
  sku_id: String(sku),
  connection_id: "chc_1",
  evidence_digest: createHash("sha256").update(String(sku)).digest("hex"),
  listing: {
    productLine: "Pokemon",
    setName: "Set",
    productName: `Listing ${sku}`,
    number: "025/102",
    condition: "NM",
  },
  state: "needs-you",
  reason: "choose-form",
  facts: {
    skuId: String(sku),
    productId: String(of),
    condition: "Near Mint",
    printing: "Holofoil",
    language: "English",
  },
  catalog_item_id: card(of),
  dimension_id: "form",
  question_options: ["raw", "graded"]
    .map((code) => JSON.stringify(code))
    .join(",")
    .replace(/^.*$/u, "[$&]"),
  next_attempt_at: then,
  updated_at: then,
  ...change,
});
export const asked = (dimension_id: string, options: readonly string[], reason: string): Row => ({
  dimension_id,
  question_options: JSON.stringify(options),
  reason,
});
export const printing = "channel-sku:printing";
/** What a seller answered about a listing before. */
const chose = (...answers: readonly (readonly [dimensionId: string, optionId: string])[]) =>
  JSON.stringify(answers.map(([dimensionId, optionId]) => ({ dimensionId, optionId })));
const confirm = asked(printing, ["printing:holofoil"], "choose-printing");
const rawOf = (of: number) => ({
  productId: `${card(of)}::form:raw|condition:near-mint|grade:-`,
  selectedOptions: [
    { dimensionId: "form", optionId: "raw" },
    { dimensionId: "condition", optionId: "near-mint" },
  ],
});
/** One of the card that was printed in one edition, with this printing and this number on it. */
const edition = (sku: number, named: string, number = single, change: Row = {}): Row => {
  const row = listing(sku, cards.single, change);
  return {
    ...row,
    listing: { ...(row.listing as Body), number },
    facts: { ...(row.facts as Body), printing: named },
  };
};
/** One that waits for the answer about all of them, with the product it is if it is raw. */
const waits = (sku: number, of: number, change: Row = {}): Row =>
  listing(sku, of, { reason: "confirm-raw-listings", raw_candidate: rawOf(of), ...change });

export const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "inventory").query(sql, [...values]);
};

/** The owner has these listings, and has said nothing or this of them. */
export async function has(bench: Bench, rows: readonly Row[], assertion: string | null = null) {
  await prepare(bench);
  for (const table of [tables.links, tables.statements, tables.looks, tables.fences])
    await everywhere(bench, `DELETE FROM ${table} WHERE account_id = $1`, [accounts.owner]);
  for (const side of sides) {
    const db = bench.databases.on(side, "inventory");
    for (const row of rows) await insert(db, tables.links, row);
    if (assertion !== null)
      await insert(db, tables.statements, {
        account_id: accounts.owner,
        provider_key: "tcgplayer",
        assertion,
        asserted_at: then,
        asserted_by: id("usr", 1),
        updated_at: then,
      });
  }
}

/** Both sides keep the same, and the native one these listings. */
export async function stands(bench: Bench, name: string, right: Readonly<Record<number, string>>) {
  const { compare, databases } = bench;
  for (const [what, table] of Object.entries(tables))
    await compare.rows(
      `${name}: ${what}`,
      (side) => databases.on(side, "inventory"),
      `SELECT to_jsonb(row)::text AS row FROM ${table} row WHERE account_id = '${accounts.owner}'
        ORDER BY to_jsonb(row) ->> 'sku_id', to_jsonb(row) ->> 'actor_id'`,
    );
  const { rows } = await databases.on("native", "inventory").query<{ sku: string; is: string }>(
    `SELECT sku_id AS sku, concat_ws(' ', state, reason, dimension_id, split_part(product_id, '::', 2),
        form_evidence ->> 'source', CASE WHEN ignored THEN 'ignored' END) AS is
      FROM ${tables.links} WHERE account_id = $1`,
    [accounts.owner],
  );
  const is = Object.fromEntries(rows.map(({ sku, is }) => [sku, is]));
  for (const [sku, wanted] of Object.entries(right))
    compare.note(`${name}: listing ${sku}`, is[sku] === wanted ? null : `is ${is[sku]}, not ${wanted}`);
}

export const refusedAs = (code: string, reason?: string) =>
  JSON.stringify({ error: { code }, ...(reason === undefined ? {} : { reason }) });
export const misread = refusedAs("channel_sku_refused");
export const invalid = refusedAs("channel_sku_refused", "invalid");
const changed = refusedAs("channel_sku_refused", "changed");
const notAsked = refusedAs("channel_sku_refused", "not-asked");
const notAllowed = refusedAs("channel_sku_refused", "option-not-allowed");
const unseen = refusedAs("channel_sku_unseen", "unseen");

export async function refused(bench: Bench) {
  await has(bench, [
    listing(7101, cards.proven),
    listing(7102, cards.proven, { state: "matched", reason: null, product_id: "p" }),
    listing(7103, cards.proven, { question_options: '["raw", "gone"]' }),
    listing(7104, cards.proven, { facts: null }),
    listing(7105, 999),
    listing(7106, cards.proven, asked("gone", ["raw"], "choose-details")),
    listing(7107, cards.proven, { facts: { printing: "Holofoil" } }),
    listing(7108, cards.proven, { account_id: accounts.stranger }),
    listing(7109, cards.proven, { seller_selection: chose(["form", "graded"]) }),
    listing(7110, cards.proven, { seller_selection: chose(["form", "graded"]), ignored: true }),
    listing(7111, cards.proven, { seller_selection: chose(["form", "graded"]), state: "matching", reason: null }),
    listing(7112, cards.proven, { seller_selection: chose(["form", "graded"]), facts: null }),
  ]);
  const { compare } = bench;
  for (const [name, status, ask, told] of [
    ["the form in a body that is no JSON", 400, post(bench, "form", "{"), misread],
    ["the form in no body", 400, post(bench, "form", ""), misread],
    ["the form in a list", 400, post(bench, "form", []), misread],
    ["the form without an answer", 400, post(bench, "form", { revision: 0 }), misread],
    ["the form as a number", 400, say(bench, 1), misread],
    ["the form without a revision", 400, post(bench, "form", { assertion: null }), misread],
    ["the form at a revision that is a text", 400, say(bench, null, "0"), misread],
    ["the form with a look that is a number", 400, say(bench, null, 0, 1), misread],
    ["the form of no kind", 400, say(bench, "raw"), invalid],
    ["the form of an empty kind", 400, say(bench, ""), invalid],
    ["the form at half a revision", 400, say(bench, null, 0.5), invalid],
    ["the form at less than none", 400, say(bench, null, -1), invalid],
    ["the form at more than can be counted", 400, say(bench, null, 9_007_199_254_740_992), invalid],
    ["the form at a later revision", 409, say(bench, "all-raw", 2), changed],
    ["the rest without a look", 409, say(bench, "raw-except-marked"), unseen],
    ["the rest with no look", 409, say(bench, "raw-except-marked", 1, null), unseen],
    ["the rest with an odd look", 409, say(bench, "raw-except-marked", 1, "x"), unseen],
    [
      "the rest with a look of nobody",
      409,
      say(bench, "raw-except-marked", 1, "1c9e6679-7425-40de-944b-e07fc1f90ae7"),
      unseen,
    ],
    ["an answer in a body that is no JSON", 400, post(bench, "7101/answer", "{"), misread],
    ["an answer in null", 400, post(bench, "7101/answer", "null"), misread],
    ["an answer that is a number", 400, answer(bench, 7101, 1), misread],
    ["an answer without a revision", 400, post(bench, "7101/answer", { optionId: "raw" }), misread],
    ["an answer about nothing", 409, answer(bench, 999, "raw"), changed],
    ["an answer about something odd", 409, answer(bench, "%20", "raw"), changed],
    ["an answer about a listing of another", 409, answer(bench, 7108, "raw"), changed],
    ["an answer to an earlier question", 409, answer(bench, 7101, "raw", 0), changed],
    ["an answer to half a revision", 409, answer(bench, 7101, "raw", 1.5), changed],
    ["an answer about what is known", 409, answer(bench, 7102, "raw"), notAsked],
    ["an answer about what nobody has read", 409, answer(bench, 7104, "raw"), notAsked],
    ["an answer that was not offered", 409, answer(bench, 7101, "slab"), notAllowed],
    ["an answer the card has no more", 409, answer(bench, 7103, "gone"), notAllowed],
    ["an answer about a card nobody knows", 409, answer(bench, 7105, "raw"), notAllowed],
    ["an answer to a question the card has no more", 409, answer(bench, 7106, "raw"), notAllowed],
    ["a listing set aside in a list", 400, post(bench, "7101/ignore", [true, 1]), misread],
    ["a listing set aside by a text", 400, setAside(bench, 7101, "true"), misread],
    ["a listing set aside without a revision", 400, post(bench, "7101/ignore", { ignored: true }), misread],
    ["a listing set aside that is nothing", 409, setAside(bench, 999), changed],
    ["a listing set aside at another revision", 409, setAside(bench, 7101, true, 7), changed],
    ["a listing of another set aside", 409, setAside(bench, 7108), changed],
    ["a listing started over in a body that is no JSON", 400, post(bench, "7109/start-over", "{"), misread],
    ["a listing started over in a list", 400, post(bench, "7109/start-over", [1]), misread],
    ["a listing started over without a revision", 400, post(bench, "7109/start-over", {}), misread],
    ["a listing started over at a text", 400, startOver(bench, 7109, "1"), misread],
    ["a listing started over that is nothing", 409, startOver(bench, 999), changed],
    ["a listing started over at another revision", 409, startOver(bench, 7109, 2), changed],
    ["a listing of another started over", 409, startOver(bench, 7108), changed],
    ["a listing started over that nobody answered about", 409, startOver(bench, 7101), notAsked],
    ["a listing started over that is set aside", 409, startOver(bench, 7110), notAsked],
    ["a listing started over that is not matched yet", 409, startOver(bench, 7111), notAsked],
    ["a listing started over that nobody has read", 409, startOver(bench, 7112), notAsked],
  ] as const satisfies readonly (readonly [string, number, Ask, string])[]) {
    const { native } = await compare.same(name, status, ask);
    compare.note(name, native.text === told ? null : `says ${native.text}`);
  }
  // No listing has such a revision.
  const half = "a listing set aside at half a revision";
  says(
    bench,
    half,
    { native: await compare.alone(half, "native", setAside(bench, 7101, true, 1.5), "front", 409) } as Answers,
    "changed",
  );
  // Nobody stores such facts.
  await compare.alone("an answer about facts nobody can read", "native", answer(bench, 7107, "raw"), "front", 500);
  await stands(bench, "what was refused", { 7101: "needs-you choose-form form" });
  await everywhere(bench, `DELETE FROM ${tables.links} WHERE account_id = $1`, [accounts.stranger]);
}

export async function callers(bench: Bench) {
  await has(bench, []);
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const who = { caller: name as CallerName };
    for (const [what, ask] of [
      ["the form", say(bench, null, 99, null, who)],
      ["an answer", answer(bench, 999, "raw", 1, who)],
      ["a listing set aside", setAside(bench, 999, true, 1, who)],
      ["a listing started over", startOver(bench, 999, 1, who)],
    ] as const)
      await bench.compare.same(`${what} by ${name}`, refusal(caller, "inventory.manage") ?? 409, ask);
    const reads = refusal(caller, "inventory.view") ?? 200;
    await bench.compare.same(`what waits for an answer, to ${name}`, reads, look(bench, "", who.caller));
  }
  await bench.compare.rows(
    "the looks of every caller",
    (side) => bench.databases.on(side, "inventory"),
    `SELECT to_jsonb(row)::text AS row FROM ${tables.looks} row ORDER BY account_id, actor_id`,
  );
}

/** Answers the same on both sides, which then have the listing like this. Another door is asked the next time. */
let door: Door = "back";
export async function answers(
  bench: Bench,
  name: string,
  sku: number,
  option: string,
  revision: number,
  state: string,
) {
  door = door === "front" ? "back" : "front";
  const told = await bench.compare.same(name, 200, answer(bench, sku, option, revision), { door });
  says(bench, name, told, `"state":"${state}","revision":${revision + 1}`);
  const twice = `${name}, twice`;
  says(bench, twice, await bench.compare.same(twice, 409, answer(bench, sku, option, revision)), '"changed"');
}

export async function answered(bench: Bench) {
  await has(bench, [
    listing(7201, cards.proven),
    listing(7202, cards.proven),
    waits(7203, cards.proven),
    listing(7204, cards.printed, asked("printing", ["holofoil", "foil"], "choose-printing")),
    listing(7205, cards.unproven, confirm),
    listing(7206, cards.referred, asked("printing", ["holofoil", "foil"], "choose-printing")),
    listing(7207, cards.draft),
    listing(7208, cards.proven, { listing: { number: "26" } }),
    listing(7209, cards.proven, {
      facts: { ...(listing(7209, 9011).facts as Body) },
      catalog_item_id: card(cards.foil),
    }),
    listing(7210, cards.printed, {
      ...asked("edition", ["first", "unlimited"], "choose-details"),
      seller_selection: JSON.stringify([
        { dimensionId: "edition", optionId: "unlimited" },
        { dimensionId: "printing", optionId: "holofoil" },
        { dimensionId: "gone", optionId: "x" },
      ]),
    }),
    listing(7211, cards.proven, { listing: {}, ignored: true, attempts: 3, claim_generation: 5 }),
  ]);
  await answers(bench, "that it is a slab", 7201, "graded", 1, "needs-you");
  await stands(bench, "a slab without a grade", { 7201: "needs-you choose-details grade" });
  await answers(bench, "its grade", 7201, "ten", 2, "matched");
  await answers(bench, "that it is raw", 7202, "raw", 1, "matched");
  await answers(bench, "that one that waits is raw", 7203, "raw", 1, "matched");
  await answers(bench, "which printing it is", 7204, "foil", 1, "needs-you");
  await answers(bench, "which edition it is", 7204, "first", 2, "matched");
  await answers(bench, "that it is that printing", 7205, "printing:holofoil", 1, "needs-you");
  await answers(bench, "a printing Catalog says it is not", 7206, "foil", 1, "excluded");
  await answers(bench, "about a card that is no more", 7207, "raw", 1, "excluded");
  await answers(bench, "about a card of another number", 7208, "raw", 1, "excluded");
  await answers(bench, "about a foil below another product", 7209, "raw", 1, "matched");
  await answers(bench, "in place of an earlier one", 7210, "first", 1, "matched");
  await answers(bench, "about one that is set aside", 7211, "raw", 1, "matched");
  const isRaw = "matched form:raw|condition:near-mint|grade:- seller-answer";
  await stands(bench, "what was answered", {
    7201: "matched form:graded|condition:-|grade:ten seller-answer",
    7202: isRaw,
    7203: isRaw,
    7204: "matched condition:near-mint|printing:foil|edition:first",
    7205: "needs-you confirm-raw-listings form",
    7206: "excluded catalog-reference-conflict",
    7207: "excluded not-in-catalog",
    7208: "excluded catalog-reference-conflict",
    7209: isRaw,
    7210: "matched condition:near-mint|printing:holofoil|edition:first",
    7211: `${isRaw} ignored`,
  });

  // The seller may say another edition than the only one a card was printed in.
  await has(bench, [edition(7234, "Unlimited", single, asked(printing, ["printing:unlimited"], "choose-printing"))]);
  await answers(bench, "another edition than its only one", 7234, "printing:unlimited", 1, "needs-you");
  await stands(bench, "another edition than its only one", { 7234: "needs-you confirm-raw-listings form" });

  // A card that was printed in one edition settles the printing of a listing of that edition.
  await has(bench, [
    edition(7231, "1st Edition"),
    edition(7232, "Unlimited"),
    edition(7233, "1st Edition", "MP18-131"),
    edition(7235, "1st Edition", single, { reason: "confirm-raw-listings" }),
    edition(7236, "Unlimited", single, { reason: "confirm-raw-listings" }),
  ]);
  await answers(bench, "that a card of one edition is raw", 7231, "raw", 1, "matched");
  await answers(bench, "that one of another edition is raw", 7232, "raw", 1, "needs-you");
  await answers(bench, "that one with another number is raw", 7233, "raw", 1, "needs-you");
  await answers(bench, "that a card of one edition that waits is raw", 7235, "raw", 1, "matched");
  await answers(bench, "that one of another edition that waits is raw", 7236, "raw", 1, "needs-you");
  const askedPrinting = `needs-you choose-printing ${printing}`;
  await stands(bench, "what was answered of a card of one edition", {
    7231: isRaw,
    7232: askedPrinting,
    7233: askedPrinting,
    7235: isRaw,
    7236: askedPrinting,
  });

  // What the seller said of all their listings answers the question of form too, but not of a slab.
  await has(
    bench,
    [
      listing(7221, cards.unproven, confirm),
      listing(7222, cards.stocked, { ...asked("form", ["raw", "graded"], "choose-form") }),
      listing(7223, cards.unproven, { ...confirm, seller_marked_slab: true }),
      listing(7224, cards.unproven, {
        ...confirm,
        seller_selection: JSON.stringify([{ dimensionId: "form", optionId: "graded" }]),
      }),
      listing(7225, cards.stocked, confirm),
    ],
    "all-raw",
  );
  await answers(bench, "a printing, once all are raw", 7221, "printing:holofoil", 1, "matched");
  await answers(bench, "that one of a card kept graded is raw", 7222, "raw", 1, "matched");
  await answers(bench, "a printing of a slab", 7223, "printing:holofoil", 1, "needs-you");
  await answers(bench, "a printing of what was called a slab", 7224, "printing:holofoil", 1, "needs-you");
  await answers(bench, "a printing of a card kept graded", 7225, "printing:holofoil", 1, "matched");
  await stands(bench, "what was answered once all are raw", {
    7221: "matched form:raw|condition:near-mint|grade:- seller-confirmed-raw",
    7222: isRaw,
    7223: "needs-you choose-form form",
    7224: "needs-you choose-details grade",
    7225: "matched form:raw|condition:near-mint|grade:- seller-confirmed-raw",
  });

  await has(bench, [listing(7231, cards.proven), waits(7232, cards.proven)], "raw-except-marked");
  for (const [n, isAside, at] of [
    [1, true, "front"],
    [2, false, "back"],
    [3, false, "front"],
  ] as const)
    for (const sku of [7231, 7232]) {
      const name = `listing ${sku} ${isAside ? "set aside" : "taken up again"}, ${n}`;
      const told = await bench.compare.same(name, 200, setAside(bench, sku, isAside, n), { door: at });
      says(bench, name, told, `{"kind":"saved","ignored":${isAside},"revision":${n + 1}}`);
      if (isAside)
        await stands(bench, name, sku === 7232 ? { 7232: "needs-you confirm-raw-listings form ignored" } : {});
    }
  await stands(bench, "what was taken up again", {
    7231: "needs-you choose-form form",
    7232: "needs-you choose-form form",
  });
}

type Shown = Readonly<{ look: string | null; lookComplete: boolean; items: readonly Readonly<{ skuId: string }>[] }>;

/** Reads a page on both sides, notes what is shown and whether that is all, and names each side's look. */
async function sees(
  bench: Bench,
  name: string,
  ask: Ask,
  right: readonly [items: readonly number[], isLook: boolean, isWhole: boolean],
  at: Door = "front",
) {
  const told = await bench.compare.same(name, 200, ask, { door: at });
  const shown = told.native.json<Shown>();
  const is = [shown.items.map(({ skuId }) => Number(skuId)), shown.look !== null, shown.lookComplete];
  const same = JSON.stringify(is) === JSON.stringify(right);
  bench.compare.note(name, same ? null : `shows ${JSON.stringify(is)}`);
  return (side: Side) => told[side].json<Shown>().look;
}

/** Says something of all the listings on both sides, and notes how many it moved. */
async function said(
  bench: Bench,
  name: string,
  assertion: string | null,
  revision: number,
  moved: number,
  names?: (side: Side) => string | null,
  at: Door = "front",
) {
  const ask = (side: Side) => say(bench, assertion, revision, names?.(side));
  const told = await bench.compare.same(name, 200, ask, { door: at });
  says(bench, name, told, `{"kind":"saved","revision":${Math.max(revision, 1) + 1},"moved":${moved}}`);
  const twice = `${name}, twice`;
  says(bench, twice, await bench.compare.same(twice, 409, ask), '"changed"');
}

export async function statements(bench: Bench) {
  const { compare } = bench;
  const isRaw = "matched form:raw|condition:near-mint|grade:- seller-confirmed-raw";
  const isAsked = "needs-you choose-form form";
  const isHeld = "needs-you confirm-raw-listings form";
  const held = [
    waits(7301, cards.proven),
    waits(7302, cards.foil),
    waits(7303, cards.proven, {
      raw_candidate: null,
      seller_selection: '[{"dimensionId": "grade", "optionId": "ten"}]',
    }),
    waits(7304, cards.proven, { ignored: true }),
    waits(7305, cards.stocked),
    waits(7306, cards.proven, { seller_marked_slab: true }),
    waits(73_000, cards.proven, { attempts: 2, claim_generation: 4 }),
  ];
  const others = [
    listing(7310, cards.proven),
    listing(7311, cards.stocked),
    listing(7312, cards.unproven, confirm),
    listing(7313, cards.proven, { state: "excluded", reason: "not-found-on-channel" }),
  ];
  await has(bench, [...held, ...others]);
  await said(bench, "that some are slabs", "some-graded", 0, 0);
  await said(bench, "that all are raw", "all-raw", 2, 8, undefined, "back");
  await stands(bench, "all raw", {
    7301: isRaw,
    7302: isRaw,
    7303: "matching",
    7304: `${isHeld} ignored`,
    7305: isRaw,
    7306: isAsked,
    7310: "matching",
    7311: "matching",
    7312: `needs-you choose-printing ${printing}`,
    73000: isRaw,
  });
  // A graded copy of one is in stock by now, which that statement outweighs.
  await everywhere(bench, "UPDATE inventory_items SET catalog_catalog_item_id = $1 WHERE item_id = $2", [
    card(cards.foil),
    item(904),
  ]);
  await said(bench, "that all are raw, once more", "all-raw", 3, 4);
  await stands(bench, "all raw, once more", { 7301: isRaw, 7302: isRaw, 7305: isRaw, 73000: isRaw });
  await said(bench, "nothing any more", null, 4, 4, undefined, "back");
  // Only a slab is still asked about by itself.
  await stands(bench, "nothing any more", {
    7301: isHeld,
    7302: isHeld,
    7303: "matching",
    7305: isHeld,
    7306: isAsked,
    7310: "matching",
    73000: isHeld,
  });
  await said(bench, "nothing, once more", null, 5, 0);

  // The rest are raw only as far as they were shown.
  await has(bench, held);
  await everywhere(bench, "UPDATE inventory_items SET catalog_catalog_item_id = $1 WHERE item_id = $2", [
    card(cards.stocked),
    item(904),
  ]);
  const first = await sees(bench, "the first page", look(bench, "&limit=2"), [[7301, 7302], true, false]);
  await compare.same("the rest after one page", 409, (side) => say(bench, "raw-except-marked", 0, first(side)));
  await sees(bench, "a page that was skipped to", look(bench, "&limit=2&cursor=7305"), [[7306, 73_000], false, false]);
  await sees(bench, "the second page", look(bench, "&limit=2&cursor=7302"), [[7303, 7305], true, false], "back");
  await sees(bench, "the first page, by a colleague", look(bench, "&limit=100", "manager"), [
    [7301, 7302, 7303, 7305, 7306, 73_000],
    true,
    true,
  ]);
  const last = await sees(bench, "the last page", look(bench, "&limit=20&cursor=7305"), [[7306, 73_000], true, true]);
  await sees(bench, "the first page again", look(bench, "&limit=2"), [[7301, 7302], true, true]);
  await sees(bench, "a page past the last one", look(bench, "&cursor=73000"), [[], true, true]);
  const theirs = "the rest by the look of another";
  for (const at of ["front", "back"] as const)
    says(
      bench,
      theirs,
      await compare.same(theirs, 409, (side) => say(bench, "raw-except-marked", 1, last(side), { caller: "manager" }), {
        door: at,
      }),
      '"unseen"',
    );
  const late = waits(7307, cards.proven);
  for (const side of sides) await insert(bench.databases.on(side, "inventory"), tables.links, late);
  await sees(bench, "the first page, with one nobody saw", look(bench, "&limit=2"), [[7301, 7302], true, false]);
  for (const at of ["back", "front"] as const)
    await compare.same("the rest, with one nobody saw", 409, (side) => say(bench, "raw-except-marked", 1, last(side)), {
      door: at,
    });
  await stands(bench, "nothing was said yet", { 7301: isHeld, 7307: isHeld });
  await sees(bench, "the page it is on", look(bench, "&limit=2&cursor=7306"), [[7307, 73_000], true, true]);
  await sees(bench, "the end of it", look(bench, "&limit=2&cursor=73000"), [[], true, true]);
  await everywhere(bench, `UPDATE ${tables.links} SET revision = revision + 1 WHERE sku_id = '7301'`);
  await said(bench, "that the rest are raw", "raw-except-marked", 0, 7, last);
  await stands(bench, "the rest raw", {
    7301: isAsked,
    7302: isRaw,
    7303: "matching",
    7304: `${isHeld} ignored`,
    7305: isAsked,
    7306: isAsked,
    7307: isRaw,
    73000: isRaw,
  });

  // A look is of one statement and lasts a day.
  await said(bench, "that all are raw after the rest", "all-raw", 2, 5);
  await said(bench, "that some are slabs after all", "some-graded", 3, 3);
  const anew = await sees(bench, "a page under another statement", look(bench, "&limit=100"), [
    [7302, 7307, 73_000],
    true,
    true,
  ]);
  await everywhere(
    bench,
    `UPDATE ${tables.looks} SET updated_at = updated_at - interval '25 hours' WHERE account_id = $1`,
    [accounts.owner],
  );
  const old = "the rest by an old look";
  says(bench, old, await compare.same(old, 409, (side) => say(bench, "raw-except-marked", 4, anew(side))), '"unseen"');
  await sees(bench, "a later page after an old look", look(bench, "&cursor=7301"), [
    [7302, 7307, 73_000],
    false,
    false,
  ]);
  const fresh = await sees(bench, "a page after an old look", look(bench), [[7302, 7307, 73_000], true, true]);
  await stands(bench, "looks that are over", {});
  await said(bench, "that the rest are raw after some", "raw-except-marked", 4, 3, fresh, "back");
  for (const query of ["&limit=0", "&limit=-1", "&limit=x", "&cursor=0"])
    await compare.same(
      `what waits by ${query}`,
      query.endsWith("x") || query.endsWith("r=0") ? 400 : 200,
      look(bench, query),
    );
  // One that was asked about by itself was worked out anew once all were raw.
  await stands(bench, "in the end", { 7301: "matching", 7302: isRaw, 7307: isRaw, 73000: isRaw });
}

/** Questions whether a listing is raw or a slab, and who answers them: the seller about all, or about one. */
export async function forms(bench: Bench) {
  const { compare } = bench;
  const isRaw = "matched form:raw|condition:near-mint|grade:- seller-confirmed-raw";
  const isAsked = "needs-you choose-form form";
  const isHeld = "needs-you confirm-raw-listings form";
  const raw = (sku: number, of: number, assertion: string) =>
    listing(sku, of, {
      state: "matched",
      reason: null,
      dimension_id: null,
      question_options: "[]",
      product_id: rawOf(of).productId,
      selected_options: JSON.stringify(rawOf(of).selectedOptions),
      form_evidence: {
        source: "seller-confirmed-raw",
        assertion,
        assertedAt: then,
        dimensionId: "form",
        optionIds: ["raw", "graded"],
      },
    });
  const questions = [
    listing(7801, cards.stocked),
    listing(7802, cards.proven, { seller_marked_slab: true }),
    listing(7803, cards.proven, { ignored: true }),
    listing(7804, cards.unproven, { seller_selection: chose([printing, "printing:holofoil"]) }),
    listing(7805, cards.proven, { attempts: 6, claim_generation: 3 }),
  ];
  // Any other raw statement leaves one that may be a slab to be asked about.
  await has(bench, questions, "raw-except-marked");
  await said(bench, "nothing, after the rest was raw", null, 1, 3);
  await stands(bench, "nothing, after the rest was raw", {
    7801: isAsked,
    7802: isAsked,
    7803: `${isHeld} ignored`,
    7804: isHeld,
    7805: isHeld,
  });

  const matched = [raw(7806, cards.stocked, "all-raw"), raw(7807, cards.proven, "all-raw")];
  await has(bench, [...questions, ...matched], "all-raw");
  const all = await sees(bench, "nothing that waits", look(bench), [[], true, true]);
  await said(bench, "that the rest are raw after all were", "raw-except-marked", 1, 2, all);
  await stands(bench, "the rest raw after all were", {
    7801: isAsked,
    7806: `${isAsked} seller-confirmed-raw`,
    7807: isRaw,
  });
  await said(bench, "that all are raw after the rest were", "all-raw", 2, 5, undefined, "back");
  await stands(bench, "all raw after the rest were", {
    7801: "matching",
    7802: isAsked,
    7803: `${isAsked} ignored`,
    7804: "matching",
    7805: "matching",
    7806: "matching",
    7807: isRaw,
  });

  // One that is taken up again is matched again, unless it is a slab. The answer names the revision it has then.
  for (const [name, sku, isAside, from, to] of [
    ["taken up again once all are raw", 7803, false, 1, 3],
    ["a slab set aside", 7802, true, 1, 2],
    ["a slab taken up again", 7802, false, 2, 3],
    ["one that is not set aside, taken up again", 7807, false, 3, 4],
  ] as const)
    says(
      bench,
      name,
      await compare.same(name, 200, setAside(bench, sku, isAside, from)),
      `{"kind":"saved","ignored":${isAside},"revision":${to}}`,
    );
  await stands(bench, "what was taken up again once all are raw", { 7802: isAsked, 7803: "matching", 7807: isRaw });
}

type Item = Readonly<{
  skuId: string;
  reason: string;
  action: Readonly<{ kind: string }>;
  answers?: readonly string[];
}>;

/** A seller takes back what they answered about one listing. */
export async function startedOver(bench: Bench) {
  const { compare } = bench;
  const again = async (name: string, sku: number, revision: number, state: string) => {
    const ask = startOver(bench, sku, revision);
    const told = await compare.same(name, 200, ask, { door: sku % 2 ? "front" : "back" });
    says(bench, name, told, `{"kind":"answered","state":"${state}","revision":${revision + 1}}`);
    const twice = `${name}, twice`;
    says(bench, twice, await compare.same(twice, 409, ask), '"changed"');
  };
  /** What a page shows of each listing. */
  const shows = async (name: string, group: string, right: readonly string[]) => {
    const { native } = await compare.same(name, 200, bench.at(skuItems(`group=${group}`), "owner"));
    const { items } = native.json<Readonly<{ items: readonly Item[] }>>();
    const is = items.map(({ skuId, reason, action, answers }) =>
      [skuId, reason, action.kind, answers === undefined ? "-" : answers.join("+")].join(" "),
    );
    compare.note(name, JSON.stringify(is) === JSON.stringify(right) ? null : `shows ${JSON.stringify(is)}`);
  };
  await has(bench, [
    listing(7901, cards.proven),
    listing(7902, cards.proven),
    listing(7903, cards.unproven, confirm),
    listing(7904, cards.printed, asked("printing", ["holofoil", "foil"], "choose-printing")),
    listing(7905, cards.stocked),
    edition(7906, "Unlimited", single, asked(printing, ["printing:unlimited"], "choose-printing")),
    listing(7907, cards.proven, {
      facts: null,
      seller_selection: chose(["form", "raw"]),
      product_id: "p",
      state: "matched",
      reason: null,
    }),
    listing(7908, cards.printed, {
      state: "matched",
      reason: null,
      dimension_id: null,
      product_id: "p",
      seller_selection: chose(["edition", "first"], ["gone", "x"], ["printing", "gone"], [printing, "printing:other"]),
    }),
    listing(7909, 999, { state: "matched", reason: null, product_id: "p", seller_selection: chose(["form", "raw"]) }),
    listing(7910, cards.proven, {
      state: "excluded",
      reason: "not-in-catalog",
      seller_selection: chose(["form", "raw"]),
    }),
  ]);
  await answers(bench, "that it is a slab, to be taken back", 7901, "graded", 1, "needs-you");
  await answers(bench, "that it is raw, to be taken back", 7902, "raw", 1, "matched");
  await answers(bench, "its printing, to be taken back", 7903, "printing:holofoil", 1, "needs-you");
  await answers(bench, "its foil, to be taken back", 7904, "foil", 1, "needs-you");
  await answers(bench, "its edition, to be taken back", 7904, "first", 2, "matched");
  await answers(bench, "that one of a card kept graded is raw, to be taken back", 7905, "raw", 1, "matched");
  await answers(bench, "another edition, to be taken back", 7906, "printing:unlimited", 1, "needs-you");
  await compare.same("the counts with what was answered", 200, bench.at(skus, "owner"));
  await shows("what was answered", "answered", [
    "7902 linked ignore Of raw",
    "7904 linked ignore Of foil+Of first",
    "7905 linked ignore Of raw",
    "7907 linked ignore -",
    "7908 linked ignore Of first+Holofoil",
    "7909 linked ignore ",
  ]);
  await shows("what was answered and is asked about", "needs-you", ["7901 choose-details choose-option Of graded"]);
  await shows("what was answered and waits", "awaiting-form", [
    "7903 confirm-raw-listings choose-option Holofoil",
    "7906 confirm-raw-listings choose-option Unlimited",
  ]);
  await shows("what was answered and is left out", "excluded", ["7910 not-in-catalog ignore Of raw"]);
  for (const query of ["group=answered&limit=2", "group=answered&limit=2&cursor=7904", "group=answered&cursor=x"])
    await compare.same(
      `what was answered by ${query}`,
      query.endsWith("x") ? 400 : 200,
      bench.at(skuItems(query), "owner"),
    );

  await again("a slab started over", 7901, 2, "needs-you");
  await again("a raw card started over", 7902, 2, "needs-you");
  await again("a printing started over", 7903, 2, "needs-you");
  await again("a matched listing started over", 7904, 3, "needs-you");
  await again("one of a card kept graded started over", 7905, 2, "needs-you");
  await again("another edition started over", 7906, 2, "needs-you");
  await again("a listing started over whose card says more", 7908, 1, "needs-you");
  await again("a listing started over whose card is gone", 7909, 1, "excluded");
  await again("a listing started over that was left out", 7910, 1, "needs-you");
  const isHeld = "needs-you confirm-raw-listings form";
  const isAskedPrinting = `needs-you choose-printing ${printing}`;
  // Nobody has said of all listings what they are, which is asked before a printing.
  await stands(bench, "what was started over", {
    7901: isHeld,
    7902: isHeld,
    7903: isHeld,
    7904: "needs-you choose-printing printing",
    7905: "needs-you choose-form form",
    7906: isHeld,
    7908: "needs-you choose-printing printing",
    7909: "excluded not-in-catalog",
    7910: isHeld,
  });
  await shows("what is answered now", "answered", ["7907 linked ignore -"]);

  // It is decided by what the seller says of all their listings, and by the other listings of its card.
  await has(
    bench,
    [
      listing(7921, cards.proven, {
        reason: "choose-details",
        ...asked("grade", ["ten", "nine"], "choose-details"),
        seller_marked_slab: true,
        seller_selection: chose(["form", "graded"]),
      }),
      listing(7922, cards.stocked, { seller_marked_slab: true, seller_selection: chose(["grade", "ten"]) }),
      edition(7923, "1st Edition", single, {
        state: "matched",
        reason: null,
        product_id: "p",
        seller_selection: chose(["form", "raw"]),
      }),
      edition(7924, "Unlimited", single, {
        state: "matched",
        reason: null,
        product_id: "p",
        seller_selection: chose(["form", "raw"]),
      }),
    ],
    "all-raw",
  );
  await again("a slab started over once all are raw", 7921, 1, "matched");
  await again("a slab of a card kept graded started over once all are raw", 7922, 1, "matched");
  await again("the only edition started over beside another", 7923, 1, "needs-you");
  const isRaw = "matched form:raw|condition:near-mint|grade:- seller-confirmed-raw";
  await stands(bench, "what was started over once all are raw", { 7921: isRaw, 7922: isRaw, 7923: isAskedPrinting });
}

export async function heldUp(bench: Bench) {
  const { compare } = bench;
  await has(bench, [
    listing(7401, cards.unproven, confirm),
    listing(7402, cards.proven),
    listing(7403, cards.unproven, confirm),
    listing(7404, cards.proven),
    waits(7405, cards.proven),
    listing(7406, cards.proven, { seller_selection: chose(["form", "graded"]), seller_marked_slab: true }),
    listing(7407, cards.proven, { seller_selection: chose(["form", "graded"]), seller_marked_slab: true }),
  ]);
  await said(bench, "that some are slabs, before the waits", "some-graded", 0, 0);
  const of = (sql: string, values: readonly unknown[]) => (client: PgPoolClient) => client.query(sql, [...values]);
  const statement = `UPDATE ${tables.statements} SET assertion = $2, revision = revision + 1 WHERE account_id = $1`;
  const link = `UPDATE ${tables.links} SET revision = revision + 1 WHERE account_id = $1 AND sku_id = $2`;
  for (const [name, status, ask, hold] of [
    [
      "an answer while the form is said",
      200,
      answer(bench, 7401, "printing:holofoil"),
      of(statement, [accounts.owner, "all-raw"]),
    ],
    ["an answer while the listing changes", 409, answer(bench, 7402, "raw"), of(link, [accounts.owner, "7402"])],
    [
      "an answer while the card changes",
      200,
      answer(bench, 7403, "printing:holofoil"),
      of("UPDATE inventory_catalog_items SET card_number = $2 WHERE catalog_item_id = $1", [
        card(cards.unproven),
        "26",
      ]),
    ],
    ["a listing set aside while it changes", 409, setAside(bench, 7404), of(link, [accounts.owner, "7404"])],
    ["a listing started over while it changes", 409, startOver(bench, 7406), of(link, [accounts.owner, "7406"])],
    [
      "a listing started over while the form is said",
      200,
      startOver(bench, 7407),
      of(statement, [accounts.owner, "raw-except-marked"]),
    ],
    ["the form while it is said", 409, say(bench, "all-raw", 4), of(statement, [accounts.owner, "some-graded"])],
    ["the form while a listing changes", 200, say(bench, "all-raw", 5), of(link, [accounts.owner, "7405"])],
  ] as const satisfies readonly (readonly [string, number, Ask, (client: PgPoolClient) => Promise<unknown>])[])
    await blocking(
      bench,
      hold,
      async (free) => {
        const told = compare.same(name, status, ask);
        await waiting(bench, "inventory");
        await free();
        await told;
      },
      "inventory",
    );
  await stands(bench, "what was held up", {
    7401: "matched form:raw|condition:near-mint|grade:- seller-confirmed-raw",
    7402: "matching",
    7403: "excluded catalog-reference-conflict",
    7404: "matching",
    7405: "matched form:raw|condition:near-mint|grade:- seller-confirmed-raw",
    7406: "needs-you choose-form form",
    7407: "matched form:raw|condition:near-mint|grade:- seller-confirmed-raw",
  });
  await everywhere(bench, "UPDATE inventory_catalog_items SET card_number = '25' WHERE catalog_item_id = $1", [
    card(cards.unproven),
  ]);
}

/** The host dies before or while something is committed, and it is asked for again. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const slab = { seller_selection: chose(["form", "graded"]), seller_marked_slab: true };
  await has(bench, [
    listing(7501, cards.proven),
    listing(7502, cards.proven),
    waits(7503, cards.proven),
    listing(7504, cards.proven, slab),
    listing(7505, cards.proven, slab),
  ]);
  await said(bench, "that some are slabs, before the host dies", "some-graded", 0, 0);
  const written = (table: string, verb: string): Caught => ({ table, on: `BEFORE ${verb} ON ${table}`, when: "true" });
  const committed = (table: string): Caught => ({
    table,
    kind: "CONSTRAINT",
    on: `AFTER UPDATE ON ${table} DEFERRABLE INITIALLY DEFERRED`,
    when: "true",
  });
  for (const [name, ask, write, isStored] of [
    ["an answer cut off", answer(bench, 7501, "raw"), written(tables.links, "UPDATE"), false],
    ["an answer cut off at its commit", answer(bench, 7502, "raw"), committed(tables.links), true],
    ["a listing started over, cut off", startOver(bench, 7504), written(tables.links, "UPDATE"), false],
    ["a listing started over, cut off at its commit", startOver(bench, 7505), committed(tables.links), true],
    ["the form cut off", say(bench, "all-raw", 2), written(tables.links, "UPDATE"), false],
    ["the form cut off at its commit", say(bench, null, 3), committed(tables.links), true],
    ["a look cut off", look(bench), written(tables.looks, "INSERT"), false],
  ] as const) {
    const native = databases.on("native", "inventory");
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", "inventory"), true, write));
    await compare.alone(`${name}, on the other side`, "typescript", ask, "front", isStored ? 200 : 500);
    await cutOff(bench, name, ask);
    for (const drop of undo) await drop();
    await bench.restart();
    await compare.same(`${name}, asked for again`, isStored ? 409 : 200, ask);
    await stands(bench, name, {});
  }
  await stands(bench, "what was cut off", {
    7501: "matched form:raw|condition:near-mint|grade:- seller-answer",
    7502: "matched form:raw|condition:near-mint|grade:- seller-answer",
    7503: "needs-you confirm-raw-listings form",
    7504: "needs-you confirm-raw-listings form",
    7505: "needs-you confirm-raw-listings form",
  });
}

const crowd = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  await has(bench, [
    listing(7601, cards.proven),
    ...Array.from({ length: crowd }, (_, n) => waits(7610 + n, cards.proven)),
  ]);
  const { compare, databases } = bench;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const many = (ask: (n: number) => Ask) => Array.from({ length: crowd }, (_, n) => ask(n));
  const won = async (name: string, asks: readonly Ask[]) =>
    (await atOnce(bench, name, [200, 409], asks)).filter(({ status }) => status === 200).length;
  const count = async (sql: string) =>
    Number(
      (await databases.on("native", "inventory").query<{ count: string }>(`SELECT count(*) FROM ${sql}`)).rows[0]!
        .count,
    );

  must(
    "one question answered many times",
    await won(
      "one question",
      many((n) => answer(bench, 7601, n % 3 ? "raw" : "graded")),
    ),
    1,
  );
  must("its revision", await count(`${tables.links} WHERE sku_id = '7601' AND revision = 2`), 1);
  const over = many(() => startOver(bench, 7601, 2));
  must("one listing started over many times", await won("one listing started over", over), 1);
  must(
    "what is left of the answers",
    await count(
      `${tables.links} WHERE sku_id = '7601' AND revision = 3 AND seller_selection = '[]' AND NOT seller_marked_slab`,
    ),
    1,
  );

  const pages = many((n) => look(bench, n % 3 ? "&limit=100" : "&limit=4"));
  must("one look many times", await won("one look", pages), crowd);
  must("looks", await count(`${tables.looks} WHERE account_id = '${accounts.owner}'`), 1);
  const whole = (
    await compare.alone("the look, after all", "native", look(bench, "&limit=100"), "front", 200)
  ).json<Shown>();
  compare.note("the look, after all", whole.lookComplete ? null : "is not whole");

  const asks = many((n) => (n % 2 ? say(bench, "raw-except-marked", 0, whole.look) : say(bench, "all-raw", 0)));
  must("the form said many times", await won("the form", asks), 1);
  must(
    "what it moved",
    await count(`${tables.links} WHERE sku_id LIKE '761_' AND state = 'matched' AND revision = 2`),
    10,
  );

  // Listings are answered while the form changes, and nobody waits for the other for ever.
  const mixed = many((n) =>
    n % 4 === 0 ? say(bench, n % 8 ? "all-raw" : null, 2) : setAside(bench, 7610 + n, true, 2),
  );
  compare.note("answers of both kinds", (await won("answers of both kinds", mixed)) > 0 ? null : "nobody was first");
}
