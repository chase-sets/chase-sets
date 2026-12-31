import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, insert, refusal, type CallerName } from "./callers";
import {
  added as lineAdded,
  carts,
  claimed as claimedBy,
  lineId,
  listingId,
  noted,
  toAdd,
} from "./checkout-cart-fixtures";
import { cart, guestCart } from "./checkout-reads";
import { readable, type Answer, type Answers, type Ask, type Door } from "./compare";
import { sides, type Side } from "./databases";
import { committing, inserted } from "./identity-attempts";
import { strike } from "./collections-failures";
import { ago, day } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** Items a cart can be of, besides the one `toAdd` names. */
export const items = { card: id("cat", 201), draft: id("cat", 202), odd: id("cat", 203) } as const;

/** The dimensions in the order of the Catalog, which is not that of their names. */
const dimensions = ["dim_form", "Dim_condition", "dim_grade"] as const;
const when = (optionId: string) => [{ dimensionId: "dim_form", optionIds: [optionId] }];
const dimension = (dimensionId: string, appliesWhen: unknown, options: readonly string[], required = true) => ({
  dimensionId,
  dimensionName: `Name of ${dimensionId}`,
  valueKind: "categorical",
  required,
  appliesWhen,
  allowedOptions: options.map((optionId, displayOrder) => ({
    optionId,
    code: optionId,
    label: optionId === "played" ? " " : ` “${optionId}” é`,
    displayOrder,
    numericValue: null,
  })),
});
const schema = {
  canonicalDimensionOrder: dimensions.map((dimensionId, displayOrder) => ({ dimensionId, displayOrder })),
  dimensions: [
    dimension("dim_grade", when("graded"), ["ten", "nine"]),
    dimension("Dim_condition", when("raw"), ["mint", "played"], false),
    dimension("dim_form", [], ["raw", "graded"]),
  ],
};

/** Puts the items there, on both sides. */
export async function stock({ databases }: Bench) {
  for (const side of sides)
    for (const [catalog_item_id, status, product_schema] of [
      [items.card, "active", schema],
      [items.draft, "draft", null],
      [items.odd, "active", { canonicalDimensionOrder: [{}], dimensions: [{ dimensionId: 5 }] }],
    ] as const)
      await insert(databases.on(side, "checkout"), "checkout_catalog_items", {
        catalog_item_id,
        title: ` Glurak “${status}” 🐉 `,
        subtitle: " ",
        language_code: "de",
        status,
        product_schema,
        updated_at: ago(day),
      });
}

/** The product of the card with these options, and what a caller chose for it. */
export const chosen = (options: Readonly<Record<string, string>>) => ({
  catalogItemId: items.card,
  productId: `${items.card}::${dimensions.map((name) => `${name}:${options[name] ?? "-"}`).join("|")}`,
  selectedOptions: Object.entries(options).map(([dimensionId, optionId]) => ({ dimensionId, optionId })),
});
export const raw = chosen({ dim_form: "raw" });
export const mint = chosen({ dim_form: "raw", Dim_condition: "mint" });

/** A Listing as somebody saw it when it was chosen. */
const seen = (change: Row = {}) => ({
  lockedListingId: listingId(101),
  selectedListingSnapshot: {
    listingId: ` ${listingId(101)} `,
    sellerAccountId: id("acc", 81),
    sellerDisplayName: " “One” ",
    sellerSlug: "",
    priceAmount: "5",
    priceCurrencyCode: " usd ",
    listingStreamVersion: 2,
    ...change,
  },
});
/** What a line may not say of a Listing, whether it is added or changed. */
const refusedWishes: readonly (readonly [name: string, change: Row])[] = [
  ["another Listing than was seen", { ...seen(), lockedListingId: listingId(102) }],
  ["a Listing seen and not locked", { ...seen(), lockedListingId: null }],
  ["a price that is no amount", seen({ priceAmount: "5,00" })],
  ["a price with a third of a cent", seen({ priceAmount: "5.001" })],
  ["a price of nothing", seen({ priceAmount: 0 })],
  ["a price without its currency", seen({ priceCurrencyCode: " " })],
  ["a currency without its price", seen({ priceAmount: null })],
  ["a currency with a number", seen({ priceCurrencyCode: "us1" })],
  ["a price without its version", seen({ listingStreamVersion: null })],
  ["a price with half a version", seen({ listingStreamVersion: 1.5 })],
  ["a Listing from nowhere", seen({ source: " " })],
];
/** What it may say of one. */
const wishes: readonly (readonly [name: string, change: Row])[] = [
  ["a Listing", { lockedListingId: ` ${listingId(101)}` }],
  ["a Listing and what was seen", { ...seen(), fulfillmentMode: "optimize" }],
  ["a Listing seen without a price", seen({ priceAmount: "", priceCurrencyCode: null, listingStreamVersion: "0x2" })],
  ["a Listing from a place of its own", seen({ source: "elsewhere", priceAmount: 7.5, sellerAccountId: 5 })],
  ["what was seen without an id", { selectedListingSnapshot: { priceAmount: "x" } }],
  ["a seller", { sellerPreferenceId: " slr_é " }],
  ["a seller of spaces", { sellerPreferenceId: " \n" }],
  ["a mode nobody knows", { fulfillmentMode: "Locked-listing" }],
];

export const odd = { toString: 1, valueOf: 1 };
/** Whose cart nothing is ever added to. */
const refusing = "anon_refused";
/** What nobody can add to a cart or to a Sell List: refused as a line. */
export const refusedProducts: readonly (readonly [name: string, change: Row])[] = [
  ["nothing", { catalogItemId: undefined, productId: undefined }],
  ["no such item", { catalogItemId: id("cat", 299) }],
  ["an item with a space", { catalogItemId: ` ${toAdd.catalogItemId}` }],
  ["a draft", { catalogItemId: items.draft, productId: `${items.draft}::` }],
  ["no product", { productId: null }],
  ["another product of the item", { ...mint, productId: raw.productId }],
  ["a card without its options", { ...raw, selectedOptions: undefined }],
  ["an option nobody knows", chosen({ dim_form: "raw", Dim_condition: "none" })],
  ["an option of what does not apply", chosen({ dim_form: "raw", dim_grade: "ten" })],
  ["too few options", chosen({ dim_form: "graded" })],
  ["an option without its dimension", { ...raw, selectedOptions: [{ dimensionId: " ", optionId: "raw" }] }],
  ["a dimension without its option", { ...raw, selectedOptions: [{ dimensionId: "dim_form", optionId: null }] }],
  ["options for an item without any", { selectedOptions: raw.selectedOptions }],
  ["an option twice for an item without any", { selectedOptions: [...raw.selectedOptions, ...raw.selectedOptions] }],
  [
    "a dimension twice",
    { ...raw, selectedOptions: [...raw.selectedOptions, { dimensionId: "dim_form", optionId: "graded" }] },
  ],
  ["none of it", { quantity: 0 }],
  ["less than none", { quantity: -1 }],
  ["half of one", { quantity: 1.5 }],
  ["one more than a line may have", { quantity: 2_147_483_648 }],
  ["a very large quantity", { quantity: 1e21 }],
  ["a quantity that is a word", { quantity: "one" }],
  ["no quantity", { quantity: undefined }],
  ["null of it", { quantity: null }],
];
const refusedAdds: typeof refusedProducts = [
  ...refusedProducts,
  ...refusedWishes,
  ["its buyer's own Listing", seen({ sellerAccountId: refusing })],
];
/** What fails, because it cannot become a text or a number. */
const failingAdds: readonly (readonly [name: string, change: Row])[] = [
  ["an item that is no text", { catalogItemId: odd }],
  ["a product that is no text", { productId: odd }],
  ["an option that is no text", { selectedOptions: [{ dimensionId: "dim_form", optionId: odd }] }],
  ["a quantity that is no number", { quantity: odd }],
  ["a Listing that is no text", { lockedListingId: odd }],
  ["a seller that is no text", { sellerPreferenceId: odd }],
  ["a price that is no text", seen({ priceAmount: odd })],
];
/** What can be added, each to a cart of its own. */
const goodAdds: readonly (readonly [name: string, change: Row])[] = [
  ["a card", {}],
  ["a Listing without its id", { fulfillmentMode: "locked-listing" }],
  ["words nobody asked for", { itemTitle: "Not the Catalog's", itemImageUrl: "x", lineId: lineId(1) }],
  ["a card with its options", mint],
  ["a card without the one that may be missing", raw],
  ["an option without a name", chosen({ dim_form: "raw", Dim_condition: "played" })],
  ["a grade", chosen({ dim_grade: "nine", dim_form: "graded" })],
  [
    "options with spaces and more",
    {
      ...raw,
      productId: `\ufeff${raw.productId} `,
      selectedOptions: [
        null,
        5,
        "dim_form",
        { dimensionId: "dim_form" },
        { dimensionId: " dim_form ", optionId: ["raw"] },
      ],
    },
  ],
  ["a quantity in a text", { quantity: " 0x10 " }],
  ["a quantity that is true", { quantity: true }],
  ["half as much as a line may have", { quantity: 1_073_741_823 }],
  ...wishes,
];

export const attempt = (word: string) => `attempt_${word}`.padEnd(24, "-");
let attempts = 0;
/** An id nobody has used. */
export const another = () => attempt(`n${(attempts += 1)}`);

let addresses = 0;
type Headers = Readonly<Record<string, string>>;
/** The headers of the owner of a cart without an account, each time at an address of its own. */
const by = (owner: string, address = `parity-${(addresses += 1)}`): Headers => ({
  "x-checkout-anonymous-cart-id": owner,
  "x-forwarded-for": address,
});
export const post = (
  { at }: Bench,
  path: string,
  body?: unknown,
  caller: CallerName = "owner",
  headers: Headers = {},
): Ask => at(path, caller, { method: "POST", body, headers });
/** A change of a guest's cart. */
const guests = (bench: Bench, owner: string, path: string, body: unknown, caller: CallerName = "nobody") =>
  post(bench, `${guestCart}${path}`, body, caller, by(owner));

export type Told = Readonly<{
  id: string;
  version: number;
  attempt: Readonly<{ ownerStatus: string; requestHash: string; vector: readonly Readonly<{ lineId: string }>[] }>;
}>;
/** The line that one side named at a place of its answer. */
export const lineOf =
  (answers: Answers, at = 0) =>
  (side: Side) =>
    answers[side].json<Told>().attempt.vector[at]!.lineId;

export const count = async ({ databases }: Bench, where: string, side: Side = "native") =>
  Number(
    (
      await databases
        .on(side, "checkout")
        .query<{ count: string }>(`SELECT count(*) FROM event_store_events WHERE ${where}`)
    ).rows[0]!.count,
  );
const ofCart = (owner: string) => `stream_id = 'checkout.cart-${owner}'`;
export const expected = ({ compare }: Bench, name: string, found: unknown, right: unknown) =>
  compare.note(name, found === right ? null : `${String(found)}, not ${String(right)}`);

/** The table says the owner has claimed these, and their events do not. Only a fixture says that. */
export async function forgetOddClaims({ databases }: Bench) {
  for (const side of sides)
    await databases
      .on(side, "checkout")
      .query("DELETE FROM checkout_cart_claims WHERE source_owner_key = ANY ($1)", [
        [carts.ofAnother, carts.onlyNoted],
      ]);
}

/** Every kind of caller on every change. */
export async function writers(bench: Bench) {
  await stock(bench);
  const removal = post(bench, `${cart}/${lineId(999)}/remove`, { attemptId: another() });
  await bench.compare.same("a line removed beside a cart of another", 400, removal);
  await forgetOddClaims(bench);
  const line = lineId(999);
  const one = { ...toAdd, attemptId: attempt("callers") };
  // A guest changes no cart of an account.
  const { "checkout guest": guest, ...callers } = bench.fixture.callers;
  const some = { ...bench, fixture: { ...bench.fixture, callers: callers as Bench["fixture"]["callers"] } };
  await everyCaller(some, "a caller", [
    ["POST", cart, 400],
    // Each account's callers send the same, so all but the first are told what became of it.
    ["POST", cart, 201, { body: one }],
    ["POST", `${cart}/bulk`, 400],
    ["POST", `${cart}/commands`, 400],
    ["POST", `${cart}/${line}/quantity`, 409, { body: { quantity: 1, attemptId: attempt("callers") } }],
    ["POST", `${cart}/${line}/fulfillment`, 409, { body: { attemptId: attempt("callers") } }],
    ["POST", `${cart}/${line}/remove`, 200, { body: { attemptId: attempt("callers") } }],
    ["POST", `${cart}/line/remove`, 400],
    ...["", "/bulk", "/commands", `/${line}/quantity`, `/${line}/fulfillment`, `/${line}/remove`].map(
      (path) => ["POST", `${guestCart}${path}`, 400, { needs: "nothing" }] as const,
    ),
  ]);
  expected(bench, "a guest", guest.may?.join(), "guest-checkout.manage");
  for (const path of ["", "/bulk", "/commands", `/${line}/quantity`, `/${line}/fulfillment`, `/${line}/remove`])
    await bench.compare.same(
      `${path} of an account, by a guest`,
      403,
      post(bench, `${cart}${path}`, one, "checkout guest"),
    );
  for (const caller of ["nobody", "owner", "stranger", "checkout guest", "expired session", "agent"] as const)
    await bench.compare.same(`a guest's cart, by ${caller}`, 201, guests(bench, "anon_by-callers", "", one, caller));
  for (const owner of ["", "acc_1", accounts.owner, "ANON_1", "line_1", "anon_", "anon_ 1"])
    await bench.compare.same(`the cart of ${owner}`, 400, guests(bench, owner, "", one));
  await bench.compare.same("a cart in spaces", 201, guests(bench, "\t anon_by-callers ", "", one));
}

/** A cart, but for what is hashed of its lines, whose ids each side minted. */
const told = ({ text }: Answer) =>
  readable(text)
    .replaceAll(/\b(cfg|cr)_[0-9a-z]+\b/gu, "$1_")
    .replaceAll(/\bCSG-[0-9A-Z]+\b/gu, "CSG-");

/** Lines that are added, once by whoever asks once more. */
export async function added(bench: Bench) {
  const { compare } = bench;
  const line = (change: Row = {}) => ({ ...toAdd, attemptId: another(), ...change });
  for (const [name, body] of [
    ["no body", ""],
    ["no JSON", "{"],
    ["null", "null"],
    ["a list", [line()]],
    ["a text", '"x"'],
  ] as const)
    await compare.same(`a line of ${name}`, 400, post(bench, cart, body));
  for (const [name, attemptId] of [
    ["is not there", undefined],
    ["is null", null],
    ["is too short", "x".repeat(21)],
    ["is too long", "x".repeat(129)],
    ["has a space", ` ${"x".repeat(30)}`],
    ["has a letter of elsewhere", `${"x".repeat(30)}é`],
    ["is a number", 5],
    ["is no text", odd],
  ] as const)
    await compare.same(`an attempt that ${name}`, 400, post(bench, cart, line({ attemptId })));
  for (const [status, adds] of [
    [400, refusedAdds],
    [500, failingAdds],
  ] as const)
    for (const [name, change] of adds) {
      const body = line(change);
      for (const door of ["front", "back", "front"] as const)
        await compare.same(`${name} in a cart, by ${door}`, status, guests(bench, refusing, "", body), { door });
    }
  await compare.same("an item nobody can read", 400, guests(bench, refusing, "", line({ catalogItemId: items.odd })));
  await compare.same(
    "an account's own Listing",
    400,
    post(bench, cart, line(seen({ sellerAccountId: accounts.owner }))),
  );
  expected(bench, "refused lines", await count(bench, ofCart(refusing)), 0);

  for (const [n, [name, change]] of goodAdds.entries()) {
    const owner = `anon_good-${n}`;
    const body = line(change);
    // What one host stored is what the other answers from.
    const doors: readonly Door[] = n % 2 ? ["front", "back", "front"] : ["back", "front", "back"];
    for (const door of doors)
      await compare.same(`${name} in a cart, by ${door}`, 201, guests(bench, owner, "", body), { door });
    const again = await compare.same(
      `${name} once more`,
      201,
      guests(bench, owner, "", { ...body, attemptId: another() }),
    );
    expected(bench, `${name}: its version`, again.native.json<Told>().version, 2);
    expected(bench, `${name}: its events`, await count(bench, ofCart(owner)), 2);
  }

  const own = line({ attemptId: attempt("known"), note: { b: [1.0, "é\u2028"], a: null } });
  const first = lineOf(await compare.same("an attempt", 201, post(bench, cart, own)))("native");
  const again = async (name: string, status: number, change: Row, caller?: CallerName) => {
    const { native } = await compare.same(name, status, post(bench, cart, { ...own, ...change }, caller));
    if (status === 201) expected(bench, name, lineOf({ typescript: native, native })("native"), first);
  };
  await again("the attempt in another order", 201, { note: { a: null, b: [1, "é\u2028"] } });
  await again("the attempt by another member", 201, {}, "viewer");
  await again("the attempt with more in it", 409, { more: 1 });
  await again("the attempt for two", 409, { quantity: 2 });
  await compare.same("the attempt by a stranger", 201, post(bench, cart, own, "stranger"));
  await compare.same("the attempt at a guest's", 201, guests(bench, "anon_known", "", own));
  // Another kind of change has ids of its own.
  await compare.same(
    "the attempt for many",
    200,
    post(bench, `${cart}/bulk`, { attemptId: own.attemptId, lines: [own] }),
  );
  await bench.sync();
  await compare.same("the cart with these lines", 200, bench.at(cart, "owner"), { told });
  for (const n of goodAdds.keys())
    await compare.same(`the guest's cart ${n}`, 200, bench.at(guestCart, "nobody", { headers: by(`anon_good-${n}`) }), {
      told,
    });
}

/** Lines that are changed: counted, sold in another way, and removed. */
export async function changed(bench: Bench) {
  const { compare, sync } = bench;
  const owner = "anon_changes";
  const add = (change: Row = {}) => ({ type: "add", ...toAdd, ...change });
  const made = await compare.same(
    "lines to change",
    200,
    guests(bench, owner, "/commands", {
      attemptId: another(),
      commands: [add(), add(mint), add({ sellerPreferenceId: "slr_1" }), add(), add({ quantity: 0 })],
    }),
  );
  const [one, two, three] = [lineOf(made), lineOf(made, 1), lineOf(made, 2)];
  const change = (line: (side: Side) => string, verb: string, body: Row) => (side: Side) =>
    guests(bench, owner, `/${line(side)}/${verb}`, body);
  const step = async (
    name: string,
    status: number,
    line: (side: Side) => string,
    verb: string,
    own: Row = {},
    version?: number,
  ) => {
    const body = { attemptId: another(), ...own };
    let last: Answer | undefined;
    for (const door of (attempts % 2 ? ["front", "back"] : ["back", "front"]) as readonly Door[])
      last = (await compare.same(`${name}, by ${door}`, status, change(line, verb, body), { door })).native;
    if (version !== undefined) expected(bench, name, last!.json<Told>().version, version);
  };
  await step("counted", 200, one, "quantity", { quantity: 7 }, 6);
  await step("counted in a text", 200, one, "quantity", { quantity: "8" }, 7);
  await step("counted as it is", 200, one, "quantity", { quantity: 8 }, 8);
  await step("counted as much as a line may have", 200, one, "quantity", { quantity: 2_147_483_647 }, 9);
  for (const quantity of [0, -1, 1.5, 2_147_483_648, "x", null, undefined, {}, []])
    await step(`counted as ${JSON.stringify(quantity)}`, 400, one, "quantity", { quantity });
  await step("counted as what is no number", 500, one, "quantity", { quantity: odd });
  for (const [name, wish] of wishes) await step(`changed to ${name}`, 200, two, "fulfillment", wish);
  for (const [name, wish] of refusedWishes) {
    // One who does not want a Listing says nothing of it.
    const isLeft = wish.lockedListingId === null;
    await step(`changed to ${name}`, isLeft ? 200 : 400, two, "fulfillment", wish);
  }
  await step("changed to a Listing without its id", 400, two, "fulfillment", { fulfillmentMode: "locked-listing" });
  await step("changed to its buyer's own Listing", 400, two, "fulfillment", seen({ sellerAccountId: owner }));
  for (const availabilityState of ["available", "unavailable", "changed", "waiting-for-supply", "sold", 5, null])
    await step(`known to be ${availabilityState}`, 200, three, "fulfillment", { availabilityState });
  await step("removed", 200, one, "remove");
  await step("removed again", 200, one, "remove");
  await step("counted once it is removed", 409, one, "quantity", { quantity: 1 });
  await step("changed once it is removed", 409, one, "fulfillment");
  await step("a line nobody has", 409, () => lineId(998), "quantity", { quantity: 1 });
  // The host leaves a path that somebody escaped to the TypeScript API.
  const spaced = { attemptId: another(), quantity: 2 };
  await compare.same(
    "a line in spaces",
    200,
    change((side) => `%20${two(side)}%09`, "quantity", spaced),
    { relayed: true },
  );
  await step("what is no line", 400, () => "sll_1", "quantity", { quantity: 1 });
  await step("a long line", 400, () => `cli_${"x".repeat(125)}`, "remove");

  const all = (commands: unknown, path = "/commands", own: Row = {}) =>
    guests(bench, owner, path, { attemptId: another(), commands, ...own });
  for (const [name, commands] of [
    ["none", []],
    ["nothing", undefined],
    ["a text", "add"],
    ["null", [null]],
    ["a word", ["add"]],
    ["a list", [[]]],
    ["a command nobody knows", [add(), { type: "checkout" }]],
    ["no line", [{ type: "remove" }]],
    ["a line of a Sell List", [{ type: "quantity", lineId: "sll_1", quantity: 1 }]],
    ["too many", new Array(251).fill(add())],
  ] as const)
    await compare.same(`commands of ${name}`, 400, all(commands));
  for (const [name, lines, status] of [
    ["none", [], 400],
    ["nothing to read", [null, 1, "x"], 400],
    ["too many", new Array(251).fill(toAdd), 400],
    ["as many as there may be", new Array(250).fill(toAdd), 200],
    ["some that are refused", [toAdd, null, {}, [], { ...toAdd, quantity: 0 }, mint], 200],
  ] as const)
    await compare.same(`lines of ${name}`, status, all(undefined, "/bulk", { lines }));
  const mixed = (side: Side) =>
    all([
      { type: "quantity", lineId: two(side), quantity: 3 },
      { type: "quantity", lineId: two(side), quantity: "none" },
      { type: "fulfillment", lineId: two(side), ...seen() },
      { type: "remove", lineId: three(side) },
      { type: "quantity", lineId: three(side), quantity: 3 },
      { type: "remove", lineId: lineId(997) },
      add({ catalogItemId: id("cat", 298) }),
      add(mint),
    ]);
  await compare.same("commands of every kind", 200, mixed);
  await sync();
  await compare.same("the cart that was changed", 200, bench.at(guestCart, "nobody", { headers: by(owner) }), { told });
  await wholeLines(bench);
}

/** The quantity and the choice of a line, which are changed together or not at all. */
async function wholeLines(bench: Bench) {
  const { compare, sync } = bench;
  const owner = "anon_whole-lines";
  const add = (change: Row = {}) => ({ type: "add", ...toAdd, ...change });
  const counted = (lineId: string, quantity: unknown) => ({ type: "quantity", lineId, quantity });
  const choose = (lineId: string, change: Row = seen()) => ({ type: "fulfillment", lineId, ...change });
  const made = await compare.same(
    "lines to change as a whole",
    200,
    guests(bench, owner, "/commands", { attemptId: another(), commands: [add(), add(mint)] }),
  );
  const [one, two] = [lineOf(made), lineOf(made, 1)];
  const most = 2_147_483_647;
  type Vector = Readonly<{
    attempt: Readonly<{ vector: readonly Readonly<{ outcome: string; status: string | null }>[] }>;
  }>;
  let stored = 2;
  for (const [name, commands, right, events] of [
    [
      "both",
      (side) => [counted(one(side), 2), choose(two(side)), counted(two(side), 3)],
      "quantity-updated fulfillment-updated quantity-updated",
      3,
    ],
    [
      "the refused one first, and another line",
      (side) => [counted(two(side), 0), choose(two(side), {}), counted(one(side), 4)],
      "error error quantity-updated",
      1,
    ],
    [
      "two lines at once",
      (side) => [
        choose(one(side)),
        counted(two(side), 5),
        counted(one(side), "x"),
        choose(two(side), { fulfillmentMode: "locked-listing" }),
      ],
      "error error error error",
      0,
    ],
    [
      "one more that is like the line as it was",
      (side) => [choose(one(side)), add(), counted(one(side), 0)],
      "error merged error",
      1,
    ],
    ["as many as there may be", (side) => [counted(one(side), most)], "quantity-updated", 1],
    [
      "one more than there may be of the line as it was",
      (side) => [counted(one(side), 1), add(), choose(one(side), refusedWishes[2]![1])],
      "error error error",
      0,
    ],
    [
      "a line that is removed between",
      (side) => [counted(one(side), 1), { type: "remove", lineId: one(side) }, choose(one(side))],
      "conflict removed conflict",
      1,
    ],
  ] as readonly (readonly [string, (side: Side) => readonly Row[], string, number])[]) {
    const attemptId = another();
    const ask = (side: Side) => guests(bench, owner, "/commands", { attemptId, commands: commands(side) });
    for (const door of ["front", "back"] as const) {
      const { native } = await compare.same(`changes of ${name}, by ${door}`, 200, ask, { door });
      const { vector } = native.json<Vector>().attempt;
      expected(
        bench,
        `changes of ${name}, by ${door}`,
        vector.map(({ status, outcome }) => status ?? outcome).join(" "),
        right,
      );
    }
    stored += events;
    expected(bench, `changes of ${name}: the events`, await count(bench, ofCart(owner)), stored);
  }
  await sync();
  await compare.same("the cart with whole lines", 200, bench.at(guestCart, "nobody", { headers: by(owner) }), { told });
}

/** An account changes the carts it has claimed with its own, and nobody else does. */
export async function claimed(bench: Bench) {
  const { compare, sync } = bench;
  const step = async (name: string, status: number, path: string, own: Row = {}, caller?: CallerName) => {
    const body = { attemptId: another(), ...own };
    for (const door of ["front", "back"] as const)
      await compare.same(`${name}, by ${door}`, status, post(bench, `${cart}${path}`, body, caller), { door });
  };
  const line = (n: number) => `/${lineId(n)}`;
  const inClaimed = async () => [await count(bench, ofCart(carts.claimed)), await count(bench, ofCart(accounts.owner))];
  const [before, own] = await inClaimed();
  await step("a claimed line counted", 200, `${line(20)}/quantity`, { quantity: 4 });
  await step("a claimed line changed", 200, `${line(20)}/fulfillment`, seen());
  await step("a claimed line counted by a stranger", 409, `${line(20)}/quantity`, { quantity: 4 }, "stranger");
  // The page has it, and its cart does not.
  await step("a line its cart does not have", 409, `${line(22)}/quantity`, { quantity: 4 });
  const [after, still] = await inClaimed();
  expected(bench, "the events of the claimed cart", after! - before!, 2);
  expected(bench, "the events of the account's own", still, own);

  for (const [name, owner] of [
    ["claimed", carts.claimed],
    ["another's", carts.ofAnother],
    ["claimed and not noted", carts.notNoted],
  ] as const) {
    for (const [what, path, body] of [
      ["added to", "", toAdd],
      ["counted in", `${line(20)}/quantity`, { quantity: 1 }],
      ["removed from", `${line(20)}/remove`, {}],
    ] as const) {
      const ask = guests(bench, owner, path, { attemptId: another(), ...body });
      await compare.same(`${what} a cart that is ${name}`, 400, ask);
    }
  }
  await compare.same(
    "added to a cart nobody has claimed",
    201,
    guests(bench, carts.open, "", { ...toAdd, attemptId: another() }),
  );
  await compare.alone(
    "added to a cart nobody can read",
    "native",
    guests(bench, carts.odd, "", { ...toAdd, attemptId: another() }),
    "front",
    500,
  );
  await step("a claimed line removed", 200, `${line(20)}/remove`);
  await step("a claimed line removed again", 200, `${line(20)}/remove`);
  await step("a line added to the account's own", 201, "", toAdd);
  await sync();
  await compare.same("the cart with those it claimed", 200, bench.at(cart, "owner"), { told });
}

/** Takes the cart of somebody without an account into the one of the caller. */
const taking = (bench: Bench, owner: string, caller: CallerName = "owner") =>
  guests(bench, owner, "/merge-to-account", undefined, caller);

/** A guest's cart whose lines an account takes over, or keeps where they are. */
export async function merged(bench: Bench) {
  const { compare, databases, sync } = bench;
  const take = async (name: string, status: number, owner: string, count?: number, caller?: CallerName) => {
    const { native } = await compare.same(name, status, taking(bench, owner, caller));
    if (count !== undefined) expected(bench, name, native.json<{ mergedLineCount: number }>().mergedLineCount, count);
  };
  const fill = (owner: string, lines: readonly Row[]) =>
    compare.same(`the cart ${owner}`, 200, guests(bench, owner, "/bulk", { attemptId: another(), lines }));
  const of = (change: Row = {}) => ({ ...toAdd, ...change });

  for (const [n, [name, who]] of Object.entries(bench.fixture.callers).entries()) {
    const caller = name as CallerName;
    const owner = `anon_taken-by-${n}`;
    await fill(owner, [of(), of({ sellerPreferenceId: "slr_1" })]);
    const refused = refusal(who, "a caller");
    for (const count of [2, 0])
      await take(`${count} lines taken by ${caller}`, refused ?? 200, owner, refused ? undefined : count, caller);
  }
  for (const owner of ["", "acc_1", accounts.owner, "anon_", "anon_nobody-has-it"])
    await take(`the cart of ${owner} taken`, 200, owner, 0);

  // Every kind of line there is.
  const every = goodAdds.map(([, change]) => of(change));
  await fill("anon_every", every);
  await take("every kind of line", 200, "anon_every");
  await take("every kind of line once more", 200, "anon_every", 0);
  // Its seller is the one who takes it.
  await fill("anon_own-listing", [of(), of(seen({ sellerAccountId: accounts.owner })), of(mint)]);
  await take("a cart with a Listing of the account", 200, "anon_own-listing", 2);
  await take("what is left of it", 200, "anon_own-listing", 0);
  await take("what is left of it, by a stranger", 200, "anon_own-listing", 1, "stranger");

  // The first line is in both, and none is as a request would leave it.
  const account = accounts.recovery;
  const chosen = (line: number, sellerAccountId: string, availabilityState = "available") =>
    [
      "checkout.cart.line-fulfillment-set",
      {
        ...seen({ sellerAccountId }),
        lineId: lineId(line),
        fulfillmentMode: "locked-listing",
        sellerPreferenceId: null,
        availabilityState,
      },
    ] as const;
  const seeds: readonly (readonly [string, Parameters<typeof noted>[2]])[] = [
    [
      "anon_in-both",
      [
        lineAdded("anon_in-both", 301, "sold"),
        lineAdded("anon_in-both", 302, "sold", { quantity: 9, availabilityState: "changed" }),
      ],
    ],
    ["anon_all-in-both", [lineAdded("anon_all-in-both", 301, "sold")]],
    ["anon_mine", [lineAdded("anon_mine", 303, "sold"), claimedBy("anon_mine", accounts.owner)]],
    [
      "anon_mine-in-part",
      [
        lineAdded("anon_mine-in-part", 304, "sold"),
        lineAdded("anon_mine-in-part", 305, "sold", {
          ...seen({ listingId: listingId(101), sellerAccountId: accounts.owner }),
        }),
        claimedBy("anon_mine-in-part", accounts.owner),
      ],
    ],
    [
      "anon_no-title",
      [lineAdded("anon_no-title", 306, "sold"), lineAdded("anon_no-title", 307, "sold", { itemTitle: " " })],
    ],
    // What was chosen last counts: the seller of the one is another's by then, and that of the other the account.
    [
      "anon_decided",
      [
        lineAdded("anon_decided", 312, "sold"),
        lineAdded("anon_decided", 313, "sold"),
        ["checkout.cart.line-quantity-set", { lineId: lineId(312), quantity: 3 }],
        ["checkout.cart.line-quantity-set", { lineId: lineId(312), quantity: 5 }],
        chosen(312, accounts.owner),
        chosen(312, id("acc", 81), "changed"),
        chosen(313, id("acc", 81)),
        chosen(313, accounts.owner),
      ],
    ],
    ["anon_no-options", [lineAdded("anon_no-options", 308, "sold", { selectedOptions: null })]],
    ["anon_none-of-it", [lineAdded("anon_none-of-it", 309, "sold", { quantity: 0 })]],
    [
      "anon_other-name",
      [
        lineAdded("anon_another-name", 310, "sold"),
        lineAdded("anon_another-name", 311, "sold", {
          ...seen({ listingId: listingId(101), sellerAccountId: accounts.owner }),
        }),
      ],
    ],
  ];
  for (const side of sides) {
    const db = databases.on(side, "checkout");
    const version = await count(bench, ofCart(account), side);
    await noted(db, account, [lineAdded(account, 301, "sold", { quantity: 4 })], version);
    for (const [owner, history] of seeds) await noted(db, owner, history);
  }
  await take("a line the account has too", 200, "anon_in-both", 2, "recovery");
  await take("only a line the account has too", 200, "anon_all-in-both", 1, "recovery");
  await take("a cart the account has claimed", 200, "anon_mine", 1);
  await take("a claimed cart with a Listing of the account", 200, "anon_mine-in-part", 1);
  await take("a cart that was changed since", 200, "anon_decided", 1);
  for (const [name, owner] of [
    ["another's", carts.ofAnother],
    ["not readable", carts.odd],
    ["spoiled", carts.spoiled],
    ["without a title", "anon_no-title"],
    ["without options", "anon_no-options"],
    ["of nothing", "anon_none-of-it"],
    ["filled under another name", "anon_other-name"],
  ] as const) {
    const before = await count(bench, ofCart(owner));
    await take(`a cart that is ${name}`, 500, owner);
    expected(bench, `the events of a cart that is ${name}`, await count(bench, ofCart(owner)), before);
  }
  await sync();
  // Lines taken together are of one time, and then in the order of ids that each side minted.
  const places = new Map<string, number>();
  for (const side of sides) {
    const { rows } = await databases.on(side, "checkout").query<{ line: string }>(
      `SELECT payload->>'lineId' AS line FROM event_store_events
        WHERE ${ofCart(accounts.owner)} AND event_type = 'checkout.cart.line-added' ORDER BY global_position`,
    );
    for (const [place, { line }] of rows.entries()) places.set(line, place);
  }
  type Item = Readonly<{ line_id: string }>;
  const place = ({ line_id }: Item) => places.get(line_id) ?? places.size;
  const lines = (answer: Answer) =>
    [...answer.json<{ items: readonly Item[] }>().items]
      .sort((left, right) => place(left) - place(right))
      .map((item) => told({ ...answer, text: JSON.stringify(item) }))
      .join("\n");
  await compare.same("the cart that took them", 200, bench.at(cart, "owner"), { told: lines });
}

/** How much a guest may put in a cart, and how often. */
export async function limited(bench: Bench) {
  const { compare } = bench;
  const lines = (from: number, many: number) =>
    Array.from({ length: many }, (_, n) => ({ ...toAdd, sellerPreferenceId: `slr_${from + n}` }));
  const bulk = (owner: string, list: readonly unknown[]) =>
    guests(bench, owner, "/bulk", { attemptId: another(), lines: list });
  await compare.same("more lines than a guest may have", 400, bulk("anon_full", lines(0, 51)));
  await compare.same("as many as one may", 200, bulk("anon_full", lines(0, 50)));
  await compare.same("one more", 400, bulk("anon_full", lines(50, 1)));
  await compare.same("more of what is there", 200, bulk("anon_full", lines(0, 2)));
  const body = { ...toAdd, attemptId: another(), sellerPreferenceId: "slr_50" };
  await compare.same("one more alone", 400, guests(bench, "anon_full", "", body));
  await compare.same(
    "as many as an account wants",
    200,
    post(bench, `${cart}/bulk`, { attemptId: another(), lines: lines(0, 60) }),
  );

  // Each host counts what it is asked itself.
  const address = "parity-in-a-hurry";
  const ask = (path: string, own: Row) => post(bench, `${guestCart}${path}`, own, "nobody", by("anon_hurry", address));
  for (let n = 0; n < 30; n += 1) {
    const [path, status] = (
      [
        ["", 201],
        ["/bulk", 200],
        ["/commands", 400],
      ] as const
    )[n % 3]!;
    const own = { ...toAdd, lines: [toAdd], attemptId: another() };
    await compare.same(`the capture ${n}`, status, ask(path, own));
  }
  for (const [name, path] of [
    ["a line", ""],
    ["lines", "/bulk"],
    ["commands", "/commands"],
  ] as const)
    await compare.same(`${name} too often`, 429, ask(path, { ...toAdd, attemptId: another() }));
  await compare.same("a line removed all the same", 200, ask(`/${lineId(996)}/remove`, { attemptId: another() }));
  await compare.same(
    "a guest at another address",
    201,
    guests(bench, "anon_hurry", "", { ...toAdd, attemptId: another() }),
  );
}

/** Everything stored on both sides. */
export async function kept(bench: Bench) {
  const { compare, databases, fixture, hosts, sync } = bench;
  await sync();
  const events = "SELECT to_jsonb(row)::text AS row FROM event_store_events row ORDER BY global_position";
  // The ids of lines are minted, so they are in no order. When each was first told of is.
  const lines = `SELECT to_jsonb(row)::text AS row FROM checkout_cart_line_pages row ORDER BY buyer_account_id,
      (SELECT min(global_position) FROM event_store_events WHERE payload->>'lineId' = row.line_id), line_id`;
  for (const [name, sql] of [
    ["events", events],
    ["lines", lines],
    ["claims", "SELECT to_jsonb(row)::text AS row FROM checkout_cart_claims row ORDER BY source_owner_key"],
  ] as const) {
    const rows = await compare.rows(name, (side) => databases.on(side, "checkout"), sql);
    compare.note(`${name} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const secret of [...fixture.secrets, "anon_good", "slr_", toAdd.catalogItemId, attempt("known")])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
}

const crowded = 12;
export const times = <T>(one: (n: number) => T) => Array.from({ length: crowded }, (_, n) => one(n));

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function crowds(bench: Bench) {
  const owner = "anon_crowd";
  const told = async (name: string, allowed: readonly number[], asks: readonly Ask[]) => {
    const answers = await atOnce(bench, name, allowed, asks);
    return answers.filter(({ status }) => status < 300).map((answer) => answer.json<Told>());
  };
  const same = { ...toAdd, attemptId: attempt("crowd") };
  const once = await told(
    "one attempt many times",
    [201],
    times(() => guests(bench, owner, "", same)),
  );
  expected(bench, "the lines of one attempt", new Set(once.map(({ id: line }) => line)).size, 1);
  expected(bench, "the events of one attempt", await count(bench, ofCart(owner)), 1);

  // Whoever is overtaken too often is told that the cart has changed, and nothing of it is stored.
  const many = await told(
    "many attempts at once",
    [201, 409],
    times(() => guests(bench, owner, "", { ...toAdd, attemptId: another() })),
  );
  expected(bench, "the events of many attempts", await count(bench, ofCart(owner)), 1 + many.length);
  const line = once[0]!.id;
  const last = await bench.databases.on("native", "checkout").query<{ quantity: number }>(
    `SELECT (payload->>'quantity')::int AS quantity FROM event_store_events WHERE ${ofCart(owner)}
        ORDER BY stream_version DESC LIMIT 1`,
  );
  expected(bench, "what the cart counts", last.rows[0]!.quantity, 1 + many.length);
  const gone = await told(
    "one line removed many times",
    [200, 409],
    times(() => guests(bench, owner, `/${line}/remove`, { attemptId: another() })),
  );
  expected(bench, "an answer to a removal", Math.min(gone.length, 1), 1);
  expected(bench, "removals", await count(bench, `${ofCart(owner)} AND event_type = 'checkout.cart.line-removed'`), 1);
  const gaps = await bench.databases.on("native", "checkout").query<{ count: string }>(
    `SELECT count(*) FROM (SELECT stream_id FROM event_store_events GROUP BY stream_id
        HAVING max(stream_version) <> count(*)
          OR max(stream_version) <> (SELECT current_version FROM event_store_streams s WHERE s.stream_id = event_store_events.stream_id)) AS gaps`,
  );
  expected(bench, "gaps in a stream", Number(gaps.rows[0]!.count), 0);
}

/** The host dies before a change is committed, or as it is, and the caller asks again. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const completed = "checkout.command-attempt.completed";
  for (const isStored of [false, true]) {
    const name = `${isStored ? "as" : "before"} a line is stored`;
    const owner = `anon_struck-${isStored}`;
    const ask = guests(bench, owner, "", { ...toAdd, attemptId: attempt("struck") });
    const write = isStored ? committing(completed) : inserted(completed);
    await strike(bench, "checkout", name, ask, write, isStored);
    expected(bench, name, await count(bench, ofCart(owner)), Number(isStored));
    const lines = new Set<string>();
    for (const door of ["front", "back"] as const) {
      const again = await compare.alone(`${name}, again`, "native", ask, door, 201);
      lines.add(again.json<Told>().id);
    }
    expected(bench, `${name}, again`, lines.size, 1);
    expected(bench, `${name}, afterwards`, await count(bench, ofCart(owner)), 1);
  }
}

/** One cart asked for by many while its guest goes on, and by a host that dies. No line is lost or doubled. */
export async function taken(bench: Bench) {
  const { databases } = bench;
  /** How often each line of these carts is in one of them, by the events. */
  const held = async (carts: readonly string[]) => {
    const { rows } = await databases.on("native", "checkout").query<{ line: string; count: number }>(
      `SELECT line, count(*)::int AS count FROM (
          SELECT added.payload->>'lineId' AS line, added.stream_id
          FROM event_store_events AS added
          WHERE added.stream_id = ANY ($1) AND added.event_type = 'checkout.cart.line-added'
            AND NOT EXISTS (
              SELECT 1 FROM event_store_events AS gone
              WHERE gone.stream_id = added.stream_id AND gone.stream_version > added.stream_version
                AND (gone.event_type = 'checkout.cart.checked-out'
                  OR gone.event_type = 'checkout.cart.line-removed' AND gone.payload->>'lineId' = added.payload->>'lineId')
            )
        ) AS held GROUP BY line`,
      [carts.map((owner) => `checkout.cart-${owner}`)],
    );
    return new Map(rows.map(({ line, count }) => [line, count]));
  };
  const line = (n: number) => ({ ...toAdd, attemptId: another(), sellerPreferenceId: `slr_t${n}` });
  const owner = "anon_taken-at-once";
  const both = [owner, accounts.stranger];
  const before = await held([accounts.stranger]);
  const put = new Set<string>();
  for (let n = 0; n < 5; n += 1) {
    const answer = await bench.compare.alone(
      "a line to take",
      "native",
      guests(bench, owner, "", line(n)),
      "front",
      201,
    );
    put.add(answer.json<Told>().id);
  }
  const answers = await atOnce(
    bench,
    "one cart taken many times",
    [200, 201, 409, 500],
    times((n) => (n % 3 ? taking(bench, owner, "stranger") : guests(bench, owner, "", line(10 + n)))),
  );
  for (const answer of answers) if (answer.status === 201) put.add(answer.json<Told>().id);
  const some = answers.some(({ status, text }) => status === 200 && !text.includes('"mergedLineCount":0'));
  expected(bench, "whether anybody took it", some, true);
  const after = await held(both);
  const wrong = [...put].filter((id) => after.get(id) !== 1);
  expected(bench, "lines that are lost or doubled", wrong.length, 0);
  expected(bench, "lines in either cart", after.size, before.size + put.size);

  const removed = "checkout.cart.checked-out";
  for (const isStored of [false, true]) {
    const name = `${isStored ? "as" : "before"} a cart is taken`;
    const guest = `anon_struck-taken-${isStored}`;
    await bench.compare.alone(name, "native", guests(bench, guest, "", line(50)), "front", 201);
    const lines = await count(bench, ofCart(accounts.stranger));
    const ask = taking(bench, guest, "stranger");
    await strike(bench, "checkout", name, ask, isStored ? committing(removed) : inserted(removed), isStored);
    expected(bench, name, await count(bench, ofCart(guest)), isStored ? 2 : 1);
    expected(bench, `${name}, the account`, await count(bench, ofCart(accounts.stranger)), lines + Number(isStored));
    const again = await bench.compare.alone(`${name}, again`, "native", ask, "back", 200);
    expected(bench, `${name}, again`, again.text, `{"mergedLineCount":${isStored ? 0 : 1}}`);
    expected(bench, `${name}, afterwards`, await count(bench, ofCart(accounts.stranger)), lines + 1);
  }
}
