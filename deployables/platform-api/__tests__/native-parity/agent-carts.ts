import { createHash } from "node:crypto";
import { sameKept, throwAway } from "./agent-call-logs";
import { call, expected, read, same, wrong } from "./agent-calls";
import { atOnce, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import {
  chosen,
  count,
  expected as found,
  forgetOddClaims,
  items,
  mint,
  raw,
  refusedProducts,
  stock,
} from "./checkout-cart-changes";
import { carts, lineId, listingId, toAdd } from "./checkout-cart-fixtures";
import { strike } from "./collections-failures";
import type { Answer, Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { committing, inserted } from "./identity-attempts";

type Row = Readonly<Record<string, unknown>>;
type Receipt = Readonly<{ id: string; version: number; status: string; quantity?: number }>;

const get = "checkout.get-cart";
const add = "checkout.add-cart-line";
const update = "checkout.update-cart-line";
const remove = "checkout.remove-cart-line";
const address = (account: string) => `chase-sets://checkout/${account}/cart`;
/** What somebody agrees to, in the words of each change. */
const sentences = { [add]: "Add Cart Line.", [update]: "Update Cart Line.", [remove]: "Remove Cart Line." } as const;
type Change = keyof typeof sentences;

let keys = 0;
/** A key nobody has used. */
const key = () => `00000000-0000-4000-8000-${String((keys += 1)).padStart(12, "0")}`;
const owner = accounts.owner;
const sure = (tool: Change) => ({ confirmed: true, confirmationText: sentences[tool] });

/** A change as an agent is to ask for it, for the owner's account unless `change` says another. */
const given = (tool: Change, change: Row = {}): Row => ({
  accountId: owner,
  idempotencyKey: key(),
  ...sure(tool),
  ...(tool === add ? toAdd : { cartLineId: lineId(999) }),
  ...change,
});
const by = (bench: Bench, caller: CallerName) => bench.fixture.callers[caller].headers;
const asks = (bench: Bench, tool: Change, change: Row = {}, caller: CallerName = "owner") =>
  call(tool, given(tool, change), by(bench, caller));

const receipt = (answers: Answers, side: Side = "native") =>
  answers[side].json<{ result?: { structuredContent?: Receipt } }>().result?.structuredContent;
const lineOf = (answers: Answers) => (side: Side) => receipt(answers, side)?.id ?? "";
const ofCart = (account: string) => `stream_id = 'checkout.cart-${account}'`;

/** Which of the agents may not, though who they act for may. They are told which scopes would let them. */
const lacking: Readonly<Record<"orders.view" | "orders.manage", readonly string[]>> = {
  "orders.view": ["agent", "agent of payouts only", "agent of the catalog only"],
  "orders.manage": ["agent", "agent of payouts only", "agent of the catalog only"],
};

export async function everybody(bench: Bench) {
  await stock(bench);
  const { compare, fixture } = bench;
  const gone = "Cart line not found.";
  const beside = "a line removed beside a cart of another";
  const another = "Cart is owned by a different account.";
  expected(bench, beside, await same(compare, beside, 200, asks(bench, remove)), another);
  await forgetOddClaims(bench);
  for (const [name, { headers, may }] of Object.entries(fixture.callers)) {
    const status = (needs: keyof typeof lacking) => (may === null || lacking[needs].includes(name) ? 401 : 200);
    for (const [whose, account] of Object.entries(accounts)) {
      const its = `the cart of ${whose} for ${name}`;
      await same(compare, its, status("orders.view"), call(get, { accountId: account }, headers));
      await same(compare, `${its}, by its address`, status("orders.view"), read(address(account), headers));
    }
    for (const account of [owner, accounts.stranger])
      for (const tool of [add, update, remove] as const) {
        const its = `${tool} of ${account} for ${name}`;
        const quantity = tool === update ? { quantity: 2 } : {};
        const ask = call(tool, given(tool, { accountId: account, ...quantity }), headers);
        const answers = await same(compare, its, status("orders.manage"), ask);
        if (name === "owner" && account === owner) expected(bench, its, answers, tool === update ? gone : null);
        if (may !== null && !may.includes("orders.manage"))
          found(bench, `${its} is refused`, wrong(answers)?.startsWith("Missing required"), true);
      }
  }
  await sameKept(bench, "what was kept of every caller", 200);
}

const invalid = "Invalid MCP tool arguments.";
const unkeyed = "Owner-authoritative tools require a canonical UUIDv4 idempotency key.";
const unconfirmed = "Confirmation is required for this MCP tool.";

/** What is refused before anything of a cart is looked at, and in which order. */
export async function misfits(bench: Bench) {
  const { compare } = bench;
  const headers = by(bench, "owner");
  for (const tool of [get, add, update, remove])
    for (const args of [undefined, null, [], "a", {}, { accountId: 5 }, { accountId: owner, more: 1 }]) {
      const its = `${tool} given ${JSON.stringify(args)}`;
      const answers = await same(compare, its, 200, call(tool, args, headers));
      found(bench, its, wrong(answers)?.startsWith(invalid), true);
    }
  for (const [name, change] of [
    ["a quantity in a text", { quantity: "1" }],
    ["half a quantity", { quantity: 1.5 }],
    ["options that are none", { selectedOptions: {} }],
    ["an option that is a text", { selectedOptions: ["a"] }],
    ["an option without its dimension", { selectedOptions: [{ optionId: "raw" }] }],
    ["an option with a number", { selectedOptions: [{ dimensionId: 5, optionId: "raw" }] }],
    ["an option with more", { selectedOptions: [{ dimensionId: "a", optionId: "b", more: 1 }] }],
    ["a mode nobody knows", { fulfillmentMode: "Optimize" }],
    ["a Listing seen that is a text", { selectedListingSnapshot: "x" }],
    ["a Listing seen with more", { selectedListingSnapshot: { listingId: listingId(101), more: 1 } }],
    ["a price that is a number", { selectedListingSnapshot: { listingId: listingId(101), priceAmount: 5 } }],
    ["no key", { idempotencyKey: undefined }],
    ["no confirmation", { confirmationText: undefined }],
    ["a yes in a text", { confirmed: "true" }],
  ] as const) {
    const answers = await same(compare, name, 200, asks(bench, add, change));
    found(bench, name, wrong(answers)?.startsWith(invalid), true);
  }

  const good = "0f8fad5b-d9cb-469f-a165-70867728950e";
  for (const idempotencyKey of [
    "",
    " ",
    "attempt-1",
    ` ${good}`,
    `${good}\n`,
    good.toUpperCase(),
    good.replaceAll("-", ""),
    good.replace("-4", "-1"),
    good.replace("-a", "-c"),
    `{${good}}`,
    `${good}0`,
  ])
    for (const tool of [add, update, remove] as const) {
      const its = `${tool} under the key ${JSON.stringify(idempotencyKey)}`;
      expected(bench, its, await same(compare, its, 200, asks(bench, tool, { idempotencyKey })), unkeyed);
    }

  const sentence = sentences[add];
  const another = `Confirmation text must exactly match '${sentence}'.`;
  const apart = `Confirmation input field 'confirmationText' must exactly match '${sentence}'.`;
  const none = "Confirmation text is required for this MCP tool.";
  for (const [name, change, confirmation, words] of [
    ["not said to be sure", { confirmed: undefined }, undefined, unconfirmed],
    ["not sure", { confirmed: false }, undefined, unconfirmed],
    ["sure in other words", { confirmationText: "Yes." }, undefined, another],
    ["sure in small letters", { confirmationText: sentence.toLowerCase() }, undefined, another],
    ["sure of another change", { confirmationText: sentences[remove] }, undefined, another],
    ["sure of nothing", { confirmationText: " " }, undefined, none],
    ["sure beside its arguments", { confirmed: undefined }, { confirmed: true, text: sentence }, null],
    ["sure beside them by the other name", {}, { confirmed: true, confirmationText: ` ${sentence} ` }, null],
    ["not sure beside them", {}, { text: sentence }, unconfirmed],
    ["sure beside them in other words", {}, { confirmed: true, text: "Yes." }, another],
    ["sure beside them without words", {}, { confirmed: true }, none],
    ["sure beside them and not among them", { confirmationText: "Yes." }, { confirmed: true, text: sentence }, apart],
    ["sure beside them in both names", {}, { confirmed: true, text: "Yes.", confirmationText: sentence }, another],
    ["a text beside them", {}, "yes", unconfirmed],
    ["a list beside them", {}, [], unconfirmed],
    ["no beside them", {}, false, unconfirmed],
    ["null beside them", {}, null, null],
    ["a sentence with spaces", { confirmationText: `\ufeff${sentence}\n` }, undefined, null],
  ] as const) {
    const ask = asks(bench, add, change);
    const { params, ...rest } = ask.body as { params: Row };
    const body = { ...rest, params: { ...params, ...(confirmation === undefined ? {} : { confirmation }) } };
    expected(bench, name, await same(compare, name, 200, { ...ask, body }), words);
  }

  // The first that is wrong is what is told.
  for (const [name, change, caller, words] of [
    ["a key and a sentence", { idempotencyKey: "x", confirmed: false }, "owner", unkeyed],
    ["a sentence for who may not", { confirmed: false }, "viewer", "Missing required permission: orders.manage."],
    ["a sentence for another's cart", { accountId: accounts.stranger, confirmed: false }, "owner", unconfirmed],
    [
      "another's cart, only to try",
      { accountId: accounts.stranger, dryRun: true },
      "owner",
      "MCP tool accountId must match the authenticated actor account.",
    ],
  ] as const)
    expected(bench, name, await same(compare, name, 200, asks(bench, add, change, caller)), words);
  for (const tool of [add, update, remove] as const) {
    const its = `${tool}, only to try`;
    const words = "dryRun is not supported for checkout cart MCP writes yet.";
    expected(bench, its, await same(compare, its, 200, asks(bench, tool, { dryRun: true })), words);
  }
  await same(compare, "a change that is not only to try", 200, asks(bench, add, { dryRun: false }));
  await sameKept(bench, "what was kept of misfits", 100);
}

/** A Listing as somebody saw it when it was chosen. */
const seen = (change: Row = {}) => ({
  lockedListingId: listingId(101),
  selectedListingSnapshot: {
    listingId: ` ${listingId(101)} `,
    sellerAccountId: accounts.stranger,
    sellerDisplayName: " “One” ",
    sellerSlug: "",
    priceAmount: "5",
    priceCurrencyCode: " usd ",
    listingStreamVersion: 2,
    ...change,
  },
});
/** What a line says of how it is bought, and whether it may. */
const wishes: readonly (readonly [name: string, change: Row, words?: string])[] = [
  ["a Listing", { lockedListingId: ` ${listingId(101)}` }],
  ["a Listing and what was seen", { ...seen(), fulfillmentMode: "optimize" }],
  ["a Listing seen without a price", seen({ priceAmount: "", priceCurrencyCode: "" })],
  ["a Listing from a place of its own", seen({ source: "elsewhere" })],
  ["what was seen without an id", { selectedListingSnapshot: { priceAmount: "x" } }],
  ["nothing that was seen", { selectedListingSnapshot: {} }],
  ["a seller", { sellerPreferenceId: " slr_é " }],
  ["a seller of spaces and a mode", { sellerPreferenceId: " \n", fulfillmentMode: "optimize" }],
  ["what is no Listing", { lockedListingId: "lot_1" }, "lockedListingId must start with lst_."],
  [
    "seen what is no Listing",
    { selectedListingSnapshot: { listingId: "lot_1" } },
    "selectedListingSnapshot.listingId must start with lst_.",
  ],
  ["another Listing than was seen", { ...seen(), lockedListingId: listingId(102) }, "refused"],
  ["a price that is no amount", seen({ priceAmount: "5,00" }), "refused"],
  ["a price without its currency", seen({ priceCurrencyCode: " " }), "refused"],
  ["a price of version zero", seen({ listingStreamVersion: 0 }), "refused"],
  ["a Listing from nowhere", seen({ source: " " }), "refused"],
  ["the account's own Listing", seen({ sellerAccountId: owner }), "refused"],
];

/** Lines that are added, by whichever host is asked, and once under each key. */
export async function added(bench: Bench) {
  const { compare } = bench;
  const step = async (name: string, change: Row, words?: string | null) => {
    const ask = asks(bench, add, change);
    const before = await count(bench, ofCart(owner));
    const doors: readonly Door[] = keys % 2 ? ["front", "back", "front"] : ["back", "front", "back"];
    let last: string | null = null;
    for (const door of doors) last = wrong(await same(compare, `${name}, by ${door}`, 200, ask, { door }));
    const after = await count(bench, ofCart(owner));
    // A refused line is told in the owner's words, which both sides were just compared by.
    if (words === "refused") found(bench, `${name} is refused`, last !== null, true);
    else found(bench, name, last, words ?? null);
    found(bench, `${name}: its events`, after - before, words ? 0 : 1);
  };
  for (const [name, change] of refusedProducts) {
    const quantity = (change as { quantity?: unknown }).quantity;
    // What the schema of the tool refuses is looked at with the other misfits.
    const fits = Object.values({ ...toAdd, ...change }).every((value) => value !== undefined && value !== null);
    if (!fits || (quantity !== undefined && !Number.isInteger(quantity))) continue;
    if (Array.isArray(change.selectedOptions) && JSON.stringify(change.selectedOptions).includes("null")) continue;
    if (name === "an item with a space") continue;
    await step(name, change, "refused");
  }
  await step("a quantity of none", { quantity: 0 }, "quantity must be a positive integer.");
  await step("an item of another kind", { catalogItemId: "itm_1" }, "catalogItemId must start with cat_.");
  await step("a product of spaces", { productId: " " }, "productId is required.");
  await step("an item with spaces", { catalogItemId: ` ${toAdd.catalogItemId}\ufeff` });
  await step("an item nobody can read", { catalogItemId: items.odd }, "refused");
  await step("a card", {});
  await step("words nobody asked for", { itemTitle: "Not the Catalog's", itemImageUrl: "x", productSummary: "y" });
  await step("a card with its options", mint);
  await step("a card without the one that may be missing", raw);
  await step("a grade", chosen({ dim_grade: "nine", dim_form: "graded" }));
  await step("half as much as a line may have", { quantity: 1_073_741_000, sellerPreferenceId: "slr_many" });
  // Each is a line of its own: of one that is there only the number would change.
  for (const [n, [name, change, words]] of wishes.entries())
    await step(name, { sellerPreferenceId: `slr_wish-${n}`, ...change }, words);

  // The key and the sentence are no part of what is asked, and everything else is.
  const own = given(add, { quantity: 3, sellerPreferenceId: "slr_once" });
  const headers = by(bench, "owner");
  const first = receipt(await same(compare, "a line under a key", 200, call(add, own, headers)));
  found(bench, "a new line", first?.status, "added");
  const once = async (name: string, args: Row, words: string | null, caller: CallerName = "owner") => {
    const before = await count(bench, ofCart(owner));
    for (const door of ["front", "back"] as const) {
      const answers = await same(compare, `${name}, by ${door}`, 200, call(add, args, by(bench, caller)), { door });
      expected(bench, name, answers, words);
      if (words === null) found(bench, `${name}: its line`, receipt(answers)?.id, first?.id);
    }
    found(bench, `${name}: its events`, await count(bench, ofCart(owner)), before);
  };
  const used = "checkout_attempt_conflict: this idempotencyKey was already used with different arguments.";
  await once("in another order", Object.fromEntries(Object.entries(own).reverse()), null);
  await once("with a sentence in spaces", { ...own, confirmationText: ` ${sentences[add]}` }, null);
  await once("with a whole number of its own", JSON.parse(JSON.stringify({ ...own, quantity: 3.0 })) as Row, null);
  await once("by another member", own, null, "manager");
  await once("with another quantity", { ...own, quantity: 4 }, used);
  await once("with a title nobody reads", { ...own, itemTitle: "x" }, used);
  await once("not only to try", { ...own, dryRun: false }, used);
  const theirs = call(add, { ...own, accountId: accounts.stranger }, by(bench, "stranger"));
  const strangers = receipt(await same(compare, "the key of another account", 200, theirs));
  found(bench, "a line of another account", strangers?.status, "added");
  const again = await same(
    compare,
    "the same line under another key",
    200,
    call(add, { ...own, idempotencyKey: key() }, headers),
  );
  found(bench, "a line that is there", receipt(again)?.status, "merged");
  await sameKept(bench, "what was kept of lines", 60);
}

/** Lines that are changed and removed, of the account's own cart and of one it has claimed. */
export async function changed(bench: Bench) {
  const { compare, sync } = bench;
  const made = async (change: Row) => lineOf(await same(compare, "a line to change", 200, asks(bench, add, change)));
  const one = await made({ sellerPreferenceId: "slr_one" });
  const two = await made({ ...mint, sellerPreferenceId: "slr_two" });
  const step = async (
    name: string,
    tool: Change,
    line: (side: Side) => string,
    change: Row,
    words?: string | null,
    caller?: CallerName,
  ) => {
    const idempotencyKey = key();
    const ask = (side: Side) => asks(bench, tool, { idempotencyKey, cartLineId: line(side), ...change }, caller);
    let last: Answers | undefined;
    for (const door of (keys % 2 ? ["front", "back"] : ["back", "front"]) as readonly Door[])
      last = await same(compare, `${name}, by ${door}`, 200, ask, { door });
    if (words === "refused") found(bench, `${name} is refused`, wrong(last!) !== null, true);
    else expected(bench, name, last!, words ?? null);
    return receipt(last!);
  };
  const nothing = "quantity or fulfillment fields are required.";
  const counted = await step("counted", update, one, { quantity: 7 });
  found(bench, "what is told of a count", counted?.quantity, 7);
  await step("counted as it is", update, one, { quantity: 7 });
  await step("counted as much as a line may have", update, one, { quantity: 2_147_483_647 });
  await step("counted as more", update, one, { quantity: 2_147_483_648 }, "refused");
  await step("counted as none", update, one, { quantity: 0 }, "quantity must be a positive integer.");
  await step("changed to nothing", update, one, {}, nothing);
  await step("changed to spaces", update, one, { sellerPreferenceId: " ", lockedListingId: " " }, nothing);
  for (const [name, change, words] of wishes) {
    const said = await step(`changed to ${name}`, update, two, change, words);
    if (said) found(bench, `${name}: its quantity`, said.quantity, undefined);
  }
  for (const availabilityState of ["available", "unavailable", "changed", "waiting-for-supply"])
    await step(`known to be ${availabilityState}`, update, two, { availabilityState });
  const both = await step("counted and changed", update, two, { quantity: 4, ...seen() });
  found(bench, "what is told of both", both?.quantity, 4);
  const before = await count(bench, ofCart(owner));
  await step(
    "counted and changed to what is refused",
    update,
    two,
    { quantity: 5, ...seen({ source: " " }) },
    "refused",
  );
  found(bench, "the events of the one that was made", await count(bench, ofCart(owner)), before + 1);
  await step("what is no line", update, () => "sll_1", { quantity: 1 }, "cartLineId must start with cli_.");
  await step("a line in spaces", update, (side) => ` ${two(side)}\n`, { quantity: 2 });
  await step("a line nobody has", update, () => lineId(998), { quantity: 1 }, "refused");
  await step(
    "another account's line",
    update,
    one,
    { accountId: accounts.stranger, quantity: 1 },
    "refused",
    "stranger",
  );
  await step("removed", remove, one, { reason: " Not wanted “any more” " });
  await step("removed again", remove, one, {});
  await step("what is no line, removed", remove, () => "x", {}, "cartLineId must start with cli_.");
  await step("counted once it is removed", update, one, { quantity: 1 }, "refused");

  await step("a claimed line counted", update, () => lineId(20), { quantity: 4 });
  await step("a claimed line changed", update, () => lineId(20), seen());
  found(bench, "the events of the claimed cart", await count(bench, ofCart(carts.claimed)), 4);
  await step("a claimed line removed", remove, () => lineId(20), {});

  const used = "checkout_attempt_conflict: this idempotencyKey was already used with different arguments.";
  const shared = key();
  await step("a count under a key", update, two, { idempotencyKey: shared, quantity: 3 });
  await step("another count under it", update, two, { idempotencyKey: shared, quantity: 4 }, used);
  // Another kind of change has keys of its own.
  await step("a removal under it", remove, two, { idempotencyKey: shared });

  await sync();
  for (const caller of ["owner", "viewer", "stranger", "agent that sells"] as const) {
    const account = caller === "stranger" ? accounts.stranger : owner;
    for (const [name, ask] of [
      ["the cart", call(get, { accountId: account }, by(bench, caller))],
      ["the cart's address", read(address(account), by(bench, caller))],
    ] as const)
      expected(bench, `${name} for ${caller}`, await same(compare, `${name} for ${caller}`, 200, ask), null);
  }
  for (const [name, account] of [
    ["in escapes", encodeURIComponent(owner).replace("_", "%5F")],
    ["of a word", "x"],
    ["of a space", "%20"],
  ] as const)
    await same(compare, `an address ${name}`, 200, read(address(account), by(bench, "owner")));
  await sameKept(bench, "what was kept of changes", 60);
}

/** An agent may change only so much in a minute under one grant and with one tool, and a person as much as they like. */
export async function limited(bench: Bench) {
  const { compare, databases, restart } = bench;
  const words = "This agent grant is sending writes too quickly. Retry after the rate-limit window.";
  const agent = "agent that sells";
  // A grant nobody has counted anything for. The host in front was started since the first changes, the others not.
  const secret = by(bench, agent).authorization!.slice("Bearer ".length);
  for (const side of sides)
    await databases
      .on(side, "identity")
      .query("UPDATE identity_linked_platform_authorizations SET authorization_id = $1 WHERE access_token_hash = $2", [
        id("upa", 90),
        createHash("sha256").update(secret).digest("hex"),
      ]);
  let refused = 0;
  // What is refused for another reason does not count.
  await same(compare, "a change without its sentence", 200, asks(bench, remove, { confirmed: false }, agent));
  for (let n = 0; n <= 60; n += 1) {
    const answers = await same(compare, `the change ${n}`, 200, asks(bench, remove, {}, agent));
    refused += Number(wrong(answers) === words);
  }
  found(bench, "the changes that are too many", refused, 1);
  const spent = asks(bench, remove, { confirmed: false }, agent);
  expected(bench, "what comes before it", await same(compare, "what comes before it", 200, spent), unconfirmed);
  for (const [name, tool, caller] of [
    ["another change", update, agent],
    ["a person", remove, "owner"],
  ] as const) {
    const change = tool === update ? { quantity: 1 } : {};
    const answers = await same(compare, `${name} all the same`, 200, asks(bench, tool, change, caller));
    found(bench, `${name} all the same`, wrong(answers) === words, false);
  }
  const cart = call(get, { accountId: owner }, by(bench, agent));
  expected(bench, "a read all the same", await same(compare, "a read all the same", 200, cart), null);
  await sameKept(bench, "what was kept of a limit", 60);

  await restart({ AGENT_GRANT_WRITE_RATE_LIMIT_MAX: "2" });
  const told: (string | null)[] = [];
  for (let n = 0; n < 3; n += 1) {
    const native = await compare.alone("a change under a limit of two", "native", asks(bench, remove, {}, agent));
    told.push(wrong({ native, typescript: native }));
  }
  found(bench, "changes under a limit of two", told.join(), [null, null, words].join());
  await restart({ AGENT_GRANT_WRITE_RATE_LIMIT_DISABLED: "true", AGENT_GRANT_WRITE_RATE_LIMIT_MAX: "1" });
  for (let n = 0; n < 3; n += 1) {
    const native = await compare.alone("a change without a limit", "native", asks(bench, remove, {}, agent));
    expected(bench, "a change without a limit", { native, typescript: native }, null);
  }
  await restart();
  // Only one side was asked these.
  await throwAway(bench);
}

/** What the host needs, and what is left to the TypeScript API. */
export async function settings(bench: Bench) {
  const { compare, restart } = bench;
  const headers = by(bench, "owner");
  const relay = { relayed: true };
  for (const [name, ask] of [
    ["a call of Discovery's", call("discovery.search-market", { query: "x" }, headers)],
    ["a saved address chosen", call("checkout.select-saved-address", { accountId: owner }, headers)],
    ["a checkout given up", call("checkout.cancel-session", { accountId: owner }, headers)],
  ] as const)
    await same(compare, name, 200, ask, relay);
  await restart({ PLATFORM_API_NATIVE_EXCEPT: "checkout:writes" });
  for (const [name, ask, own] of [
    ["a cart", call(get, { accountId: owner }, headers), true],
    ["an address", read(address(owner), headers), true],
    ["a line", asks(bench, add), false],
    ["a removal", asks(bench, remove), false],
  ] as const)
    await same(compare, `${name} where changes are left`, 200, ask, own ? {} : relay);
  await restart();
}

/** What was changed is stored once, whoever dies or is asked at once. */
export async function crowds(bench: Bench) {
  const { compare } = bench;
  const told = (answers: readonly Answer[]) =>
    answers.flatMap((answer) => receipt({ native: answer, typescript: answer }) ?? []);
  const change = { accountId: accounts.stranger };
  const ofStranger = ofCart(accounts.stranger);
  const before = await count(bench, ofStranger);
  const same = asks(bench, add, { ...change, sellerPreferenceId: "slr_crowd" }, "stranger");
  const times = (one: () => Ask) => Array.from({ length: 8 }, one);
  const once = told(
    await atOnce(
      bench,
      "one key many times",
      [200],
      times(() => same),
    ),
  );
  found(bench, "the lines of one key", new Set(once.map(({ id }) => id)).size, 1);
  found(bench, "the events of one key", await count(bench, ofStranger), before + 1);
  const many = told(
    await atOnce(
      bench,
      "many keys at once",
      [200],
      times(() => asks(bench, add, { ...change, sellerPreferenceId: "slr_crowd" }, "stranger")),
    ),
  );
  found(bench, "whether any line was added", many.length > 0, true);
  found(bench, "the events of many keys", await count(bench, ofStranger), before + 1 + many.length);

  const completed = "checkout.command-attempt.completed";
  for (const isStored of [false, true]) {
    const name = `${isStored ? "as" : "before"} a line is stored`;
    const own = { ...change, sellerPreferenceId: `slr_struck-${isStored}` };
    // The place of a call outlives its host for a while, so each comes from an address of its own.
    const from = { "x-forwarded-for": isStored ? "203.0.113.21" : "203.0.113.20" };
    const { headers, ...rest } = asks(bench, add, own, "stranger");
    const ask = { ...rest, headers: { ...headers, ...from } };
    const at = await count(bench, ofStranger);
    await strike(bench, "checkout", name, ask, isStored ? committing(completed) : inserted(completed), isStored);
    found(bench, name, await count(bench, ofStranger), at + Number(isStored));
    const lines = new Set<string | undefined>();
    for (const door of ["front", "back"] as const) {
      const native = await compare.alone(`${name}, again`, "native", ask, door, 200);
      lines.add(receipt({ native, typescript: native })?.id);
    }
    found(bench, `${name}, again`, lines.size === 1 && !lines.has(undefined), true);
    found(bench, `${name}, afterwards`, await count(bench, ofStranger), at + 1);
  }
}

/** Where the cart cannot be read or stored, the caller is told no more than that. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const internal = "Internal server error.";
  const move = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "checkout").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  for (const [name, table, ask] of [
    ["a cart", "checkout_cart_line_pages", call(get, { accountId: owner }, by(bench, "owner"))],
    ["an address", "checkout_cart_line_pages", read(address(owner), by(bench, "owner"))],
    ["a line", "checkout_catalog_items", asks(bench, add)],
  ] as const) {
    await move(table, `${table}_away`);
    expected(bench, `${name} that fails`, await same(compare, `${name} that fails`, 200, ask), internal);
    await move(`${table}_away`, table);
  }
  await sameKept(bench, "what was kept of failures", 3);
}

/** No log holds a key, a sentence or what is in a cart. */
export async function logs({ compare, hosts }: Bench) {
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const one of ["00000000-0000-4000-8000-", "slr_", "Not wanted", toAdd.productId])
      compare.note(name, text.includes(one) ? "holds what it must not" : null);
}
