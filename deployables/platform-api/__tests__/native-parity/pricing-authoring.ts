import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { sides } from "./databases";
import { policies } from "./pricing-policies";
import { words } from "./pricing-words";
import { ago, day } from "./times";

export const categories = `${policies}/categories`;
export const prerequisites = `${policies}/authoring-prerequisites`;

type Place = Readonly<{
  name: string;
  /** The category above it in Catalog. */
  under?: string;
  /** Only Catalog has the first, and only Pricing the second. */
  kept?: "above" | "alone";
  status?: string;
}>;

/** Levels of categories, more than Catalog reads up. */
const levels = 20;
/** Categories, by the end of their ids. */
const tree: Readonly<Record<string, Place>> = {
  pokemon: { name: "Pokémon TCG" },
  magic: { name: "Magic: The Gathering" },
  english: { name: "English", under: "pokemon", kept: "above" },
  japanese: { name: "日本語", under: "pokemon", kept: "above" },
  "sealed-en": { name: "Sealed", under: "english", kept: "above" },
  // Their game tells them apart, and the capitals and signs of a name do not.
  "singles-1": { name: "Singles", under: "pokemon" },
  "singles-2": { name: "SINGLES!", under: "magic", status: "archived" },
  // Only all that is above them does.
  "boxes-1": { name: "Booster Boxes", under: "sealed-en" },
  "boxes-2": { name: "Booster Boxes", under: "japanese" },
  "boxes-3": { name: "booster boxes", under: "magic" },
  // Nothing does.
  "pins-2": { name: "Pins" },
  "pins-1": { name: "pins" },
  "pins-3": { name: "Pins 1" },
  "pins-4": { name: "Pins", kept: "alone" },
  "pins-5": { name: "Pins", under: "nothing Catalog has" },
  "～": { name: "Dice", under: "magic" },
  "🐉": { name: "Dice", under: "magic" },
  "empty-1": { name: "#!" },
  "empty-2": { name: "?" },
  // Each is above the other.
  "round-1": { name: "Round", under: "round-2" },
  "round-2": { name: "Round about", under: "round-1" },
  itself: { name: "Itself", under: "itself" },
  odd: { name: words, under: "magic" },
  "sorted-1": { name: "Éclair" },
  "sorted-2": { name: "eclair 2" },
  "sorted-3": { name: "Zubehör" },
  "sorted-4": { name: "ポケモン" },
  "sorted-5": { name: "_under" },
  "sorted-6": { name: "10 Cards" },
  "sorted-7": { name: "9 Cards" },
  "sorted-8": { name: "İstanbul Ⅳ" },
  "sorted-9": { name: "coop" },
  "sorted-10": { name: "co-op" },
  ...Object.fromEntries(
    Array.from({ length: levels }, (_, n) => [
      `level-${n}`,
      { name: `Level ${n}`, under: `level-${n + 1}`, kept: n === 0 ? undefined : "above" } as const,
    ]),
  ),
};
const idOf = (name: string) => `ctg_${name}`;

/** What a seller can make a policy of. The databases of Pricing and Catalog. */
export async function seedAuthoring(db: PgQueryable, catalog: PgQueryable) {
  for (const [name, { name: called, under, kept, status = "active" }] of Object.entries(tree)) {
    const row = { category_id: idOf(name), name: called, status, updated_at: ago(day) };
    if (kept !== "above") await insert(db, "pricing_catalog_category_inputs", { ...row, last_stream_version: 1 });
    if (kept !== "alone")
      await insert(catalog, "catalog_categories", {
        ...row,
        key: name,
        parent_category_id: under === undefined ? null : idOf(under),
      });
  }
  // The listings that an activity is of have the cards 50 to 56.
  const cards: readonly (readonly string[])[] = [["singles-1", "pokemon"], ["singles-1"], [], ["boxes-2", "gone"]];
  for (const [n, of] of cards.entries())
    await insert(db, "pricing_catalog_item_inputs", {
      catalog_item_id: id("cat", 50 + n),
      title: words,
      status: "active",
      category_ids: `{${of.map(idOf).join(",")}}`,
      updated_at: ago(day),
    });
  for (const [n, [seller, currency, status]] of (
    [
      [accounts.owner, "USD", "active"],
      [accounts.owner, "EUR", "withdrawn"],
      [accounts.owner, "USD", "draft"],
      [accounts.stranger, "CAD", "active"],
    ] as const
  ).entries()) {
    const item = id("inv", 2_000 + n);
    await insert(db, "pricing_market_listing_inputs", {
      listing_id: id("lst", 2_000 + n),
      seller_account_id: seller,
      inventory_item_id: item,
      catalog_catalog_item_id: id("cat", 50),
      product_id: "near-mint",
      price_amount: "4.99",
      price_currency_code: currency,
      quantity_cap: 1,
      status,
      updated_at: ago(day),
    });
    // An owner knows no cost. That of another seller's stock is not theirs.
    await insert(db, "pricing_inventory_item_inputs", {
      item_id: item,
      seller_account_id: n === 0 ? accounts.recovery : seller,
      catalog_catalog_item_id: id("cat", 50),
      product_id: "near-mint",
      total_quantity: 1,
      acquisition_cost_amount: n === 0 || seller === accounts.stranger ? "1.25" : null,
      acquisition_cost_currency_code: "USD",
      updated_at: ago(day),
      last_stream_version: 1,
    });
  }
}

type Told = readonly Readonly<{ id: string; label: string; path: readonly string[] | null; listingCount: number }>[];

export async function authoring({ compare, at }: Bench) {
  const { native } = await compare.same("the categories", 200, at(categories, "owner"));
  const told = new Map(native.json<Told>().map((category) => [category.id, category]));
  for (const [name, label] of [
    ["singles-1", "Pokémon TCG Singles"],
    ["singles-2", "Magic: The Gathering SINGLES!"],
    ["boxes-1", "Pokémon TCG / English / Sealed / Booster Boxes"],
    ["boxes-3", "Magic: The Gathering booster boxes"],
    ["pins-1", "pins #2"],
    ["pins-5", "Pins #5"],
    ["🐉", "Magic: The Gathering Dice #1"],
    ["～", "Magic: The Gathering Dice #2"],
  ] as const) {
    const is = told.get(idOf(name))?.label;
    compare.note(`the label of ${name}`, is === label ? null : `is ${is}`);
  }
  const above = told.get(idOf("level-0"))?.path?.length;
  compare.note("the levels above a category", above === 16 ? null : `are ${above}`);
  const counts = ["singles-1", "pokemon", "boxes-2", "magic"].map((name) => told.get(idOf(name))?.listingCount);
  compare.note("the listings of a category", counts.join() === "5,4,1,0" ? null : `are ${counts.join()}`);
  for (const caller of ["viewer", "stranger", "recovery"] as const)
    await compare.same(`the categories of a ${caller}`, 200, at(categories, caller));
  await compare.same("the categories with a query", 200, at(`${categories}?a=1`, "owner"));

  for (const [caller, currencies, floor] of [
    ["owner", ["EUR", "USD"], "absolute"],
    ["stranger", ["CAD"], "cost-basis-plus-margin"],
    ["recovery", ["EUR", "usd", "USD"], "cost-basis-plus-margin"],
  ] as const) {
    const name = `what a ${caller} can make a policy of`;
    const { native } = await compare.same(name, 200, at(prerequisites, caller));
    const is = native.json<
      Readonly<{
        listingCurrencyCodes: readonly string[];
        editorDefaults: Readonly<{ currencyCode: string | null; floor: Readonly<{ mode: string }> }>;
        goalAdoption: readonly unknown[];
      }>
    >();
    const listed = is.listingCurrencyCodes.join();
    compare.note(name, listed === currencies.join() ? null : `has ${listed}`);
    const { mode } = is.editorDefaults.floor;
    compare.note(name, mode === floor ? null : `starts from ${mode}`);
    compare.note(name, is.goalAdoption.length > 0 ? null : "has no goals");
  }
  for (const query of ["policyId=x", "a", "a=", "&a=1"])
    await compare.same(`a part of it by ${query}`, 400, at(`${prerequisites}?${query}`, "owner"));
  for (const query of ["", "&"])
    await compare.same(`all of it by ?${query}`, 200, at(`${prerequisites}?${query}`, "owner"));
  // A value without a name is no query to the native host.
  const nameless = at(`${prerequisites}?=1`, "owner");
  await compare.alone("a value without a name", "typescript", nameless, "front", 400);
  await compare.alone("a value without a name", "native", nameless, "front", 200);
}

/** Catalog cannot be asked, or does not answer: every category keeps its bare name. */
export async function withoutCatalog({ compare, at, databases, hosts }: Bench) {
  const ask = at(categories, "owner");
  const isBare = async (when: string) => {
    const { native } = await compare.same(when, 200, ask);
    const isNamed = native.json<Told>().some(({ path }) => path !== null);
    compare.note(when, isNamed ? "has some paths" : null);
  };
  const rename = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "catalog").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  await rename("catalog_categories", "catalog_categories_away");
  await isBare("the categories without Catalog");
  await rename("catalog_categories_away", "catalog_categories");
  await compare.same("the categories with Catalog again", 200, ask);

  const holders = await Promise.all(sides.map((side) => databases.on(side, "catalog").connect()));
  try {
    for (const holder of holders) await holder.query("BEGIN; LOCK TABLE catalog_categories IN ACCESS EXCLUSIVE MODE");
    const began = Date.now();
    await isBare("the categories while Catalog does not answer");
    const waited = Date.now() - began;
    compare.note("the wait for Catalog", waited >= 2_000 && waited < 6_000 ? null : `is ${waited} ms`);
  } finally {
    for (const holder of holders) {
      await holder.query("ROLLBACK");
      holder.release();
    }
  }
  await compare.same("the categories once Catalog answers", 200, ask);
  const log = hosts.logs();
  for (const word of ["pricing.repricing-categories.ancestry-read-failed", "no answer in time"])
    compare.note("the log", log.includes(word) ? null : `does not hold ${word}`);
}
