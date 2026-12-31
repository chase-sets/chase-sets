import type { JsonObject } from "@chase-sets/primitives/json";
import { everyCaller, type Bench } from "./bench";
import { id } from "./callers";
import type { Answer } from "./compare";
import { sides } from "./databases";
import { align } from "./identity-attempts";
import { add, factsOf, namesOf, on, stored, then, type Row } from "./payments-webhook";
import { failed, issued, madeOf, refundOf, reserves, type Reserved } from "./payments-webhook-refunds";
import { refusal, tell } from "./settlement-preview";
import { stripeOf } from "./settlement-stripe";
import type { Reply } from "./stripe";
import { ago, day, hour } from "./times";

const why = "Checked with the processor.";
export const keyOf = (n: number) => `payments:refund:${refundOf(n)}`;
const claimed = "payment-webhook-effect";

export const resuming = ({ at }: Bench, n: number, reason: unknown = why, name = refundOf(n) as string) =>
  at(`/admin/refunds/${name}/resume`, "platform admin", { method: "POST", body: { reason } });

/** What Stripe holds of a payment. */
export const holds = (...data: readonly unknown[]): Reply => ({ body: { object: "list", data, has_more: false } });
/** The refund as Stripe holds it. */
export const held = (n: number, change: Row = {}, metadata: Row | null = {}): Row => ({
  id: madeOf(n),
  object: "refund",
  status: "succeeded",
  payment_intent: namesOf(n).intent,
  amount: 350,
  currency: "usd",
  metadata: metadata && { payment_id: namesOf(n).payment, refund_id: refundOf(n), ...metadata },
  ...change,
});

/** A refund that was set aside for an operator, with the claim of whoever sent it last. */
export async function parked(bench: Bench, n: number, { operation = {}, ...reserved }: Reserved = {}) {
  const stands = {
    status: "failed",
    error_message: "Before.",
    provider_object_reference: namesOf(n).intent,
    ...operation,
  };
  await reserves(bench, n, { effect: "manual-review", ...reserved, operation: operation && stands });
  await add(bench, "payments_work_claims", {
    work_kind: claimed,
    entity_id: keyOf(n),
    owner_id: "claim_parity",
    claim_expires_at: new Date(Date.now() + day).toISOString(),
    attempts: 4,
    updated_at: then,
  });
}

const minted = /:resumed:(\d{13})(?!\d)/gu;
/** A key that was made now, on either side at its own time. */
const now = (text: string) =>
  text.replace(minted, (whole, time: string) =>
    Math.abs(Date.now() - Number(time)) < 60_000 ? ":resumed:now" : whole,
  );

/** What is stored of it is the same, and it is due at once if it goes on. */
export async function sameOf(bench: Bench, name: string, n: number, goesOn = false) {
  for (const side of sides) {
    const db = on(bench, side);
    const { rows } = await db.query<{ key: string; is_due: boolean }>(
      `SELECT operation.idempotency_key AS key, claim.claim_expires_at <= now() AS is_due
        FROM payments_provider_operations operation
        JOIN payments_work_claims claim ON claim.entity_id = operation.operation_key
        WHERE operation.operation_key = $1`,
      [keyOf(n)],
    );
    for (const { key, is_due } of rows) {
      bench.compare.note(`${name} on ${side}`, is_due === goesOn ? null : `is${is_due ? "" : " not"} due`);
      if (now(key) === key) continue;
      await db.query("UPDATE payments_provider_operations SET idempotency_key = $2 WHERE operation_key = $1", [
        keyOf(n),
        now(key),
      ]);
      await db.query(
        `UPDATE payments_reconciliation_runs SET summary = jsonb_set(summary, '{idempotency_key}', to_jsonb($2::text))
          WHERE summary->>'idempotency_key' = $1`,
        [key, now(key)],
      );
    }
  }
  await stored(bench, name, n);
}

const told = ({ text }: Answer) => now(text);
const endOf = ({ json }: Answer) => {
  const { outcome, newIdempotencyKey, error } = json<{
    outcome?: string;
    newIdempotencyKey?: boolean;
    error?: { code: string };
  }>();
  if (outcome !== "resumed") return outcome ?? error?.code;
  return newIdempotencyKey ? "resumed anew" : outcome;
};
type End =
  | "resumed"
  | "resumed anew"
  | "at-processor"
  | "completed"
  | "not-parked"
  | `refund_${"not_found" | "not_resumable" | "failed_after_issue"}`
  | `refund_processor_${"state_unknown" | "mismatch" | "unrecorded_refunds"}`;
const statusOf = (end: End) => (end === "refund_not_found" ? 404 : end.startsWith("refund_") ? 409 : 200);

/** Both sides decide the same, ask Stripe the same, once for each reply, and store the same. */
async function decides(bench: Bench, name: string, n: number, end: End, replies: readonly Reply[], reason?: unknown) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await align(bench, "payments");
  stripe.answers(replies);
  const { native } = await compare.same(name, statusOf(end), resuming(bench, n, reason), { told });
  const is = endOf(native);
  compare.note(name, is === end ? null : `ended ${is}, not ${end}`);
  compare.note(name, stripe.difference(replies.length));
  await sameOf(bench, name, n, end.startsWith("resumed"));
}

type Known = (n: number) => Reserved;
const cases = (bench: Bench, first: number) => {
  let n = first;
  return async (
    name: string,
    end: End,
    replies: (n: number) => readonly Reply[] = () => [holds()],
    reserved: Known = () => ({}),
    more: (n: number) => readonly (readonly [string, JsonObject])[] = () => [],
  ) => {
    n += 1;
    await parked(bench, n, reserved(n));
    const facts = more(n);
    if (facts.length > 0) await tell(bench, `payments.payment-${namesOf(n).payment}`, facts, "payments");
    await decides(bench, name, n, end, replies(n));
  };
};

/** Who may put a refund back in line, and what is refused before anything is looked at. */
export async function refusals(bench: Bench) {
  const { compare, at } = bench;
  const stripe = stripeOf(bench);
  const n = 9_100;
  await parked(bench, n, { operation: { status: "pending", completed_at: null } });
  stripe.answers([]);
  await everyCaller(bench, "support.remedies.retry", [
    ["POST", `/admin/refunds/${refundOf(1)}/resume`, 404, { body: { reason: why } }],
  ]);
  const path = `/admin/refunds/${refundOf(n)}/resume`;
  for (const [name, status, body] of [
    ["no body", 400, ""],
    ["no JSON", 400, "{"],
    ["null", 400, "null"],
    ["a list", 400, "[]"],
    ["a text", 400, '"reason"'],
    ["no reason", 400, {}],
    ["a number", 400, { reason: 5 }],
    ["a list of reasons", 400, { reason: [why] }],
    ["blanks", 400, { reason: " \u00a0\ufeff\n" }],
    ["the longest reason", 200, { reason: ` ${"r".repeat(500)}\n` }],
    ["too long a reason", 400, { reason: "r".repeat(501) }],
    ["the longest in pairs", 200, { reason: "\u{1f409}".repeat(250) }],
    ["too long in pairs", 400, { reason: "\u{1f409}".repeat(251) }],
  ] as const)
    await compare.same(`with ${name}`, status, at(path, "platform admin", { method: "POST", body }));
  for (const [name, status, one] of [
    ["nobody's refund", 404, refundOf(2)],
    ["no refund", 404, "%20"],
    ["another kind of name", 404, "pay_1"],
    ["what is no name", 404, "%F0%9F%90%89"],
    ["a name with blanks around it", 200, `%20${refundOf(n)}%C2%A0`],
  ] as const)
    await compare.same(`resuming ${name}`, status, resuming(bench, n, why, one));
  compare.note("what was refused", stripe.difference(0));
  await sameOf(bench, "what was refused", n);
}

/** How a refund stands before Stripe is asked, and which key it goes on with. */
export async function standings(bench: Bench) {
  const case_ = cases(bench, 9_110);
  const unasked = () => [];
  await case_("nothing was to be sent", "refund_not_resumable", unasked, () => ({ operation: null }));
  for (const [name, operation] of [
    ["sent for a fraud", { operation_kind: "early-fraud-refund" }],
    ["for another payment", { payment_id: id("pay", 1) }],
    ["for no payment", { payment_id: null }],
    ["with no name at Stripe", { provider_object_reference: null }],
    ["with a blank for a name at Stripe", { provider_object_reference: "" }],
  ] as const)
    await case_(name, "refund_not_resumable", unasked, () => ({ operation }));
  await case_("of another payment", "refund_not_resumable", unasked, () => ({ own: { paymentId: id("pay", 1) } }));
  await case_("still to be sent", "not-parked", unasked, () => ({ operation: { status: "pending" } }));
  await case_("sent", "not-parked", unasked, () => ({ operation: { status: "succeeded" } }));
  await case_("for no order", "refund_not_resumable", undefined, () => ({ own: { orderIds: [] } }));

  for (const effect of ["processing", "manual-review", "refund-requested", "failed", "skipped"])
    await case_(`for one that is ${effect}`, "resumed anew", undefined, () => ({ effect }));
  const lately = { created_at: ago(hour) };
  const resumed = (n: number, before: number) => `${keyOf(n)}:resumed:${Date.now() - before}`;
  const conflicting = (n: number) =>
    `Refund ${refundOf(n)} could not be submitted because the payment processor holds its request key for a different request. It needs manual review.`;
  for (const [name, end, reserved] of [
    ["that was reserved lately", "resumed", () => ({ operation: lately })],
    ["that was reserved nearly a day ago", "resumed", () => ({ operation: { created_at: ago(22.9 * hour) } })],
    ["that was reserved too long ago", "resumed anew", () => ({ operation: { created_at: ago(23.1 * hour) } })],
    ["that was refused lately", "resumed anew", (n) => ({ operation: lately, since: [failed(n)] })],
    [
      "whose key is another request's",
      "resumed anew",
      (n) => ({ operation: { ...lately, error_message: conflicting(n) } }),
    ],
    ["that was resumed lately", "resumed", (n) => ({ operation: { idempotency_key: resumed(n, hour) } })],
    [
      "that was resumed long ago",
      "resumed anew",
      (n) => ({ operation: { ...lately, idempotency_key: resumed(n, day) } }),
    ],
    [
      "that was resumed and refused",
      "resumed anew",
      (n) => ({ operation: { idempotency_key: resumed(n, hour) }, since: [failed(n)] }),
    ],
    [
      "whose key says no time",
      "resumed",
      (n) => ({ operation: { ...lately, idempotency_key: `${keyOf(n)}:resumed:x` } }),
    ],
    ["the payment does not know", "resumed anew", () => ({ request: null })],
    ["of a payment without a page", "resumed anew", () => ({ page: null })],
  ] as const satisfies readonly (readonly [string, End, Known])[])
    await case_(`one ${name}`, end, undefined, reserved);
}

/** What Stripe says it holds of the payment, and what comes of it. */
export async function lists(bench: Bench) {
  const case_ = cases(bench, 9_200);
  for (const effect of ["processing", "manual-review", "refund-requested"])
    await case_(
      `it holds one that is ${effect}`,
      "at-processor",
      (n) => [holds(held(n))],
      () => ({ effect }),
    );
  const balance = { balanceCreditAmount: "5.50", processorAmount: "10.00" };
  const credited = () => ({ credit: "1.25", created: balance });
  const resumedKey = (n: number) => ({ operation: { idempotency_key: `${keyOf(n)}:resumed:1` }, since: [failed(n)] });
  for (const [name, end, list, reserved] of [
    ["it is pending", "at-processor", (n) => [held(n, { status: "pending" })]],
    ["its name has blanks", "at-processor", (n) => [held(n, {}, { refund_id: ` ${refundOf(n)} ` })]],
    ["it failed", "resumed anew", (n) => [held(n, { status: "failed" })]],
    ["it was canceled", "resumed anew", (n) => [held(n, { status: "canceled" })]],
    [
      "it was cancelled, for another payment",
      "resumed anew",
      (n) => [held(n, { status: "cancelled" }, { payment_id: "x" })],
    ],
    ["it is there twice", "refund_processor_mismatch", (n) => [held(n), held(n, { id: "re_else" })]],
    ["it failed once and is there", "at-processor", (n) => [held(n, { id: "re_else", status: "failed" }), held(n)]],
    ["for less", "refund_processor_mismatch", (n) => [held(n, { amount: 349 })]],
    ["for Stripe's part", "at-processor", (n) => [held(n, { amount: 225 })], credited],
    ["for more than Stripe's part", "refund_processor_mismatch", (n) => [held(n)], credited],
    ["one the payment does not know", "at-processor", (n) => [held(n)], () => ({ request: null })],
    ["one that was refused", "refund_processor_mismatch", (n) => [held(n)], (n) => ({ since: [failed(n)] })],
    ["one that was refused and sent again", "at-processor", (n) => [held(n)], resumedKey],
    ["in another currency", "refund_processor_state_unknown", (n) => [held(n, { currency: "eur" })]],
    ["in no currency", "refund_processor_state_unknown", (n) => [held(n, { currency: null })]],
    ["in capitals", "refund_processor_state_unknown", (n) => [held(n, { currency: "USD" })]],
    ["for another payment", "refund_processor_state_unknown", (n) => [held(n, {}, { payment_id: id("pay", 1) })]],
    ["without its name", "refund_processor_state_unknown", (n) => [held(n, { id: null })]],
    ["for nothing", "refund_processor_state_unknown", (n) => [held(n, { amount: 0 })]],
    ["for a part of a cent", "refund_processor_state_unknown", (n) => [held(n, { amount: 350.5 })]],
    ["without a status", "refund_processor_state_unknown", (n) => [held(n, { status: null })]],
    ["with a blank for a status", "refund_processor_state_unknown", (n) => [held(n, { status: "" })]],
    ["with a number for its name here", "refund_processor_state_unknown", (n) => [held(n, {}, { refund_id: 5 })]],
    ["one that is issued", "completed", (n) => [held(n)], (n) => ({ since: [issued(n)] })],
    [
      "one that is issued, whatever else it says",
      "completed",
      (n) => [held(n, { amount: 1 }, null)],
      (n) => ({ since: [issued(n)] }),
    ],
    [
      "one that is issued by another name",
      "refund_failed_after_issue",
      (n) => [held(n)],
      (n) => ({ since: [issued(n, "re_else")] }),
    ],
    ["none, and it is issued", "refund_failed_after_issue", () => [], (n) => ({ since: [issued(n)] })],
    ["none, and it failed since it was issued", "resumed anew", () => [], (n) => ({ since: [issued(n), failed(n)] })],
  ] as const satisfies readonly (readonly [string, End, (n: number) => readonly Row[], Known?])[])
    await case_(name, end, (n) => [holds(...list(n))], reserved);

  const page = (more: boolean, ...data: readonly unknown[]): Reply => ({ body: { data, has_more: more } });
  const none = (n: number, at: number) => held(n, { id: `re_none_${at}`, status: "failed" }, null);
  for (const [name, end, replies] of [
    ["two pages", "at-processor", (n) => [page(true, none(n, 1)), page(false, held(n))]],
    ["ten pages", "resumed anew", (n) => Array.from({ length: 10 }, (_, at) => page(at < 9, none(n, at)))],
    [
      "more pages",
      "refund_processor_state_unknown",
      (n) => Array.from({ length: 10 }, (_, at) => page(true, none(n, at))),
    ],
    ["an empty page before the next", "refund_processor_state_unknown", () => [page(true)]],
    ["the same page again", "refund_processor_state_unknown", (n) => [page(true, none(n, 1)), page(true, none(n, 1))]],
    ["a second page that fails", "refund_processor_state_unknown", (n) => [page(true, held(n)), refusal(500)]],
    ["no list", "refund_processor_state_unknown", () => [{ body: { has_more: false } }]],
    ["no end", "refund_processor_state_unknown", () => [{ body: { data: [] } }]],
    ["a key nobody knows", "refund_processor_state_unknown", () => [refusal(401)]],
    ["a payment nobody knows", "refund_processor_state_unknown", () => [refusal(404)]],
    ["a failure", "refund_processor_state_unknown", () => [refusal(500)]],
    ["a page of text", "refund_processor_state_unknown", () => [{ body: "<html></html>" }]],
    ["half an answer", "refund_processor_state_unknown", () => [{ ...holds(), ends: "early" }]],
    ["no answer", "refund_processor_state_unknown", () => [{ ends: "unsaid" }]],
  ] as const satisfies readonly (readonly [string, End, (n: number) => readonly Reply[]])[])
    await case_(name, end, replies);

  // A payment that is known by its Checkout Session.
  const session = (n: number, payment_intent: unknown): Reply => ({
    body: { id: namesOf(n).session, object: "checkout.session", payment_intent },
  });
  const known = (n: number) => ({ operation: { provider_object_reference: namesOf(n).session } });
  await case_("a session's", "at-processor", (n) => [session(n, namesOf(n).intent), holds(held(n))], known);
  await case_("a whole intent", "resumed anew", (n) => [session(n, { id: namesOf(n).intent }), holds()], known);
  await case_("a session without one", "refund_processor_state_unknown", (n) => [session(n, null)], known);
  await case_("a session that fails", "refund_processor_state_unknown", () => [refusal(500)], known);
}

/** Refunds of the same payment that somebody else made. Each has to be on record. */
export async function others(bench: Bench) {
  const case_ = cases(bench, 9_300);
  const other = (n: number) => id("rfd", n + 50_000);
  const another = (n: number, change: Row = {}, metadata: Row | null = null) =>
    held(n, { id: `re_other_${n}`, amount: 200, ...change }, metadata);
  /** One that was paid out before. */
  const paidOut = (change: JsonObject) => (n: number) => {
    const terms = { refundId: other(n), orderIds: [namesOf(n).order], buyerAccountId: namesOf(n).account };
    const money = { amount: "2.00", refundedAmount: "2.00", processorRefundReference: `re_other_${n}` };
    return [
      factsOf(n).fact("-refunded", { ...terms, ...money, processorStatus: "succeeded", refundedAt: then, ...change }),
    ];
  };
  /** One that is on its way as well. */
  const asked = (n: number) => [
    factsOf(n).fact("-refund-requested", {
      refundId: other(n),
      orderIds: [namesOf(n).order],
      amount: "2.00",
      requestedAt: then,
    }),
  ];
  const unknown = "refund_processor_unrecorded_refunds";
  for (const [name, end, list, more] of [
    ["nobody knows it", unknown, (n) => [another(n)], undefined],
    ["nobody knows its name", unknown, (n) => [another(n, {}, { refund_id: other(n) })], undefined],
    ["it is on record", "resumed anew", (n) => [another(n)], paidOut({})],
    ["it is on record for another amount", unknown, (n) => [another(n, { amount: 201 })], paidOut({})],
    ["it is on record by another name", unknown, (n) => [another(n, { id: "re_else" })], paidOut({})],
    [
      "it is on record by another name, and has ours",
      unknown,
      (n) => [another(n, { id: "re_else" }, { refund_id: other(n) })],
      paidOut({}),
    ],
    [
      "it is on record without a name",
      "resumed anew",
      (n) => [another(n, {}, { refund_id: other(n) })],
      paidOut({ processorRefundReference: null }),
    ],
    [
      "it is on record without a name, and has none of ours",
      unknown,
      (n) => [another(n)],
      paidOut({ processorRefundReference: null }),
    ],
    [
      "a part of it was from a balance",
      "resumed anew",
      (n) => [another(n, { amount: 150 })],
      paidOut({ balanceCreditRefundAmount: "0.50" }),
    ],
    ["one record for two", unknown, (n) => [another(n), another(n, { id: "re_else" })], paidOut({})],
    ["it was asked for", "resumed anew", (n) => [another(n, {}, { refund_id: other(n) })], asked],
    [
      "it was asked for, for another amount",
      unknown,
      (n) => [another(n, { amount: 1 }, { refund_id: other(n) })],
      asked,
    ],
    ["it is on record and gone", "resumed anew", () => [], paidOut({})],
    ["it is there beside ours", "at-processor", (n) => [another(n), held(n)], undefined],
    ["nobody knows it, and ours is issued", "completed", (n) => [another(n), held(n)], undefined],
  ] as const satisfies readonly (readonly [
    string,
    End,
    (n: number) => readonly Row[],
    ((n: number) => readonly (readonly [string, JsonObject])[])?,
  ])[])
    await case_(
      name,
      end,
      (n) => [holds(...list(n))],
      (n) => (name.endsWith("ours is issued") ? { since: [issued(n)] } : {}),
      more,
    );
}

/** What cannot be read is not decided on. */
export async function unread(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  let n = 9_350;
  for (const [name, asks, since, more] of [
    ["a refund with an event nobody knows", 0, [["payments.refund-parity", {}]], []],
    ["a payment with an event nobody knows", 1, [], [["payments.payment-parity", {}]]],
  ] as const satisfies readonly (readonly [
    string,
    number,
    Reserved["since"],
    readonly (readonly [string, JsonObject])[],
  ])[]) {
    n += 1;
    await parked(bench, n, { since });
    if (more.length > 0) await tell(bench, `payments.payment-${namesOf(n).payment}`, more, "payments");
    stripe.answers([], holds());
    await compare.same(name, 500, resuming(bench, n));
    compare.note(name, stripe.difference(asks));
    await sameOf(bench, name, n);
  }
}
