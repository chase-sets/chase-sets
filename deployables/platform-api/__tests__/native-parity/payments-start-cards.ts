import { createHash } from "node:crypto";
import type { Bench } from "./bench";
import { accounts } from "./callers";
import { tells } from "./payments-funding";
import { own, saved } from "./payments-saved";
import {
  always,
  ambiguous,
  both,
  declines,
  does,
  inCheckout,
  inProgress,
  invalid,
  makes,
  next,
  paying,
  ready,
  refused,
  rejected,
  sent,
  unclear,
  type Row,
  type Says,
} from "./payments-start";
import { add, everywhere } from "./payments-webhook";
import { refusal } from "./settlement-preview";
import type { Reply } from "./stripe";
import { ago, day, hour } from "./times";

const bank = "https://bank.example.test/go";
/** How a payment that is confirmed as it is made can stand, and what the buyer is told. */
const standings = [
  ["that is paid", {}, "captured"],
  ["that is under way", { status: "processing" }, "pending-confirmation"],
  ["that has to be confirmed", { status: "requires_confirmation" }, "pending-confirmation"],
  [
    "with a step at the bank",
    { status: "requires_action", next_action: { type: "redirect_to_url", redirect_to_url: { url: bank } } },
    "pending-confirmation",
  ],
  [
    "with a step at no safe address",
    { status: "requires_action", next_action: { type: "redirect_to_url", redirect_to_url: { url: "http://a.test" } } },
    "pending-confirmation",
  ],
  ["that is only reserved", { status: "requires_capture" }, null],
  ["that is canceled", { status: "canceled" }, "cancelled"],
  [
    "that was declined",
    {
      status: "requires_payment_method",
      last_payment_error: { type: "card_error", code: "card_declined", message: "2 Market St" },
    },
    "failed",
  ],
  ["that waits for a method", { status: "requires_payment_method" }, "pending-confirmation"],
  ["without a secret", { status: "requires_action", client_secret: null }, "pending-confirmation"],
  ["that is canceled and names no amount", { status: "canceled", amount: null }, "cancelled"],
  ["of another amount that is under way", { status: "processing", amount: 1 }, "pending-confirmation"],
] as const satisfies readonly (readonly [string, Row, string | null])[];
/** A payment that ended with other money than was asked for says nothing of this one. */
const ofOtherMoney: readonly (readonly [string, Says])[] = [
  ["a payment of another amount", makes({ amount: 1, amount_received: 1 })],
  ["a payment in part", makes({ amount_received: 1 })],
  ["a payment in another currency", makes({ currency: "eur" })],
  ["a canceled payment of another amount", makes({ status: "canceled", amount: 1 })],
  ["a canceled payment in another currency", makes({ status: "canceled", currency: "eur" })],
];
const namesOne = always({
  ...invalid,
  body: { error: { type: "invalid_request_error", payment_intent: { id: "pi_1" } } },
});
const late: Says = (path, body, side) => ({ ...makes()(path, body, side), after: 11_000 });

/** The next saved method of the owner, as `method` has it but for what is said. */
let last = 1_100;
export async function keeps(bench: Bench, change: Row = {}) {
  last += 1;
  await own(bench, last, { provider_fingerprint: `fp_start_${last}`, ...change });
  return { savedCheckoutInstrumentId: saved(last) };
}

/** A payment with a saved method is confirmed as it is made. */
export async function savedOnes(bench: Bench) {
  await ready(bench);
  for (const [name, change, status] of standings) {
    const { ask } = await paying(bench, await keeps(bench));
    const { native } = await does(bench, `a saved card ${name}`, 201, ask, { says: makes(change), times: 1 });
    if (status) tells(bench, `a saved card ${name}`, native, { status });
    sent(bench, `a saved card ${name}`, {
      payment_method: `pm_parity_${last}`,
      "allowed_payment_method_types[0]": "card",
      "allowed_payment_method_types[1]": "link",
      confirm: "true",
    });
    await both(bench, `a saved card ${name}, again`, 201, ask);
  }
  const byBank = { payment_method_category: "bank-account" };
  for (const [name, change, method, body] of [
    ["without its buyer", { confirmation_experience: "off-session-token" }, "card", {}],
    ["without a consent", { consent_id: null, consent_text: null }, "card", {}],
    ["that an agent set up", { agent_grant_id: "agr_parity_start" }, "card", {}],
    ["without a mark of its own", { provider_fingerprint: null }, "card", {}],
    ["with an empty mark", { provider_fingerprint: " " }, "card", {}],
    ["that is a bank account", byBank, "bank-account", {}],
    ["that is to be saved", {}, "card", { savePaymentMethodForFuture: true }],
    ["for a checkout", {}, "card", inCheckout(next())],
  ] as const satisfies readonly (readonly [string, Row, string, Row])[]) {
    const { ask } = await paying(bench, { ...(await keeps(bench, change)), ...body }, { method });
    await does(bench, `a saved method ${name}`, 201, ask, { says: makes(), times: 1 });
    const types = method === "card" ? ["card", "link"] : ["us_bank_account", null];
    sent(
      bench,
      `a saved method ${name}`,
      Object.fromEntries(types.map((type, at) => [`allowed_payment_method_types[${at}]`, type])),
    );
  }

  for (const [name, change] of [
    ["that is not set up", { readiness: "setup-required" }],
    ["that was removed", { readiness: "removed", removed_at: ago(hour) }],
    ["without a customer", { provider_customer_reference: null }],
    ["with an empty customer", { provider_customer_reference: "  " }],
    ["with an empty name", { provider_reference: "\ufeff\t" }],
    ["of another kind", byBank],
    ["of another account", { account_id: accounts.stranger }],
  ] as const satisfies readonly (readonly [string, Row])[]) {
    const { ask } = await paying(bench, await keeps(bench, change));
    await refused(bench, `a saved method ${name}`, "validation_failed", ask);
  }
  // It was taken back in the meantime, which is seen before Stripe is asked.
  await add(bench, "payments_revoked_agent_grants", {
    account_id: accounts.owner,
    agent_grant_id: "agr_parity_ended",
    revoked_at: ago(day),
  });
  for (const [name, change] of [
    ["that is being removed", { removed_at: ago(hour) }],
    ["of an agent who may no more", { agent_grant_id: "agr_parity_ended" }],
  ] as const satisfies readonly (readonly [string, Row])[]) {
    const { ask } = await paying(bench, await keeps(bench, change));
    await both(bench, `a saved method ${name}`, 409, ask, inProgress);
  }

  // Stripe made no payment, so the orders can be paid another way.
  for (const [name, says, change, method] of [
    ["a card that is declined", declines(), {}, "card"],
    ["a card that is declined for an odd reason", declines({ code: "Not A Code" }), {}, "card"],
    ["a card that is declined without a reason", declines({ code: null, message: null }), {}, "card"],
    ["a card that Stripe calls wrong", always(invalid), {}, "card"],
    ["a bank account that Stripe calls wrong", always(invalid), byBank, "bank-account"],
  ] as const satisfies readonly (readonly [string, Says, Row, string])[]) {
    const { ids, ask } = await paying(bench, await keeps(bench, change), { method });
    await does(bench, name, 409, ask, { says, times: 1, code: rejected });
    await both(bench, `${name}, again`, 409, ask, rejected);
    const other = await paying(bench, await keeps(bench), { of: ids });
    await does(bench, `${name}, then another`, 201, other.ask, { says: makes(), times: 1 });
  }
  for (const [name, says] of [
    ...unclear,
    ...ofOtherMoney,
    ["a wrong request that names a payment", namesOne],
    ["a declined card without a payment", declines({ payment_intent: null })],
    ["another failure of the card's", declines({ type: "api_error" })],
    ["an answer that is too late", late],
  ] as readonly (readonly [string, Says])[]) {
    const { ask } = await paying(bench, await keeps(bench));
    await does(bench, `${name} to a saved card`, 409, ask, { says, times: 1, code: inProgress });
    await both(bench, `${name} to a saved card, again`, 409, ask, inProgress);
  }

  // How often a card was declined counts for the card, whoever has saved it.
  for (const [name, decline_count, reset_at, status] of [
    ["four times", 4, new Date(Date.now() + hour).toISOString(), 201],
    ["five times", 5, new Date(Date.now() + hour).toISOString(), 429],
    ["five times before", 5, ago(hour), 201],
  ] as const) {
    const method = await keeps(bench);
    const fingerprint_digest = createHash("sha256").update(`fp_start_${last}`).digest("hex");
    await add(bench, "payments_card_decline_counters", { fingerprint_digest, decline_count, reset_at });
    const { ask } = await paying(bench, method);
    await does(bench, `a card declined ${name}`, status, ask, {
      ...(status === 201 ? { says: makes(), times: 1 } : { code: "rate_limited" }),
      told: withoutSeconds,
    });
  }
  await everywhere(bench, "DELETE FROM payments_card_decline_counters");
}
/** The two sides are not asked in the same second. */
const withoutSeconds = ({ text }: Readonly<{ text: string }>) => text.replace(/"retryAfterSeconds":\d+/u, "");

const token = "ctoken_parity";
/** A card that was typed into the form, as Stripe tells of it. */
const typed = (change: Row = {}): Reply => ({
  body: {
    id: token,
    object: "confirmation_token",
    payment_method_preview: { type: "card" },
    setup_future_usage: null,
    metadata: { allowed_payment_method_types: "card" },
    ...change,
  },
});
/** What is said of the card, one after the other for each side, and then of the payment. */
export const withCard =
  (creates: Says = makes(), card: Reply = typed()): Says =>
  (path, body, side) =>
    path.startsWith("/v1/confirmation_tokens/") ? card : creates(path, body, side);
export const newCard = () => ({ ...inCheckout(next()), confirmationTokenId: token });

/** A new card is sent once, and never again. */
export async function newOnes(bench: Bench) {
  await ready(bench);
  for (const [name, change, status] of standings) {
    const { ask } = await paying(bench, newCard());
    const { native } = await does(bench, `a new card ${name}`, 201, ask, { says: withCard(makes(change)), times: 2 });
    if (status) tells(bench, `a new card ${name}`, native, { status });
    sent(bench, `a new card ${name}`, { confirmation_token: token, confirm: "true" });
    await both(bench, `a new card ${name}, again`, 201, ask);
  }
  const saving = { savePaymentMethodForFuture: true };
  for (const [name, card, body, caller] of [
    ["without a word on its kind", { metadata: {} }, {}, "owner"],
    ["of a Link account", { payment_method_preview: { type: "link" } }, {}, "owner"],
    ["that is saved", { setup_future_usage: "off_session" }, saving, "owner"],
    ["that is saved without the form's word", {}, saving, "owner"],
    ["of a guest", {}, {}, "checkout guest"],
    ["that ends on a guest's page", {}, { returnUrlPath: "/checkout/payments/:paymentId" }, "owner"],
  ] as const satisfies readonly (readonly [string, Row, Row, string])[]) {
    const { ask } = await paying(bench, { ...newCard(), ...body }, { caller });
    await does(bench, `a new card ${name}`, 201, ask, { says: withCard(makes(), typed(card)), times: 2 });
  }

  const wrong = "invalid_payment_confirmation";
  for (const [name, change] of [
    ["an odd name", { confirmationTokenId: "ctoken_a-b" }],
    ["an empty name", { confirmationTokenId: "" }],
    ["another thing's name", { confirmationTokenId: "pm_parity_1" }],
    ["a number for a name", { confirmationTokenId: 5 }],
    ["a list for a name", { confirmationTokenId: [token, token] }],
    ["no checkout", { sourceContext: "order" }],
    ["nothing it is for", { sourceReferenceId: null }],
    ["a saved card besides", { savedCheckoutInstrumentId: saved(1) }],
    [
      "a grant besides",
      { agenticPayment: { kind: "stripe-shared-payment-token", sharedPaymentGrantedToken: "spt_1" } },
    ],
    ["no method", { paymentMethodCategory: null }],
    ["another method", { paymentMethodCategory: "bank-account" }],
  ] as const satisfies readonly (readonly [string, Row])[]) {
    const { ask } = await paying(bench, { ...newCard(), ...change });
    await refused(bench, `a new card with ${name}`, wrong, ask);
  }

  // It is known that nothing was sent, or that Stripe took nothing. The next card gets a payment of its own.
  for (const [name, says, times] of [
    ["that is a bank account", withCard(makes(), typed({ payment_method_preview: { type: "us_bank_account" } })), 1],
    ["that nobody can tell the kind of", withCard(makes(), typed({ payment_method_preview: null })), 1],
    ["that is to be saved, unasked", withCard(makes(), typed({ setup_future_usage: "off_session" })), 1],
    ["that nobody knows", withCard(makes(), refusal(404)), 1],
    ["with a key nobody knows", withCard(makes(), refusal(401)), 1],
    ["that Stripe fails to tell of", withCard(makes(), refusal(500)), 2],
    ["that Stripe does not tell of", withCard(makes(), { ends: "unsaid" }), 2],
    ["that Stripe tells of in half", withCard(makes(), { body: { id: token }, ends: "early" }), 1],
    ["that Stripe tells of in a page", withCard(makes(), { body: "<html></html>" }), 1],
    ["that Stripe calls wrong", withCard(always(invalid)), 2],
  ] as const satisfies readonly (readonly [string, Says, number])[]) {
    const { ask } = await paying(bench, newCard());
    await does(bench, `a new card ${name}`, 409, ask, { says, times, code: rejected });
    await does(bench, `a new card ${name}, then another`, 201, ask, { says: withCard(), times: 2 });
    await both(bench, `a new card ${name}, then another, again`, 201, ask);
  }
  const { ids, ask } = await paying(bench, newCard());
  const { native } = await does(bench, "a new card that is declined", 201, ask, {
    says: withCard(declines()),
    times: 2,
  });
  tells(bench, "a new card that is declined", native, { status: "failed", failure_code: "card_declined" });
  await both(bench, "a new card that is declined, again", 201, ask);
  bench.compare.note("a new card that is declined", ids.length === 1 ? null : "is for more");

  for (const [name, says] of [
    ...unclear,
    ...ofOtherMoney,
    ["a declined card without a payment", declines({ payment_intent: null })],
    ["a wrong request that names a payment", namesOne],
    ["an answer that is too late", late],
  ] as readonly (readonly [string, Says])[]) {
    const one = await paying(bench, newCard());
    await does(bench, `${name} to a new card`, 409, one.ask, { says: withCard(says), times: 2, code: ambiguous });
    await both(bench, `${name} to a new card, again`, 409, one.ask, ambiguous);
  }
}

const granted = "spt_parity";
/** What an agent was given to pay with is sent once, and what does not say that it paid says nothing. */
export async function grants(bench: Bench) {
  await ready(bench);
  const agenticPayment = { kind: "stripe-shared-payment-token", sharedPaymentGrantedToken: ` ${granted} ` };
  for (const [name, change, status] of standings) {
    const { ask } = await paying(bench, { agenticPayment });
    const { native } = await does(bench, `an agent's payment ${name}`, 201, ask, { says: makes(change), times: 1 });
    if (status) tells(bench, `an agent's payment ${name}`, native, { status });
    sent(bench, `an agent's payment ${name}`, { shared_payment_granted_token: granted });
    await both(bench, `an agent's payment ${name}, again`, 201, ask);
  }
  for (const [name, body, caller] of [
    ["that is to be saved", { savePaymentMethodForFuture: true }, "owner"],
    ["for a guest", {}, "checkout guest"],
    ["with a saved card besides", await keeps(bench), "owner"],
  ] as const satisfies readonly (readonly [string, Row, string])[]) {
    const { ask } = await paying(bench, { agenticPayment, ...body }, { caller });
    await does(bench, `an agent's payment ${name}`, 201, ask, { says: makes(), times: 1 });
  }
  for (const [name, says] of [
    ...unclear,
    ...ofOtherMoney,
    ["a refusal", always(invalid)],
    ["a declined card", declines()],
    ["an answer that is too late", late],
  ] as readonly (readonly [string, Says])[]) {
    const { ask } = await paying(bench, { agenticPayment });
    await does(bench, `${name} to an agent's payment`, 409, ask, { says, times: 1, code: inProgress });
    await both(bench, `${name} to an agent's payment, again`, 409, ask, inProgress);
  }
  for (const text of [bench.hosts.logs(), bench.hosts.exported()])
    for (const hidden of [token, granted, "2 Market St", "parity-secret", "cus_known", "pm_parity"])
      bench.compare.note("what is logged", text.includes(hidden) ? `holds ${hidden}` : null);
}
