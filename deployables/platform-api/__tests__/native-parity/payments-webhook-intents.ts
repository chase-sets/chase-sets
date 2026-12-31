import type { Bench } from "./bench";
import { align, blocking, waiting } from "./identity-attempts";
import { payment } from "./payments-fixtures";
import {
  askedFor,
  begins,
  delivery,
  everywhere,
  factsOf,
  hears,
  namesOf,
  standings,
  stored,
  succeeded,
  then,
  type Known,
  type Row,
} from "./payments-webhook";
import { chargeOf, made, warning } from "./payments-webhook-refunds";
import { refusal, tell } from "./settlement-preview";
import { stripeOf } from "./settlement-stripe";
import type { Reply } from "./stripe";
import { event, outcomeOf, type Outcome } from "./stripe-deliveries";

export const disputed = (n: number, change: Row = {}) =>
  event("charge.dispute.created", {
    id: `dp_parity_${n}`,
    object: "dispute",
    charge: namesOf(n).charge,
    payment_intent: namesOf(n).intent,
    amount: 1_550,
    currency: "usd",
    status: "needs_response",
    reason: "fraudulent",
    ...change,
  });
const reviewed = (kind: "opened" | "closed") => (n: number) =>
  event(`review.${kind}`, {
    id: `prv_parity_${n}`,
    object: "review",
    charge: namesOf(n).charge,
    payment_intent: namesOf(n).intent,
    reason: kind === "opened" ? "rule" : "approved",
    closed_reason: kind === "opened" ? null : "approved",
  });

/**
 * What Stripe tells of a payment by its payment intent alone. A payment of a Checkout Session is known by the session,
 * so Stripe is asked whose the intent is, and then whether the session has made it.
 */
export async function intents(bench: Bench) {
  let n = 9_000;
  const alone = (n: number) => [chargeOf(n)];
  const reports = {
    "a dispute": { report: disputed, before: () => [], after: () => [] },
    "a review": { report: reviewed("opened"), before: alone, after: () => [] },
    "the end of a review": { report: reviewed("closed"), before: alone, after: () => [] },
    // The payment is given back at once.
    "a warning": { report: warning, before: alone, after: (n: number) => [made(n)] },
  } as const satisfies Readonly<
    Record<
      string,
      Readonly<{
        report: (n: number) => Row;
        before: (n: number) => readonly Reply[];
        after: (n: number) => readonly Reply[];
      }>
    >
  >;
  const case_ = async (
    of: keyof typeof reports,
    name: string,
    outcome: Outcome,
    known: (n: number) => Known,
    replies: (n: number) => readonly Reply[],
  ) => {
    n += 1;
    const { report, before, after } = reports[of];
    await begins(bench, n, known(n));
    const first = report(n);
    const asked = [...before(n), ...replies(n)];
    await hears(bench, `${of}: ${name}`, n, first, outcome, [...asked, ...(outcome === "taken" ? after(n) : [])]);
    // One that was taken in is known before Stripe is asked whose it is.
    const [again, more] = outcome === "handler-failure" ? [outcome, asked] : ["inbox-conflict" as const, before(n)];
    await hears(bench, `${of}: ${name}, again`, n, first, again, more);
  };

  const inSession = (reference: string) => ({
    processorPaymentKind: "checkout-session",
    processorPaymentReference: reference,
  });
  const page = (reference: string) => ({
    status: "captured",
    captured_at: then,
    processor_payment_kind: "checkout-session",
    processor_payment_reference: reference,
  });
  /** Recorded once Stripe had made it. */
  const after = (reference: string) => (n: number) => ({
    page: page(reference),
    events: [factsOf(n).created(inSession(reference)), factsOf(n).captured()],
  });
  /** Recorded before Stripe was asked for it. */
  const before = (reference: string) => (n: number) => ({
    page: page(reference),
    events: [
      factsOf(n).recorded("checkout-session"),
      factsOf(n).attached(inSession(reference)),
      factsOf(n).created(inSession(reference)),
      factsOf(n).captured(),
    ],
  });
  const own = (known: (reference: string) => (n: number) => Known) => (n: number) => known(namesOf(n).session)(n);
  const sessionOf = (n: number, change: Row = {}): Reply => ({
    body: { id: namesOf(n).session, object: "checkout.session", payment_intent: namesOf(n).intent, ...change },
  });
  const kinds = Object.keys(reports) as (keyof typeof reports)[];
  // Stripe gives no such name, so it is not asked for it.
  for (const [when, known, strange] of [
    ["recorded after", after, ["cs parity", "cs_", "parity"]],
    ["recorded before", before, ["cs parity 2", "cs_-", "parity 2"]],
  ] as const) {
    for (const of of kinds)
      for (const [name, outcome, session] of [
        ["its intent", "taken", sessionOf],
        ["another intent", "never", (n: number) => sessionOf(n, { payment_intent: "pi_else" })],
        ["no intent", "handler-failure", (n: number) => sessionOf(n, { payment_intent: null })],
      ] as const satisfies readonly (readonly [string, Outcome, (n: number) => Reply])[])
        await case_(of, `${when}, and the session has ${name}`, outcome, own(known), (n) => [askedFor(n), session(n)]);
    for (const [name, outcome, session] of [
      ["an intent as a whole", "taken", (n: number) => sessionOf(n, { payment_intent: { id: namesOf(n).intent } })],
      ["an intent of another form", "handler-failure", (n: number) => sessionOf(n, { payment_intent: "pi-else" })],
      ["something else for an intent", "handler-failure", (n: number) => sessionOf(n, { payment_intent: "seti_1" })],
      ["another name", "handler-failure", (n: number) => sessionOf(n, { id: "cs_else" })],
      ["no name", "handler-failure", (n: number) => sessionOf(n, { id: null })],
      ["nobody who knows it", "handler-failure", () => refusal(404)],
      ["no answer", "handler-failure", () => ({ ends: "unsaid" }) as const],
    ] as const satisfies readonly (readonly [string, Outcome, (n: number) => Reply])[])
      await case_("a dispute", `${when}, and the session has ${name}`, outcome, own(known), (n) => [
        askedFor(n),
        session(n),
      ]);
    for (const reference of strange)
      await case_("a dispute", `${when}, in "${reference}"`, "handler-failure", known(reference), (n) => [askedFor(n)]);
  }

  const known = own(after);
  for (const [name, outcome, intent] of [
    ["nobody's", "handler-failure", (n: number) => askedFor(n, { metadata: {} })],
    [
      "of a payment nobody has",
      "handler-failure",
      (n: number) => askedFor(n, { metadata: { payment_id: payment(1_234) } }),
    ],
    ["not known to Stripe", "handler-failure", () => refusal(404)],
    ["not told of", "handler-failure", () => refusal(500)],
    ["another", "handler-failure", (n: number) => askedFor(n, { id: "pi_else" })],
  ] as const satisfies readonly (readonly [string, Outcome, (n: number) => Reply])[])
    for (const of of kinds) await case_(of, `the intent is ${name}`, outcome, known, (n) => [intent(n)]);

  // The payment is known by an intent of its own, and Stripe says that the other one is this payment's too.
  const other = "pi_other_parity";
  for (const of of kinds) {
    await case_(
      of,
      "the payment has another intent",
      "never",
      (n) => ({
        page: { status: "captured", captured_at: then, processor_payment_reference: `${other}_${n}` },
        events: [factsOf(n).created({ processorPaymentReference: `${other}_${n}` }), factsOf(n).captured()],
      }),
      (n) => [askedFor(n)],
    );
    await case_(
      of,
      "the payment is of another processor",
      "never",
      (n) => ({
        page: { processor_name: "other", captured_at: then },
        events: [factsOf(n).created({ processorName: "other" }), ...standings(n).captured!],
      }),
      (n) => [askedFor(n)],
    );
    await case_(
      of,
      "the payment is being made",
      "handler-failure",
      (n) => ({ page: null, events: [factsOf(n).recorded("checkout-session")] }),
      (n) => [askedFor(n)],
    );
  }

  // Stripe is asked before the payment is locked. By then it can have another session than the one that was asked for.
  const lock = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
  for (const [name, status, outcome, later] of [
    ["has the same session", 200, "taken", (n: number) => namesOf(n).session],
    ["got another session", 400, "handler-failure", (n: number) => `cs_later_parity_${n}`],
  ] as const satisfies readonly (readonly [string, number, Outcome, (n: number) => string])[]) {
    n += 1;
    const own = namesOf(n);
    const what = `a dispute: the payment ${name} once it is locked`;
    const { page: known, events } = before(own.session)(n);
    await begins(bench, n, { page: known, events: events.slice(0, -1) });
    await align(bench, "payments");
    stripeOf(bench).answers([askedFor(n), sessionOf(n)]);
    const report = disputed(n);
    const { native } = await blocking(
      bench,
      (client) => client.query(lock, [`payments:payment:${own.payment}`]),
      async (release) => {
        const answer = bench.compare.same(what, status, delivery(report));
        await waiting(bench, "payments");
        await tell(
          bench,
          `payments.payment-${own.payment}`,
          [factsOf(n).attached(inSession(later(n))), factsOf(n).captured()],
          "payments",
        );
        await everywhere(
          bench,
          "UPDATE payments_payment_pages SET processor_payment_reference = $2 WHERE payment_id = $1",
          [own.payment, later(n)],
        );
        await release();
        return answer;
      },
      "payments",
    );
    const is = outcomeOf(native.text);
    bench.compare.note(what, is === outcome ? null : `is ${is}, not ${outcome}`);
    bench.compare.note(what, stripeOf(bench).difference(2));
    await stored(bench, what, n);
    const again = outcome === "taken" ? ("inbox-conflict" as const) : ("taken" as const);
    const asked = outcome === "taken" ? [] : [askedFor(n), sessionOf(n, { id: later(n) })];
    await hears(bench, `${what}, again`, n, report, again, asked);
  }

  // Told too early, a dispute is taken in when it comes again after the payment was made.
  n += 1;
  await begins(bench, n, { page: null, events: [factsOf(n).recorded("saved")] });
  const early = disputed(n);
  await hears(bench, "a dispute before the payment is made", n, early, "handler-failure", [askedFor(n)]);
  await hears(bench, "the payment is made", n, succeeded(n), "taken");
  await hears(bench, "a dispute, told again", n, early, "taken", [askedFor(n)]);
}
