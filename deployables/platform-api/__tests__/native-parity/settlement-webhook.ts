import { createHmac } from "node:crypto";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench, Subject } from "./bench";
import { id, insert, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { tell } from "./settlement-preview";
import { payout } from "./settlement-fixtures";
import { asks, settlementAtStripe } from "./settlement-stripe";
import { tellWallet, walletOf, type WalletEvent } from "./settlement-wallets";
import { keys, type Reply } from "./stripe";
import { day, hour } from "./times";

export type Row = Readonly<Record<string, unknown>>;
type Fact = readonly [kind: string, payload: JsonObject];

/** What Stripe tells by itself. It is answered by whether it was taken in. */
export const settlementHears: Subject = {
  ...settlementAtStripe,
  grants: {
    ...settlementAtStripe.grants,
    settlement: [
      ...(settlementAtStripe.grants.settlement ?? []),
      `SELECT, INSERT, UPDATE ON settlement_provider_operations, settlement_provider_idempotency_keys,
        notification_outbox`,
      "SELECT, INSERT ON settlement_money_movement_webhook_events",
      "SELECT ON settlement_work_claims",
      "USAGE ON SEQUENCE notification_outbox_outbox_id_seq",
    ],
  },
};

const start = Date.now();
/** When a payout was asked for, and when Stripe tells of it. */
export const then = new Date(start - day).toISOString();
export const lately = Math.floor((start - hour) / 1_000);

const path = "/api/settlement/provider/money-movement/webhooks";
const written = (body: unknown) => (typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
const now = () => Math.floor(Date.now() / 1_000);
const signed = (body: unknown, secret: string = keys.webhook, at: string | number = now()) =>
  createHmac("sha256", secret).update(`${at}.`).update(written(body)).digest("hex");
const header = (body: unknown, secret?: string, at: string | number = now()) =>
  `t=${at},v1=${signed(body, secret, at)}`;

/** A delivery, signed as Stripe would unless it is said how. */
export const delivery = (body: unknown, signature: string | null = header(body)): Ask => ({
  method: "POST",
  path,
  headers: signature === null ? {} : { "stripe-signature": signature },
  body,
});

let events = 0;
/** One event of Stripe's, under a name of its own. */
export const event = (type: string, object: unknown, change: Row = {}): Row => ({
  id: `evt_parity_${(events += 1)}`,
  object: "event",
  type,
  created: lately,
  data: { object },
  ...change,
});

/** How a delivery ends. All but the first two are how a failure is called. */
export type Outcome =
  | "taken"
  | "ignored"
  | "inbox-conflict"
  | "unknown-event"
  | "schema-mismatch"
  | "handler-failure"
  | "signature-invalid";
export const statusOf = (outcome: Outcome) =>
  outcome === "handler-failure" || outcome === "signature-invalid" ? 400 : 200;

export function outcomeOf(text: string): string {
  const { ignored, failure_class, error } = JSON.parse(text) as Readonly<{
    ignored?: boolean;
    failure_class?: string;
    error?: Readonly<{ failure_class: string }>;
  }>;
  return error?.failure_class ?? failure_class ?? (ignored ? "ignored" : "taken");
}

const on = ({ databases }: Bench, side: Side) => databases.on(side, "settlement");
export const everywhere = async (bench: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await on(bench, side).query(sql, [...values]);
};
export const add = async (bench: Bench, table: string, row: Row) => {
  for (const side of sides) await insert(on(bench, side), table, row);
};

/** The names of one seller, of their payout, and of both at Stripe. They all end the same. */
export const namesOf = (n: number) => ({
  account: id("acc", n),
  payout: id("pyo", n),
  connected: `acct_parity_${n}`,
  transfer: `tr_parity_${n}`,
  sent: `po_parity_${n}`,
});

/** Everything that is stored of one seller is the same on both sides, but for the words of a request that failed. */
export async function stored(bench: Bench, name: string, n: number) {
  const digits = id("acc", n).slice("acc_".length);
  const of = async (what: string, table: string, row: string, where: string, order: string) =>
    bench.compare.rows(
      `${name}: ${what}`,
      (side) => on(bench, side),
      `SELECT (${row})::text AS row FROM ${table} row WHERE ${where} ORDER BY ${order}`,
    );
  const whole = "to_jsonb(row)";
  await of(
    "events",
    "event_store_events",
    `${whole} - 'global_position'`,
    `stream_id LIKE '%${digits}%'`,
    "stream_id, stream_version",
  );
  await of(
    "requests",
    "settlement_provider_operations",
    `CASE operation_kind WHEN 'platform-transfer-reversal' THEN ${whole} - 'error_message' ELSE ${whole} END`,
    `payout_id LIKE '%${digits}'`,
    "operation_key",
  );
  await of("keys", "settlement_provider_idempotency_keys", whole, `payout_id LIKE '%${digits}'`, "operation_key");
  await of(
    "inbox",
    "settlement_money_movement_webhook_events",
    whole,
    `provider_object_reference LIKE '%${n}%'`,
    "provider_event_id",
  );
  // A write that was given up has taken a number of its sequence.
  await of(
    "outbox",
    "notification_outbox",
    `${whole} - 'outbox_id'`,
    `idempotency_key LIKE '%${digits}%'`,
    "delivery_id",
  );
}

/** Both sides take in a delivery to the same end, ask Stripe the same, and store the same of its seller. */
export async function hears(
  bench: Bench,
  name: string,
  n: number,
  body: unknown,
  outcome: Outcome,
  replies: readonly Reply[] = [],
) {
  const { native } = await asks(bench, name, statusOf(outcome), delivery(body), replies);
  const is = outcomeOf(native.text);
  bench.compare.note(name, is === outcome ? null : `is ${is}, not ${outcome}`);
  await stored(bench, name, n);
}

/** What was asked of Stripe for a payout, as it is on record when Stripe has done it. */
const parts = {
  transfer: "platform-transfer-create",
  payout: "connected-account-payout-create",
  "transfer-reversal": "platform-transfer-reversal",
} as const;
type Part = keyof typeof parts;

const requestOf = (n: number, change: Row = {}): Row => ({
  payoutId: namesOf(n).payout,
  accountId: namesOf(n).account,
  amount: "95.00",
  providerReference: namesOf(n).connected,
  currencyCode: "usd",
  ...change,
});

export async function did(bench: Bench, n: number, part: Part, change: Row = {}, asked: Row = {}) {
  const own = namesOf(n);
  const key = `payout:${own.payout}:${part}`;
  await add(bench, "settlement_provider_operations", {
    operation_key: key,
    provider_name: "stripe",
    operation_kind: parts[part],
    account_id: own.account,
    payout_id: own.payout,
    idempotency_key: `settlement:${key}`,
    request_json: requestOf(n, asked),
    status: "succeeded",
    provider_object_reference: { transfer: own.transfer, payout: own.sent, "transfer-reversal": `trr_${n}` }[part],
    created_at: then,
    updated_at: then,
    completed_at: then,
    ...change,
  });
}

/** What a person was asked about a payout. */
export const asked = (bench: Bench, n: number, at: number, reason: string) =>
  add(bench, "settlement_provider_operations", {
    operation_key: `payout:${namesOf(n).payout}:review:${at}`,
    provider_name: "stripe",
    operation_kind: "payout-review-required",
    account_id: namesOf(n).account,
    payout_id: namesOf(n).payout,
    idempotency_key: `review:${at}`,
    request_json: { reason },
    status: "pending",
    created_at: then,
    updated_at: then,
  });

const money = { requestedAmount: "100.00", feeAmount: "5.00", netAmount: "95.00" };
/** What a payout's own stream may say. */
export const factsOf = (n: number) => {
  const { account, payout: payoutId, transfer, sent } = namesOf(n);
  const fact = (kind: string, payload: JsonObject): Fact => [`settlement.payout.${kind}`, { payoutId, ...payload }];
  const references = {
    providerTransferReference: transfer,
    providerPayoutReference: sent,
    providerStatus: "pending",
  };
  return {
    fact,
    requested: (change: JsonObject = {}) =>
      fact("requested", {
        accountId: account,
        amount: "100.00",
        ...money,
        currencyCode: "usd",
        destinationReference: null,
        note: null,
        notificationEmail: "seller@example.test",
        requestedAt: then,
        ...change,
      }),
    named: (change: JsonObject = {}) =>
      fact("provider-references-recorded", { ...references, recordedAt: then, ...change }),
    sent: (change: JsonObject = {}) =>
      fact("in-transit-recorded", { ...references, ...money, sentAt: then, ...change }),
    completed: () =>
      fact("completed", {
        accountId: account,
        providerStatus: "paid",
        amount: "100.00",
        ...money,
        notificationEmail: "seller@example.test",
        completedAt: then,
      }),
    failed: (change: JsonObject = {}) =>
      fact("failed", {
        failureReason: "Stopped.",
        providerStatus: "failed",
        providerFailureCode: null,
        providerFailureMessage: null,
        ...money,
        failedAt: then,
        ...change,
      }),
  };
};

const counted = (kind: string, payload: JsonObject): Fact => [`settlement.payout.monthly-${kind}`, payload];
/** What a seller's wallet says of their payout: what it cost, and that it came back. */
export const paidFrom = (n: number) => {
  const { account, payout: payoutId } = namesOf(n);
  const wallet = walletOf(account);
  const post = (entry: string, kind: string, direction: "credit" | "debit", amount: string) =>
    wallet.posted(entry, direction, amount, { kind, payoutId });
  return {
    wallet,
    before: [wallet.opened, wallet.posted(`led_sale_${n}`, "credit", "1000.00")],
    net: post(`led_payout_${payoutId}`, "payout", "debit", "95.00"),
    fee: post(`led_payout_fee_${payoutId}`, "fee", "debit", "5.00"),
    old: post(`led_old_${n}`, "payout", "debit", "95.00"),
    back: post(`led_payout_reversal_${payoutId}`, "payout-reversal", "credit", "95.00"),
    feeBack: post(`led_payout_fee_reversal_${payoutId}`, "fee", "credit", "5.00"),
  };
};

export type Known = Readonly<{
  /** How its page differs from that of a payout on its way, or null where it has none yet. */
  page?: Row | null;
  events?: readonly Fact[];
  /** Whether what was asked of Stripe is on record. */
  isAsked?: boolean;
  wallet?: readonly WalletEvent[];
  month?: readonly Fact[];
}>;

/** A payout on its way to the seller's bank, or how it is said to be, with all that is on record of it. */
export async function begins(bench: Bench, n: number, known: Known = {}) {
  const own = namesOf(n);
  const facts = factsOf(n);
  const from = paidFrom(n);
  const {
    page = {},
    events: told = [facts.requested(), facts.named(), facts.sent()],
    isAsked = true,
    wallet = [...from.before, from.net, from.fee],
    month = [
      counted("baseline-recorded", { accountId: own.account, activePayoutIds: [], recordedAt: then }),
      counted("request-counted", { accountId: own.account, payoutId: own.payout, requestedAt: then }),
    ],
  } = known;
  if (told.length > 0) await tell(bench, `settlement.payout-${own.payout}`, told);
  if (month.length > 0) await tell(bench, `settlement.payout-month-${own.account}-${then.slice(0, 7)}`, month);
  if (wallet.length > 0) await tellWallet(bench, own.account, wallet);
  if (page !== null) await add(bench, "settlement_payout_pages", pageOf(n, page));
  if (isAsked) for (const part of ["transfer", "payout"] as const) await did(bench, n, part);
}

export const pageOf = (n: number, change: Row = {}) =>
  payout(n, {
    payout_id: namesOf(n).payout,
    account_id: namesOf(n).account,
    amount: "100.00",
    requested_amount: "100.00",
    fee_amount: "5.00",
    net_amount: "95.00",
    status: "in-transit",
    provider_status: "pending",
    completed_at: null,
    requested_at: then,
    sent_at: then,
    updated_at: then,
    ...change,
  });

/** What Stripe says of a payout, in its own words. */
const told = (n: number, change: Row): Row => ({
  id: namesOf(n).sent,
  object: "payout",
  amount: 9_500,
  currency: "usd",
  failure_code: null,
  failure_message: null,
  metadata: { payout_id: namesOf(n).payout, account_id: namesOf(n).account },
  ...change,
});
export const paid = (n: number, change: Row = {}, more: Row = {}) =>
  event("payout.paid", told(n, { status: "paid", ...change }), more);
/** Stripe's words for a failure. A seller is told them, and no log. */
export const closed = "parity-bank-words";
export const failed = (n: number, change: Row = {}, more: Row = {}) =>
  event(
    "payout.failed",
    told(n, { status: "failed", failure_code: "account_closed", failure_message: `${closed} closed.`, ...change }),
    more,
  );

/** Who sent a delivery is known by how it is signed and by nothing else. */
export async function signatures(bench: Bench) {
  const { compare, fixture } = bench;
  const unknown = event("charge.failed", {});
  const says = async (name: string, outcome: Outcome, ask: Ask) => {
    const { native } = await asks(bench, name, statusOf(outcome), ask, []);
    const is = outcomeOf(native.text);
    compare.note(name, is === outcome ? null : `is ${is}, not ${outcome}`);
  };
  for (const name of Object.keys(fixture.callers) as CallerName[]) {
    const ask = delivery(unknown);
    const { headers } = fixture.callers[name];
    await says(`signed, by ${name}`, "unknown-event", { ...ask, headers: { ...headers, ...ask.headers } });
    await says(`not signed, by ${name}`, "signature-invalid", { ...delivery(unknown, null), headers });
  }

  const at = now();
  const right = signed(unknown, keys.webhook, at);
  for (const [name, signature] of [
    ["the secret before", header(unknown, keys.webhookBefore)],
    ["two signatures, the second right", `t=${at},v1=${"0".repeat(64)},v1=${right}`],
    ["another scheme beside it", `t=${at},v0=${"0".repeat(64)},v1=${right}`],
    ["spaces", ` t=${at} , v1=${right} `],
    ["capitals", `t=${at},v1=${right.toUpperCase()}`],
    ["another order", `v1=${right},t=${at}`],
    ["four minutes ago", header(unknown, keys.webhook, at - 240)],
    ["in four minutes", header(unknown, keys.webhook, at + 240)],
  ] as const)
    await says(name, "unknown-event", delivery(unknown, signature));
  for (const [name, signature] of [
    ["an empty header", ""],
    ["a header that is none", "parity"],
    ["no time", `v1=${right}`],
    ["an empty time", `t=,v1=${right}`],
    ["a time that is none", header(unknown, keys.webhook, "soon")],
    ["no signature", `t=${at}`],
    ["an empty signature", `t=${at},v1=`],
    ["another scheme alone", `t=${at},v0=${right}`],
    ["half a signature", `t=${at},v1=${right.slice(0, 32)}`],
    ["a signature that is no number", `t=${at},v1=${"z".repeat(64)}`],
    ["a longer signature", `t=${at},v1=${right}00`],
    ["another time", `t=${at + 1},v1=${right}`],
    ["six minutes ago", header(unknown, keys.webhook, at - 360)],
    ["in six minutes", header(unknown, keys.webhook, at + 360)],
    ["another secret", header(unknown, "whsec_else")],
    ["the key of the account", header(unknown, keys.secret)],
    ["the signature of something else", header({ ...unknown, id: "evt_else" })],
  ] as const)
    await says(name, "signature-invalid", delivery(unknown, signature));

  for (const [name, body] of [
    ["no body", ""],
    ["half a body", '{"id":"evt_1"'],
    ["null", "null"],
    ["a list", "[]"],
    ["a word", '"evt_1"'],
    ["an object without a name", { type: "payout.paid" }],
    ["a name that is none", { id: 5, type: "payout.paid" }],
    ["no kind", { id: "evt_1" }],
    ["a kind that is none", { id: "evt_1", type: ["payout.paid"] }],
  ] as const)
    await says(`a body that is ${name}`, "schema-mismatch", delivery(body));
  // It is signed as Stripe wrote it, and read as text.
  const text = JSON.stringify(unknown);
  await says("a mark before the body", "unknown-event", delivery(`\u{feff}${text}`, header(text)));
  const broken = Buffer.concat([
    Buffer.from(text.slice(0, -1)),
    Buffer.from(',"x":"'),
    Buffer.from([0xff, 0x22, 0x7d]),
  ]);
  await says("bytes that are no text", "signature-invalid", delivery(broken));
  await says("bytes that are no text, as they are read", "unknown-event", delivery(broken, header(broken.toString())));
  const long = event("charge.failed", { x: "x".repeat(300_000) });
  await says("a long body", "unknown-event", delivery(long));
  // The native host cannot hold these, and has them sent again.
  for (const [name, x] of [
    ["half a character", '"\\ud83d"'],
    ["a number that is too large", "1e999"],
    ["lists in lists", `${"[".repeat(200)}${"]".repeat(200)}`],
  ] as const) {
    const ask = delivery(`${text.slice(0, -1)},"x":${x}}`);
    const told = await compare.alone(name, "native", ask, "front", 400);
    const known = await compare.alone(name, "typescript", ask, "front", 200);
    const outcomes = [outcomeOf(told.text), outcomeOf(known.text)].join(" and ");
    compare.note(name, outcomes === "handler-failure and unknown-event" ? null : `is ${outcomes}`);
  }
}

/** What is not about a payout or an account, or does not say about which. */
export async function unread(bench: Bench) {
  const n = 7_000;
  const says = (name: string, body: unknown, outcome: Outcome) => hears(bench, name, n, body, outcome);
  for (const kind of ["payout.created", "payout.updated", "payout.canceled", "transfer.created", "", " payout.paid"])
    await says(`a kind: "${kind}"`, event(kind, { id: namesOf(n).sent }), "unknown-event");
  for (const kind of ["payout.paid", "payout.failed", "charge.failed"])
    for (const [name, object, outcome] of [
      ["nothing", undefined, "schema-mismatch"],
      ["null", null, "schema-mismatch"],
      ["a word", "po_1", "schema-mismatch"],
      ["no name", {}, kind === "charge.failed" ? "unknown-event" : "ignored"],
      ["an empty name", { id: "  " }, kind === "charge.failed" ? "unknown-event" : "ignored"],
      ["a list", [], kind === "charge.failed" ? "unknown-event" : "ignored"],
    ] as const)
      await says(`${kind} of ${name}`, event(kind, object), outcome);
  await says("no data", { id: "evt_parity_none", type: "payout.paid" }, "schema-mismatch");
  for (const [name, change] of [
    ["a payout nobody knows", { metadata: null }],
    ["a payout nobody knows by its name", {}],
    ["a payout with an empty name", { metadata: { payout_id: " " } }],
  ] as const) {
    await says(name, paid(n, change), "handler-failure");
    await says(`${name}, failed`, failed(n, change), "handler-failure");
  }
}
