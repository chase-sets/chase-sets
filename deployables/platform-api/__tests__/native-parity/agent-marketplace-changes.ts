import { createHash } from "node:crypto";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { keysOf, sameKept, throwAway } from "./agent-call-logs";
import { busy, expected, same, say, wrong } from "./agent-calls";
import { forget as forgetKeys, sameKeys } from "./agent-kept-keys";
import { during, throughMemberships } from "./agent-operators";
import {
  content,
  freed,
  internal,
  invalid,
  is,
  nobody,
  statusOf,
  unavailable,
  underSettings,
  without,
} from "./agent-reads";
import { atOnce, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { strike } from "./collections-failures";
import type { Answer, Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { committing, inserted } from "./identity-attempts";
import * as evidence from "./marketplace-evidence-steps";
import * as outside from "./marketplace-elsewhere";
import { policy, policyKey, rules } from "./marketplace-fixtures";
import { listed, onSale, pausedFor, slab, withdrawn } from "./marketplace-listing-changes";
import * as making from "./marketplace-listing-create";
import * as stock from "./marketplace-listing-stock";
import * as taking from "./marketplace-offer-accepts";
import { inForce } from "./marketplace-offer-changes";
import { begin as offering, caughtUp, own as offerable } from "./marketplace-offer-writes";
import { offer } from "./marketplace-offers";
import { align, attempt, context, events } from "./marketplace-review-told";
import * as strikes from "./marketplace-strikes";
import * as unlisted from "./marketplace-unlisted-changes";
import { address, card, listing, product, type Row } from "./marketplace-words";
import { ago, day } from "./times";
import { context as told } from "./user-history";

export { logs } from "./agent-reads";

type Headers = Readonly<Record<string, string>>;
type Given = Row | ((side: Side) => Row);

const submit = "marketplace.submit-offer";
const counter = "marketplace.counter-offer";
const bid = "marketplace.update-offer-price";
const accept = "marketplace.accept-offer";
const decline = "marketplace.decline-offer";
const create = "marketplace.create-listing";
const reprice = "marketplace.update-listing-price";
const publish = "marketplace.publish-listing";
const unpublish = "marketplace.unpublish-listing";
const start = "marketplace.start-unlisted-stock-review";
const setPrices = "marketplace.set-unlisted-stock-prices";
const confirm = "marketplace.confirm-unlisted-stock-listings";
const draft = "marketplace.create-listing-evidence-policy-draft";
const rollBack = "marketplace.create-listing-evidence-policy-rollback-draft";
const check = "marketplace.validate-listing-evidence-policy-draft";
const drop = "marketplace.reject-listing-evidence-policy-draft";
const activate = "marketplace.activate-listing-evidence-policy-draft";

/** What somebody agrees to, in the words of each. A policy is put in force by the hash of what it changes. */
const sentences = {
  [submit]: "Submit Offer.",
  [counter]: "Counter Offer.",
  [bid]: "Update Offer Price.",
  [accept]: "Accept Offer.",
  [decline]: "Decline Offer.",
  [create]: "Create Listing.",
  [reprice]: "Update Listing Price.",
  [publish]: "Publish Listing.",
  [unpublish]: "Unpublish Listing.",
  [start]: "Start Unlisted Stock Review.",
  [setPrices]: "Set Unlisted Stock Prices.",
  [confirm]: "Confirm Unlisted Stock Listings.",
  [draft]: "Create Listing Evidence Policy Draft.",
  [rollBack]: "Create Listing Evidence Policy Rollback Draft.",
  [check]: "Validate Listing Evidence Policy Draft.",
  [drop]: "Reject Listing Evidence Policy Draft.",
  [activate]: null,
} as const;
type Change = keyof typeof sentences;
const changes = Object.keys(sentences) as readonly Change[];
const ofOperators: ReadonlySet<Change> = new Set([draft, rollBack, check, drop, activate]);
const ofOffers: ReadonlySet<Change> = new Set([submit, counter, bid, accept, decline]);
const ofUnlisted: ReadonlySet<Change> = new Set([start, setPrices, confirm]);

const seller = "stranger";
const buyer = "owner";
const operator = "platform admin";
const doors = ["front", "back"] as const satisfies readonly Door[];
const another = "MCP tool accountId must match the authenticated actor account.";
const anew = "Use a new idempotencyKey: this one repeats this answer.";
const unknown =
  "The outcome of the call with this idempotency key is unknown. Look up whether it took effect. The key will not run it again.";
const belowFee = "Marketplace sales fee cannot exceed the basis amount.";
const isAway = "Offers are unavailable while you are Away from Offers.";
const inProgress = "A matching MCP tool call is already in progress. Retry later.";

/** `canonicalMarketplaceRequest` */
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join()}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const members = Object.entries(value).filter(([, one]) => one !== undefined);
  const inOrder = members.sort(([one], [other]) => (one < other ? -1 : 1));
  return `{${inOrder.map(([name, one]) => `${JSON.stringify(name)}:${canonical(one)}`).join()}}`;
};
const text = (value: unknown) => (typeof value === "string" ? value.trim() : value);
const orNull = (value: unknown) => (text(value) === "" ? null : (text(value) ?? null));
const shortest = (amount: unknown) =>
  String(text(amount))
    .replace(/^0+(?=\d)/u, "")
    .replace(/(?<=\.\d*?)0+$/u, "")
    .replace(/\.$/u, "");
const unlimited = { maxUnitsPerOrder: null, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: null };
const offerOf = (it: Row) => ({
  offerId: orNull(it.offerIdOverride) ?? undefined,
  counteredOfferId: text(it.counteredOfferId),
  ...Object.fromEntries(
    ["catalogItemId", "productId", "itemTitle", "priceAmount", "priceCurrencyCode"].map((name) => [
      name,
      text(it[name]),
    ]),
  ),
  itemSubtitle: orNull(it.itemSubtitle),
  productSummary: orNull(it.productSummary),
  selectedOptions: it.selectedOptions ?? [],
  shippingDestinationSnapshot: {
    ...{ company: null, line2: null, phone: null, email: null },
    ...(it.shippingDestinationSnapshot as Row | undefined),
  },
  quantityRequested: it.quantityRequested,
});
/** What an attempt of each is of. */
const requests: Readonly<Partial<Record<Change, (it: Row) => Row>>> = {
  [submit]: offerOf,
  [counter]: offerOf,
  [bid]: (it) => ({
    offerId: text(it.offerId),
    priceAmount: text(it.priceAmount),
    priceCurrencyCode: text(it.priceCurrencyCode),
  }),
  [accept]: (it) => ({
    offerId: text(it.offerId),
    listingId: text(it.listingId),
    feeQuoteFingerprint: orNull(it.feeQuoteFingerprint),
    acceptanceBatchId: null,
    acceptanceBatchSize: null,
  }),
  [decline]: (it) => ({ offerId: text(it.offerId) }),
  [create]: (it) => ({
    inventoryItemId: text(it.inventoryItemId),
    listingIdOverride: orNull(it.listingIdOverride),
    publicationScope: "native",
    priceAmount: shortest(it.priceAmount),
    priceCurrencyCode: text(it.priceCurrencyCode),
    quantityCap: it.quantityCap ?? null,
    purchaseLimits: { ...unlimited, ...(it.purchaseLimits as Row | undefined) },
  }),
  [reprice]: (it) => ({
    listingId: text(it.listingId),
    priceAmount: shortest(it.priceAmount),
    priceCurrencyCode: text(it.priceCurrencyCode),
  }),
  [publish]: (it) => ({ listingId: text(it.listingId) }),
  [unpublish]: (it) => ({ listingId: text(it.listingId), reason: "seller" }),
};

const wants = {
  catalogItemId: card(offerable.plain),
  productId: product(offerable.plain),
  itemTitle: "A card",
  shippingDestinationSnapshot: address,
  priceAmount: "10",
  priceCurrencyCode: "USD",
  quantityRequested: 1,
};
const price = { priceAmount: "19.99", priceCurrencyCode: "USD" };
const rule = (ruleId: string, minimumPhotoCount: number): Row => ({
  ruleId,
  explanationCode: `evidence.${ruleId}`,
  selector: { gradedItem: true, priceBand: { minimumAmount: "5.00" } },
  outcome: { minimumPhotoCount },
});
const drafted = { policyName: "What agents ask for", rules: [rule("of-the-dear", 4)] };
/** Each with arguments that fit, about nothing that is there. */
const ofNothing: Readonly<Record<Change, Row>> = {
  [submit]: { ...wants, catalogItemId: card(9_999), productId: product(9_999) },
  [counter]: { ...wants, catalogItemId: card(9_999), productId: product(9_999), counteredOfferId: offer(9_999) },
  [bid]: { offerId: offer(9_999), ...price },
  [accept]: { offerId: offer(9_999), listingId: listing(9_999), feeQuoteFingerprint: "quote-1" },
  [decline]: { offerId: offer(9_999), reason: "Too low." },
  [create]: { inventoryItemId: id("inv", 9_999), ...price },
  [reprice]: { listingId: listing(9_999), ...price },
  [publish]: { listingId: listing(9_999) },
  [unpublish]: { listingId: listing(9_999), reason: "On holiday." },
  [start]: {},
  [setPrices]: { revision: 7, prices: [{ inventoryItemId: unlisted.inventory(1), priceAmount: "4.99" }] },
  [confirm]: { revision: 7 },
  [draft]: { ...drafted, policyName: " " },
  [rollBack]: { policyId: "pol_nobody" },
  [check]: { policyId: "pol_nobody" },
  [drop]: { policyId: "pol_nobody" },
  [activate]: { policyId: "pol_nobody", effectiveFrom: "2026-01-01T00:00:00Z", impactAcknowledgmentHash: "sha256:1" },
};

/** All that is sent for a change under this name. What is given stands over what would be said for it. */
function whole(tool: Change, name: string, accountId: string, given: Row): Row {
  const isOffer = ofOffers.has(tool);
  const request = requests[tool]?.(given);
  return {
    ...(ofOperators.has(tool) ? {} : { accountId }),
    idempotencyKey: isOffer ? `kept ${name}` : name,
    ...(isOffer ? { attemptId: name } : {}),
    ...(request === undefined ? {} : { requestHash: createHash("sha256").update(canonical(request)).digest("hex") }),
    confirmed: true,
    confirmationText: sentences[tool] ?? given.impactAcknowledgmentHash,
    ...given,
  };
}
const send = (tool: Change, args: Row, headers: Headers): Ask =>
  say("tools/call", { name: tool, arguments: args }, headers);
const accountOf = (name: CallerName) =>
  name === seller ? accounts.stranger : name === operator ? accounts.platform : accounts.owner;
/** One change under a name of its own, whose arguments may be others on each side. */
function asks({ fixture }: Bench, tool: Change, given: Given, caller: CallerName, name = attempt()) {
  const { headers } = fixture.callers[caller];
  return (side: Side) =>
    send(tool, whole(tool, name, accountOf(caller), typeof given === "function" ? given(side) : given), headers);
}
const whoseIs = (tool: Change): CallerName =>
  ofOperators.has(tool) ? operator : [submit, counter, bid].some((one) => one === tool) ? buyer : seller;

let asked = 0;
/**
 * Asks for a change, and again at the other host. `wanted` is what it tells, the words it is refused in, or null for a
 * refusal in whatever words both have. The second answer is the first, and nothing more is stored.
 */
async function change(
  bench: Bench,
  name: string,
  tool: Change,
  given: Given,
  wanted: Row | string | null,
  stored = wanted === null || typeof wanted === "string" ? 0 : 1,
  attemptId?: string,
) {
  const ask = asks(bench, tool, given, whoseIs(tool), attemptId);
  const here = doors[(asked += 1) % 2]!;
  const before = await events(bench);
  const answers = await same(bench.compare, name, 200, ask, { door: here });
  is(bench, `${name}: its events`, (await events(bench)) - before, stored);
  const words = wrong(answers);
  if (wanted === null) {
    if (words === null || words.startsWith(internal)) bench.compare.note(name, `is told ${words}`);
  } else expected(bench, name, answers, typeof wanted === "string" ? wanted : null);
  if (typeof wanted === "object" && wanted !== null) {
    const says = content(answers) ?? {};
    for (const [part, value] of Object.entries(wanted)) is(bench, `${name}: its ${part}`, says[part], value);
  }
  const again = await same(bench.compare, `${name}, again`, 200, ask, { door: here === "front" ? "back" : "front" });
  is(bench, `${name}, again: its words`, wrong(again), words);
  is(bench, `${name}, again: its events`, (await events(bench)) - before, stored);
  // What was not stored took a place all the same.
  await align(bench);
  return answers;
}

/** Compares and throws away what both sides kept of the calls and of their keys. */
async function kept(bench: Bench, name: string, calls: number, keys: number) {
  await sameKept(bench, `what was kept of ${name}`, calls);
  await sameKeys(bench, `the keys of ${name}`, keys);
}

async function granted({ databases }: Bench) {
  const [membershipId, userId, accountId] = [id("mbr", 9), id("usr", 9), accounts.platform];
  const payload = { membershipId, userId, accountId, roleKey: "platform-admin" };
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
      streamId: `identity.membership-${membershipId}`,
      expectedVersion: "any",
      context: told(userId),
      events: [{ eventType: "identity.membership.granted", payload }],
    });
}

/** Who may not is told so before anything is looked for, and nothing is there for who may. */
export async function everybody(bench: Bench) {
  const before = await events(bench);
  for (const name of Object.keys(bench.fixture.callers) as CallerName[])
    for (const tool of changes) {
      const its = `${tool} for ${name}`;
      const [permission, scope] = ofOffers.has(tool)
        ? (["offers.manage", "offers:write"] as const)
        : (["listings.manage", "listings:write"] as const);
      const isNobody = bench.fixture.callers[name].may === null;
      const status = isNobody ? 401 : ofOperators.has(tool) ? 200 : statusOf(bench, name, permission, scope);
      const answers = await same(bench.compare, its, status, asks(bench, tool, ofNothing[tool], name));
      if (isNobody) expected(bench, its, answers, nobody);
      else if (ofOperators.has(tool)) expected(bench, its, answers, unavailable);
      // The seeds hold a review of this seller's that cannot be counted on.
      else if (wrong(answers)?.startsWith(internal) && !(tool === start && name === seller))
        bench.compare.note(its, "failed");
    }
  is(bench, "the events of all of them", await events(bench), before);
  await kept(bench, "every caller", 250, 20);
  await granted(bench);
}

/** What does not fit a schema, what is not agreed to, and what an account may not. */
export async function misfits(bench: Bench) {
  for (const tool of changes) {
    const { headers } = bench.fixture.callers[whoseIs(tool)];
    const fits = whole(tool, attempt(), accountOf(whoseIs(tool)), ofNothing[tool]);
    const names = Object.keys(fits).filter((name) => name !== "confirmed");
    const otherKind = (of: string) => (typeof fits[of] === "number" ? "5" : 5);
    for (const [name, given] of [
      ["more than it takes", { ...fits, more: 1 }],
      ["nothing", {}],
      ...names.map((left) => [`no ${left}`, { ...fits, [left]: undefined }] as const),
      ...names.map((odd) => [`another kind of ${odd}`, { ...fits, [odd]: otherKind(odd) }] as const),
    ] as const) {
      const its = `${tool} given ${name}`;
      const answers = await same(bench.compare, its, 200, send(tool, given, headers));
      if (!wrong(answers)?.startsWith(invalid)) bench.compare.note(its, `says ${wrong(answers)}`);
    }
    const isOfAccount = !ofOperators.has(tool);
    for (const [name, given, isAsked] of [
      ["other words", { confirmationText: "Yes." }, true],
      ["no words", { confirmationText: " " }, true],
      ["no yes", { confirmed: false }, true],
      ["another's account", { accountId: accounts.recovery }, isOfAccount],
      ["only a try", { dryRun: true }, isOfAccount && !ofUnlisted.has(tool)],
      ["what is not there", {}, tool !== start],
    ] as const) {
      const wanted = name === "another's account" ? another : null;
      if (isAsked) await change(bench, `${tool} with ${name}`, tool, { ...ofNothing[tool], ...given }, wanted);
    }
  }
  for (const tool of [bid, create, reprice] as const) {
    const its = `${tool} with its yes beside the others`;
    const { confirmed, ...rest } = whole(tool, attempt(), accountOf(whoseIs(tool)), ofNothing[tool]);
    const params = { name: tool, arguments: rest, confirmation: { confirmed, text: sentences[tool] } };
    const answers = await same(
      bench.compare,
      its,
      200,
      say("tools/call", params, bench.fixture.callers[whoseIs(tool)].headers),
    );
    const words = wrong(answers);
    bench.compare.note(its, words === null || words.startsWith(internal) ? `says ${words}` : null);
  }
  await kept(bench, "misfits", 300, 15);
}

type Told = Readonly<{ result?: Readonly<{ structuredContent?: Row }> }>;
const idOf = (answers: Answers, name: string) => (side: Side) => ({
  [name]: answers[side].json<Told>().result?.structuredContent?.[name],
});

/** Once the host has forgotten its keys, a name is known to what was changed under it. */
async function forgotten(
  bench: Bench,
  name: string,
  tool: Change,
  [given, other]: readonly [Row, Row | null],
  wanted: Row,
  stored = 1,
) {
  const its = attempt();
  await change(bench, name, tool, given, wanted, stored, its);
  await forgetKeys(bench);
  await change(bench, `${name}, once its key is forgotten`, tool, given, wanted, 0, its);
  await forgetKeys(bench);
  if (other === null) return;
  await change(bench, `${name}, for something else`, tool, other, null, 0, its);
  await forgetKeys(bench);
}

export async function listings(bench: Bench) {
  await making.begin(bench);
  const fee = await stock.begin(bench);
  const one = await making.stocked(bench, 9);
  const at = (inventoryItemId: string, more: Row = {}) => ({ inventoryItemId, ...price, quantityCap: 2, ...more });
  const made = { version: 1, status: "draft" };
  const first = await change(bench, "a listing", create, at(one), { ...made, inventoryItemId: one }, 2);
  const its = idOf(first, "listingId");
  const and =
    (more: Row = {}) =>
    (side: Side) => ({ ...its(side), ...more });
  const as = (status: string) => (version: number) => ({ version, status });
  const [onSaleAt, pricedAt, offAt] = [as("published"), as("price-updated"), as("unpublished")] as const;
  await change(bench, "it goes on sale", publish, and({ feeQuoteFingerprint: fee }), onSaleAt(3), 3);
  const cheaper = and({ priceAmount: " 018.50 ", priceCurrencyCode: "USD", feeQuoteFingerprint: fee });
  await change(bench, "it costs less", reprice, cheaper, pricedAt(4));
  await change(bench, "the price it has", reprice, cheaper, pricedAt(4), 0);
  const nearly = and({ priceAmount: "0.01", priceCurrencyCode: "USD" });
  await change(bench, "it costs less than its fee", reprice, nearly, belowFee);
  const off = and({ reason: "On holiday." });
  await change(bench, "it is taken off sale", unpublish, off, offAt(5));
  await change(bench, "it is taken off sale twice", unpublish, off, offAt(5), 0);
  await change(bench, "it goes on sale again", publish, and(), onSaleAt(7), 3);

  const own = "lst_own_of_an_agent";
  const limits = { purchaseLimits: { maxUnitsPerOrder: 1, maxUnitsPerDay: 2 }, listingIdOverride: ` ${own} ` };
  await change(bench, "one at its own id", create, at(one, limits), { ...made, id: own }, 2);
  await change(bench, "one that is there", create, at(one, { listingIdOverride: own }), { ...made, id: own }, 0);
  const dear = { quantityCap: undefined, priceAmount: "9999999999.99" };
  await change(bench, "all there is", create, at(one, dear), made, 2);
  await change(bench, "one in euros", create, at(one, { priceCurrencyCode: "EUR" }), made, 2);
  const inSlab = await making.stocked(bench, 3, making.ofSlab());
  await change(bench, "a card in a slab", create, at(inSlab), made, 2);
  const unmeasured = await making.stocked(bench, 3, making.ofUnmeasured);
  for (const [name, given, words] of [
    ["no item", { inventoryItemId: " " }, null],
    ["an odd item", { inventoryItemId: "one" }, "inventoryItemId must start with inv_."],
    ["an item with a space", { inventoryItemId: "inv_a b" }, null],
    ["a long item", { inventoryItemId: `inv_${"x".repeat(1_100)}` }, null],
    ["another's item", { inventoryItemId: id("inv", 1) }, null],
    ["a card without a measure", { inventoryItemId: unmeasured }, null],
    ["an odd id", { listingIdOverride: "own" }, "listingIdOverride must start with lst_."],
    ["an id without an end", { listingIdOverride: "lst_" }, null],
    ["an id with a space", { listingIdOverride: "lst_a b" }, null],
    ["no price", { priceAmount: " " }, "priceAmount is required."],
    ["a price of nothing", { priceAmount: "0" }, null],
    ["a price that is none", { priceAmount: "ten" }, null],
    ["a price below its fee", { priceAmount: "0.01" }, belowFee],
    ["no currency", { priceCurrencyCode: " " }, "priceCurrencyCode is required."],
    ["an odd currency", { priceCurrencyCode: "US1" }, "priceCurrencyCode must be a three-letter ISO-4217 code."],
    ["none of it", { quantityCap: 0 }, "quantityCap must be a positive integer."],
    ["less than none", { quantityCap: -1 }, "quantityCap must be a positive integer."],
    ["more than can be counted", { quantityCap: 2 ** 31 }, null],
    [
      "a limit of none",
      { purchaseLimits: { maxUnitsPerDay: 0 } },
      "purchaseLimits.maxUnitsPerDay must be a positive integer.",
    ],
    ["another hash", { requestHash: "0".repeat(64) }, null],
    ["a hash that is none", { requestHash: "0" }, null],
    ["a short name", { idempotencyKey: "short" }, null],
  ] as const)
    await change(bench, `a listing with ${name}`, create, at(one, given), words);

  const late = await listed(bench, [withdrawn]);
  const there = await listed(bench, [onSale]);
  for (const tool of [reprice, publish, unpublish] as const) {
    for (const [name, listingId, words] of [
      ["no id", " ", null],
      ["an odd id", "one", "listingId must start with lst_."],
      ["an id with a space", "lst_a b", null],
      ["a long id", `lst_${"x".repeat(1_100)}`, null],
      ["one that is gone", late, null],
      ["another's", listing(1), null],
    ] as const)
      await change(bench, `${tool} of ${name}`, tool, { ...ofNothing[tool], listingId }, words);
    for (const [name, given] of [
      ["another hash", { requestHash: "0".repeat(64) }],
      ["a hash that is none", { requestHash: "A".repeat(64) }],
      ["a short name", { idempotencyKey: "short" }],
      ["a name that is none", { idempotencyKey: `${"a".repeat(30)}.` }],
    ] as const)
      await change(bench, `${tool} with ${name}`, tool, { ...ofNothing[tool], listingId: there, ...given }, null);
  }
  for (const [name, given] of [
    ["nothing", { priceAmount: "0.00" }],
    ["what is no price", { priceAmount: "1e3" }],
    ["no currency", { priceCurrencyCode: "" }],
    ["an odd currency", { priceCurrencyCode: "dollars" }],
  ] as const)
    await change(bench, `a price of ${name}`, reprice, { listingId: there, ...price, ...given }, null);

  // What a listing lacks is kept with it, where its stock lets it go on sale at all.
  const short = await stock.stocked(bench, 4);
  await change(bench, "more than there is", publish, { listingId: short }, null, 1);
  await change(bench, "one of nothing in stock", publish, { listingId: await listed(bench) }, null);
  const lent = await stock.stocked(bench, 5);
  await outside.added(bench, stock.itemOf(lent));
  const may = "The item may sell in an outside listing.";
  await change(bench, "one that may sell elsewhere", publish, { listingId: lent }, may);
  await outside.silent(bench, async () => {
    const unsure = "Whether the item is listed elsewhere is unavailable.";
    await change(bench, "one nobody can say it of", publish, { listingId: lent }, unsure);
  });
  await outside.confirmed(bench, stock.itemOf(lent));
  await change(bench, "one that no longer may", publish, { listingId: lent }, onSaleAt(3), 4);
  await inForce(bench, policyKey, policy(rules));
  const bare = await stock.stocked(bench, 9);
  await change(bench, "one without its photos", publish, { listingId: bare }, "Listing evidence is incomplete.", 1);
  const unnumbered = await stock.stocked(bench, 9, [], slab);
  await change(bench, "a slab without its number", publish, { listingId: unnumbered }, null);
  await inForce(bench, policyKey, null);
  await kept(bench, "listings", 100, 40);

  const costs = { listingId: there, ...price };
  await forgotten(bench, "a price", reprice, [costs, { ...costs, priceAmount: "20" }], pricedAt(3));
  const holiday = { listingId: there, reason: "On holiday." };
  await forgotten(bench, "an end", unpublish, [holiday, { ...holiday, listingId: short }], offAt(4));
  await sameKept(bench, "what was kept of forgotten names", 12);
  await bench.sync();
}

/** What is offered for a card, and in answer to another offer. */
export async function offers(bench: Bench) {
  await offering(bench, false);
  await change(bench, "an offer of one who is away", submit, wants, isAway);
  await taking.begin(bench, false);
  const made = { version: 1, status: "submitted" };
  const mine = offer(9_100);
  await change(bench, "an offer", submit, wants, { ...made, catalogItemId: wants.catalogItemId }, 2);
  const more = { itemSubtitle: " Holo ", productSummary: "One card", selectedOptions: [], offerIdOverride: mine };
  await change(bench, "an offer at its own id", submit, { ...wants, ...more }, { ...made, id: mine }, 2);
  await change(bench, "an offer that is there", submit, { ...wants, offerIdOverride: mine }, null);
  const back = { ...wants, counteredOfferId: ` ${mine} `, priceAmount: "12.50" };
  await change(bench, "an answer", counter, back, { version: 1, status: "countered", counteredOfferId: mine }, 2);
  for (const [tool, whole] of [
    [submit, wants],
    [counter, back],
  ] as const)
    for (const [name, given, words] of [
      ["no name", { attemptId: " " }, "attemptId is required."],
      ["an odd name", { attemptId: "short" }, null],
      ["no hash", { requestHash: " " }, "requestHash is required."],
      ["another hash", { requestHash: "0".repeat(64) }, null],
      ["an odd id", { offerIdOverride: "own" }, "offerIdOverride must start with off_."],
      ["an odd card", { catalogItemId: "one" }, "catalogItemId must start with cat_."],
      ["no product", { productId: " " }, "productId is required."],
      ["no title", { itemTitle: "" }, "itemTitle is required."],
      ["a long title", { itemTitle: "x".repeat(2_000) }, null],
      ["no price", { priceAmount: " " }, "priceAmount is required."],
      ["a price of nothing", { priceAmount: "0" }, null],
      ["an odd currency", { priceCurrencyCode: "dollars" }, null],
      ["none of it", { quantityRequested: 0 }, "quantityRequested must be a positive integer."],
      ["more than can be counted", { quantityRequested: 2 ** 31 }, null],
      ["nobody to send it to", { shippingDestinationSnapshot: { ...address, name: " " } }, null],
      ["nowhere to send it", { shippingDestinationSnapshot: { ...address, city: " " } }, null],
      ["a draft", { catalogItemId: card(offerable.draft), productId: product(offerable.draft) }, null],
      ["the product of another card", { productId: product(1) }, null],
      ["nothing chosen", { catalogItemId: card(offerable.chosen), productId: product(offerable.chosen) }, null],
    ] as const)
      await change(bench, `${tool} with ${name}`, tool, { ...whole, ...given }, words);
  const costs = (priceAmount: string, more: Row = {}) => ({
    ...{ offerId: mine, priceAmount, priceCurrencyCode: "USD" },
    ...more,
  });
  const its = (version: number) => ({ id: mine, version, status: "submitted" });
  await change(bench, "an offer that costs more", bid, costs(" 11.5 ", { offerId: ` ${mine} ` }), its(2), 2);
  await change(bench, "an offer that costs what it did", bid, costs("11.50"), its(2), 1);
  for (const [name, given, words] of [
    ["an odd offer", { offerId: "one" }, "offerId must start with off_."],
    ["an id with a space", { offerId: "off_a b" }, null],
    ["an offer nobody made", { offerId: offer(9_998) }, null],
    ["no name", { attemptId: "" }, "attemptId is required."],
    ["an odd name", { attemptId: "short" }, null],
    ["no hash", { requestHash: "" }, "requestHash is required."],
    ["another hash", { requestHash: "0".repeat(64) }, null],
    ["no price", { priceAmount: " " }, "priceAmount is required."],
    ["a price of nothing", { priceAmount: "0" }, null],
    ["a price that is none", { priceAmount: "ten" }, null],
    ["no currency", { priceCurrencyCode: "" }, "priceCurrencyCode is required."],
    ["an odd currency", { priceCurrencyCode: "dollars" }, null],
  ] as const)
    await change(bench, `a new price with ${name}`, bid, costs("12", given), words);
  // Which offer is answered is looked at before anything else.
  const odd = { ...back, counteredOfferId: "one", dryRun: true };
  await change(bench, "an answer to an odd one", counter, odd, "counteredOfferId must start with off_.");
  await kept(bench, "offers", 60, 30);
  await forgotten(bench, "one more offer", submit, [wants, { ...wants, priceAmount: "11" }], made, 2);
  await forgotten(bench, "one more price", bid, [costs("13"), costs("14")], its(3), 2);
  await sameKept(bench, "what was kept of a forgotten offer", 12);
  await caughtUp(bench);
}

/** An offer that is accepted takes a place, or says that there is none now. */
export async function accepted(bench: Bench) {
  await taking.begin(bench, false);
  const there = await taking.forSale(bench);
  const theirs: string[] = [];
  for (let n = 0; n < 7; n += 1) theirs.push(await taking.wanted(bench));
  await caughtUp(bench);
  const [one, two, three, four, five, six, seven] = theirs as [string, string, string, string, string, string, string];
  const feeQuoteFingerprint = await taking.feeOf(bench, one, there);
  const its = (offerId: string, more: Row = {}) => ({ offerId, listingId: there, feeQuoteFingerprint, ...more });
  const isTaken = { version: 2, status: "accepted" };
  await change(bench, "an offer that is accepted", accept, its(one, { reason: "A fair price." }), isTaken, 5);
  await change(bench, "one that was accepted", accept, its(one), isTaken, 0);
  const off = await listed(bench, [onSale, pausedFor("seller")]);
  for (const [name, given, words] of [
    ["an odd offer", { offerId: "one" }, "offerId must start with off_."],
    ["no listing", { listingId: " " }, "listingId is required."],
    ["an odd listing", { listingId: "one" }, null],
    ["no name", { attemptId: "" }, "attemptId is required."],
    ["an odd name", { attemptId: "short" }, null],
    ["no hash", { requestHash: "" }, "requestHash is required."],
    ["another hash", { requestHash: "0".repeat(64) }, null],
    ["no fee", { feeQuoteFingerprint: " " }, null],
    ["another fee", { feeQuoteFingerprint: "quote-1" }, null],
    ["another's listing", { listingId: listing(1) }, null],
    ["a listing that is off sale", { listingId: off }, null],
  ] as const)
    await change(bench, `accepted with ${name}`, accept, its(two, given), words);

  await taking.limitTo(bench, 0);
  const full = wrong(await change(bench, "accepted once a seller has all they take", accept, its(two), null));
  if (!/Now: \d+ of 0 places taken\./u.test(full ?? "")) bench.compare.note("a full seller", `is told ${full}`);
  await taking.limitTo(bench, null);
  await taking.known(bench, there, 0);
  const gone = wrong(await change(bench, "accepted once orders took all there is", accept, its(two), null));
  if (!gone?.endsWith(anew)) bench.compare.note("a listing that is all sold", `is told ${gone}`);
  for (const side of sides)
    await bench.databases.on(side, "ordering").query("UPDATE ordering_listing_quantities SET quantity = 9");
  await outside.added(bench, stock.itemOf(there));
  await change(bench, "accepted while it may sell elsewhere", accept, its(two), null);
  await outside.silent(bench, () => change(bench, "accepted while nobody can say it", accept, its(two), null));
  await outside.confirmed(bench, stock.itemOf(there));
  await taking.placed(bench, "what agents accepted");

  // The version is that of all that a seller turned down.
  const no = (version: number) => ({ version, status: "declined" });
  await change(bench, "an offer that is turned down", decline, { offerId: ` ${three} `, reason: "Too low." }, no(1), 2);
  for (const [name, given, words] of [
    ["one that was", { offerId: three }, "Offer match has already been declined."],
    ["an odd offer", { offerId: "one" }, "offerId must start with off_."],
    ["no name", { attemptId: "" }, "attemptId is required."],
    ["another hash", { requestHash: "0".repeat(64) }, null],
    ["one nobody made", { offerId: offer(9_998) }, null],
  ] as const)
    await change(bench, `turned down with ${name}`, decline, { offerId: two, reason: "Too low.", ...given }, words);
  await change(bench, "turned down after it was accepted", decline, { offerId: one, reason: "No." }, no(2), 2);
  await kept(bench, "answers", 40, 20);
  const noTo = (offerId: string) => ({ offerId, reason: "No." });
  // A name is known to the offer it was used for.
  await forgotten(bench, "one more no", decline, [noTo(four), null], no(3), 2);
  await change(bench, "another no", decline, noTo(five), no(4), 2);
  await forgotten(bench, "one more that is accepted", accept, [its(six), its(seven)], isTaken, 5);
  await taking.placed(bench, "all that agents accepted");
  await sameKept(bench, "what was kept of forgotten answers", 12);
  await caughtUp(bench);
}

/** A review of the stock that nobody listed is started, priced and confirmed. No event says so. */
export async function reviewed(bench: Bench) {
  const step = async (name: string, tool: Change, given: Row, wanted: Row | null) => {
    const answers = await change(bench, name, tool, given, wanted && {}, 0);
    const review = (content(answers)?.review ?? {}) as Row;
    for (const [part, value] of Object.entries(wanted ?? {})) is(bench, `${name}: its ${part}`, review[part], value);
    await unlisted.kept(bench, name);
  };
  const [one, two, three] = [1, 2, 3].map(unlisted.inventory) as [string, string, string];
  const at = (inventoryItemId: string, priceAmount: string | null) => ({ inventoryItemId, priceAmount });
  await unlisted.begin(bench, null);
  await step("a first review", start, {}, { status: "pricing", revision: 1 });
  await step("a review that is being priced", start, {}, { status: "pricing", revision: 1 });
  await step("a price for a review that is being priced", setPrices, { revision: 1, prices: [at(one, "1")] }, null);
  await unlisted.begin(bench);
  const all = [at(one, null), at(two, " 4.5 "), at(three, "003")];
  await step("prices", setPrices, { revision: 3, prices: all }, { status: "ready", revision: 4 });
  await step("prices for what it was", setPrices, { revision: 3, prices: all }, null);
  for (const [name, given] of [
    ["no revision", { revision: 0 }],
    ["less than no revision", { revision: -3 }],
    ["a revision nobody counts to", { revision: 2 ** 53 }],
    ["no prices", { prices: [] }],
    ["blanks", { prices: [at("", ""), at(one, "")] }],
    ["a price that is none", { prices: [at(one, "ten")] }],
    ["a price of nothing", { prices: [at(one, "0")] }],
    ["one item twice", { prices: [at(one, "1"), at(one, "2")] }],
    ["an item nobody has", { prices: [at(unlisted.inventory(99), "1")] }],
  ] as const)
    await step(`prices with ${name}`, setPrices, { revision: 4, prices: [at(one, "1")], ...given }, null);
  for (const revision of [0, 3]) await step(`a yes to revision ${revision}`, confirm, { revision }, null);
  await step("a yes", confirm, { revision: 4 }, { status: "listing", revision: 5 });
  await step("a second yes", confirm, { revision: 4 }, { status: "listing", revision: 5 });
  await step("a review that is being listed", start, {}, { status: "listing", revision: 5 });
  await unlisted.begin(bench, { priced_at: ago(day + 60_000) });
  await step("a yes to old prices", confirm, { revision: 3 }, null);
  await unlisted.begin(bench, {}, []);
  await step("a yes to nothing", confirm, { revision: 3 }, null);
  await unlisted.begin(bench, null);
  await kept(bench, "unlisted stock", 40, 20);
}

/** A policy is drafted, checked, put in force, dropped and brought back by whoever operates the platform. */
export async function ruled(bench: Bench) {
  await evidence.forget(bench);
  const made = async (name: string, given: Row) => {
    await bench.sync();
    return idOf(await change(bench, name, draft, given, {}), "policyId");
  };
  const first = await made("a policy", drafted);
  const isRight = await change(bench, "a policy that is checked", check, first, { valid: true, version: 2 });
  const { previewHash } = (content(isRight)?.impactPreview ?? {}) as Readonly<{ previewHash?: string }>;
  const begins = "2026-01-01T00:00:00Z";
  const from =
    (effectiveFrom: string, more: Row = {}) =>
    (side: Side) => ({ ...first(side), effectiveFrom, impactAcknowledgmentHash: previewHash, ...more });
  for (const [name, given] of [
    ["another hash", from(begins, { impactAcknowledgmentHash: "sha256:1", confirmationText: "sha256:1" })],
    ["no beginning", from(" ")],
    ["an odd beginning", from("soon")],
    ["an end before its beginning", from(begins, { effectiveUntil: "2025-01-01T00:00:00Z" })],
    ["other words than its hash", from(begins, { confirmationText: "Yes." })],
  ] as const)
    await change(bench, `in force with ${name}`, activate, given, null);
  await change(bench, "a policy in force", activate, from(begins), { version: 1, scheduled: false }, 2);
  await evidence.settled(bench);
  await change(bench, "a policy in force twice", activate, from(begins), null);
  for (const tool of [check, drop] as const) await change(bench, `${tool} of one in force`, tool, first, null);

  const nowhere = { ...rule("of-nobody", 1), selector: { catalogItemIds: ["cat_nobody"], productIds: ["prd_nobody"] } };
  const strange = await made("a policy of what nobody knows", { ...drafted, rules: [nowhere] });
  await change(bench, "a policy of what nobody knows, checked", check, strange, { valid: false }, 0);
  await change(bench, "a policy that is dropped", drop, strange, { version: 2 });
  await change(bench, "a policy that is dropped twice", drop, strange, null);
  for (const [name, given] of [
    ["no name", { policyName: " " }],
    ["the same rule twice", { rules: [rule("one", 1), rule("one", 2)] }],
    ["a rule without a name", { rules: [rule("", 1)] }],
    ["fewer photos than none", { rules: [rule("one", -1)] }],
  ] as const)
    await change(bench, `a policy with ${name}`, draft, { ...drafted, ...given }, null);

  const ids: Partial<Record<Side, string>> = {};
  for (const side of sides) {
    const { rows } = await bench.databases.on(side, context).query<{
      id: string;
    }>("SELECT document_id AS id FROM platform_policy_documents WHERE policy_key = $1 AND status = 'active'", [policyKey]);
    is(bench, `the policies in force, ${side}`, rows.length, 1);
    ids[side] = rows[0]?.id;
  }
  await change(bench, "a policy that is brought back", rollBack, (side) => ({ policyId: ids[side] }), {});
  await change(bench, "a dropped one that is brought back", rollBack, strange, null);
  await kept(bench, "policies", 40, 20);
  await evidence.forget(bench);
}

/** Where a database fails, nobody knows what came of the change, and its key stays used. */
export async function failures(bench: Bench) {
  await stock.begin(bench);
  const one = await stock.stocked(bench, 9);
  await bench.sync();
  for (const [name, tool, table, given] of [
    ["what goes on sale", publish, "marketplace_supply_items", { listingId: one }],
    ["an offer", submit, "marketplace_catalog_items", wants],
    ["a review", start, "marketplace_unlisted_stock_reviews", {}],
    ["a policy", rollBack, "platform_policy_documents", { policyId: "pol_nobody" }],
  ] as const) {
    const its = `${name} that fails`;
    const ask = asks(bench, tool, given, whoseIs(tool));
    await without(bench, context, table, async () =>
      expected(bench, its, await same(bench.compare, its, 200, ask), `${internal} ${unknown}`),
    );
    for (const door of doors)
      expected(bench, `${its}, ${door}`, await same(bench.compare, `${its}, ${door}`, 200, ask, { door }), inProgress);
  }
  const never = asks(bench, submit, { ...wants, itemTitle: "A\u0000card" }, buyer);
  const its = "an offer that no database takes";
  expected(bench, its, await same(bench.compare, its, 200, never), `${internal} ${unknown}`);
  await align(bench);
  await change(bench, "what goes on sale at last", publish, { listingId: one }, { version: 4 }, 4);
  // Who asks while the first may still be going on leaves nothing.
  await kept(bench, "failures", 7, 6);
}

/** Both sides have stored the same, in every column. */
export async function stored(bench: Bench) {
  const { compare, databases } = bench;
  await caughtUp(bench);
  for (const [table, key] of [
    ["event_store_events", "global_position"],
    ["event_store_streams", "stream_id"],
    ["marketplace_listing_pages", "listing_id"],
    ["marketplace_offer_pages", "updated_at, offer_id"],
    ["marketplace_offer_seller_declines", "offer_id, seller_account_id"],
    ["marketplace_supply_items", "item_id"],
    ["event_owner_stream_invalidations", "owner_stream_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, context);
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  // The seeds have a listing with one of its events gone.
  await strikes.gaps(bench, 1);
}

async function alone({ compare }: Bench, name: string, ask: Ask, door: Door = "front"): Promise<Answers> {
  const native = await compare.alone(name, "native", ask, door, 200);
  return { native, typescript: native };
}

/** One key changes something once, however many ask at once and whoever dies. */
export async function crowds(bench: Bench) {
  await taking.begin(bench, false);
  const there = await taking.forSale(bench);
  const theirs = await taking.wanted(bench);
  await caughtUp(bench);
  const feeQuoteFingerprint = await taking.feeOf(bench, theirs, there);
  const words = (answer: Answer) => wrong({ native: answer, typescript: answer });

  let before = await events(bench);
  await freed(bench);
  const takes = () => asks(bench, accept, { offerId: theirs, listingId: there, feeQuoteFingerprint }, seller)("native");
  await atOnce(bench, "one offer under many keys", [200], strikes.times(takes));
  is(bench, "the events of one offer", await events(bench), before + 5);

  const costs = (priceAmount: string) =>
    asks(bench, reprice, { listingId: there, priceAmount, priceCurrencyCode: "USD" }, seller)("native");
  before = await events(bench);
  const one = costs("24.00");
  await freed(bench);
  const once = await atOnce(
    bench,
    "one key many times",
    [200],
    strikes.times(() => one),
  );
  const odd = once.map(words).filter((it) => it !== null && it !== inProgress && it !== busy);
  is(bench, "what else is told of one key", odd, []);
  is(bench, "the events of one key", await events(bench), before + 1);

  const event = "marketplace.listing.price-updated";
  for (const isStored of [false, true]) {
    const name = `${isStored ? "as" : "before"} a price is stored`;
    const dies = costs(isStored ? "23.00" : "22.00");
    before = await events(bench);
    await strike(bench, context, name, dies, isStored ? committing(event) : inserted(event), isStored);
    await freed(bench);
    is(bench, name, await events(bench), before + Number(isStored));
    for (const wanted of [inProgress, unknown]) {
      for (const door of doors)
        expected(bench, `${name}, ${door}`, await alone(bench, `${name}, ${door}`, dies, door), wanted);
      await bench.databases
        .control()
        .query(
          `UPDATE ${keysOf("native")} SET updated_at = updated_at - interval '2 minutes' WHERE status = 'pending'`,
        );
    }
    is(bench, `${name}, in the end`, await events(bench), before + Number(isStored));
  }
  await strikes.gaps(bench, 1);
  await throwAway(bench);
  await forgetKeys(bench);
}

/** A tool is answered here only while the route that does the same is. */
export async function settings(bench: Bench) {
  const offered = "POST /api/marketplace/account/offers/submitted";
  await underSettings(
    bench,
    Object.fromEntries(changes.map((tool) => [tool, asks(bench, tool, ofNothing[tool], whoseIs(tool))("native")])),
    [
      ["without Marketplace", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }, changes],
      ["with every change left", { PLATFORM_API_NATIVE_EXCEPT: "marketplace:writes" }, changes],
      ["with what is offered left", { PLATFORM_API_NATIVE_EXCEPT: offered }, [submit, counter]],
      ["with what an offer costs left", { PLATFORM_API_NATIVE_EXCEPT: `PATCH ${offered.slice(5)}/{id}/price` }, [bid]],
      ["with new listings left", { PLATFORM_API_NATIVE_EXCEPT: "POST /api/marketplace/account/listings" }, [create]],
    ],
  );
  await throwAway(bench);
  await forgetKeys(bench);
}

/** Whoever operates the platform, for as long as Identity says so. */
export async function operating(bench: Bench) {
  for (const side of sides)
    for (const table of ["event_store_events", "event_store_streams"])
      await bench.databases
        .on(side, "identity")
        .query(`DELETE FROM ${table} WHERE stream_id = $1`, [`identity.membership-${id("mbr", 9)}`]);
  await throughMemberships(bench, async (when, callers, isOperator) => {
    for (const [name, headers] of Object.entries(callers))
      for (const tool of when === during ? ofOperators : ([check] as const)) {
        const its = `${tool} for the ${name} ${when}`;
        const may = isOperator && name !== "agent without operations" && name !== "agent that reads";
        const ask = send(tool, whole(tool, attempt(), "", ofNothing[tool]), headers);
        const answers = await same(bench.compare, its, 200, ask);
        bench.compare.note(its, (wrong(answers) === unavailable) === !may ? null : `says ${wrong(answers)}`);
      }
  });
  await throwAway(bench);
  await forgetKeys(bench);
}
