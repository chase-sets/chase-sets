import { everyCaller, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import { expected, odd, post } from "./checkout-cart-changes";
import { carts } from "./checkout-cart-fixtures";
import { card, cartLine, fill, lessAt, listing, product, wares, type Ware } from "./checkout-entry-fixtures";
import { attemptId } from "./checkout-fixtures";
import { cart, judged, session } from "./checkout-reads";
import type { Answers, Ask, Door } from "./compare";
import { sides } from "./databases";
import { align, blocking } from "./identity-attempts";
import { guest } from "./ordering-fixtures";
import type { PgPoolClient } from "@chase-sets/event-core-postgres";

type Row = Readonly<Record<string, unknown>>;
type Headers = Readonly<Record<string, string>>;
type Judged = Readonly<{ readiness: Readonly<{ snapshotId: string; sourceRevision: string }> }>;
export type Begun = Readonly<{ session_id: string }>;

export const sessions = "/account/checkout-sessions";
export const quote = `${cart}/delivered-quote`;
const presented = (cart: string) => ({ "x-checkout-anonymous-cart-id": cart });
const at = (id: string) => `${sessions}/${id}`;

/** Gives the next event the same position on both sides, in every database a checkout writes to. */
export const level = async (bench: Bench) => {
  await align(bench, "checkout");
  await align(bench, "inventory");
};
export async function told(
  bench: Bench,
  name: string,
  status: number,
  ask: Ask,
  word: string,
  door: Door = "front",
): Promise<Answers> {
  const answers = await bench.compare.same(name, status, ask, { door });
  const { text } = answers.typescript;
  const near = Math.max(text.indexOf(`"deliveredQuote"`), 0);
  bench.compare.note(name, text.includes(word) ? null : `does not say ${word}: ${text.slice(near, near + 900)}`);
  return answers;
}
const idOf = (answers: Answers) => answers.typescript.json<Begun>().session_id;

/** The cart as it is judged now, as a checkout names it. */
export async function judge(bench: Bench, caller: CallerName, decisions: Row = {}, headers: Headers = {}) {
  const ask = post(bench, judged, decisions, caller, headers);
  const { typescript } = await bench.compare.same(`the cart of ${caller} judged`, 200, ask);
  const { snapshotId, sourceRevision } = typescript.json<Judged>().readiness;
  return {
    type: "cart",
    readinessSnapshotId: snapshotId,
    readinessSourceRevision: sourceRevision,
    readinessDecisions: decisions,
  };
}
export const begin = (bench: Bench, body: unknown, caller: CallerName = "stranger", headers: Headers = {}) =>
  post(bench, sessions, body, caller, headers);

export const bought = (ware: Ware, change: Row = {}, of: number = wares[ware]): Row => ({
  type: "buy-now",
  listingId: listing(of),
  lockedListingId: listing(of),
  catalogItemId: card(ware),
  productId: product(ware),
  selectedOptions: [],
  quantity: 1,
  ...change,
});
const offered = (change: Row = {}): Row => ({
  type: "offer-intent",
  catalogItemId: card("unsold"),
  productId: product("unsold"),
  selectedOptions: [],
  quantity: 2,
  offerPriceAmount: "12.50",
  offerPriceCurrencyCode: "usd",
  ...change,
});
const swap = (decision: "accepted" | "declined") => ({
  optimization: { decision, lineId: id("cli", 612), listingId: listing(lessAt) },
});
export const mixed = (owner: string) => [
  cartLine(owner, 611, "plain", 2),
  cartLine(owner, 612, "cheaper", 1, wares.cheaper),
  cartLine(owner, 613, "other", 3),
];

/** Every kind of caller on every new route. */
export async function callers(bench: Bench) {
  await everyCaller(bench, "a caller", [
    ["POST", sessions, 400],
    ["POST", `${session(699)}/fulfillment-preview`, 404],
    ["POST", `${session(699)}/cancel`, 404],
  ]);
  for (const [name, caller] of Object.entries(bench.fixture.callers))
    for (const method of ["GET", "HEAD"])
      await bench.compare.same(
        `${method} the quote by ${name}`,
        refusal(caller, "a caller") ?? (name === "checkout guest" ? 403 : 200),
        bench.at(quote, name as CallerName, { method }),
      );
  await level(bench);
}

/** A checkout that begins with a cart, as it stands or with the cheaper Listing. */
export async function ofCarts(bench: Bench) {
  const { compare, sync } = bench;
  await level(bench);
  const begun: string[] = [];
  for (const [caller, owner] of [
    ["stranger", accounts.stranger],
    ["checkout guest", guest],
  ] as const) {
    await fill(bench, owner, mixed(owner));
    for (const [name, decisions] of [
      ["nobody has decided about", {}],
      ["with the cheaper Listing", swap("accepted")],
      ["without the cheaper Listing", swap("declined")],
      ["with a line left out", { ...swap("accepted"), lineOutcomes: [{ lineId: id("cli", 613), outcome: "removed" }] }],
    ] as const) {
      const title = `the cart of ${caller}, ${name}`;
      const source = await judge(bench, caller, decisions);
      const opened = idOf(await told(bench, title, 201, begin(bench, { source }, caller), `"status":"started"`));
      begun.push(opened);
      await compare.same(`${title}, as it is told`, 200, bench.at(at(opened), caller));
      // It needs no key: the judgement says which cart it is.
      for (const door of ["front", "back"] as const) {
        const again = `${title}, again at the ${door}`;
        expected(
          bench,
          again,
          idOf(await compare.same(again, 201, begin(bench, { source }, caller), { door })),
          opened,
        );
      }
      const other = { source, shippingOption: "expedited", optimizationGoal: "fewest-shipments" };
      begun.push(idOf(await compare.same(`${title}, sent sooner`, 201, begin(bench, other, caller))));
    }
    const source = await judge(bench, caller);
    const key = attemptId(`cart-${caller.length}`);
    const keyed = { source, entryAttemptKey: key };
    const first = idOf(await compare.same(`the cart of ${caller} with a key`, 201, begin(bench, keyed, caller)));
    for (const header of ["idempotency-key", "x-idempotency-key", "x-checkout-entry-attempt-key"])
      for (const door of ["front", "back"] as const) {
        const again = `the cart of ${caller} with its key in ${header}, ${door}`;
        const ask = begin(bench, { source }, caller, { [header]: ` ${key} ` });
        expected(bench, again, idOf(await compare.same(again, 201, ask, { door })), first);
      }
    for (const [name, status, body, word] of [
      ["for something else", 409, { ...keyed, shippingOption: "priority" }, "checkout_attempt_conflict"],
      ["that is none", 400, { source, entryAttemptKey: "short" }, "checkout_attempt_required"],
    ] as const)
      await told(bench, `a key of ${caller} ${name}`, status, begin(bench, body, caller), word);
  }

  // A cart its buyer had before signing in is part of it.
  await fill(bench, carts.ready, [cartLine(carts.ready, 621, "plain", 1)]);
  await fill(bench, accounts.recovery, [cartLine(accounts.recovery, 622, "other", 1)]);
  const beside = presented(carts.ready);
  const two = await judge(bench, "recovery", {}, beside);
  const both = idOf(
    await compare.same("a cart beside another", 201, begin(bench, { source: two }, "recovery", beside)),
  );
  begun.push(both);
  await compare.same("a cart beside another, as it is told", 200, bench.at(at(both), "recovery", { headers: beside }));
  await compare.same("a cart beside another nobody names", 400, begin(bench, { source: two }, "recovery"));

  const source = await judge(bench, "stranger");
  for (const [name, body, word] of [
    ["that was judged otherwise", { source: { ...source, readinessSnapshotId: "x" } }, "readiness_snapshot_stale"],
    ["of another revision", { source: { ...source, readinessSourceRevision: "x" } }, "readiness_snapshot_stale"],
    ["that is sent as nobody offers", { source, shippingOption: "drone" }, "shipping_option_unavailable"],
  ] as const)
    await told(bench, `a cart ${name}`, 400, begin(bench, body), word);
  await told(
    bench,
    "a cart of nobody",
    400,
    begin(bench, { source: { type: "cart" } }, "platform admin"),
    "cart_empty",
  );
  // One line names the Listing, and the other is of whatever is cheapest, which is the same one.
  const twice = [
    cartLine(accounts.stranger, 611, "plain", 2),
    cartLine(accounts.stranger, 612, "plain", 1, wares.plain),
  ];
  await fill(bench, accounts.stranger, twice);
  const ofOne = { source: await judge(bench, "stranger") };
  const ofTwo = "a cart with two lines of one Listing";
  const once = idOf(await told(bench, ofTwo, 201, begin(bench, ofOne), `"status":"started"`));
  begun.push(once);
  await told(bench, `${ofTwo}, as it is told`, 200, bench.at(at(once), "stranger"), listing(wares.plain));
  await fill(bench, accounts.stranger, [cartLine(accounts.stranger, 611, "unsold", 1)]);
  const unsold = begin(bench, { source: await judge(bench, "stranger") });
  await told(bench, "a cart of what nobody sells", 400, unsold, "unresolved_fulfillment");
  // Checkout has not heard that it is gone, and Ordering says so. The checkout stands, without a preview.
  await fill(bench, accounts.stranger, [cartLine(accounts.stranger, 611, "gone", 1)]);
  const gone = begin(bench, { source: await judge(bench, "stranger") });
  begun.push(idOf(await compare.same("a cart of what is gone", 201, gone)));
  await sync();
  for (const [index, opened] of begun.entries())
    for (const caller of ["stranger", "checkout guest", "recovery"] as const) {
      const { typescript, native } = await compare.ask(bench.at(at(opened), caller));
      compare.note(`the checkout ${index} by ${caller}`, compare.twins.difference(typescript.text, native.text));
    }
  await level(bench);
}

/** So many lines, half of them of each of two sellers, and of the first more than one. Lines count, not pieces. */
const many = (owner: string, count: number) =>
  Array.from({ length: count }, (_, n) => cartLine(owner, 2_000 + n, n % 2 ? "plain" : "other", n ? 1 : 3));
const tooMany = (most: number, count: number) =>
  `One checkout takes up to ${most} different items, and this cart has ${count}. Remove ${count - most} of them, check out, and then buy the rest.`;

/** As many lines as one checkout takes, and one more. */
export async function full(bench: Bench) {
  const { compare, databases } = bench;
  await level(bench);
  const stored = async () => {
    const counted = sides.map(async (side) => {
      const db = databases.on(side, "checkout");
      return (await db.query<{ count: string }>("SELECT count(*) FROM event_store_events")).rows[0]?.count;
    });
    return (await Promise.all(counted)).join(" and ");
  };
  const isRefused = async (name: string, ask: Ask, most: number, count: number) => {
    const before = await stored();
    for (const door of ["front", "back"] as const) {
      const { typescript } = await told(bench, `${name}, ${door}`, 400, ask, '"cart_too_large"', door);
      const { error } = typescript.json<{ error: { message: string } }>();
      expected(bench, `${name}, ${door}, in words`, error.message, tooMany(most, count));
    }
    expected(bench, `${name}, as it is stored`, await stored(), before);
  };
  for (const [caller, owner, most] of [
    ["stranger", accounts.stranger, 250],
    ["checkout guest", guest, 50],
  ] as const) {
    await fill(bench, owner, many(owner, most));
    const body = { source: await judge(bench, caller), entryAttemptKey: attemptId(`full-${most}`) };
    const ask = begin(bench, body, caller);
    const first = idOf(await told(bench, `a full cart of ${caller}`, 201, ask, '"status":"started"'));
    await compare.same(`a full cart of ${caller}, as it is told`, 200, bench.at(at(first), caller));
    await fill(bench, owner, many(owner, most + 1));
    const again = `a full cart of ${caller} that has one more line by now`;
    for (const door of ["front", "back"] as const)
      expected(bench, again, idOf(await compare.same(`${again}, ${door}`, 201, ask, { door })), first);
    const source = await judge(bench, caller);
    await isRefused(`one line too many of ${caller}`, begin(bench, { source }, caller), most, most + 1);
    // How many they are is asked before whether the cart is as it was judged, and whether it can be bought.
    const stale = { source: { ...source, readinessSnapshotId: "x" } };
    await isRefused(`one line too many of ${caller}, judged otherwise`, begin(bench, stale, caller), most, most + 1);
    const unsold = [...many(owner, most), cartLine(owner, 2_999, "unsold")];
    await fill(bench, owner, unsold);
    const ofNobody = begin(bench, { source: await judge(bench, caller) }, caller);
    await isRefused(`one line too many of ${caller}, that nobody sells`, ofNobody, most, most + 1);
    await fill(bench, owner, []);
  }
  // An account's cart that is over only with the one its buyer had before signing in.
  const { recovery } = accounts;
  const beside = presented(carts.ready);
  await fill(bench, recovery, many(recovery, 249));
  await fill(bench, carts.ready, [cartLine(carts.ready, 621, "plain"), cartLine(carts.ready, 622, "other")]);
  const both = { source: await judge(bench, "recovery", {}, beside) };
  await isRefused("a cart that is over with another", begin(bench, both, "recovery", beside), 250, 251);
  const alone = begin(bench, { source: await judge(bench, "recovery") }, "recovery");
  await told(bench, "a cart that is over with another, alone", 201, alone, '"status":"started"');
  for (const owner of [recovery, carts.ready]) await fill(bench, owner, []);
  await bench.sync();
  await level(bench);
}

/** One card, bought at once. */
export async function atOnceBought(bench: Bench) {
  const { compare, sync } = bench;
  await level(bench);
  let n = 0;
  const keyed = (source: Row, more: Row = {}) => ({ source, entryAttemptKey: attemptId(`buy-${(n += 1)}`), ...more });
  const other = [{ dimensionId: "a", optionId: "b" }];
  for (const caller of ["stranger", "recovery", "checkout guest", "owner"] as const) {
    const ask = begin(bench, keyed(bought("plain", { quantity: 2 })), caller);
    const first = idOf(await told(bench, `a card for ${caller}`, 201, ask, `"status":"started"`));
    const again = await compare.same(`a card for ${caller}, again`, 201, ask, { door: "back" });
    expected(bench, `a card for ${caller}, again`, idOf(again), first);
    await compare.same(`the checkout of a card for ${caller}`, 200, bench.at(at(first), caller));
  }
  for (const [name, status, body] of [
    ["said beside the source", 201, { ...bought("plain"), entryAttemptKey: attemptId("buy-flat") }],
    ["that is expedited", 201, keyed(bought("plain"), { shippingOption: "expedited" })],
    ["that is sent as nobody offers", 201, keyed(bought("plain"), { shippingOption: "drone" })],
    ["of a seller the buyer prefers", 201, keyed(bought("plain", { sellerPreferenceId: "preferred" }))],
    ["of a quantity in a text", 201, keyed(bought("plain", { quantity: "3" }))],
    ["of another Listing than it is locked to", 400, keyed(bought("cheaper", { lockedListingId: listing(lessAt) }))],
    ["that costs more by now", 201, keyed(bought("dearer"))],
    ["that is gone", 400, keyed(bought("gone"))],
    ["that nobody sells", 400, keyed(bought("unsold"))],
    ["that is a draft", 400, keyed(bought("draft"))],
    ["that nobody knows", 400, keyed(bought("plain", { catalogItemId: id("cat", 699) }))],
    ["by another name", 400, keyed(bought("plain", { productId: product("other") }))],
    ["with an option it does not have", 400, keyed(bought("plain", { selectedOptions: other }))],
    ["of no Listing", 400, keyed(bought("plain", { listingId: null, lockedListingId: null }))],
    ["none of it", 400, keyed(bought("plain", { quantity: 0 }))],
    ["half of it", 400, keyed(bought("plain", { quantity: 1.5 }))],
    ["more than there is", 400, keyed(bought("cheaper", { quantity: 41 }))],
    ["many", 400, keyed(bought("plain", { quantity: "many" }))],
    ["without a key", 400, { source: bought("plain") }],
    ["with a key that is none", 400, { source: bought("plain"), entryAttemptKey: "x" }],
    ["with a name that has no text", 500, keyed(bought("plain", { listingId: odd }))],
    ["in nothing", 400, {}],
    ["in a list", 400, []],
    ["in null", 500, "null"],
    ["in no JSON", 500, "{"],
    ["in no body", 500, ""],
  ] as const) {
    const answers = await compare.same(`a card ${name}`, status, begin(bench, body));
    if (answers.typescript.status !== 201) continue;
    await compare.same(`a card ${name}, as it is told`, 200, bench.at(at(idOf(answers)), "stranger"));
  }
  await sync();
  await level(bench);
}

/** A checkout that makes an Offer. */
export async function ofOffers(bench: Bench) {
  const { compare } = bench;
  await level(bench);
  let n = 0;
  const keyed = (source: Row, more: Row = {}) => ({ source, entryAttemptKey: attemptId(`offer-${(n += 1)}`), ...more });
  const agents = ["agent", "agent of payouts only", "agent that sells"] as const;
  for (const caller of ["stranger", "owner", "checkout guest", ...agents] as const) {
    const may = bench.fixture.callers[caller].may ?? [];
    const isRefused = caller === "checkout guest" || (caller.startsWith("agent") && !may.includes("offers.manage"));
    const ask = begin(bench, keyed(offered()), caller);
    const answers = await compare.same(`an Offer of ${caller}`, isRefused ? 403 : 201, ask);
    if (answers.typescript.status === 201)
      await compare.same(`the checkout of an Offer of ${caller}`, 200, bench.at(at(idOf(answers)), caller));
  }
  const named = { quantity: undefined, offerPriceAmount: undefined, offerPriceCurrencyCode: undefined };
  const older = { ...offered(named), quantityRequested: 3, priceAmount: "1", priceCurrencyCode: "EUR" };
  for (const [name, status, body] of [
    ["of an older caller", 201, keyed(older)],
    ["without a price", 400, keyed(offered({ offerPriceAmount: null, offerPriceCurrencyCode: null }))],
    ["without a currency", 400, keyed(offered({ offerPriceCurrencyCode: " " }))],
    ["in no currency", 400, keyed(offered({ offerPriceCurrencyCode: "euro" }))],
    ["for a price that is a word", 201, keyed(offered({ offerPriceAmount: "much" }))],
    ["for none", 400, keyed(offered({ quantity: 0 }))],
    ["that is expedited", 400, keyed(offered(), { shippingOption: "expedited" })],
    ["for a draft", 400, keyed(offered({ catalogItemId: card("draft"), productId: product("draft") }))],
    ["without a key", 400, { source: offered() }],
  ] as const)
    await compare.same(`an Offer ${name}`, status, begin(bench, body));
  await level(bench);
}

/** What a cart costs delivered. */
export async function quotes(bench: Bench) {
  const { compare, databases } = bench;
  const { stranger, recovery } = accounts;
  const ask = (caller: CallerName = "stranger", headers: Headers = {}) => bench.at(quote, caller, { headers });
  const everywhere = async (sql: string) => {
    for (const side of sides) await databases.on(side, "checkout").query(sql);
  };
  const isExact = `"state":"exact"`;
  for (const [name, lines, word] of [
    ["one card", [cartLine(stranger, 611, "plain", 2)], isExact],
    ["cards of two sellers", [cartLine(stranger, 611, "plain", 2), cartLine(stranger, 613, "other", 3)], isExact],
    ["a card another seller has for less", [cartLine(stranger, 612, "cheaper", 1, wares.cheaper)], listing(lessAt)],
    ["all of these", mixed(stranger), isExact],
    ["a card that costs more", [cartLine(stranger, 611, "dearer")], "fulfillment-unavailable"],
    ["a card that is gone", [cartLine(stranger, 611, "gone")], "fulfillment-unavailable"],
    ["a card nobody sells", [cartLine(stranger, 611, "unsold")], "cart-not-ready"],
    ["nothing", [], "cart-not-ready"],
  ] as const) {
    await fill(bench, stranger, lines);
    await told(bench, `what ${name} costs`, 200, ask(), word);
  }
  await fill(bench, stranger, mixed(stranger));
  await fill(bench, recovery, mixed(recovery));
  await told(bench, "a cart without an address", 200, ask("recovery"), "destination-required");
  await fill(bench, carts.ready, [cartLine(carts.ready, 621, "plain", 1)]);
  await told(bench, "a cart beside another", 200, ask("stranger", presented(carts.ready)), id("cli", 621));
  const of = `WHERE account_id = '${stranger}'`;
  await everywhere(`UPDATE checkout_ship_from_addresses SET country = 'CA' ${of}`);
  await told(bench, "a cart to where nothing is sent", 200, ask(), "destination-unavailable");
  await everywhere(`UPDATE checkout_ship_from_addresses SET country = 'US' ${of}`);

  const table = (client: PgPoolClient) =>
    client.query("LOCK TABLE checkout_ship_from_addresses IN ACCESS EXCLUSIVE MODE");
  const late = () => told(bench, "a cart whose address nobody can read", 200, ask(), "quote-timeout");
  await blocking(bench, table, late, "checkout");
  await told(bench, "a cart whose address can be read again", 200, ask(), isExact);

  // Whoever is asked and fails is told of in the answer.
  const native = databases.on("native", "ordering");
  await native.query("REVOKE SELECT ON ordering_market_listing_inputs FROM platform_api_native");
  const { text } = await compare.alone("a quote without Ordering", "native", ask(), "front", 200);
  compare.note("a quote without Ordering", text.includes("fulfillment-unavailable") ? null : text.slice(0, 300));
  await native.query("GRANT SELECT ON ordering_market_listing_inputs TO platform_api_native");
}
