import type { Bench, Subject } from "./bench";
import { accounts, insert, type CallerName } from "./callers";
import { sides } from "./databases";
import { payment, session } from "./payments-fixtures";
import { payments } from "./payments-subject";
import { asks, stripeOf } from "./settlement-stripe";
import { keys, type Reply } from "./stripe";
import { ago, day, hour } from "./times";

type Row = Readonly<Record<string, unknown>>;
type Told = Readonly<{
  processor_status: string | null;
  processor_redirect_url: string | null;
  buyer_action?: Readonly<Record<string, unknown>>;
}>;

/** A payment that is asked for with how it stands at Stripe. */
export const paymentsAtStripe: Subject = { ...payments, asksStripe: true };

const checkout = "cs_test_parity";
const intent = (n: number) => `pi_parity_${n}`;
const asked = (n: number) => `/account/payments/${payment(n)}?readProcessorStatus=1`;
const words = "parity-stripe-words";
const [recorded, next, bank] = ["recorded", "next", "bank"].map((name) => `https://${name}.example.test/go`);

/** A payment that was confirmed without a form, unless it is said. */
const page = (n: number, change: Row = {}): Row => ({
  payment_id: payment(n),
  buyer_account_id: accounts.owner,
  order_ids: "[]",
  order_refund_caps: "[]",
  amount: "15.50",
  processor_amount: "15.50",
  marketplace_sales_fee_amount: "0.00",
  marketplace_checkout_fee_amount: "0.00",
  payment_method_category: "card",
  seller_net_amount: "15.50",
  seller_payout_amount: "15.50",
  currency_code: "usd",
  processor_name: "stripe",
  processor_payment_kind: "payment-intent",
  processor_payment_reference: intent(n),
  processor_client_secret: null,
  processor_redirect_url: recorded,
  processor_status: "processing",
  source_context: "checkout",
  source_reference_id: session(n),
  status: "pending-confirmation",
  created_at: ago(day),
  updated_at: ago(hour),
  ...change,
});
const byBank = { payment_method_category: "bank-account", processor_client_secret: "parity-client-secret" };
const pages = {
  sent: 301,
  form: 302,
  saved: 303,
  other: 304,
  captured: 305,
  unnamed: 306,
  bank: 307,
  bankSent: 308,
  bankSession: 309,
  bankCaptured: 310,
  ofStranger: 311,
  spaced: 312,
} as const;
const rows: readonly Row[] = [
  page(pages.sent),
  page(pages.form, { processor_client_secret: "parity-client-secret" }),
  page(pages.saved, { saved_checkout_instrument_id: "sci_1" }),
  page(pages.other, { source_context: "order" }),
  page(pages.captured, { status: "captured", captured_at: ago(hour) }),
  page(pages.unnamed, { processor_payment_reference: null }),
  page(pages.bank, byBank),
  page(pages.bankSent, { payment_method_category: "bank-account" }),
  page(pages.bankSession, {
    ...byBank,
    processor_payment_kind: "checkout-session",
    processor_payment_reference: checkout,
  }),
  page(pages.bankCaptured, { ...byBank, status: "captured", captured_at: ago(hour) }),
  page(pages.ofStranger, { buyer_account_id: accounts.stranger }),
  page(pages.spaced, { processor_payment_reference: ` ${intent(pages.spaced)} ` }),
];

/** A payment intent of one of them, as Stripe tells of it. */
const told = (n: number, change: Row = {}): Row => ({
  id: intent(n),
  object: "payment_intent",
  status: "requires_action",
  amount: 1_550,
  amount_received: 0,
  currency: "usd",
  client_secret: "parity-other-secret",
  metadata: { payment_id: payment(n), three_d_secure_requested: "any" },
  latest_charge: null,
  next_action: { type: "redirect_to_url", redirect_to_url: { url: next } },
  ...change,
});
const deposits = (change: Row = {}, action: Row = {}): Row => ({
  next_action: {
    type: "verify_with_microdeposits",
    verify_with_microdeposits: {
      arrival_date: 1_798_761_600,
      hosted_verification_url: bank,
      microdeposit_type: "descriptor_code",
      ...change,
    },
    ...action,
  },
});

async function shown(
  bench: Bench,
  name: string,
  n: number,
  replies: readonly Reply[],
  expected: Told,
  caller: CallerName = "owner",
) {
  const { native } = await asks(bench, name, 200, bench.at(asked(n), caller), replies);
  const { processor_status, processor_redirect_url, buyer_action } = native.json<Told>();
  const is = JSON.stringify({ processor_status, processor_redirect_url, buyer_action });
  bench.compare.note(name, is === JSON.stringify(expected) ? null : `is ${is}`);
}
const is = (processor_status: string, url: string | null | undefined, buyer_action?: Told["buyer_action"]): Told => ({
  processor_status,
  processor_redirect_url: url ?? null,
  buyer_action,
});
const confirm = (change: Row = {}) => ({
  kind: "confirm-bank-deposits",
  deposit_type: "descriptor-code",
  arrives_at: "2027-01-01T00:00:00.000Z",
  url: bank,
  ...change,
});

export async function seeded({ databases }: Bench) {
  for (const side of sides)
    for (const row of rows) await insert(databases.on(side, "payments"), "payments_payment_pages", row);
}

/** Which payments are asked for at Stripe, and by whom. */
export async function callers(bench: Bench) {
  await seeded(bench);
  const { compare, at, fixture } = bench;
  const stripe = stripeOf(bench);
  const reply: Reply = { body: told(pages.sent) };
  for (const name of Object.keys(fixture.callers) as CallerName[]) {
    stripe.answers([], reply);
    const may = await compare.ask(at(asked(pages.sent), name), "back");
    stripe.answers([], reply);
    await compare.same(`by ${name}`, may.typescript.status, at(asked(pages.sent), name));
    compare.note(`by ${name}`, stripe.difference(may.typescript.status === 200 ? 1 : 0));
  }
  for (const [name, n, times] of [
    ["one with a form", pages.form, 0],
    ["one by a saved method", pages.saved, 0],
    ["one that is not of a checkout", pages.other, 0],
    ["one without a name at Stripe", pages.unnamed, 0],
    ["one that is captured", pages.captured, 1],
    ["one by bank that is captured", pages.bankCaptured, 0],
  ] as const) {
    stripe.answers([], { body: told(n) });
    await compare.same(name, 200, at(asked(n), "owner"));
    compare.note(name, stripe.difference(times));
  }
  stripe.answers([], reply);
  await compare.same("one of somebody else", 404, at(asked(pages.ofStranger), "owner"));
  await compare.same("no payment", 404, at(asked(399), "owner"));
  for (const query of ["", "?readProcessorStatus=0", "?readProcessorStatus=0&readProcessorStatus=1"])
    await compare.same(`not asked: ${query}`, 200, at(asked(pages.sent).replace(/\?.*/u, query), "owner"));
  compare.note("nothing to ask", stripe.difference(0));
}

/** What Stripe says of a payment that was confirmed without a form. */
export async function sent(bench: Bench) {
  const n = pages.sent;
  const one = (name: string, change: Row, expected: Told, more: readonly Reply[] = []) =>
    shown(bench, name, n, [{ body: told(n, change) }, ...more], expected);
  await one("its buyer is sent on", {}, is("requires_action", next));
  // An agent is not told where the provider goes on with a payment.
  await shown(bench, "its buyer's agent", n, [{ body: told(n) }], is("requires_action", null), "agent that sells");
  await one("nowhere to be sent", { next_action: null }, is("requires_action", null));
  await one(
    "an address without https",
    { next_action: { redirect_to_url: { url: "http://next.example.test" } } },
    is("requires_action", null),
  );
  await one(
    "an address with space around it",
    { next_action: { redirect_to_url: { url: ` ${next} ` } } },
    is("requires_action", next),
  );
  await one("it is done", { status: "succeeded", amount_received: 1_550 }, is("succeeded", null));
  await one("no status", { status: null }, is("unknown", null));
  await one("of another payment", { metadata: { payment_id: payment(9) } }, is("processing", null));
  await one("of no payment", { metadata: null }, is("processing", null));
  await one("another intent", { id: "pi_parity_other" }, is("processing", null));
  await one("something else", { object: "setup_intent" }, is("processing", null));
  const charge = { id: "ch_parity", object: "charge", amount: 1_550, payment_intent: intent(n) };
  await one("a charge to ask for", { latest_charge: "ch_parity" }, is("requires_action", next), [{ body: charge }]);
  await one("a charge that is told", { latest_charge: charge }, is("requires_action", next));
  await one("a charge nobody knows", { latest_charge: "ch_parity" }, is("processing", null), [
    { status: 404, body: {} },
  ]);
  await shown(
    bench,
    "a name with space around it",
    pages.spaced,
    [{ body: told(pages.spaced) }],
    is("processing", null),
  );

  const error = { error: { code: "parity", message: words, type: "invalid_request_error" } };
  for (const [name, reply] of [
    ["a key nobody knows", { status: 401, body: error }],
    ["no such intent", { status: 404, body: error }],
    ["too many requests", { status: 429, body: error }],
    ["a failure of Stripe's", { status: 500, body: error }],
    ["a page", { body: "<html></html>" }],
    ["null", { body: "null" }],
    ["half an answer", { body: told(n), ends: "early" }],
    ["no answer", { ends: "unsaid" }],
    ["an answer that is too late", { body: told(n), after: 11_000 }],
  ] as const satisfies readonly (readonly [string, Reply])[])
    await shown(bench, name, n, [reply], is("processing", null));
}

/** The small deposits a buyer has to confirm before their bank account pays. */
export async function byBankAccount(bench: Bench) {
  const n = pages.bank;
  const one = (name: string, change: Row, action?: Told["buyer_action"]) =>
    shown(bench, name, n, [{ body: told(n, change) }], is("processing", recorded, action));
  await one("deposits with a code", deposits(), confirm());
  const byAgent = is("processing", null, confirm({ url: null }));
  await shown(bench, "deposits, for an agent", n, [{ body: told(n, deposits()) }], byAgent, "agent that sells");
  await one("two amounts", deposits({ microdeposit_type: "amounts" }), confirm({ deposit_type: "amounts" }));
  await one("no kind", deposits({ microdeposit_type: null }), confirm({ deposit_type: "amounts" }));
  for (const [name, arrival_date, arrives_at] of [
    ["no day", null, null],
    ["day zero", 0, null],
    ["a day before that", -5, null],
    ["a day as text", "1798761600", null],
    ["part of a second", 1.5, "1970-01-01T00:00:01.500Z"],
    ["the last day of the year 9999", 253_402_300_799, "9999-12-31T23:59:59.000Z"],
  ] as const)
    await one(name, deposits({ arrival_date }), confirm({ arrives_at }));
  await one("a day there is not", deposits({ arrival_date: 8.65e12 }));
  for (const [name, hosted_verification_url] of [
    ["no address", null],
    ["an empty address", " "],
    ["an address without https", "http://bank.example.test"],
    ["an address that is no text", 5],
  ] as const)
    await one(name, deposits({ hosted_verification_url }));
  await one("nothing about them", deposits({}, { verify_with_microdeposits: null }));
  await one("something else to do", deposits({}, { type: "redirect_to_url" }));
  await one("nothing to do", { status: "processing", ...deposits() });
  await one("of another payment", { metadata: { payment_id: payment(9) }, ...deposits() });
  await shown(
    bench,
    "one without a form",
    pages.bankSent,
    [{ body: told(pages.bankSent, deposits()) }],
    is("requires_action", null, confirm()),
  );

  const m = pages.bankSession;
  const opened = (change: Row = {}): Row => ({
    id: checkout,
    object: "checkout.session",
    status: "complete",
    payment_status: "unpaid",
    amount_total: 1_550,
    currency: "usd",
    metadata: { payment_id: payment(m) },
    payment_intent: intent(m),
    ...change,
  });
  const within = { body: told(m, deposits()) };
  const kept = is("processing", recorded);
  await shown(bench, "a session", m, [{ body: opened() }, within], is("processing", recorded, confirm()));
  await shown(bench, "a session without an intent", m, [{ body: opened({ payment_intent: null }) }], kept);
  await shown(bench, "another session", m, [{ body: opened({ id: "cs_test_other" }) }], kept);
  await shown(bench, "no session", m, [{ status: 404, body: {} }], kept);
  await shown(bench, "a session whose intent is not there", m, [{ body: opened() }, { status: 404, body: {} }], kept);
  await shown(
    bench,
    "a session named by its intent",
    m,
    [{ body: opened({ metadata: {} }) }, within],
    is("processing", recorded, confirm()),
  );
}

const mode = "/payment-provider-mode";

/** Anybody may ask how the platform is set up with Stripe, and Stripe is not asked for it. */
export async function setUp(bench: Bench) {
  const { compare, at, fixture } = bench;
  const stripe = stripeOf(bench);
  stripe.answers([]);
  for (const name of Object.keys(fixture.callers) as CallerName[]) {
    const { native } = await compare.same(`by ${name}`, 200, at(mode, name));
    const { observedAt, ...told } = native.json<Row>();
    const all = { mode: "test", paymentProcessorKind: "stripe", moneyMovementKind: "stripe" };
    const is = JSON.stringify(told) === JSON.stringify({ ...all, deploymentEnvironment: "test" });
    compare.note(`by ${name}`, is && typeof observedAt === "string" ? null : `is ${native.text}`);
  }
  const { path } = at(mode, "owner");
  await compare.same("by nobody", 200, { path });
  await compare.same("its head", 200, { path, method: "HEAD" });
  await compare.same("with a question", 200, { path: `${path}?mode=live` });
  await compare.same("with a session of nobody", 200, { path, headers: { cookie: "session=parity" } });
  await compare.same("of an account", 404, at(`/account${mode}`, "owner"), { relayed: true });
  await compare.same("a change of it", 404, at(mode, "owner", { method: "POST", body: {} }), { relayed: true });
  compare.note("how it is set up", stripe.difference(0));
}

/** Without an account of its own the native host leaves only these reads to the TypeScript API. */
export async function handedBack(bench: Bench) {
  const { compare, at } = bench;
  const stripe = stripeOf(bench);
  for (const text of [bench.hosts.logs(), bench.hosts.exported()])
    for (const hidden of [words, keys.secret, "pi_parity_", checkout, next!, bank!])
      compare.note("what is logged", text.includes(hidden) ? `holds ${hidden.slice(0, 12)}` : null);
  await bench.restart({ NATIVE_STRIPE_SECRET_KEY: "" });
  stripe.answers([], { body: told(pages.sent) });
  await compare.same("without an account", 200, at(asked(pages.sent), "owner"), { relayed: true });
  compare.note("without an account", stripe.difference(1));
  await compare.same("not asked", 200, at(asked(pages.sent).replace(/\?.*/u, ""), "owner"));
  // How it is set up is told by the host that does all of it.
  for (const [name, settings] of [
    ["no account at Stripe", { NATIVE_STRIPE_SECRET_KEY: "" }],
    ["no secret for payments", { STRIPE_WEBHOOK_SECRET: "" }],
    ["no secret for payouts", { STRIPE_CONNECT_WEBHOOK_SECRET: "" }],
    ["no name of where it is", { DEPLOYMENT_ENVIRONMENT: "" }],
  ] as const) {
    await bench.restart(settings);
    await compare.same(name, 200, at(mode, "owner"), { relayed: true });
  }
  await bench.restart();
}
