import { CHASE_SETS_READ_TARGET_CONTEXT_HEADER } from "@chase-sets/http/responses";
import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import type { Seen, Subscribed } from "./freshness";
import { feesOf, preview, recovery, status } from "./payments-checkout";
import { inputs, noted, orderId, pages, payment, streams } from "./payments-fixtures";
import * as reads from "./payments-reads";
import {
  canFund,
  expected,
  feePolicy,
  methods,
  orders,
  ordersOf,
  single,
  start,
  timeline,
  usableMethods,
  walletFundings,
} from "./payments-reads";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** Runs one statement on the payments database of both sides. */
const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "payments").query(sql, [...values]);
};

/** Stored data nobody writes. */
export async function unread(bench: Bench) {
  const { compare, at } = bench;
  const order = at(ordersOf(orderId(inputs.unread)), "owner");
  await compare.same("an order whose photos cannot be read", 500, order);
  // What it costs does not depend on them.
  await compare.same("the cost of that order", 200, at(`${status}?orderId=${orderId(inputs.unread)}`, "owner"));

  const until = (time: string) =>
    everywhere(bench, "UPDATE payments_payment_pages SET created_at = $1 WHERE payment_id = $2", [
      time,
      payment(pages.cancelled),
    ]);
  for (const time of ["infinity", "-infinity"]) {
    await until(time);
    // The TypeScript API answers null for it.
    const page = at(single(pages.cancelled), "owner");
    const told = await compare.alone(`a payment made at ${time}`, "typescript", page, "front", 200);
    compare.note(`a payment made at ${time}`, /"created_at":null/u.test(told.text) ? null : "is told");
    await compare.alone(`a payment made at ${time}`, "native", page, "front", 500);
  }
  await until("2026-12-01T00:00:00.000001Z");
  await compare.same("a payment made at a time", 200, at(single(pages.cancelled), "owner"));

  const keep = (state: string) =>
    everywhere(bench, "UPDATE payments_wallet_funding_pages SET state = $1 WHERE funding_id = $2", [
      state,
      id("wfp", 301),
    ]);
  for (const [state, status] of [
    ['{"status":"captured"}', 500],
    ['{"refunds":null}', 500],
    ['{"refunds":{"a":null}}', 500],
    ['{"refunds":{},"quote":null}', 200],
    ['{"refunds":{"a":{}},"status":"captured"}', 200],
  ] as const) {
    await keep(state);
    await compare.same(`a funding that is ${state}`, status, at(walletFundings, "stranger"));
  }
}

const terms = {
  enabledJurisdictions: ["US", " ca "],
  base: { percentageBps: 310, fixedAmount: "0.4" },
  methodAdjustments: [
    { paymentMethodCategory: "platform-credit", percentageBpsDelta: -400, fixedAmountDelta: "-1" },
    { paymentMethodCategory: "card", percentageBpsDelta: 5, fixedAmountDelta: "0.05" },
  ],
};

/** The fee policy follows what Commercial Terms has in force. */
export async function feePolicies(bench: Bench) {
  const { compare, databases, at } = bench;
  const ask = at(feePolicy, "owner");
  const policies = async (sql: string, values: readonly unknown[] = []) => {
    for (const side of sides) await databases.on(side, "commercial-terms").query(sql, [...values]);
  };
  const policy = async (name: string, value: unknown, change: Row = {}) => {
    for (const side of sides)
      await insert(databases.on(side, "commercial-terms"), "platform_policy_documents", {
        document_id: name,
        policy_key: "commercial-terms.checkout-processing-fee",
        context_name: "commercial-terms",
        schema_summary: "",
        status: "active",
        value: JSON.stringify(value),
        effective_from: ago(day),
        created_at: ago(day),
        updated_at: ago(day),
        ...change,
      });
  };
  type Policy = Readonly<{ base: Readonly<{ percentage_bps: number }> }>;
  const quoted = at(`${preview}?amount=17.97`, "owner");
  const costs = async (name: string, bps: number, fees: readonly string[]) => {
    const { native } = await compare.same(name, 200, ask);
    expected(bench, name, native, () => native.json<Policy>().base.percentage_bps, bps);
    const quotes = await compare.same(`a checkout under ${name}`, 200, quoted);
    expected(bench, `a checkout under ${name}`, quotes.native, () => feesOf(quotes.native), fees);
  };
  const of = (percentageBps: number) => ({ ...terms, base: { percentageBps, fixedAmount: "0.30" } });

  await policies("DELETE FROM platform_policy_documents WHERE policy_key = 'commercial-terms.checkout-processing-fee'");
  await costs("the launch policy", 290, ["0.85", "0.10", "0.00"]);
  await policy("expired", of(1), { effective_until: ago(hour) });
  await policy("future", of(2), { effective_from: ago(-hour) });
  await policy("retired", of(3), { status: "superseded" });
  await policy("other", of(4), { policy_key: "commercial-terms.marketplace-sales-fee" });
  await costs("policies that are not in force", 290, ["0.85", "0.10", "0.00"]);
  await policy("current", terms, { effective_until: ago(-hour) });
  await costs("a policy in force", 310, ["1.05", "0.99", "0.00"]);
  await policy("later", of(320), { effective_from: ago(hour) });
  await costs("a policy that came later", 320, ["0.97", "0.91", "0.00"]);
  await policy("updated", of(330), { effective_from: ago(hour), updated_at: ago(minute) });
  await costs("a policy that was written later", 330, ["0.99", "0.93", "0.00"]);
  await policy("without adjustments", { ...of(340), methodAdjustments: [] }, { effective_from: ago(minute) });
  await costs("a policy that is the same for every method", 340, ["0.95", "0.95", "0.95"]);
  for (const [name, value] of [
    ["a text", "none"],
    ["without a base", { ...terms, base: null }],
    ["of nowhere", { ...terms, enabledJurisdictions: [] }],
    ["of an unknown method", { ...terms, methodAdjustments: [{ paymentMethodCategory: "cash" }] }],
  ] as const) {
    await policy(name, value, { effective_from: ago(0), updated_at: ago(0) });
    await reads.unread(bench, `a policy that is ${name}`, ask);
    await reads.unread(bench, `a checkout under a policy that is ${name}`, quoted);
    await policies("DELETE FROM platform_policy_documents WHERE document_id = $1", [name]);
  }
}

const pagesProjection: Subscribed = ["payments-payment-projection", 1];
const inputsProjection: Subscribed = ["payments-order-input-projection", 3];
/** What else follows each source. Every read but that of one payment waits for all of it. */
const rest = {
  ordering: [["payments-order-cancellation-refund-effect", 1]],
  payments: [
    ["payments-account-risk-source-projection", 1],
    ["payments-dispute-evidence-submission", 1],
    ["payments-order-cancellation-refund-effect", 1],
    ["payments-payment-transactional-email-projection", 1],
    ["payments-refund-projection", 1],
    ["payments-refund-transactional-email-projection", 1],
    ["payments-wallet-funding-projection", 1],
    ["platform-policy-document-projection", 1],
  ],
  fulfillment: [
    ["payments-fulfillment-dispute-evidence-source-projection", 1],
    ["payments-support-refund-effect", 1],
  ],
  settlement: [["payments-account-risk-source-projection", 1]],
  "platform-operations": [["payments-support-refund-effect", 1]],
} as const satisfies Readonly<Record<string, readonly Subscribed[]>>;

/** A read that names what was just stored waits for the projections it is made of. */
export async function readAfterWrite(bench: Bench) {
  const { compare } = bench;
  /** Several contexts share the prefix, and the apps name the one they read. */
  const after = (
    path: string,
    sources: Readonly<Record<string, Seen>>,
    reads = "payments",
    caller: CallerName = "owner",
  ): Ask => {
    const ask = fresh.after(bench, path, sources, caller);
    return { ...ask, headers: { ...ask.headers, [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: reads } };
  };
  const applied = (source: string, position: number, projections: readonly Subscribed[]) =>
    fresh.applied(bench, "payments", source, position, projections);
  const one = single(pages.captured);
  const all = [
    ordersOf(orderId(inputs.plain)),
    usableMethods,
    start(pages.open),
    feePolicy,
    methods,
    timeline(pages.cancelled),
    walletFundings,
  ];
  const cost = `${status}?orderId=${orderId(inputs.plain)}`;
  const again = `${recovery}?orderId=${orderId(inputs.plain)}`;

  const stored = { payments: noted.payments };
  for (const path of [cost, preview])
    await compare.same(`${path} does not wait for payments`, 200, after(path, stored));
  for (const path of [one, again, canFund, ...all])
    await compare.same(`${path} before it began`, 503, after(path, stored));
  await applied("payments", noted.payments - 1, [pagesProjection]);
  await compare.same("one event behind", 503, after(one, stored));
  await compare.same("up to the event before", 200, after(one, { payments: noted.payments - 1 }));
  await applied("payments", noted.payments, [pagesProjection]);
  for (const path of [one, again]) await compare.same(`${path} waits for the payments alone`, 200, after(path, stored));
  await compare.same("whether money can be added waits for what was added", 503, after(canFund, stored));
  await compare.same("a payment nobody made", 404, after(single(9_999), stored));
  const [last, ...others] = rest.payments;
  await applied("payments", noted.payments, others);
  await compare.same("whether money can be added with what was added", 200, after(canFund, stored));
  for (const path of all) await compare.same(`${path} waits for the last of them`, 503, after(path, stored));
  await applied("payments", noted.payments, [last]);
  for (const path of all) await compare.same(`${path} when all is there`, 200, after(path, stored));

  for (const source of ["ordering", "fulfillment", "settlement", "platform-operations"] as const) {
    const named = { [source]: noted[source] };
    for (const path of [one, preview, canFund])
      await compare.same(`${path} does not wait for ${source}`, 200, after(path, named));
    for (const path of all) await compare.same(`${path} after a change in ${source}`, 503, after(path, named));
    await applied(source, noted[source], rest[source]);
    if (source === "ordering") {
      await compare.same("orders wait for their own projection", 503, after(all[0]!, named));
      for (const path of [cost, again]) await compare.same(`${path} waits for the orders`, 503, after(path, named));
      await applied(source, noted[source], [inputsProjection]);
      for (const path of [cost, again]) await compare.same(`${path} with the change`, 200, after(path, named));
    }
    for (const path of all) await compare.same(`${path} with the change in ${source}`, 200, after(path, named));
  }
  // Payments follows none of these.
  for (const source of ["catalog", "identity", "marketplace"])
    for (const path of [one, orders])
      await compare.same(
        `${path} does not wait for ${source}`,
        path === orders ? 404 : 200,
        after(path, { [source]: 99 }),
      );

  // What was agreed to is waited for in Identity's own database, and so is an account.
  const consents: Subscribed = ["identity-consent-projection", 1];
  const account: Subscribed = ["identity-account-projection", 1];
  const current: Subscribed = ["identity-consent-current-state-projection", 1];
  const agreed = { identity: 99 };
  const inIdentity = (position: number, one: Subscribed) =>
    fresh.applied(bench, "identity", "identity", position, [one]);
  const costs = [cost, preview, again];
  for (const path of [...costs, canFund]) await compare.same(`${path} after an agreement`, 503, after(path, agreed));
  await inIdentity(98, consents);
  for (const path of costs) await compare.same(`${path} one event before an agreement`, 503, after(path, agreed));
  await inIdentity(99, consents);
  for (const path of costs) await compare.same(`${path} with an agreement`, 200, after(path, agreed));
  await inIdentity(99, account);
  await compare.same("whether money can be added with the account alone", 503, after(canFund, agreed));
  await inIdentity(98, current);
  await compare.same("whether money can be added one event before an agreement", 503, after(canFund, agreed));
  await inIdentity(99, current);
  await compare.same("whether money can be added with the agreement", 200, after(canFund, agreed));

  // The TypeScript API waits for whichever context is named, and the native host for the one it reads.
  const another = after(methods, { payments: noted.payments }, "ordering");
  await compare.alone("a read that names another context", "typescript", another, "front", 503);
  await compare.alone("a read that names another context", "native", another, "front", 200);
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  const post = { method: "POST", body: {} };
  const checked = (n: number) => `${single(n)}?readProcessorStatus=1`;
  for (const [name, status, ask] of [
    ["a payment that is begun", 401, at("/account/payments", "nobody", post)],
    ["methods that are reconciled", 401, at("/account/payment-methods/reconcile", "nobody", post)],
    ["a funding that is begun", 401, at(walletFundings, "nobody", post)],
    ["a funding that is checked", 401, at(`${walletFundings}/${id("wfp", 1)}/check`, "nobody", post)],
    ["a method that is removed", 401, at(`${methods}/${id("sci", 1)}/remove`, "nobody", post)],
    ["a payment asked of the provider", 200, at(checked(pages.captured), "owner")],
    ["one of another, asked of the provider", 404, at(checked(pages.ofStranger), "owner")],
    ["one asked of the provider by nobody", 401, at(checked(pages.captured), "nobody")],
    ["the first word counts", 200, at(`${checked(pages.captured)}&readProcessorStatus=0`, "owner")],
    ["a path with a slash at its end", 404, at(`${methods}/`, "owner")],
    // Nobody escapes a hyphen, so the native host leaves the path to the TypeScript API.
    ["an odd path", 404, at("/account/payments/no%2Dpayment", "owner")],
    ["a method the path does not have", 404, at(single(pages.captured), "owner", { method: "DELETE" })],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);
  // Only the first of them says whether the provider is asked.
  const first = at(`${single(pages.captured)}?readProcessorStatus=0&readProcessorStatus=1`, "owner");
  await compare.same("not relayed: the first word counts", 200, first);

  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/payments/{id}" });
  await compare.same("handed back", 200, at(single(pages.captured), "owner"), relay);
  await compare.same("not handed back", 200, at(timeline(pages.cancelled), "owner"));
  // Photos that are not served over https are left out, and the order is answered.
  await bench.restart({ MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL: "http://photos.example.test" });
  const pictured = at(ordersOf(orderId(inputs.pictured)), "owner");
  const plain = await compare.alone("no photos", "native", pictured, "front", 200);
  compare.note("no photos", plain.text.includes("photos.example.test") ? "has some" : null);
  await bench.restart();
}

/** Both sides have the same rows, and nothing private is in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts }: Bench) {
  for (const [table, key] of [
    ["payments_payment_pages", "payment_id"],
    ["payments_payment_creation_reservations", "payment_id"],
    ["payments_provider_operations", "operation_key"],
    ["payments_provider_idempotency_keys", "operation_key"],
    ["payments_provider_webhook_events", "provider_event_id"],
    ["payments_order_inputs", "order_id"],
    ["payments_saved_checkout_instruments", "instrument_id"],
    ["payments_saved_checkout_instrument_audit", "audit_id"],
    ["payments_wallet_funding_pages", "funding_id"],
    ["event_store_events", "global_position"],
    ["event_store_streams", "stream_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, "payments");
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/account/payments/{id}"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of [...fixture.secrets, accounts.owner, payment(streams.captured)])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}
