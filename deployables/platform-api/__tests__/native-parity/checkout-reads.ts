import type { Bench } from "./bench";
import { refusal, type CallerName } from "./callers";
import type { Ask } from "./compare";
import {
  anonymous,
  attemptId,
  commands,
  counted,
  guestSession,
  offerId,
  offers,
  paymentId,
  requestHash,
  sessionId,
  sessions,
  summaries,
  type Command,
} from "./checkout-fixtures";
import { expected } from "./payments-reads";

type Lines = readonly Readonly<Record<string, unknown>>[];
type Items = Readonly<{ items: Lines }>;

export const cart = "/account/cart";
export const judged = `${cart}/readiness`;
export const guestCart = "/guest/cart";
export const guestJudged = `${guestCart}/readiness`;
export const list = "/account/sell-list";
export const review = `${list}/composite-review`;
export const readiness = `${list}/payout-readiness`;
export const addresses = `${list}/ship-from-addresses`;
export const match = (n: number) => `${list}/offer-matches/${offerId(n)}`;
export const confirmedList = (id: string) => `${list}/confirmations/${id}`;
export const guestList = "/guest/sell-list";
export const guestReview = `${guestList}/composite-review`;
export const summary = (n: number) => `/account/checkout-payment-summaries/${paymentId(n)}`;
export const confirmation = (n: number) => `/account/checkout-sessions/${sessionId(n)}/payment-confirmation`;
export const session = (n: number) => `/account/checkout-sessions/${sessionId(n)}`;
export const supported = (reference: string) => `/support/checkout-references/${reference}`;
export const methods = "/account/checkout-payment-affordances";
type Asked = Omit<Command, "owner"> & Readonly<{ hash?: string }>;
export const attempt = ({ kind, target, name, hash = requestHash }: Asked, of: "account" | "guest" = "account") =>
  `/${of}/command-attempts/${attemptId(name)}?${String(new URLSearchParams({ kind, target, requestHash: hash }))}`;

const listOwner = "x-checkout-anonymous-sell-list-id";
const cartOwner = "x-checkout-anonymous-cart-id";
const named = (header: string, owner: string) => ({ headers: { [header]: owner } });

export async function lists(bench: Bench) {
  const { compare, at } = bench;
  type List = Items & Readonly<{ count: number; latestConfirmation: unknown }>;
  for (const [caller, items, count, confirmed] of [
    ["owner", 5, counted.owner, true],
    ["stranger", 1, counted.stranger, true],
    ["recovery", 1, 2, false],
    ["platform admin", 0, 0, false],
  ] as const) {
    const { native } = await compare.same(`the list of ${caller}`, 200, at(list, caller));
    const shown = () => {
      const told = native.json<List>();
      return [told.items.length, told.count, told.latestConfirmation !== null];
    };
    expected(bench, `the list of ${caller}`, native, shown, [items, count, confirmed]);
  }
  const { native } = await compare.same("the owner's lines", 200, at(list, "owner"));
  const lines = () =>
    native
      .json<List>()
      .items.map((line) => [line.line_type, line.quantity, line.fallback_mode, line.offer_stream_version]);
  expected(bench, "the owner's lines", native, lines, [
    ["selected-offer", 99, "none", 3],
    ["product", 2, "create-listing", null],
    ["selected-offer", 2, "none", 9_007_199_254_740_991],
    ["product", 2, "none", null],
    ["product", 3, "none", null],
  ]);

  for (const [name, headers, count] of [
    ["one", named(listOwner, anonymous.one), counted.guest],
    ["one beside spaces", named(listOwner, `  ${anonymous.one}  `), counted.guest],
    ["one that is empty", named(listOwner, anonymous.other), 0],
    ["no owner", {}, 0],
    ["the owner of a cart", named(cartOwner, anonymous.one), 0],
    ["an account", named(listOwner, commands.committed.owner), 0],
    ["nothing", named(listOwner, ""), 0],
  ] as const)
    for (const caller of ["nobody", "owner", "checkout guest"] as const) {
      const title = `a list without an account: ${name}, asked by ${caller}`;
      const { native } = await compare.same(title, 200, at(guestList, caller, headers));
      expected(bench, title, native, () => native.json<List>().count, count);
    }
}

export async function sellers(bench: Bench) {
  const { compare, at } = bench;
  type Readiness = Readonly<{ status: string; missing_requirements: readonly string[] }>;
  for (const [caller, right] of [
    ["owner", ["ready", 0]],
    ["stranger", ["restricted", 1]],
    ["platform admin", ["not-started", 0]],
    ["recovery", ["not-started", 2]],
  ] as const) {
    const { native } = await compare.same(`readiness of ${caller}`, 200, at(readiness, caller));
    const shown = () => {
      const told = native.json<Readiness>();
      return [told.status, told.missing_requirements.length];
    };
    expected(bench, `readiness of ${caller}`, native, shown, right);
  }
  for (const [caller, count] of [
    ["owner", 4],
    ["stranger", 1],
    ["recovery", 0],
  ] as const) {
    const { native } = await compare.same(`addresses of ${caller}`, 200, at(addresses, caller));
    expected(bench, `addresses of ${caller}`, native, () => native.json<Items>().items.length, count);
  }
}

export async function matches(bench: Bench) {
  const { compare, at } = bench;
  for (const [name, right] of [
    ["plain", ["9.99", "2.49", 7_508, 4, true]],
    ["tooMany", ["9.99", "2.49", 7_508, 4, false]],
    ["free", ["0.00", "0.00", 0, 4, true]],
    ["held", ["10.00", "2.50", 7_500, 1, false]],
    ["bestRatio", ["66.67", "33.34", 4_999, 4, true]],
  ] as const) {
    const { native } = await compare.same(`an offer: ${name}`, 200, at(match(offers[name]), "owner"));
    const shown = () => {
      const told = native.json<Readonly<Record<string, unknown>>>();
      return [
        told.listing_price_amount,
        told.offer_price_gap_amount,
        told.offer_to_listing_price_bps,
        told.seller_available_quantity,
        told.can_fulfill,
      ];
    };
    expected(bench, `an offer: ${name}`, native, shown, right);
  }
  for (const name of [
    "otherCurrency",
    "withoutListing",
    "accepted",
    "withoutVersion",
    "ofSuspended",
    "ofUnknown",
    "ofAway",
    "withoutCurrency",
  ] as const)
    await compare.same(`an offer: ${name}`, 404, at(match(offers[name]), "owner"));
  await compare.same("an offer to another who lists it", 200, at(match(offers.plain), "stranger"));
  await compare.same("an offer to one who lists nothing", 404, at(match(offers.plain), "recovery"));
  for (const odd of ["nothing", "%F0%9F%90%89", "'%7B%7D%5C"])
    await compare.same(`the offer ${odd}`, 404, at(`${list}/offer-matches/${odd}`, "owner"));
}

export async function payments(bench: Bench) {
  const { compare, at } = bench;
  type Confirmation = Readonly<{ processor_client_secret: string | null; processor_publishable_key: string | null }>;
  for (const name of ["pending", "captured", "withoutSecret", "withEmptySecret"] as const) {
    await compare.same(`a payment: ${name}`, 200, at(summary(summaries[name]), "owner"));
    const title = `what confirms a payment: ${name}`;
    const { native } = await compare.same(title, 200, at(confirmation(summaries[name]), "owner"));
    const shown = () => {
      const told = native.json<Confirmation>();
      return [told.processor_client_secret !== null, told.processor_publishable_key === "pk_seed_offline"];
    };
    expected(bench, title, native, shown, [name === "pending", name === "pending"]);
  }
  await compare.same("a payment of a guest", 200, at(summary(summaries.ofGuest), "checkout guest"));
  await compare.same("what confirms it", 200, at(confirmation(guestSession), "checkout guest"));
  await compare.same("a payment in one's session", 200, at(confirmation(sessions.forAnothersPayment), "owner"));
  for (const [name, path, caller] of [
    ["one of another", summary(summaries.ofStranger), "owner"],
    ["one of a guest", summary(summaries.ofGuest), "owner"],
    ["one of nobody", summary(summaries.ofNobody), "owner"],
    ["one of the owner", summary(summaries.pending), "stranger"],
    ["one of the owner", summary(summaries.pending), "checkout guest"],
    ["none", summary(999), "owner"],
    ["a session of another", confirmation(sessions.ofAnother), "owner"],
    ["a session of the owner", confirmation(summaries.pending), "stranger"],
    ["a session of the owner", confirmation(summaries.pending), "checkout guest"],
    ["a session without a payment", confirmation(sessions.withoutPayment), "owner"],
    ["a session whose payment is not there", confirmation(sessions.ofUnknownPayment), "owner"],
    ["no session", confirmation(999), "owner"],
    ["an odd name", "/account/checkout-payment-summaries/%F0%9F%90%89", "owner"],
  ] as const)
    await compare.same(`a payment: ${name}, asked by ${caller}`, 404, at(path, caller));
  for (const [caller, count] of [
    ["owner", 3],
    ["stranger", 1],
    ["checkout guest", 1],
    ["recovery", 0],
  ] as const) {
    const { native } = await compare.same(`methods of ${caller}`, 200, at(methods, caller));
    expected(bench, `methods of ${caller}`, native, () => native.json<Items>().items.length, count);
  }
}

type Attempt = Readonly<{ attempt: Readonly<{ ownerStatus: string; reason?: string }> }>;

export async function attempts(bench: Bench) {
  const { compare, at } = bench;
  const asks = async (name: string, ask: Ask, right: readonly [status: string, reason?: string]) => {
    const { native } = await compare.same(name, 200, ask);
    const shown = () => {
      const { ownerStatus, reason } = native.json<Attempt>().attempt;
      return reason === undefined ? [ownerStatus] : [ownerStatus, reason];
    };
    expected(bench, name, native, shown, right);
    compare.note(name, native.headers["cache-control"] === "no-store" ? null : "may be stored");
  };
  const untold = ["ambiguous", "history-incomplete"] as const;
  for (const [name, right] of [
    ["committed", ["committed"]],
    ["refused", ["failed-safe", "cart-changed"]],
    ["opened", ["committed"]],
    ["notOpened", untold],
    ["other", ["conflict"]],
    ["twice", untold],
    ["ofAnotherType", untold],
    ["ofAnother", untold],
    ["withMore", untold],
    ["withoutLines", untold],
    ["oddLine", untold],
    ["ofStranger", ["not-observed"]],
  ] as const)
    await asks(`a command: ${name}`, at(attempt(commands[name]), "owner"), right);
  const { committed, opened, openedByGuest, ofGuestCart, anonymousCart, anonymousList } = commands;
  const changed = (change: Partial<Asked>) => at(attempt({ ...committed, ...change }), "owner");
  await asks("a command of the owner, asked by another", at(attempt(committed), "stranger"), ["not-observed"]);
  await asks("another request under the same id", changed({ hash: "a".repeat(64) }), ["conflict"]);
  await asks("another target", changed({ target: "cart2" }), ["not-observed"]);
  await asks("another kind", changed({ kind: "cart.add-lines" }), ["not-observed"]);
  await asks("the longest target", changed({ target: "🐉".repeat(64) }), ["not-observed"]);
  // The first word counts.
  await asks("a kind twice", at(`${attempt(committed)}&kind=cart.unknown`, "owner"), ["committed"]);
  await asks("what a guest opened", at(attempt(openedByGuest), "checkout guest"), ["committed"]);
  await compare.same("another command of a guest", 403, at(attempt(ofGuestCart), "checkout guest"));

  for (const caller of ["nobody", "owner", "checkout guest"] as const) {
    const cart = at(attempt(anonymousCart, "guest"), caller, named(cartOwner, anonymous.one));
    await asks(`a cart without an account, asked by ${caller}`, cart, ["committed"]);
    const sells = at(attempt(anonymousList, "guest"), caller, named(listOwner, ` ${anonymous.one} `));
    await asks(`a list without an account, asked by ${caller}`, sells, ["committed"]);
  }
  const anothers = at(attempt(anonymousCart, "guest"), "nobody", named(cartOwner, anonymous.other));
  await asks("another's cart", anothers, ["not-observed"]);
  for (const [name, path, headers] of [
    ["a cart by nobody", attempt(anonymousCart, "guest"), {}],
    ["a cart by a guest without a name", attempt(anonymousCart, "guest"), named(cartOwner, "anon_ ")],
    ["a cart by the owner of a list", attempt(anonymousCart, "guest"), named(listOwner, anonymous.one)],
    ["a list by the owner of a cart", attempt(anonymousList, "guest"), named(cartOwner, anonymous.one)],
    ["a cart of an account", attempt(committed, "guest"), named(cartOwner, committed.owner)],
    ["a session", attempt(opened, "guest"), named(cartOwner, anonymous.one)],
  ] as const)
    await compare.same(`asked without an account: ${name}`, 400, at(path, "nobody", headers));

  const whole = attempt(committed);
  const by = (other: string) => at(whole.replace(attemptId("committed"), other), "owner");
  for (const [name, ask] of [
    ["a short id", by("short")],
    ["a long id", by("a".repeat(129))],
    ["an odd id", by(`${"a".repeat(30)}.`)],
    ["no words", at(whole.split("?")[0]!, "owner")],
    ["an unknown kind", changed({ kind: "cart.unknown" })],
    ["no target", changed({ target: "" })],
    ["a long target", changed({ target: "a".repeat(129) })],
    ["an odd target", at(attempt({ ...opened, target: "cart" }), "owner")],
    ["a short hash", changed({ hash: "a".repeat(63) })],
    ["a hash in capitals", changed({ hash: "A".repeat(64) })],
  ] as const)
    await compare.same(`a lookup with ${name}`, 400, ask);
}

export async function callers(bench: Bench) {
  const { compare, fixture, at } = bench;
  const names = Object.keys(fixture.callers) as CallerName[];
  for (const name of names)
    for (const method of ["GET", "HEAD"]) {
      for (const [path, others, guest] of [
        [cart, 200, 200],
        [list, 200, 403],
        [readiness, 200, 403],
        [addresses, 200, 403],
        [match(999), 404, 403],
        [summary(999), 404, 404],
        [confirmation(999), 404, 404],
        [session(999), 404, 404],
        [methods, 200, 200],
        [attempt({ ...commands.committed, name: "unused" }), 200, 403],
        [attempt({ ...commands.opened, name: "unused" }), 200, 200],
        ["/account/command-attempts/short", 400, 403],
      ] as const) {
        const status = refusal(fixture.callers[name], "a caller") ?? (name === "checkout guest" ? guest : others);
        await compare.same(`${method} ${path} by ${name}`, status, at(path, name, { method }));
      }
      const isSupport = name === "platform admin";
      const looksUp = refusal(fixture.callers[name], "a caller") ?? (isSupport ? 404 : 403);
      await compare.same(`support asked by ${name}, ${method}`, looksUp, at(supported("CS-NONE"), name, { method }));
      for (const path of [guestList, guestCart])
        await compare.same(`${method} ${path} by ${name}`, 200, at(path, name, { method }));
      const lookup = attempt(commands.anonymousCart, "guest");
      await compare.same(`${method} a guest's attempt by ${name}`, 400, at(lookup, name, { method }));
    }
  for (const name of names) {
    const post = { method: "POST", body: {} };
    await compare.same(
      `a cart judged by ${name}`,
      refusal(fixture.callers[name], "a caller") ?? 200,
      at(judged, name, post),
    );
    await compare.same(`a guest's cart judged by ${name}`, 400, at(guestJudged, name, post));
  }
}
