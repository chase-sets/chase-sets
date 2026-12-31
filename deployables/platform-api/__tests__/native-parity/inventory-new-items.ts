import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { createHash } from "node:crypto";
import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import { holding, trap, until } from "./collections-failures";
import { readable, send, type Answer, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import { align, blocking, committing, inserted, waiting } from "./identity-attempts";
import { again, type Both } from "./inventory-adjustments";
import { locations } from "./inventory-fixtures";
import { count, finished, says } from "./inventory-locations";
import { all, places } from "./inventory-reads";
import { contextOf, decide, event, stockUp } from "./inventory-stock";
import { card, cards, raw } from "./inventory-words";

const created = "inventory.item.created";
const adjusted = "inventory.item.adjusted";

/** Where a listing's stock is sent from. None of it may be logged. */
export const unlogged = ["Maren at the counter", "Tidewell Row"] as const;
const [counter, lane] = unlogged;
const shop = {
  name: ` ${counter}`,
  line1: `4 ${lane}`,
  line2: " ",
  city: "Austin",
  state: "TX",
  postalCode: 78_701,
  country: "us",
};

const named = (n: number) => `5e0b9c14-7d2a-4b6f-8a37-${String(n).padStart(12, "0")}`;
let last = 0;
export const next = () => named((last += 1));

export type Body = Readonly<Record<string, unknown>>;
export type Sent = Readonly<{ attempt?: string; caller?: CallerName }>;
type Door = "front" | "back";
type AskOf = Ask | ((side: Side) => Ask);

/** A change of the seller's stock, with an attempt of its own unless one is given. */
export const sendTo =
  (path: string) =>
  ({ at }: Bench, body: unknown, { attempt = next(), caller = "owner" }: Sent = {}) =>
    at(path, caller, { method: "POST", body, headers: { "Inventory-Mutation-Attempt": attempt } });
export const add = sendTo(all);
const ensure = sendTo(`${all}/listing-stock/ensure`);

const main = id("loc", locations.main);
export const some = (rest: Body = {}): Body => ({
  catalogItemId: card(cards.plain),
  selectedOptions: [],
  storageLocationId: main,
  totalQuantity: 2,
  ...rest,
});
export const chosen = (form: string, company?: string, grade?: string) =>
  Object.entries({ form, company, grade }).flatMap(([dimensionId, optionId]) =>
    optionId === undefined ? [] : [{ dimensionId, optionId }],
  );
const ten = chosen("slab", "psa", "ten");
const slab = (rest: Body = {}) =>
  some({
    catalogItemId: card(cards.slabbed),
    selectedOptions: ten,
    totalQuantity: 1,
    certificationNumber: null,
    ...rest,
  });
const actual = (unitAmount: string, currencyCode = "USD") => ({ kind: "actual", currencyCode, unitAmount });
const paid = (acquisitionCostAmount: unknown, acquisitionCostCurrencyCode: unknown = "USD", rest: Body = {}) =>
  some({ acquisitionCostAmount, acquisitionCostCurrencyCode, ...rest });

const listed = (quantity: unknown, rest: Body = {}): Body => ({
  catalogItemId: card(cards.plain),
  selectedOptions: [],
  quantity,
  shipFromAddress: shop,
  ...rest,
});
const certified = { gradingCompany: "PSA", grade: " 10", conditionDescriptors: ["Sharp", " Centered ", "Sharp"] };
const listedSlab = (rest: Body = {}) =>
  listed(1, { catalogItemId: card(cards.slabbed), selectedOptions: ten, ...rest });

type Added = Readonly<{ id: string; version: number }>;
type Ensured = Readonly<{
  inventoryItemId: string;
  createdStorageLocation: boolean;
  createdInventoryItem: boolean;
  adjustedQuantityBy: number;
  snapshot: Readonly<{ totalQuantity: number; availableQuantity: number }>;
}>;

/** Adds an item on both sides, and says where it is on each. */
async function added(bench: Bench, name: string, ask: Ask, door: Door = "front") {
  const answers = await bench.compare.same(name, 201, ask, { door });
  says(bench, name, answers, '"version":1,"status":"created"');
  return answers;
}
const itemOf = (made: Both, side: Side) => made[side].json<Added>().id;
const listedAs = (made: Both, side: Side) => made[side].json<Ensured>().inventoryItemId;

/** Sees to a listing's stock on both sides, and looks at what was done for it and what there is then. */
async function seenTo(
  bench: Bench,
  name: string,
  ask: AskOf,
  [did, total, free]: readonly [did: "place" | "item" | number, total: number, free: number],
  door: Door = "front",
) {
  const answers = await bench.compare.same(name, 201, ask, { door });
  if (answers.native.status !== 201) return answers;
  const told = answers.native.json<Ensured>();
  const { totalQuantity, availableQuantity } = told.snapshot;
  const is = [
    told.createdStorageLocation ? "place" : told.createdInventoryItem ? "item" : told.adjustedQuantityBy,
    totalQuantity,
    availableQuantity,
  ];
  bench.compare.note(name, String(is) === String([did, total, free]) ? null : `is ${is}`);
  return answers;
}

export const everywhere = async ({ databases }: Bench, sql: string) => {
  for (const side of sides) await databases.on(side, "inventory").query(sql);
};
/** The places by their ids: the API orders them by name alone, and some have the same one by now. */
const byPlace = ({ text }: Answer) => {
  const page = JSON.parse(readable(text)) as { items: Readonly<{ storage_location_id: string }>[] };
  page.items.sort((left, right) => (left.storage_location_id < right.storage_location_id ? -1 : 1));
  return JSON.stringify(page);
};
/** Whoever has listing stock needs a new place for it. */
const moveOut = (bench: Bench) =>
  everywhere(bench, "UPDATE inventory_storage_locations SET name = 'Old stock' WHERE name = 'Listing stock'");

export const notAccepted = "inventory_mutation_refused";
const whole = "safe integer";
const inUse = (number: string) => `PSA certification number ${number} is already in your inventory.`;

/** One of the sides, where the TypeScript API answers something else. */
export async function apart(
  bench: Bench,
  name: string,
  ask: Ask,
  typescript: number,
  [status, word]: readonly [number, string],
) {
  await bench.compare.alone(name, "typescript", ask, "front", typescript);
  const { text } = await bench.compare.alone(name, "native", ask, "front", status);
  bench.compare.note(name, text.includes(word) ? null : `says ${text}`);
}

export async function refused(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const before = [await count(bench), await count(bench, "inventory_mutation_attempts")];
  const odd = { toString: 1 };
  const inDraft = { catalogItemId: card(cards.draft), selectedOptions: raw };
  const ofWhole = (selectedOptions: unknown) => some({ catalogItemId: card(cards.whole), selectedOptions });
  for (const [name, body, word, status = 400] of [
    ["a body that is no JSON", "{", notAccepted],
    ["a list", [], notAccepted],
    ["a field nobody knows", some({ accountId: accounts.owner }), notAccepted],
    ["a cost that is none", some({ receiptCost: null }), notAccepted],
    ["a number that is no text", slab({ certificationNumber: 5 }), notAccepted],
    ["options that are null", some({ selectedOptions: null }), notAccepted],
    ["options in no JSON", some({ selectedOptions: "[" }), notAccepted],
    ["options that say more", some({ selectedOptions: [{ ...raw[0], more: 1 }] }), notAccepted],
    ["no options", some({ selectedOptions: undefined }), "Inventory selected options must be an array."],
    ["an option without an id", ofWhole([{ dimensionId: "form" }]), "Inventory mutation text is required."],
    [
      "one choice twice",
      ofWhole([raw[0], { ...raw[0], dimensionId: " form" }]),
      "Duplicate selected option dimension.",
    ],
    ["an amount in no currency", paid("1", null), "must be supplied together"],
    ["a currency without an amount", paid(" "), "must be supplied together"],
    ["half a card", some({ totalQuantity: 0.5 }), whole],
    ["no number", some({ totalQuantity: "many" }), whole],
    ["less than nothing", some({ totalQuantity: -1 }), "Inventory mutation quantity is invalid."],
    ["nothing", some({ totalQuantity: 0 }), "Inventory items require a positive total quantity."],
    ["no word of how many", some({ totalQuantity: null }), "Inventory items require a positive total quantity."],
    ["more than an item holds", some({ totalQuantity: 2_147_483_648 }), "Inventory mutation quantity is invalid."],
    ["a day that is to come", some({ acquisitionOccurredAt: "2099-01-01T00:00:00Z" }), ""],
    ["a day nobody can read", some({ acquisitionOccurredAt: "yesterday" }), ""],
    ["a day that is no text", some({ acquisitionOccurredAt: 5 }), "must be a string instant"],
    ["a place nobody has", some({ storageLocationId: id("loc", 999) }), "Storage location not found."],
    ["no place", some({ storageLocationId: undefined }), ""],
    ["a place of another", some({ storageLocationId: id("loc", locations.ofStranger) }), "Storage location not found."],
    ["a place that was put away", some({ storageLocationId: id("loc", locations.left) }), "Archived storage locations"],
    ["a card nobody knows", some({ catalogItemId: card(999) }), "Catalog item not found."],
    ["a card with space around it", some({ catalogItemId: ` ${card(cards.plain)}` }), "Catalog item not found."],
    ["a card that is not active", some(inDraft), "may only reference active catalog items"],
    ["options a card does not have", some({ selectedOptions: raw }), "Selected options"],
    ["too few options", ofWhole([raw[0]]), "Selected options must include Condition."],
    ["another option", ofWhole([{ dimensionId: "form", optionId: "box" }]), "must use an allowed option for Form."],
    ["a raw card with a certificate", some({ certificationNumber: "1" }), "only allowed for graded inventory items"],
    ["a graded card nobody says a number of", slab({ certificationNumber: undefined }), "require graded card details"],
    ["a card that only sounds graded", slab({ selectedOptions: chosen("odd") }), "require graded card details"],
    ["a company without a name", slab({ selectedOptions: chosen("slab", "none", "ten") }), "Choose a grading company"],
    [
      "a graded card without a company",
      some({
        catalogItemId: card(cards.whole),
        certificationNumber: null,
        selectedOptions: [
          { dimensionId: "form", optionId: "slab" },
          { dimensionId: "grade", optionId: "ten" },
        ],
      }),
      "Choose a grading company",
    ],
    ["a currency nobody has", paid("1", "usd"), "uppercase three-letter code"],
    ["a currency with space around it", paid("1", " USD"), "uppercase three-letter code"],
    [
      "an amount that is not what it cost",
      paid("2", "USD", { receiptCost: actual("1") }),
      "what its dearest copy cost",
    ],
    ["an amount in another currency", paid("1", "USD", { receiptCost: actual("1", "EUR") }), "dearest copy cost"],
    ["an amount for nobody knows what", paid("1", "USD", { receiptCost: { kind: "unknown" } }), "dearest copy cost"],
    ["a card that has no text", some({ catalogItemId: odd }), "", 500],
    ["a place that has no text", some({ storageLocationId: odd }), "", 500],
    ["a card that cannot be looked for", some({ catalogItemId: "a\u0000b" }), "", 500],
  ] as readonly (readonly [string, unknown, string, number?])[]) {
    const title = `a new item with ${name}`;
    says(bench, title, await compare.same(title, status, add(bench, body)), word);
  }
  // The TypeScript API fails on them.
  for (const amount of ["much", "-1", "1.234"])
    await apart(bench, `a new item for ${amount}`, add(bench, paid(amount)), 500, [400, "Acquisition cost must be"]);

  const noAddress = "Ship-from address is required before creating listing stock.";
  for (const [name, body, word] of [
    ["a body that is no JSON", "{", notAccepted],
    ["a field nobody knows", listed(1, { totalQuantity: 1 }), notAccepted],
    ["options that are null", listed(1, { selectedOptions: null }), notAccepted],
    ["an address that says more", listed(1, { shipFromAddress: { ...shop, verification: null } }), notAccepted],
    ["a graded card that says more", listedSlab({ gradedCard: { ...certified, more: 1 } }), notAccepted],
    ["a graded card that is a list", listedSlab({ gradedCard: [] }), notAccepted],
    [
      "a graded card that is half",
      listedSlab({ gradedCard: { gradingCompany: "PSA" } }),
      "Graded card snapshot is invalid.",
    ],
    ["one choice twice", listed(1, { selectedOptions: [raw[0], raw[0]] }), "Duplicate selected option dimension."],
    ["nothing", listed(0), "Inventory mutation quantity is invalid."],
    ["no word of how many", listed(null), "Inventory mutation quantity is invalid."],
    ["half a card", listed("1.5"), whole],
    ["a card nobody knows", listed(1, { catalogItemId: card(999) }), "Catalog item not found."],
    ["a card that is not active", listed(1, inDraft), "Listing stock may only reference active catalog items."],
    ["options a card does not have", listed(1, { selectedOptions: raw }), "Selected options"],
    ["a raw card that is graded", listed(1, { gradedCard: certified }), "only allowed for graded listing stock"],
    [
      "another grade",
      listedSlab({ gradedCard: { ...certified, grade: "9" } }),
      "must name the selected grading company",
    ],
    ["a card that only sounds graded", listedSlab({ selectedOptions: chosen("odd") }), "require graded card details"],
    ["no address", listed(1, { shipFromAddress: null }), noAddress],
    ["an address without a street", listed(1, { shipFromAddress: { ...shop, line1: " " } }), noAddress],
  ] as const) {
    const title = `stock for a listing with ${name}`;
    says(bench, title, await compare.same(title, 400, ensure(bench, body)), word);
  }
  // Its place was made before that, and is not kept. So the answer names no event.
  const most = "stock for a listing with more than an item holds";
  const tooMuch = await compare.same(most, 400, ensure(bench, listed(2_147_483_648)));
  says(bench, most, tooMuch, "Inventory mutation quantity is invalid.");
  const isNamed = Object.keys(tooMuch.native.headers).some((name) => name.startsWith("chase-sets-commit"));
  compare.note(most, isNamed ? "names an event" : null);
  // The TypeScript API tells what went wrong inside.
  for (const [name, body, word] of [
    ["a card that has no text", listed(1, { catalogItemId: odd }), "Request failed."],
    ["an address that has no text", listed(1, { shipFromAddress: { ...shop, name: odd } }), "Request failed."],
  ] as const)
    await apart(bench, `stock for a listing with ${name}`, ensure(bench, body), 400, [400, word]);
  await apart(
    bench,
    "stock for a listing whose card cannot be looked for",
    ensure(bench, listed(1, { catalogItemId: "a\u0000b" })),
    400,
    [500, ""],
  );
  for (const [name, send] of [
    ["a new item", add(bench, some(), { attempt: "" })],
    ["stock for a listing", ensure(bench, listed(1), { attempt: "" })],
  ] as const) {
    const title = `${name} without a name`;
    says(bench, title, await compare.same(title, 400, send), notAccepted);
  }
  const torn = JSON.stringify(listed(1)).replace(lane, "\\ud800");
  const half = "stock for a listing with half a character";
  const { text } = await compare.alone(half, "native", ensure(bench, torn), "front", 400);
  compare.note(half, text.includes(notAccepted) ? null : `says ${text}`);
  const stored = [await count(bench), await count(bench, "inventory_mutation_attempts")];
  compare.note("refused items", String(stored) === String(before) ? null : `stored ${stored}, not ${before}`);
  await align(bench, "inventory");
}

export async function callers(bench: Bench) {
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const who = { caller: name as CallerName };
    const turned = refusal(caller, "inventory.manage");
    for (const [what, ask] of [
      ["an item", add(bench, some({ catalogItemId: card(999) }), who)],
      ["an item without a body", add(bench, "", who)],
      ["stock for a listing", ensure(bench, listed(1, { catalogItemId: card(999) }), who)],
      ["stock for a listing without a body", ensure(bench, "", who)],
    ] as const)
      await bench.compare.same(`${what} by ${name}`, turned ?? 400, ask);
  }
}

const at =
  ({ at: ask }: Bench, made: Both, more: Omit<Ask, "path"> = {}) =>
  (side: Side) =>
    ask(`${all}/${itemOf(made, side)}${more.method ? "/adjustments" : ""}`, "owner", more);

export async function newItems(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const day = (acquisitionOccurredAt: unknown) => some({ acquisitionOccurredAt });
  const cost = (receiptCost: Body, totalQuantity = 3) => some({ receiptCost, totalQuantity });
  let n = 0;
  const made: Both[] = [];
  for (const [name, body] of [
    ["two of a card", some()],
    ["three, as a text", some({ totalQuantity: " 3 " })],
    ["one, in a list", some({ totalQuantity: [1] })],
    ["as many as an item holds", some({ totalQuantity: 2_147_483_647 })],
    ["options in a text", some({ catalogItemId: card(cards.whole), selectedOptions: JSON.stringify(raw) })],
    ["options in another order", some({ catalogItemId: card(cards.whole), selectedOptions: [...raw].reverse() })],
    ["a raw card without a certificate", some({ certificationNumber: " " })],
    ["for what each cost", paid(" 12.5 ")],
    ["for nothing", paid(0)],
    ["for an amount in yen", paid("7", "JPY")],
    ["for an amount that is told as nothing", paid("", "")],
    ["for a cost of each", cost(actual("007.5"))],
    ["for a total", cost({ kind: "actual", currencyCode: "EUR", totalAmount: "10" })],
    [
      "for a total with an amount",
      paid("3.34", "USD", { ...cost({ kind: "actual", currencyCode: "USD", totalAmount: "10" }) }),
    ],
    ["for about a total", cost({ kind: "estimated", currencyCode: "USD", totalAmount: "100" }, 7)],
    ["for a part of the market", cost({ kind: "market-rate-v2", marketUnitAmount: "12.35" })],
    ["for nobody knows what", cost({ kind: "unknown" })],
    ["bought on a day", day("2026-02-01T10:00:00.120-05:30")],
    ["bought nobody knows when", day("")],
    ["a graded card without a number", slab()],
    ["a graded card with a number", slab({ certificationNumber: " \uff15 12\u00a0" })],
    ["a number that names no card", slab({ certificationNumber: "000" })],
    ["the number that names no card again", slab({ certificationNumber: "000" })],
    ["another grade", slab({ selectedOptions: chosen("slab", "psa", "nine"), certificationNumber: "513" })],
    ["in another place", some({ storageLocationId: id("loc", locations.bare) })],
  ] as const) {
    n += 1;
    const ask = add(bench, body);
    const title = `a new item: ${name}`;
    made.push(await added(bench, title, ask, n % 5 === 0 ? "back" : "front"));
    await again(bench, title, 201, ask, made.at(-1)!);
  }
  const [first, graded] = [made[0]!, made[20]!];
  const position = Number(
    (
      await bench.databases
        .on("native", "inventory")
        .query<{ last: string }>("SELECT max(global_position)::text AS last FROM event_store_events")
    ).rows[0]!.last,
  );
  const read = (side: Side) =>
    after(bench, at(bench, first)(side).path.replace("/api/inventory", ""), { inventory: position });
  await compare.same("the new item before the worker saw it", 503, read);

  // Its certificate is of one item in stock, whether the stock list shows it yet or not.
  const another = slab({ certificationNumber: "# 512" });
  const twice = "a card another new item has";
  says(bench, twice, await compare.same(twice, 400, add(bench, another)), "is already in your inventory.");
  await bench.sync();
  await compare.same("the new item once the worker saw it", 200, read);
  for (const [index, one] of made.entries()) await compare.same(`the new item ${index}`, 200, at(bench, one));
  says(bench, twice, await compare.same(`${twice}, in the list`, 400, add(bench, another)), inUse("# 512"));
  await compare.same("a card of the same number, of another seller", 400, add(bench, another, { caller: "stranger" }));
  const less = {
    method: "POST",
    body: { quantityDelta: -1, reason: "Sold" },
    headers: { "Inventory-Mutation-Attempt": next() },
  };
  await compare.same("the card is sold", 200, at(bench, graded, less));
  await bench.sync();
  await added(bench, "the card on a new item", add(bench, another));

  const attempt = next();
  const one = slab({ certificationNumber: "900", acquisitionCostAmount: "5", acquisitionCostCurrencyCode: "USD" });
  const kept = await added(bench, "an item with a name", add(bench, one, { attempt }));
  const conflicts = "conflicts with its accepted intent";
  for (const door of ["front", "back"] as const) {
    for (const [name, body, caller, word] of [
      ["for two", { ...one, totalQuantity: 2 }, "owner", conflicts],
      ["with another number", { ...one, certificationNumber: "901" }, "owner", conflicts],
      ["without a number", { ...one, certificationNumber: null }, "owner", conflicts],
      ["for another amount", { ...one, acquisitionCostAmount: "6" }, "owner", conflicts],
      ["with a cost", { ...one, receiptCost: actual("5") }, "owner", conflicts],
      ["in another place", { ...one, storageLocationId: id("loc", locations.side) }, "owner", conflicts],
      ["of another card", some(), "owner", conflicts],
      ["by a colleague", one, "manager", "Inventory mutation is not authorized."],
      ["by a stranger", one, "stranger", "Inventory mutation is not authorized."],
    ] as const) {
      const title = `the same attempt to add ${name}, ${door}`;
      const ask = add(bench, body, { attempt, caller });
      says(bench, title, await compare.same(title, 400, ask, { door }), word);
    }
    const forListing = `the same attempt for a listing, ${door}`;
    const other = ensure(bench, listed(1), { attempt });
    says(bench, forListing, await compare.same(forListing, 400, other, { door }), conflicts);
    const spaced = {
      ...one,
      certificationNumber: " 900",
      storageLocationId: `${main} `,
      selectedOptions: [...ten].reverse(),
      acquisitionCostAmount: "5.00",
      acquisitionOccurredAt: null,
    };
    await again(bench, `the same item in other words, ${door}`, 201, add(bench, spaced, { attempt }), kept);
  }
  await bench.sync();
  await compare.same("the stock with all that was added", 200, bench.at(`${all}?limit=250`, "owner"));
  await align(bench, "inventory");
}

/** An item that was named after its evidence as it was sent, space and all, is found again. */
async function underItsOldName(bench: Bench) {
  const { compare, databases } = bench;
  const tidy = {
    gradingCompany: "PSA",
    grade: "10",
    certificationNumber: "7803",
    population: null,
    conditionDescriptors: ["Sharp"],
  };
  const sent = { ...tidy, certificationNumber: " 7803" };
  // One of the same card in the same place says how either side names those.
  const beside = await compare.same("a card beside the old one", 201, ensure(bench, listedSlab()));
  const old = {} as Record<Side, string>;
  for (const side of sides) {
    const { snapshot } = beside[side].json<{ snapshot: Readonly<Record<string, unknown>> }>();
    const { catalogItemId, productId, selectedOptions, storageLocationId } = snapshot;
    const named = { accountId: accounts.owner, catalogItemId, productId, selectedOptions };
    const input = JSON.stringify({ ...named, gradedCard: sent, storageLocationId });
    old[side] = `inv_listing_stock_${createHash("sha256").update(input).digest("hex").slice(0, 24)}`;
    const payload = { itemId: old[side], ...named, gradedCard: tidy, storageLocationId, totalQuantity: 1 };
    const acquired = { acquisitionCostAmount: null, acquisitionCostCurrencyCode: null };
    await createPostgresEventStore({ pool: databases.on(side, "inventory") }).appendToStream({
      streamId: `inventory.item-${old[side]}`,
      expectedVersion: "no_stream",
      events: [event(created, { ...payload, ...acquired })],
      context: contextOf(accounts.owner),
    });
  }
  await bench.sync();
  for (const [name, gradedCard, right] of [
    ["an item under its old name", sent, [0, 1, 1]],
    // Only what is sent the same way leads to it, and a card is in stock once.
    ["an item under its old name, by other words", tidy, null],
  ] as const) {
    const ask = ensure(bench, listedSlab({ gradedCard }));
    if (!right) {
      says(bench, name, await compare.same(name, 400, ask), "is already in your inventory.");
      continue;
    }
    const answers = await seenTo(bench, name, ask, right);
    for (const side of sides)
      compare.note(`${name}, ${side}`, listedAs(answers, side) === old[side] ? null : `is ${listedAs(answers, side)}`);
  }
}

/** The stock behind a listing, which is made once and filled up. */
export async function forListings(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const first = ensure(bench, listed(3));
  const made = await seenTo(bench, "the first stock for a listing", first, ["place", 3, 3]);
  await again(bench, "the first stock for a listing", 201, first, made);
  const same = "the same stock before the worker saw it";
  says(bench, same, await compare.same(same, 400, ensure(bench, listed(3))), "has already been created");
  // A part that has a receipt of its own is not done twice.
  const parts = { attempt: next() };
  const nm = listed(2, { catalogItemId: card(cards.whole), selectedOptions: [...raw].reverse(), shipFromCode: " A1 " });
  await seenTo(bench, "stock of a card with options", ensure(bench, nm, parts), ["item", 2, 2]);
  await everywhere(
    bench,
    `DELETE FROM inventory_mutation_attempts
      WHERE attempt_key = encode(sha256(convert_to('${parts.attempt}' || chr(10), 'UTF8')), 'hex')`,
  );
  const before = await count(bench);
  await seenTo(bench, "stock whose parts alone have receipts", ensure(bench, nm, parts), ["item", 2, 2], "back");
  compare.note("stock whose parts alone have receipts", (await count(bench)) === before ? null : "stored events");

  await bench.sync();
  await compare.same("the places with the one for listings", 200, bench.at(places, "owner"), { told: byPlace });
  for (const [name, body, right] of [
    ["as much as there is", listed(3), [0, 3, 3]],
    ["less than there is", listed(1, { shipFromAddress: null }), [0, 3, 3]],
    ["more than there is", listed(5), [2, 5, 5]],
    ["more, as a text", listed(undefined, { quantityCap: " 6 " }), [1, 6, 6]],
  ] as const) {
    const title = `stock for a listing, ${name}`;
    const ask = ensure(bench, body);
    await again(bench, title, 201, ask, await seenTo(bench, title, ask, right));
  }
  const hold = (side: Side) =>
    bench.at(`${all}/${listedAs(made, side)}/holds`, "owner", {
      method: "POST",
      body: { quantity: 4, reason: "Kept" },
      headers: { "Inventory-Mutation-Attempt": named(9_001) },
    });
  await compare.same("some of it is set aside", 201, hold);
  await seenTo(bench, "as much as is free", ensure(bench, listed(2)), [0, 6, 2]);
  await seenTo(bench, "more than is free", ensure(bench, listed(3)), [1, 7, 3], "back");
  const most = "more than an item holds with what is kept";
  says(
    bench,
    most,
    await compare.same(most, 400, ensure(bench, listed(2_147_483_647))),
    "Inventory mutation quantity is invalid.",
  );

  const population = { populationAtGrade: 3, populationHigher: null, source: "PSA", asOf: "2026-12-01" };
  const conditionDescriptors = ["Sharp", "Centered"];
  const evidence = {
    gradingCompany: "PSA",
    grade: "10",
    conditionDescriptors,
    certificationNumber: "77 01",
    population,
  };
  const loose = { ...certified, certificationNumber: " 7802", population: { ...population, source: " PSA " } };
  for (const [name, body, right] of [
    ["a graded card", listedSlab(), ["item", 1, 1]],
    ["a graded card with its evidence", listedSlab({ gradedCard: evidence }), ["item", 1, 1]],
    ["a graded card with space around its evidence", listedSlab({ gradedCard: loose }), ["item", 1, 1]],
    [
      "a graded card without a number",
      listedSlab({ gradedCard: { gradingCompany: "PSA", grade: "10", conditionDescriptors: [] }, quantity: 2 }),
      [1, 2, 2],
    ],
  ] as const) {
    const title = `stock for a listing of ${name}`;
    const ask = ensure(bench, body);
    await again(bench, title, 201, ask, await seenTo(bench, title, ask, right));
    await bench.sync();
  }
  // However the space around it is, it is one card.
  for (const [name, of] of [
    ["without the space", { certificationNumber: "7802", population }],
    ["with other space", { certificationNumber: "7802 ", population: { ...population, asOf: " 2026-12-01" } }],
  ] as const) {
    const gradedCard = { ...certified, conditionDescriptors: ["Sharp", "Centered"], ...of };
    await seenTo(bench, `the same evidence ${name}`, ensure(bench, listedSlab({ gradedCard })), [0, 1, 1]);
  }
  await underItsOldName(bench);
  const other = "stock for a listing of a card another item has";
  const without = listedSlab({ gradedCard: { ...evidence, conditionDescriptors: conditionDescriptors.slice(1) } });
  says(bench, other, await compare.same(other, 400, ensure(bench, without)), "is already in your inventory.");
  await seenTo(bench, "the same card again", ensure(bench, listedSlab({ gradedCard: evidence })), [0, 1, 1]);

  const attempt = next();
  const kept = await seenTo(bench, "stock with a name", ensure(bench, listed(4), { attempt }), [1, 8, 4]);
  for (const door of ["front", "back"] as const) {
    for (const [name, body, caller, word] of [
      ["for more", listed(5), "owner", "conflicts with its accepted intent"],
      ["for another card", { ...nm, quantity: 4 }, "owner", "conflicts with its accepted intent"],
      ["from elsewhere", listed(4, { shipFromAddress: null }), "owner", "conflicts with its accepted intent"],
      ["by a colleague", listed(4), "manager", "Inventory mutation is not authorized."],
    ] as const) {
      const title = `the same attempt for stock ${name}, ${door}`;
      says(bench, title, await compare.same(title, 400, ensure(bench, body, { attempt, caller }), { door }), word);
    }
    const spaced = listed("4", { shipFromCode: "", shipFromAddress: { ...shop, name: counter, country: "US " } });
    await again(bench, `the same stock in other words, ${door}`, 201, ensure(bench, spaced, { attempt }), kept);
  }
  await seenTo(bench, "stock of another seller", ensure(bench, listed(1), { caller: "stranger" }), ["place", 1, 1]);
  await bench.sync();
  await compare.same("the stock with that of listings", 200, bench.at(`${all}?limit=250`, "owner"));
  await align(bench, "inventory");
}

const damages = [
  [
    "that was never finished",
    "status = 'accepted', result = NULL, result_hash = NULL, completed_at = NULL",
    "reconciliation",
  ],
  ["with another result", "result = result || '{\"version\": 9}'", "reconciliation"],
  ["of another intent", "intent_hash = repeat('a', 64)", "accepted intent"],
  ["of another kind", "family = 'item-adjust'", "accepted intent"],
  ["asked for by another", `requesting_account_id = '${accounts.stranger}'`, "not authorized"],
] as const;

export const damaged = (bench: Bench) =>
  damagedOf(bench, [
    ["a new item", add, some()],
    ["stock for a listing", ensure, listed(1)],
  ]);

type Change = readonly [what: string, send: ReturnType<typeof sendTo>, body: Body];

/** What is told of changes whose receipts do not say what they should. */
export async function damagedOf(bench: Bench, changes: readonly Change[]) {
  await stockUp(bench);
  const { compare } = bench;
  for (const [what, send, body] of changes) {
    const attempt = next();
    const ask = send(bench, body, { attempt });
    const first = await compare.same(`${what} with a receipt`, 201, ask);
    const key = `attempt_key = encode(sha256(convert_to('${attempt}' || chr(10), 'UTF8')), 'hex')`;
    await everywhere(bench, `CREATE TABLE receipt_as_it_was AS SELECT * FROM inventory_mutation_attempts WHERE ${key}`);
    for (const [name, set, word] of damages) {
      await everywhere(bench, `UPDATE inventory_mutation_attempts SET ${set} WHERE ${key}`);
      for (const door of ["front", "back"] as const) {
        const title = `${what} with a receipt ${name}, ${door}`;
        says(bench, title, await compare.same(title, 400, ask, { door }), word);
      }
      await everywhere(
        bench,
        `DELETE FROM inventory_mutation_attempts WHERE ${key}; INSERT INTO inventory_mutation_attempts SELECT * FROM receipt_as_it_was`,
      );
    }
    await everywhere(bench, "DROP TABLE receipt_as_it_was");
    await again(bench, `${what} with its receipt as it was`, 201, ask, first);
  }
  await bench.sync();
}

/** The stock the plain card's listing has now, by asking for one of it. */
async function standing(bench: Bench) {
  const made = await bench.compare.same("the stock there is for a listing", 201, ensure(bench, listed(1)));
  const { totalQuantity, availableQuantity } = made.native.json<Ensured>().snapshot;
  return { made, total: totalQuantity, free: availableQuantity };
}

export async function heldUp(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const { made, ...now } = await standing(bench);
  const streamOf = (side: Side) => `inventory.item-${listedAs(made, side)}`;
  const receipts = (client: PgPoolClient) =>
    client.query("LOCK TABLE inventory_mutation_attempts IN ACCESS EXCLUSIVE MODE");
  const row = (client: PgPoolClient, side: Side) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamOf(side)]);
  const late = async (title: string, ask: Ask) => {
    const { text } = await compare.alone(`${title}, for long`, "native", ask, "front", 409);
    compare.note(`${title}, for long`, text.includes('"code":"conflict"') ? null : `says ${text}`);
  };
  const more = () => {
    now.total += 1;
    now.free += 1;
    return [ensure(bench, listed(now.free)), [1, now.total, now.free]] as const;
  };
  const one = add(bench, some());
  await blocking(bench, receipts, () => late("a new item whose receipt is held", one), "inventory");
  await blocking(
    bench,
    receipts,
    async (release) => {
      const asked = added(bench, "a new item whose receipt is held, for a moment", one);
      await waiting(bench, "inventory");
      await release();
      await asked;
    },
    "inventory",
  );
  for (const [name, hold] of [
    ["stock whose receipt is held", receipts],
    ["stock whose item is held", row],
  ] as const) {
    const [ask, right] = more();
    await blocking(bench, hold, () => late(name, ask), "inventory");
    await blocking(
      bench,
      hold,
      async (release) => {
        const asked = seenTo(bench, `${name}, for a moment`, ask, right);
        await waiting(bench, "inventory");
        await release();
        await asked;
      },
      "inventory",
    );
  }

  // Somebody else is first, and the same is asked for again.
  const versions = await Promise.all(
    sides.map(async (side) => {
      const sql = "SELECT current_version::int AS version FROM event_store_streams WHERE stream_id = $1";
      return (await databases.on(side, "inventory").query<{ version: number }>(sql, [streamOf(side)])).rows[0]!.version;
    }),
  );
  const another = (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, "inventory") }).appendToStreamsInTransaction(client, [
      {
        streamId: streamOf(side),
        expectedVersion: versions[sides.indexOf(side)]!,
        context: contextOf(accounts.owner),
        events: [event(adjusted, { itemId: listedAs(made, side), quantityDelta: 1, reason: "Counted" })],
      },
    ]);
  const title = "stock somebody else changes first";
  const ask = ensure(bench, listed(now.free + 3));
  await blocking(
    bench,
    another,
    async (release) => {
      const asked = compare.ask(ask);
      await waiting(bench, "inventory");
      await release();
      const { typescript, native } = await asked;
      const told = [typescript.status, native.status];
      compare.note(title, String(told) === "400,409" ? null : `answered ${told}: ${typescript.text} | ${native.text}`);
    },
    "inventory",
  );
  await align(bench, "inventory");
  await seenTo(bench, `${title}, again`, ask, [2, now.total + 3, now.free + 3]);
}

/** Requests of Marketplace's that rest on the stock of a listing are settled before it is filled up. */
export async function decided(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const { made, ...now } = await standing(bench);
  const both = (request: string) =>
    Promise.all(sides.map((side) => decide(bench, side, listedAs(made, side), request)));
  const aborted = async (request: string) => {
    for (const side of sides) {
      const { rows } = await databases
        .on(side, "marketplace")
        .query<{ status: string }>("SELECT status FROM event_request_terminals WHERE request_id = $1", [request]);
      compare.note(`${request} of ${side}`, rows[0]?.status === "ABORTED" ? null : `is ${rows[0]?.status}`);
    }
  };
  const known = "a request before a listing's stock is filled up";
  for (const open of await both(known)) await open();
  await seenTo(bench, `stock after ${known}`, ensure(bench, listed(now.free + 1)), [1, now.total + 1, now.free + 1]);
  await aborted(known);

  const lost = "a request on a listing's stock nobody can say the end of";
  const opening = await both(lost);
  const ask = ensure(bench, listed(now.free + 2));
  await apart(bench, `stock after ${lost}`, ask, 400, [409, '"code":"conflict"']);
  for (const open of opening) await open();
  await seenTo(bench, `stock once ${lost} was found`, ask, [1, now.total + 2, now.free + 2]);
  await aborted(lost);
  await align(bench, "inventory");
}

/** The host dies before or while an item is stored, and the same is asked for again. */
export async function failures(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const native = databases.on("native", "inventory");
  const { free } = await standing(bench);
  for (const [word, ask, write, isStored, failed, isNewPlace] of [
    ["a new item at its event", add(bench, some()), inserted(created), false, 500, false],
    ["a new item at its receipt", add(bench, some()), finished, false, 500, false],
    ["a new item at its commit", add(bench, some()), committing(created), true, 500, false],
    ["more stock at its commit", ensure(bench, listed(free + 1)), committing(adjusted), true, 400, false],
    ["listing stock between its parts", ensure(bench, listed(2)), inserted(created), false, 400, true],
    ["listing stock at the commit of its parts", ensure(bench, listed(2)), committing(created), true, 400, true],
  ] as const) {
    if (isNewPlace) await moveOut(bench);
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", "inventory"), true, write));
    await compare.alone(`${word}, on the other side`, "typescript", ask, "front", isStored ? 201 : failed);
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

export const crowd = 12;

/** Every item has all of its events, and as many as its head says. */
export async function noGaps(bench: Bench) {
  const gaps = await count(
    bench,
    `(SELECT stream_id FROM event_store_events WHERE stream_id LIKE 'inventory.item-%' GROUP BY stream_id
        HAVING max(stream_version) <> count(*)
          OR max(stream_version) <> (SELECT current_version FROM event_store_streams s
              WHERE s.stream_id = event_store_events.stream_id)) AS gaps`,
  );
  bench.compare.note("gaps in a stream", gaps === 0 ? null : `${gaps}`);
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const many = (ask: () => Ask) => Array.from({ length: crowd }, ask);
  const race = async (name: string, asks: readonly Ask[]) => {
    const before = await count(bench);
    const answers = await atOnce(bench, name, [201, 400, 409], asks);
    return { told: answers.filter(({ status }) => status === 201), stored: (await count(bench)) - before };
  };
  const one = add(bench, some());
  const same = await race(
    "one item many times",
    many(() => one),
  );
  must("one item many times: events", same.stored, 1);
  must("one item many times: answers", new Set(same.told.map(({ text }) => text)).size, 1);
  for (let round = 0; round < 3; round += 1) {
    const body = slab({ certificationNumber: `8800${round}1` });
    const { told, stored } = await race(
      "one certificate on many items",
      many(() => add(bench, body)),
    );
    must("one certificate on many items: items", told.length, 1);
    must("one certificate on many items: events", stored, 1);
  }

  await moveOut(bench);
  await compare.alone("a place for the race", "native", ensure(bench, listed(1)), "front", 201);
  await bench.sync();
  const wanted = 6;
  const filled = await race(
    "one listing's stock many times",
    many(() => ensure(bench, listed(wanted))),
  );
  compare.note("one listing's stock many times", filled.told.length > 0 ? null : "nobody was first");
  must("one listing's stock many times: events", filled.stored, 1);
  for (const { text } of filled.told) {
    const { snapshot } = JSON.parse(text) as Ensured;
    must("one listing's stock many times: stock", snapshot.availableQuantity, wanted);
  }
  await noGaps(bench);
}
