import { atOnce, type Bench, type Subject } from "./bench";
import { accounts, id, insert, refusal, type CallerName } from "./callers";
import { carrierKey, type Script } from "./carrier";
import { count, expected, post, times } from "./checkout-cart-changes";
import { added, claimed, noted, type Fact } from "./checkout-cart-fixtures";
import { begin, bought, judge, mixed, sessions, type Begun } from "./checkout-entry";
import { card, cartLine, fill, product, seedCheckoutEntry, type Ware } from "./checkout-entry-fixtures";
import { attemptId, sessionId } from "./checkout-fixtures";
import { checkout } from "./checkout-subject";
import { strike, type Caught } from "./collections-failures";
import { isIn, nativeHeaders, type Answer, type Answers } from "./compare";
import { sides, type DatabaseName } from "./databases";
import { align, committing, inserted } from "./identity-attempts";
import { inventory } from "./inventory-subject";
import { marketplace } from "./marketplace-subject";
import { ordering } from "./ordering-subject";
import {
  ambiguous,
  declines,
  inProgress,
  makes,
  paymentsStarts,
  ready,
  rejected,
  unclear,
  type Says,
} from "./payments-start";
import { newCard, withCard } from "./payments-start-cards";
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
export const usual = {
  shippingAddress: home,
  acknowledgedMaterialChanges: true,
  paymentMethodCategory: "card",
  marketplaceCheckoutFeeQuoteFingerprint: "x",
};
const buyers = ["owner", "stranger", "checkout guest"] as const;
const writes = ["checkout", "inventory", "ordering", "marketplace", "payments"] as const;
export const required = "payment_quote_required";
const stale = "fulfillment_preview_stale";

const route = (opened: string) => `${sessions}/${opened}/confirm`;
export const confirm = (bench: Bench, opened: string, body: unknown = usual, caller: CallerName = "owner") =>
  post(bench, route(opened), body, caller);
export const says = ({ carriers }: Bench, script: Script = {}) => {
  for (const side of sides) carriers![side].says(script);
};
/** Gives the next event the same position on both sides, wherever a confirmation stores one. */
export const level = async (bench: Bench) => {
  for (const context of writes) await align(bench, context);
};
/** What the workers have to hear of before an order can be paid. */
const heard = async (bench: Bench) => {
  for (const context of ["inventory", "ordering", "payments"] as const) await bench.sync(context);
};
/** Does this while both sides' workers run, and lets them finish. */
export async function working<T>(bench: Bench, task: () => Promise<T>): Promise<T> {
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
export const payments = (bench: Bench) =>
  stripeOf(bench)
    .asked()
    .native.filter(
      ({ method, path }) => method === "POST" && /^\/v1\/(?:checkout\/sessions|payment_intents)$/u.test(path),
    );
const ofSession = (opened: string) => `stream_id = 'checkout.session-${opened}'`;
export const kindsOf = async (bench: Bench, context: DatabaseName, type: string) => {
  const sql = "SELECT count(*)::int AS count FROM event_store_events WHERE event_type = $1";
  return (await bench.databases.on("native", context).query<{ count: number }>(sql, [type])).rows[0]!.count;
};

/** Whoever is refused is told so. */
export async function refused(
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
export const feeOf = (answers: Answers) =>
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
export async function paid(bench: Bench, name: string, opened: string, caller: CallerName, body: Row) {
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

/** Buyers who type a new card. It is sent to Stripe once, whatever Stripe says and however often it is confirmed. */
export async function cards(bench: Bench) {
  const { compare } = bench;
  await reach(bench, "Marlow");
  await ready(bench);
  says(bench);
  const { confirmationTokenId } = newCard();
  const code = (answer: Answer) => /"code":"([^"]+)"/u.exec(answer.text)?.[1];
  /** Confirms with a new card at both sides and then again at either host, which sends no card. */
  const tries = async (
    name: string,
    status: number,
    right: string | null,
    from: Says,
    caller: CallerName = "owner",
  ) => {
    const opened = await open(bench, "plain", caller);
    stripeOf(bench).answers([], makes());
    const early = await refused(bench, `${name}, at another fee`, 409, required, confirm(bench, opened, usual, caller));
    const body = { ...usual, marketplaceCheckoutFeeQuoteFingerprint: feeOf(early), confirmationTokenId };
    stripeOf(bench).answers([], from);
    const ask = confirm(bench, opened, body, caller);
    const { native } = await working(bench, () => compare.same(name, status, ask));
    if (right !== null) expected(bench, name, code(native), right);
    await same(bench, name);
    const asked = payments(bench).length;
    return { ask, asked, body, opened };
  };
  const again = async (
    name: string,
    status: number,
    right: string | null,
    { ask, asked }: Awaited<ReturnType<typeof tries>>,
  ) => {
    for (const door of ["front", "back"] as const) {
      const { native } = await working(bench, () => compare.same(`${name}, again, ${door}`, status, ask, { door }));
      if (right !== null) expected(bench, `${name}, again, ${door}`, code(native), right);
    }
    expected(bench, `${name}, the payments`, payments(bench).length, asked);
    await same(bench, `${name}, again`);
  };
  for (const caller of ["owner", "checkout guest"] as const) {
    const name = `a new card of ${caller}`;
    const one = await tries(name, 200, null, withCard(), caller);
    expected(bench, name, one.asked, 1);
    await again(name, 200, null, one);
  }
  const declined = await tries("a new card that is declined", 200, null, withCard(declines()));
  await again("a new card that is declined", 200, null, declined);
  // Nobody knows whether these were paid, so no other payment is started.
  for (const [name, answers] of unclear.filter(([name]) => ["no answer", "half an answer"].includes(name))) {
    const one = await tries(`${name} to a new card`, 409, ambiguous, withCard(answers));
    expected(bench, `${name} to a new card`, one.asked, 1);
    await again(`${name} to a new card`, 409, ambiguous, one);
  }
  // Stripe took nothing of this one, so its buyer may type another.
  const nobody = { status: 404, body: { error: { type: "invalid_request_error", code: "resource_missing" } } };
  const { ask, asked } = await tries("a new card nobody knows", 409, rejected, withCard(makes(), nobody));
  expected(bench, "a new card nobody knows", asked, 0);
  stripeOf(bench).answers([], withCard());
  await working(bench, () => compare.same("a new card nobody knows, then another", 200, ask));
  expected(bench, "a new card nobody knows, then another", payments(bench).length, 1);
  await same(bench, "a new card nobody knows, then another");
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

/** Of a cart's stock Inventory cannot store some of the holds it is asked for. One of them is asked for once more, and
 * a second one ends the confirmation with what is held until then. */
export async function lost(bench: Bench) {
  const { compare, databases } = bench;
  await ready(bench);
  says(bench);
  stripeOf(bench).answers([], makes());
  const held = () => kindsOf(bench, "inventory", "inventory.hold.placed");
  for (const [name, asks, status, code, holds, line] of [
    ["a hold that is lost", [1], 409, required, 2, 614],
    ["two holds that are lost", [1, 3], 400, "validation_failed", 1, 616],
  ] as const) {
    // Other lines than before, or it is the checkout that began with those.
    await fill(bench, accounts.stranger, [
      cartLine(accounts.stranger, line, "plain"),
      cartLine(accounts.stranger, line + 1, "other"),
    ]);
    const source = await judge(bench, "stranger");
    const { typescript } = await compare.same(`a cart, ${name}`, 201, begin(bench, { source }));
    await bench.sync();
    await level(bench);
    const ask = confirm(bench, typescript.json<Begun>().session_id, usual, "stranger");
    const before = await held();
    for (const side of sides)
      await databases.on(side, "inventory").query(
        `CREATE SEQUENCE parity_asked;
          CREATE FUNCTION parity_lost() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN
            IF nextval('parity_asked') = ANY (ARRAY[${asks.join()}]) THEN RAISE EXCEPTION 'parity'; END IF;
            RETURN NEW;
          END $$;
          CREATE TRIGGER parity_lost BEFORE INSERT ON event_store_events FOR EACH ROW
            WHEN (NEW.event_type = 'inventory.hold.placed') EXECUTE FUNCTION parity_lost()`,
      );
    try {
      await refused(bench, name, status, code, ask);
    } finally {
      for (const side of sides)
        await databases
          .on(side, "inventory")
          .query(
            "DROP TRIGGER parity_lost ON event_store_events; DROP FUNCTION parity_lost(); DROP SEQUENCE parity_asked",
          );
    }
    expected(bench, `the stock held, ${name}`, (await held()) - before, holds);
    await level(bench);
    await refused(bench, `after ${name}`, 409, required, ask);
    expected(bench, `the stock held after ${name}`, (await held()) - before, 2);
  }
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
  // The same for what Payments stores: before Stripe is asked the orders can be paid by a new request, and after
  // that Stripe is never asked again.
  const { confirmationTokenId } = newCard();
  const recorded = "payments.payment.creation-recorded.v1";
  const attached = "payments.payment.provider-session-attached.v1";
  const [reservations, operations] = ["payments_payment_creation_reservations", "payments_provider_operations"];
  const reserves: Caught = { table: reservations, on: `BEFORE INSERT ON ${reservations}`, when: "true" };
  const sends: Caught = {
    table: operations,
    on: `BEFORE UPDATE ON ${operations}`,
    when: "NEW.inline_dispatched_at IS DISTINCT FROM OLD.inline_dispatched_at",
  };
  for (const [name, isCard, write, isStored, status, asked] of [
    ["before the payment has its orders", false, reserves, false, 200, 1],
    ["before the payment is recorded", false, inserted(recorded), false, 409, 0],
    ["before Stripe's page is recorded", false, inserted(attached), false, 409, 1],
    ["as Stripe's page is recorded", false, committing(attached), true, 200, 1],
    ["before the card is sent", true, sends, false, 409, 0],
    ["before the card's payment is recorded", true, inserted(attached), false, 409, 1],
    ["as the card's payment is recorded", true, committing(attached), true, 200, 1],
  ] as const) {
    const opened = await open(bench);
    const orders = await kindsOf(bench, "ordering", "ordering.order.created");
    stripeOf(bench).answers([], isCard ? withCard() : makes());
    const ask = confirm(bench, opened, isCard ? { ...body, confirmationTokenId } : body);
    await working(bench, () => strike(bench, "payments", name, ask, write, isStored));
    for (const door of ["front", "back"] as const) {
      const { text } = await working(bench, () =>
        compare.alone(`${name}, again, ${door}`, "native", ask, door, status),
      );
      if (status === 409)
        compare.note(
          `${name}, again, ${door}`,
          text.includes(isCard ? ambiguous : inProgress) ? null : text.slice(0, 300),
        );
    }
    expected(bench, `${name}, the orders`, (await kindsOf(bench, "ordering", "ordering.order.created")) - orders, 1);
    expected(bench, `${name}, the payments`, payments(bench).length, asked);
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

const [bulk, column] = [40 << 20, "parity_bulk"];
/** How often the native host found no room. */
const rooms = ({ native }: Bench) => native().log().split("event-store.no-room").length - 1;

/** The TypeScript API takes the whole request without an account at the carrier or at Stripe, and when it turns out too
 * large before anything came of it. */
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

  const opened = await open(bench);
  const change = async (sql: string) => {
    for (const side of sides)
      await bench.databases
        .on(side, "checkout")
        .query(`UPDATE event_store_events SET ${sql} WHERE ${ofSession(opened)}`);
  };
  await change(`payload = payload || jsonb_build_object('${column}', repeat('x', ${bulk}))`);
  const name = "a checkout there is no room for";
  await working(bench, () => compare.same(name, 409, confirm(bench, opened), { relayed: true }));
  await change(`payload = payload - '${column}'`);
  compare.note(name, rooms(bench) > 0 ? null : "found room");
  await same(bench, name);
}

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "checkout").query(sql, [...values]);
};
/** Does this while neither side's Checkout can store an event of this kind. */
async function unstorable<T>(bench: Bench, kind: string, task: () => Promise<T>): Promise<T> {
  await everywhere(
    bench,
    `CREATE FUNCTION parity_fails() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'parity'; END $$;
      CREATE TRIGGER parity_fails BEFORE INSERT ON event_store_events FOR EACH ROW
        WHEN (NEW.event_type = '${kind}') EXECUTE FUNCTION parity_fails()`,
  );
  try {
    return await task();
  } finally {
    await everywhere(bench, "DROP TRIGGER parity_fails ON event_store_events; DROP FUNCTION parity_fails()");
  }
}

/** Stores what happened to a cart on both sides, after all it has. */
async function happens({ databases }: Bench, owner: string, facts: readonly Fact[]) {
  for (const side of sides) {
    const db = databases.on(side, "checkout");
    const sql = "SELECT coalesce(max(stream_version), 0)::int AS version FROM event_store_events WHERE stream_id = $1";
    const { rows } = await db.query<{ version: number }>(sql, [`checkout.cart-${owner}`]);
    await noted(db, owner, facts, rows[0]!.version);
  }
}

/** The copies an order holds leave the carts they came from once, whatever became of the carts since, and the others
 * stay. The cart is one of an account with the one its buyer had before. */
export async function carts(bench: Bench) {
  const { compare, databases, at } = bench;
  await ready(bench);
  says(bench);
  stripeOf(bench).answers([], makes());
  const owner = accounts.stranger;
  const line = { removed: "checkout.cart.line-removed", counted: "checkout.cart.line-quantity-set" };
  const noOrders = "checkout.session.orders-created";
  type Cart = Readonly<{ lines: readonly [string, string, string]; before: string; opened: string }>;
  /** What Ordering says its orders hold: how many of each line, or nothing. */
  const hold =
    (copies: readonly number[] | null) =>
    async (_: string, { lines, opened }: Cart) => {
      const held = copies?.flatMap((quantity, n) => (quantity ? [{ lineKey: lines[n], quantity }] : []));
      for (const side of sides)
        await databases
          .on(side, "ordering")
          .query("UPDATE ordering_order_source_claims SET ordered_lines = $1::jsonb WHERE source_reference_id = $2", [
            held ? JSON.stringify(held) : null,
            opened,
          ]);
    };
  const claimedBy =
    (account: string) =>
    async (_: string, { before }: Cart) => {
      await happens(bench, before, [claimed(before, account)]);
      await everywhere(bench, "INSERT INTO checkout_cart_claims (source_owner_key, account_id) VALUES ($1, $2)", [
        before,
        account,
      ]);
    };
  /** The cart has more of its second line as soon as the first has left it, so before the sweep gets to that one. */
  const inBetween = async (_: string, { lines }: Cart) => {
    await everywhere(
      bench,
      `CREATE FUNCTION parity_more() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN
          INSERT INTO event_store_events (event_id, stream_id, stream_version, tenant_id, stream_context_name,
              stream_category, event_type, payload, metadata, occurred_at, recorded_at, performed_by_user_id,
              for_account_id)
            VALUES ('evt_parity_more', NEW.stream_id, NEW.stream_version + 1, NEW.tenant_id, NEW.stream_context_name,
              NEW.stream_category, '${line.counted}', '{"lineId":"${lines[1]}","quantity":5}', NEW.metadata,
              NEW.occurred_at, NEW.recorded_at, NEW.performed_by_user_id, NEW.for_account_id);
          UPDATE event_store_streams SET current_version = NEW.stream_version + 1 WHERE stream_id = NEW.stream_id;
          RETURN NULL;
        END $$;
        CREATE CONSTRAINT TRIGGER parity_more AFTER INSERT ON event_store_events DEFERRABLE INITIALLY DEFERRED
          FOR EACH ROW WHEN (NEW.event_type = '${line.removed}' AND NEW.payload->>'lineId' = '${lines[0]}')
          EXECUTE FUNCTION parity_more()`,
    );
    return () => everywhere(bench, "DROP TRIGGER parity_more ON event_store_events; DROP FUNCTION parity_more()");
  };
  const inCart = (cart: string, n: number, quantity: number): Fact =>
    added(cart, n, "sold", {
      catalogItemId: card("other"),
      productId: product("other"),
      itemTitle: "Card other",
      quantity,
    });
  const quantities = [3, 2, 1] as const;
  for (const [n, [name, fails, then, status, left, stayed]] of (
    [
      ["an order that was not noted", noOrders, async () => {}, 409, [0, 0, 0], []],
      ["an order that holds a part", noOrders, hold([1, 0, 1]), 409, [2, null, 0], [0, 1]],
      ["an order that holds nothing of the cart", noOrders, hold([]), 409, [null, null, null], [0, 1, 2]],
      ["an order nobody knows the lines of", noOrders, hold(null), 409, [null, null, null], null],
      [
        "a cart that got more since",
        line.removed,
        (_: string, { lines }: Cart) =>
          happens(bench, owner, [["checkout.cart.line-quantity-set", { lineId: lines[0], quantity: 5 }]]),
        409,
        [2, 0, 0],
        [],
      ],
      ["a cart its buyer has claimed since", line.removed, claimedBy(owner), 409, [0, 0, 0], []],
      ["a cart another has claimed since", line.removed, claimedBy(accounts.recovery), 400, [null, null, null], []],
      [
        "a line that was lost to other changes",
        "checkout.session.cart-cleanup-completed",
        async (_: string, { lines }: Cart) => {
          await everywhere(
            bench,
            `UPDATE event_store_events SET payload = (payload - 'vector')
                || '{"ownerStatus":"failed-safe","reason":"cart-changed"}'
              WHERE event_type = 'checkout.command-attempt.completed' AND payload->>'target' = $1`,
            [lines[0]],
          );
          await happens(bench, owner, [inCart(owner, 640 + 7 * 10, 3)]);
        },
        409,
        [0, null, null],
        [],
      ],
      ["a cart that gets more between two lines", noOrders, inBetween, 409, [0, 3, 0], []],
    ] as const
  ).entries()) {
    const at3 = 640 + n * 10;
    const lines = [id("cli", at3), id("cli", at3 + 1), id("cli", at3 + 2)] as const;
    const before = `anon_parity-before-${n}`;
    await happens(bench, owner, [inCart(owner, at3, quantities[0]), inCart(owner, at3 + 1, quantities[1])]);
    await happens(bench, before, [inCart(before, at3 + 2, quantities[2])]);
    await bench.sync();
    await fill(bench, owner, [
      cartLine(owner, at3, "other", quantities[0]),
      cartLine(owner, at3 + 1, "other", quantities[1]),
    ]);
    await fill(bench, before, [cartLine(before, at3 + 2, "other", quantities[2])]);
    const beside = { "x-checkout-anonymous-cart-id": before };
    const source = await judge(bench, "stranger", {}, beside);
    const begun = await compare.same(`${name}, begun`, 201, begin(bench, { source }, "stranger", beside));
    const opened = begun.typescript.json<Begun>().session_id;
    await bench.sync();
    await level(bench);

    const ask = confirm(bench, opened, usual, "stranger");
    await unstorable(bench, fails, () =>
      working(bench, () => compare.same(`${name}, as it cannot be finished`, 400, ask)),
    );
    const undo = await then(name, { lines, before, opened });
    await level(bench);
    const native = databases.on("native", "checkout");
    const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
    const { last } = (await native.query<{ last: string }>(sql)).rows[0]!;
    try {
      for (const door of ["front", "back"] as const)
        await working(bench, () => compare.same(`${name}, ${door}`, status, ask, { door }));
    } finally {
      if (typeof undo === "function") await undo();
    }
    await same(bench, name);

    const { rows } = await native.query<{ line: string; kept: number }>(
      `SELECT payload->>'lineId' AS line, coalesce((payload->>'quantity')::int, 0) AS kept FROM event_store_events
        WHERE global_position > $1 AND event_type = ANY ($2) AND event_id <> 'evt_parity_more' ORDER BY global_position`,
      [last, Object.values(line)],
    );
    expected(bench, `${name}, how often a cart changed`, rows.length, left.filter((kept) => kept !== null).length);
    const kept = lines.map((id) => rows.find((row) => row.line === id)?.kept ?? null);
    expected(bench, `${name}, what is left of each line`, JSON.stringify(kept), JSON.stringify(left));
    const told = await compare.same(`${name}, the checkout`, 200, at(`${sessions}/${opened}`, "stranger"));
    const { cart_line_ids_left_out: out } = told.native.json<Readonly<{ cart_line_ids_left_out?: unknown }>>();
    const right = stayed?.length ? stayed.map((n) => lines[n]) : undefined;
    expected(bench, `${name}, what is told to have stayed`, JSON.stringify(out), JSON.stringify(right));
    await compare.same(`${name}, the cart`, 200, at("/account/cart", "stranger", { headers: beside }));
  }
}

/** A payment starts and Checkout cannot note it, at either side. Whoever confirms again is told of that payment. */
export async function unnoted(bench: Bench) {
  const { compare } = bench;
  await ready(bench);
  says(bench);
  const { confirmationTokenId } = newCard();
  for (const [name, more, status, answers] of [
    ["a page that is not noted", {}, 500, makes()],
    ["a card that is not noted", { confirmationTokenId }, 409, withCard()],
    ["a declined card that is not noted", { confirmationTokenId }, 409, withCard(declines())],
  ] as const) {
    const opened = await open(bench);
    stripeOf(bench).answers([], makes());
    const early = await working(bench, () => compare.same(`${name}, early`, 409, confirm(bench, opened)));
    const body = { ...usual, marketplaceCheckoutFeeQuoteFingerprint: feeOf(early), ...more };
    stripeOf(bench).answers([], answers);
    const ask = confirm(bench, opened, body);
    await unstorable(bench, "checkout.session.payment-started", () =>
      working(bench, () => compare.same(name, status, ask)),
    );
    expected(bench, name, payments(bench).length, 1);
    // Another card changes nothing of a payment that is there.
    const other = confirm(bench, opened, { ...body, confirmationTokenId: "ctoken_another" });
    if (status === 409) await working(bench, () => compare.same(`${name}, again with another`, 200, other));
    for (const door of ["front", "back"] as const)
      await working(bench, () => compare.same(`${name}, again, ${door}`, 200, ask, { door }));
    expected(bench, `${name}, again`, payments(bench).length, 1);
    await same(bench, name);
  }
}

/** What is recorded of a payment turns out to be more than the host has room for, before Stripe is asked to make it and
 * after. Something was stored by then, so nobody else is given the request. */
export async function roomless(bench: Bench) {
  const { compare, databases } = bench;
  await ready(bench);
  const native = databases.on("native", "payments");
  const recorded = "event_type = 'payments.payment.creation-recorded.v1'";
  const events = "event_store_events";
  const grown = `payload || jsonb_build_object('${column}', repeat('x', ${bulk}))`;
  const inFull = `BEFORE INSERT ON ${events} FOR EACH ROW WHEN (NEW.${recorded})`;
  const asSent = `BEFORE UPDATE ON payments_provider_operations FOR EACH ROW
    WHEN (NEW.inline_dispatched_at IS DISTINCT FROM OLD.inline_dispatched_at)`;
  const last = `global_position = (SELECT max(global_position) FROM ${events} WHERE ${recorded})`;
  const { confirmationTokenId } = newCard();
  for (const [name, card, when, grows, asked, code] of [
    ["a page there is no room for", {}, inFull, `NEW.payload := NEW.${grown}`, 0, inProgress],
    [
      "a card there is no room for",
      { confirmationTokenId },
      asSent,
      `UPDATE ${events} SET payload = ${grown} WHERE ${last}`,
      1,
      ambiguous,
    ],
  ] as const) {
    says(bench);
    stripeOf(bench).answers([], makes());
    const early = await working(bench, async () =>
      compare.same(`${name}, early`, 409, confirm(bench, await open(bench))),
    );
    const body = { ...usual, marketplaceCheckoutFeeQuoteFingerprint: feeOf(early), ...card };
    await native.query(`
      CREATE FUNCTION parity_bulk() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN ${grows}; RETURN NEW; END $$;
      CREATE TRIGGER parity_bulk ${when} EXECUTE FUNCTION parity_bulk()`);
    const [before, later] = [rooms(bench), await open(bench)];
    stripeOf(bench).answers([], "confirmationTokenId" in card ? withCard() : makes());
    const paying = confirm(bench, later, body);
    const told = await working(bench, async () => {
      const told = await compare.alone(name, "native", paying);
      await native.query("DROP FUNCTION parity_bulk() CASCADE");
      await native.query(`UPDATE ${events} SET payload = payload - '${column}' WHERE payload ? '${column}'`);
      return told;
    });
    compare.note(name, rooms(bench) > before ? null : "found room");
    compare.note(name, told.status >= 400 ? null : `answered ${told.status}`);
    const policy = "content-security-policy";
    compare.note(name, told.headers[policy] === nativeHeaders[policy] ? null : "was relayed");
    expected(bench, `${name}, at Stripe`, payments(bench).length, asked);
    for (const door of ["front", "back"] as const) {
      const again = await working(bench, () => compare.alone(`${name}, again, ${door}`, "native", paying, door, 409));
      compare.note(`${name}, again, ${door}`, again.text.includes(code) ? null : again.text.slice(0, 300));
    }
    expected(bench, `${name}, again, at Stripe`, payments(bench).length, asked);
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
    for (const secret of [...fixture.secrets, "Marlow", "Lantern", "62701", "parity-secret", "ctoken_"])
      compare.note(name, isIn(text, secret) ? `hold ${secret.slice(0, 12)}` : null);
  for (const side of sides) {
    const { strangers } = bench.carriers![side];
    compare.note(`the carrier of ${side}`, strangers.length ? `was asked without its key: ${strangers}` : null);
  }
}
