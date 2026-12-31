import { atOnce, type Bench, type Subject } from "./bench";
import { accounts, insert, refusal, type CallerName } from "./callers";
import { carrierKey, type Script } from "./carrier";
import { count, expected, post, times } from "./checkout-cart-changes";
import { begin, bought, judge, mixed, sessions, type Begun } from "./checkout-entry";
import { card, fill, seedCheckoutEntry, type Ware } from "./checkout-entry-fixtures";
import { attemptId, sessionId } from "./checkout-fixtures";
import { checkout } from "./checkout-subject";
import { strike, type Caught } from "./collections-failures";
import type { Answers } from "./compare";
import { sides, type DatabaseName } from "./databases";
import { align, committing, inserted } from "./identity-attempts";
import { inventory } from "./inventory-subject";
import { marketplace } from "./marketplace-subject";
import { ordering } from "./ordering-subject";
import { makes, paymentsStarts, ready } from "./payments-start";
import { stripeOf } from "./settlement-stripe";

type Row = Readonly<Record<string, unknown>>;
type Fee = Readonly<{ marketplace_checkout_fee?: Readonly<{ quote_fingerprint: string }> }>;

/** What a confirmation does in other contexts takes what their own routes take. */
const together = (parts: readonly Subject["grants"][]): Subject["grants"] => {
  const all: Partial<Record<DatabaseName, readonly string[]>> = {};
  for (const grants of parts)
    for (const [name, own] of Object.entries(grants) as [DatabaseName, readonly string[]][])
      all[name] = [...(all[name] ?? []), ...own];
  return all;
};

/** Cards that every context knows, a stand-in for Stripe and one for the carrier. */
export const checkoutConfirms: Subject = {
  ...checkout,
  others: [...(checkout.others ?? []), "fulfillment", "pricing"],
  grants: together([
    checkout.grants,
    inventory.grants,
    ordering.grants,
    marketplace.grants,
    paymentsStarts.grants,
    // How often a guest was asked for.
    { auth: ["SELECT, INSERT, UPDATE, DELETE ON auth_attempt_counts"] },
    { settlement: ["SELECT, INSERT ON event_store_events", "SELECT, INSERT, UPDATE ON event_store_streams"] },
  ]),
  carrier: "test",
  asksStripe: true,
  seed: async (urls) => {
    const { callers, secrets } = await seedCheckoutEntry(urls);
    return { callers, secrets: [...secrets, carrierKey] };
  },
};

const home = {
  name: "Marlow Tidewell",
  line1: "12 Lantern St",
  line2: "Unit 4",
  city: "Springfield",
  state: "IL",
  postalCode: "62701",
  country: "US",
  email: "marlow@example.test",
};
/** The buyer has seen whatever changed, and names a fee nobody told them. */
const usual = {
  shippingAddress: home,
  acknowledgedMaterialChanges: true,
  paymentMethodCategory: "card",
  marketplaceCheckoutFeeQuoteFingerprint: "x",
};
const buyers = ["owner", "stranger", "checkout guest"] as const;
const writes = ["checkout", "inventory", "ordering", "marketplace", "payments"] as const;
const required = "payment_quote_required";
const stale = "fulfillment_preview_stale";

const route = (opened: string) => `${sessions}/${opened}/confirm`;
const confirm = (bench: Bench, opened: string, body: unknown = usual, caller: CallerName = "owner") =>
  post(bench, route(opened), body, caller);
const says = ({ carriers }: Bench, script: Script = {}) => {
  for (const side of sides) carriers![side].says(script);
};
/** Gives the next event the same position on both sides, wherever a confirmation stores one. */
const level = async (bench: Bench) => {
  for (const context of writes) await align(bench, context);
};
/** What the workers have to hear of before an order can be paid. */
const heard = async (bench: Bench) => {
  for (const context of ["inventory", "ordering", "payments"] as const) await bench.sync(context);
};
/** Does this while both sides' workers run, and lets them finish. */
async function working<T>(bench: Bench, task: () => Promise<T>): Promise<T> {
  let isOver = false;
  const worker = (async () => {
    while (!isOver) {
      await heard(bench);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();
  worker.catch(() => {});
  try {
    return await task();
  } finally {
    isOver = true;
    await worker;
    await heard(bench);
    await bench.sync();
    await level(bench);
  }
}

let keys = 0;
/** A checkout of one card, which has the same name on both sides. */
async function open(bench: Bench, ware: Ware = "plain", caller: CallerName = "owner", quantity = 1, more: Row = {}) {
  keys += 1;
  const body = { source: bought(ware, { quantity }), entryAttemptKey: attemptId(`confirm-${keys}`), ...more };
  const { typescript } = await bench.compare.same(`checkout ${keys}`, 201, begin(bench, body, caller));
  await bench.sync();
  await level(bench);
  return typescript.json<Begun>().session_id;
}
/** Tells how a guest is reached, or that they have not said. */
async function reach({ databases }: Bench, name: string | null) {
  for (const side of sides)
    await databases
      .on(side, "auth")
      .query("UPDATE identity_guest_checkout_tokens SET contact_name = $1, contact_email = $2", [
        name,
        name && home.email,
      ]);
}

const eventsOf = `SELECT to_jsonb(row)::text AS row FROM event_store_events row ORDER BY global_position`;
const kinds = `SELECT event_type || ' ' || count(*) AS row FROM event_store_events GROUP BY event_type ORDER BY event_type`;
/** Both sides have stored the same, and asked Stripe and the carrier for the same. */
async function same(bench: Bench, name: string) {
  const { compare, databases, carriers } = bench;
  await compare.rows(`${name}: the checkouts`, (side) => databases.on(side, "checkout"), eventsOf);
  for (const context of writes)
    await compare.rows(`${name}: the events of ${context}`, (side) => databases.on(side, context), kinds);
  compare.note(name, stripeOf(bench).difference(undefined, { twins: compare.twins }));
  const [typescript, native] = sides.map((side) => JSON.stringify(carriers![side].asked()));
  compare.note(`${name}: the carrier`, typescript === native ? null : `was asked ${typescript} and ${native}`);
}
/** How often the native side asked Stripe for a payment. */
const payments = (bench: Bench) =>
  stripeOf(bench)
    .asked()
    .native.filter(
      ({ method, path }) => method === "POST" && /^\/v1\/(?:checkout\/sessions|payment_intents)$/u.test(path),
    );
const ofSession = (opened: string) => `stream_id = 'checkout.session-${opened}'`;
const kindsOf = async (bench: Bench, context: DatabaseName, type: string) => {
  const sql = "SELECT count(*)::int AS count FROM event_store_events WHERE event_type = $1";
  return (await bench.databases.on("native", context).query<{ count: number }>(sql, [type])).rows[0]!.count;
};

/** Whoever is refused is told so. */
async function refused(
  bench: Bench,
  name: string,
  status: number,
  code: string,
  ask: Parameters<Bench["compare"]["same"]>[2],
) {
  const answers = await working(bench, () => bench.compare.same(name, status, ask));
  const { text } = answers.typescript;
  bench.compare.note(name, text.includes(`"${code}"`) ? null : `is not ${code}: ${text.slice(0, 300)}`);
  await same(bench, name);
  return answers;
}
const feeOf = (answers: Answers) =>
  answers.typescript.json<Fee>().marketplace_checkout_fee?.quote_fingerprint ?? "no fee was told";

/** Every kind of caller, of a checkout nobody has. */
export async function callers(bench: Bench) {
  const { compare, fixture } = bench;
  await level(bench);
  says(bench);
  const nowhere = sessionId(799);
  for (const [name, caller] of Object.entries(fixture.callers)) {
    const status = refusal(caller, "a caller") ?? (name === "checkout guest" ? 409 : 404);
    await compare.same(`a confirmation by ${name}`, status, confirm(bench, nowhere, usual, name as CallerName));
  }
  for (const [name, status] of [
    [" ", 409],
    ["Marlow", 404],
  ] as const) {
    await reach(bench, name);
    await compare.same(`a guest called '${name}'`, status, confirm(bench, nowhere, usual, "checkout guest"));
  }
}

/** What is refused before anything is held or ordered. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  await reach(bench, "Marlow");
  stripeOf(bench).answers([], makes());
  says(bench);
  const opened = await open(bench);
  const ofGuest = await open(bench, "plain", "checkout guest");
  const other = "marketplace-checkout-fee-v1|bank-account|x";
  for (const [name, status, code, body] of [
    ["in no JSON", 409, stale, "{"],
    ["in no body", 409, stale, ""],
    ["of nothing", 409, stale, {}],
    ["with a code for less", 409, "checkout_economics_unsupported", { ...usual, promoCode: "x" }],
    ["at the fee of another way to pay", 409, required, { ...usual, marketplaceCheckoutFeeQuoteFingerprint: other }],
    ["with a card that is none", 400, "invalid_payment_confirmation", { ...usual, confirmationTokenId: "x" }],
    [
      "of another preview",
      409,
      stale,
      { ...usual, acknowledgedMaterialChanges: false, fulfillmentPreviewRevision: "another" },
    ],
    [
      "to an odd address",
      400,
      "validation_failed",
      { ...usual, shippingAddress: { ...home, shippingAddressId: accounts.owner } },
    ],
    ["without a fee", 409, required, { ...usual, marketplaceCheckoutFeeQuoteFingerprint: "" }],
  ] as const)
    await refused(bench, `a confirmation ${name}`, status, code, confirm(bench, opened, body));
  const saved = { ...usual, savedCheckoutInstrumentId: "sci_1" };
  const none = "saved_checkout_instrument_unavailable";
  await refused(bench, "a guest with a saved card", 409, none, confirm(bench, ofGuest, saved, "checkout guest"));
  await refused(bench, "who may not pay", 403, "authorization_forbidden", confirm(bench, opened, usual, "viewer"));
  await compare.same("a checkout of another", 404, confirm(bench, opened, usual, "stranger"));
  await compare.same("null for a confirmation", 500, confirm(bench, opened, "null"));

  const delivery = (success: boolean) => ({
    verifications: { delivery: { success, errors: success ? [] : [{ code: "E.ADDRESS", message: "Undeliverable" }] } },
  });
  says(bench, { address: { more: { zip: "62701-1234", ...delivery(true) } } });
  const suggested = "address_standardization_suggested";
  await refused(bench, "to an address the carrier corrects", 409, suggested, confirm(bench, opened));
  says(bench, { address: { more: delivery(false) } });
  const nowhere = "shipping_address_undeliverable";
  await refused(bench, "to where nothing is delivered", 400, nowhere, confirm(bench, opened));
  says(bench);
  for (const context of ["inventory", "ordering", "payments"] as const) {
    const of = {
      inventory: "inventory.hold.placed",
      ordering: "ordering.order.created",
      payments: "payments.payment.created",
    };
    expected(bench, `what was stored in ${context}`, await kindsOf(bench, context, of[context]), 0);
  }
  expected(bench, "how often Stripe was asked", payments(bench).length, 0);
}

/** A checkout that is confirmed at a wrong fee first, then at the right one, and then again. */
async function pays(bench: Bench, name: string, opened: string, caller: CallerName) {
  const { compare } = bench;
  const early = await refused(bench, `${name}, at another fee`, 409, required, confirm(bench, opened, usual, caller));
  const right = { ...usual, marketplaceCheckoutFeeQuoteFingerprint: feeOf(early) };
  await paid(bench, name, opened, caller, right);
  const others = [
    ["at another fee", { marketplaceCheckoutFeeQuoteFingerprint: "x" }],
    ["to elsewhere", { shippingAddress: { ...home, line1: "14 Lantern St" } }],
  ] as const;
  for (const [what, change] of others)
    for (const door of ["front", "back"] as const) {
      const ask = confirm(bench, opened, { ...right, ...change }, caller);
      const { typescript } = await compare.same(`${name}, again ${what}, ${door}`, 409, ask, { door });
      const isRight = typescript.text.includes(`"checkout_confirmation_changed"`);
      compare.note(`${name}, again ${what}, ${door}`, isRight ? null : typescript.text.slice(0, 300));
    }
  await same(bench, `${name}, again otherwise`);
  return right;
}
/** Confirmed at the right fee, and again at either host, with one payment for all of it. */
async function paid(bench: Bench, name: string, opened: string, caller: CallerName, body: Row) {
  const { compare, at } = bench;
  stripeOf(bench).answers([], makes());
  const ask = confirm(bench, opened, body, caller);
  await working(bench, () => compare.same(name, 200, ask));
  await same(bench, name);
  for (const door of ["front", "back"] as const) await compare.same(`${name}, again, ${door}`, 200, ask, { door });
  expected(bench, `${name}, the payments`, payments(bench).length, 1);
  await same(bench, `${name}, again`);
  await compare.same(`${name}, as it is told`, 200, at(`${sessions}/${opened}`, caller));
}

/** Buyers who pay for one card or for a cart. */
export async function buys(bench: Bench) {
  const { compare } = bench;
  await reach(bench, "Marlow");
  await ready(bench);
  says(bench);
  for (const caller of buyers) {
    const fee = await pays(bench, `a card for ${caller}`, await open(bench, "plain", caller), caller);
    await paid(bench, `another card for ${caller}`, await open(bench, "plain", caller), caller, fee);
  }
  const { stranger } = accounts;
  await fill(bench, stranger, mixed(stranger));
  const source = await judge(bench, "stranger", {});
  const { typescript } = await compare.same("a cart", 201, begin(bench, { source }, "stranger"));
  await bench.sync();
  await level(bench);
  await pays(bench, "a cart of two sellers", typescript.json<Begun>().session_id, "stranger");
  await compare.same("the cart afterwards", 200, bench.at("/account/cart", "stranger"));
}

/** Buyers of the same stock: whoever comes too late is told so, and nothing of theirs is ordered. */
export async function stock(bench: Bench) {
  await ready(bench);
  says(bench);
  stripeOf(bench).answers([], makes());
  const [first, late] = [await open(bench, "cheaper", "owner", 21), await open(bench, "cheaper", "owner", 21)];
  await refused(bench, "all there is", 409, required, confirm(bench, first));
  await refused(bench, "what is held for another", 400, "validation_failed", confirm(bench, late));
}

/** An Offer goes to Marketplace, and nothing is held, ordered or paid. */
export async function offers(bench: Bench) {
  const { compare, databases } = bench;
  for (const side of sides)
    await insert(databases.on(side, "marketplace"), "marketplace_catalog_items", {
      catalog_item_id: card("unsold"),
      title: "Card unsold",
      status: "active",
    });
  stripeOf(bench).answers([], makes());
  const source = {
    type: "offer-intent",
    catalogItemId: card("unsold"),
    productId: `${card("unsold")}::`,
    selectedOptions: [],
    quantity: 2,
    offerPriceAmount: "12.50",
    offerPriceCurrencyCode: "usd",
  };
  const opened = await open(bench, "unsold", "owner", 1, { source });
  const ask = confirm(bench, opened);
  const { typescript } = await working(bench, () => compare.same("an Offer", 200, ask));
  const isRight = typescript.text.includes(`"purchase-intent-submitted"`);
  compare.note("an Offer", isRight ? null : typescript.text.slice(0, 300));
  await same(bench, "an Offer");
  for (const door of ["front", "back"] as const) await compare.same(`an Offer, again, ${door}`, 200, ask, { door });
  await same(bench, "an Offer, again");
  expected(bench, "the Offers", await kindsOf(bench, "marketplace", "marketplace.offer.submitted"), 1);
  expected(bench, "what an Offer asked of Stripe", payments(bench).length, 0);
}

/** Many confirmations of one checkout at once make one order and one payment. */
export async function crowds(bench: Bench) {
  const { compare } = bench;
  await ready(bench);
  says(bench);
  stripeOf(bench).answers([], makes());
  const before = await open(bench);
  const early = await refused(bench, "before a crowd", 409, required, confirm(bench, before));
  const body = { ...usual, marketplaceCheckoutFeeQuoteFingerprint: feeOf(early) };
  const opened = await open(bench);
  const orders = await kindsOf(bench, "ordering", "ordering.order.created");
  stripeOf(bench).answers([], makes());
  const ask = confirm(bench, opened, body);
  await working(bench, () =>
    atOnce(
      bench,
      "many confirmations at once",
      [200, 400, 409, 503],
      times(() => ask),
    ),
  );
  await working(bench, () => compare.alone("after a crowd", "native", ask, "front", 200));
  expected(bench, "the orders of a crowd", (await kindsOf(bench, "ordering", "ordering.order.created")) - orders, 1);
  expected(bench, "the payments of a crowd", payments(bench).length, 1);
  const started = `${ofSession(opened)} AND event_type = 'checkout.session.payment-started'`;
  expected(bench, "the payments the checkout knows", await count(bench, started), 1);

  // Two checkouts want more than there is of one Listing, so one of them gets it.
  const rivals = [await open(bench, "dearer", "owner", 21), await open(bench, "dearer", "stranger", 21)] as const;
  const known = await kindsOf(bench, "ordering", "ordering.order.created");
  const wants = [confirm(bench, rivals[0]), confirm(bench, rivals[1], usual, "stranger")];
  await working(bench, () =>
    atOnce(
      bench,
      "the last of a Listing",
      [400, 409, 503],
      wants.flatMap((want) => times(() => want)),
    ),
  );
  const last = await working(bench, async () => {
    const told: string[] = [];
    for (const want of wants) {
      const { status, text } = await compare.alone("the last of a Listing, again", "native", want);
      told.push(`${status} ${text.includes(`"${required}"`)}`);
    }
    return told.sort();
  });
  expected(bench, "who has the last of a Listing", last.join(), "400 false,409 true");
  expected(bench, "its orders", (await kindsOf(bench, "ordering", "ordering.order.created")) - known, 1);
}

/** Ordering lets go of orders it began to make for whoever stopped a minute ago. */
async function abandoned({ databases }: Bench) {
  for (const side of sides)
    await databases
      .on(side, "ordering")
      .query("UPDATE ordering_order_source_claims SET updated_at = updated_at - interval '2 minutes'");
}

/** The host dies at a step, and whoever confirms again gets one hold, one order and at most one payment. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  await ready(bench);
  says(bench);
  stripeOf(bench).answers([], makes());
  // The crowds were at the native side alone, so what is stored is not compared any more.
  const first = confirm(bench, await open(bench));
  const early = await working(bench, () => compare.same("before a host dies", 409, first));
  const body = { ...usual, marketplaceCheckoutFeeQuoteFingerprint: feeOf(early) };
  const steps: readonly (readonly [string, (typeof writes)[number], string, boolean])[] = [
    ["before the stock is held", "inventory", "inventory.hold.placed", false],
    ["as the stock is held", "inventory", "inventory.hold.placed", true],
    ["before the holds are noted", "checkout", "checkout.session.reservations-recorded", false],
    ["before the order is made", "ordering", "ordering.order.created", false],
    ["as the order is made", "ordering", "ordering.order.created", true],
    ["before the order is noted", "checkout", "checkout.session.orders-created", false],
    ["as the order is noted", "checkout", "checkout.session.orders-created", true],
    ["before the payment is noted", "checkout", "checkout.session.payment-started", false],
    ["as the payment is noted", "checkout", "checkout.session.payment-started", true],
  ];
  for (const [name, context, kind, isStored] of steps) {
    const opened = await open(bench);
    const known = { hold: "inventory.hold.placed", order: "ordering.order.created" };
    const holds = await kindsOf(bench, "inventory", known.hold);
    const orders = await kindsOf(bench, "ordering", known.order);
    stripeOf(bench).answers([], makes());
    const ask = confirm(bench, opened, body);
    const write: Caught = isStored ? committing(kind) : inserted(kind);
    await working(bench, () => strike(bench, context, name, ask, write, isStored));
    await abandoned(bench);
    const again = await working(bench, () => compare.alone(`${name}, again`, "native", ask, "front", 200));
    const back = await working(bench, () => compare.alone(`${name}, behind`, "native", ask, "back", 200));
    const of = (text: string) => (JSON.parse(text) as Row).payment_id;
    if (again.status === 200 && back.status === 200) expected(bench, `${name}, behind`, of(back.text), of(again.text));
    expected(bench, `${name}, the holds`, (await kindsOf(bench, "inventory", known.hold)) - holds, 1);
    expected(bench, `${name}, the orders`, (await kindsOf(bench, "ordering", known.order)) - orders, 1);
    expected(bench, `${name}, the payments`, payments(bench).length, 1);
  }
  // Stripe was asked, and nobody knows what it said.
  const opened = await open(bench);
  stripeOf(bench).answers([], () => ({ ends: "unsaid" }));
  const ask = confirm(bench, opened, body);
  const lost = await working(bench, () => compare.alone("an answer of Stripe's that is lost", "native", ask));
  expected(bench, "an answer of Stripe's that is lost", lost.status === 200, false);
  const names = () => payments(bench).map(({ headers }) => headers.find((one) => one.startsWith("idempotency-key:")));
  await working(bench, () => compare.alone("the same again", "native", ask));
  expected(bench, "the names Stripe was asked under", new Set(names()).size, 1);
}

/** Without an account at the carrier or at Stripe the TypeScript API takes the whole request. */
export async function relayed(bench: Bench) {
  const { compare } = bench;
  await ready(bench);
  for (const without of ["EASYPOST_API_KEY", "NATIVE_STRIPE_SECRET_KEY"]) {
    says(bench);
    stripeOf(bench).answers([], makes());
    const opened = await open(bench);
    await bench.restart({ [without]: "" });
    const name = `a host without ${without}`;
    await working(bench, () => compare.same(name, 409, confirm(bench, opened), { relayed: true }));
    await bench.restart();
    await same(bench, name);
  }
}

/** Payments refuses whoever starts too many, and Checkout tells them so in words of its own. */
export async function starts(bench: Bench) {
  await ready(bench);
  says(bench);
  stripeOf(bench).answers([], makes());
  const opened = await open(bench);
  await bench.restart({ CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_ACCOUNT_MAX: "1" });
  const ask = confirm(bench, opened);
  await working(bench, () => bench.compare.alone("the last start there is", "native", ask, "front", 409));
  const { text } = await bench.compare.alone("one too many", "native", ask, "front", 400);
  // As the TypeScript API answers it, with its own code and what Payments says.
  bench.compare.note("one too many", /"validation_failed","message":"Too many requests\./u.test(text) ? null : text);
  await bench.restart();
}

/** Neither host's logs say who bought, where it goes, or a key. */
export async function kept(bench: Bench) {
  const { compare, fixture, hosts } = bench;
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const secret of [...fixture.secrets, "Marlow", "Lantern", "62701", "parity-secret"])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  for (const side of sides) {
    const { strangers } = bench.carriers![side];
    compare.note(`the carrier of ${side}`, strangers.length ? `was asked without its key: ${strangers}` : null);
  }
}
