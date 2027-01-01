import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { accounts } from "./callers";
import type { Answer } from "./compare";
import { sides, type Side } from "./databases";
import { input, orderId, payment } from "./payments-fixtures";
import { tells } from "./payments-funding";
import {
  amounts,
  both,
  conflict,
  declines,
  does,
  feeOf,
  inCheckout,
  inProgress,
  intentOf,
  invalid,
  makes,
  next,
  pageOf,
  paying,
  paymentIn,
  ready,
  recovers,
  rejected,
  sent,
  type Row,
  type Says,
  type What,
} from "./payments-start";
import { keeps, newCard } from "./payments-start-cards";
import { add, begins, factsOf, namesOf, on, standings } from "./payments-webhook";
import { tell } from "./settlement-preview";
import type { Reply } from "./stripe";
import { ago, hour } from "./times";

/** How a payment that is there already stands at Stripe: its page, and what it was paid by. */
type Stands = Readonly<{ page?: Row; intent?: Row }>;

/**
 * What Stripe says of the payments that it has. Each stands as `now` until it was told to end, and then as `after`.
 * `ended` is what it says to that.
 */
export function keeping(
  now: Stands,
  { after = now, ended, creates = makes() }: Readonly<{ after?: Stands; ended?: Reply; creates?: Says }> = {},
): Says {
  const isEnded = { typescript: false, native: false };
  return (path, body, side) => {
    const [, kind, reference, command] =
      /^\/v1\/(payment_intents|checkout\/sessions)\/([^/?]+)(?:\/(cancel|expire))?(?:\?.*)?$/u.exec(path) ?? [];
    if (kind === undefined || reference === undefined) return creates(path, body, side);
    if (command) {
      isEnded[side] = true;
      if (ended) return ended;
    }
    const name = reference.slice(reference.lastIndexOf("_") + 1);
    const amount = amounts.get(name) ?? 1_550;
    const own = {
      id: reference,
      metadata: { payment_id: amounts.has(name) ? `pay_${name}` : payment(Number(name)) },
    };
    const stands = isEnded[side] ? after : now;
    return kind === "payment_intents"
      ? { body: intentOf(name, amount, { ...own, ...stands.intent }) }
      : { body: pageOf(name, amount, { ...own, client_reference_id: own.metadata.payment_id, ...stands.page }) };
  };
}
export const waits = { intent: { status: "requires_payment_method" } };
export const canceled = { intent: { status: "canceled" } };
/** One that can be ended, and is. */
const ends = () => keeping(waits, { after: canceled });

const pageStatus: Readonly<Record<string, string>> = {
  open: "pending-confirmation",
  authorized: "pending-confirmation",
  "refunded in part": "partially-refunded",
};
type There = Readonly<{
  standing?: string;
  /** What its first event says otherwise. */
  created?: JsonObject;
  page?: Row | null;
  reservation?: Row | null;
  events?: false;
  order?: Row;
}>;
/** An order of the owner's with a payment, which was started in the checkout `n` for the fee that it costs now. */
export async function there(
  bench: Bench,
  { standing = "failed", created, page, reservation, events, order }: There = {},
) {
  const n = next();
  await add(bench, "payments_order_inputs", input(n, order));
  const facts = factsOf(n);
  const fee = await feeOf(bench, [orderId(n)]);
  const told = [facts.created({ marketplaceCheckoutFeeQuoteFingerprint: fee, ...created }), ...standings(n)[standing]!];
  const status = pageStatus[standing] ?? standing;
  const isOver = standing === "failed" || standing === "cancelled";
  const buyer_account_id = accounts.owner;
  await begins(bench, n, {
    // It is the owner's, whose name at Stripe is known.
    events:
      events !== false
        ? told.map(([kind, payload]) => [
            kind,
            "buyerAccountId" in payload ? { ...payload, buyerAccountId: accounts.owner } : payload,
          ])
        : [],
    page: page === null ? null : { buyer_account_id, status, ...page },
    reservation:
      reservation === null ? null : { buyer_account_id, status: isOver ? "failed" : "active", ...reservation },
  });
  return { n, of: [orderId(n)] };
}
const unnamed = { sourceContext: null, sourceReferenceId: null };

/** Orders that have a payment already, and what a request for them gets. */
export async function earlier(bench: Bench) {
  await ready(bench);
  for (const standing of Object.keys(standings(0))) {
    const isActive = standing !== "failed" && standing !== "cancelled";
    const times = isActive ? 0 : standing === "failed" ? 4 : 1;
    for (const [name, body, status] of [
      ["the same request", inCheckout, 201],
      ["a request without a name", () => unnamed, 201],
      ["another request", () => ({}), isActive ? 400 : 201],
    ] as const) {
      const { n, of } = await there(bench, { standing });
      const { ask } = await paying(bench, body(n), { of });
      const isSame = name === "the same request";
      await does(bench, `${name} for a payment that is ${standing}`, status, ask, {
        ...(isSame ? {} : { says: ends(), times }),
        ...(status === 400 && { code: conflict }),
      });
    }
  }

  // What is read of it can be behind what is on record.
  const waiting = { page: { status: "pending-confirmation" } };
  const held = { reservation: { status: "active" } };
  for (const [name, known, body, status, times, code] of [
    ["that failed and waits on its page", waiting, unnamed, 201, 4],
    ["that failed and holds its orders", { ...waiting, ...held }, unnamed, 201, 4],
    ["that was cancelled and holds its orders", { standing: "cancelled", ...held }, unnamed, 409, 0, inProgress],
    ["that is paid and waits on its page", { standing: "captured", ...waiting }, {}, 400, 0, conflict],
    ["without a page", { standing: "open", page: null }, unnamed, 201, 0],
    ["that is paid, without a page", { standing: "captured", page: null }, unnamed, 201, 0],
    ["that holds nothing", { standing: "open", reservation: null }, unnamed, 201, 0],
    ["that only holds its orders", { page: null, events: false, ...held }, unnamed, 409, 0, inProgress],
    ["that only holds its orders, for another", { page: null, events: false, ...held }, {}, 400, 0, conflict],
    ["that is only a page", { events: false, reservation: null }, "same", 400, 0, conflict],
    ["that failed when it was time to pay", { order: { payment_deadline_at: ago(hour) } }, unnamed, 201, 4],
  ] as const satisfies readonly (readonly [string, There, Row | "same", number, number, string?])[]) {
    const { n, of } = await there(bench, known);
    const { ask } = await paying(bench, body === "same" ? inCheckout(n) : body, { of });
    await does(bench, `a payment ${name}`, status, ask, { says: ends(), times, ...(code && { code }) });
  }
  const { n, of } = await there(bench, { page: null, events: false, ...held });
  const card = await paying(bench, { ...newCard(), ...inCheckout(n) }, { of });
  await both(bench, "a new card for a payment that only holds its orders", 409, card.ask, "payment_start_ambiguous");
}

/** A declined payment is over at Stripe before another one is started. */
export async function closing(bench: Bench) {
  await ready(bench);
  const isPage = (n: number) => ({
    processorPaymentKind: "checkout-session",
    processorPaymentReference: namesOf(n).session,
  });
  const refused: Reply = { status: 400, body: { error: { type: "invalid_request_error", code: "x" } } };
  const [open, expired] = [{ page: { status: "open" } }, { page: { status: "expired" } }];
  /** A page with the payment that its buyer tried last. */
  const tried = (status: string, intent: string) => (n: number) => ({
    page: { status, payment_intent: namesOf(n).intent },
    intent: { status: intent },
  });
  type Case = readonly [string, (n: number) => Says, status: number, times: number, page?: true];
  for (const [name, says, status, times, page] of [
    ["that can be ended", ends, 201, 4],
    ["that has a step to go", () => keeping({ intent: { status: "requires_action" } }, { after: canceled }), 201, 4],
    ["that is over already", () => keeping(canceled), 201, 2],
    ["that is not ended", () => keeping(waits), 409, 3],
    ["whose end is refused", () => keeping(waits, { ended: refused }), 409, 3],
    ["whose end is refused, for it is over", () => keeping(waits, { after: canceled, ended: refused }), 201, 4],
    ["whose end is not heard", () => keeping(waits, { after: canceled, ended: { ends: "unsaid" } }), 201, 4],
    ["that Stripe does not tell of", () => () => ({ ends: "unsaid" }), 409, 1],
    ["that Stripe fails to tell of", () => () => ({ status: 500, body: { error: {} } }), 409, 1],
    ["that Stripe does not know", () => () => ({ status: 404, body: { error: {} } }), 409, 1],
    ["that is under way", () => keeping({ intent: { status: "processing" } }), 409, 1],
    // What was paid or ended has to be what was asked for, or nobody can say how it stands.
    ["of another amount", () => keeping({ intent: { status: "canceled", amount: 1 } }), 409, 1],
    ["in another currency", () => keeping({ intent: { status: "canceled", currency: "eur" } }), 409, 1],
    ["without an amount", () => keeping({ intent: { status: "canceled", amount: null } }), 201, 2],
    ["that is paid with another amount", () => keeping({ intent: { amount: 1, amount_received: 1 } }), 409, 1],
    ["that is paid in another currency", () => keeping({ intent: { currency: "eur" } }), 409, 1],
    ["of another name", () => keeping({ intent: { status: "canceled", id: "pi_other" } }), 409, 1],
    [
      "of another payment",
      () => keeping({ intent: { status: "canceled", metadata: { payment_id: payment(1) } } }),
      409,
      1,
    ],
    ["on a page", () => keeping(open, { after: expired }), 201, 4, true],
    ["on a page that is over", () => keeping(expired), 201, 2, true],
    ["on a page that stays open", () => keeping(open), 409, 3, true],
    [
      "on a page that was tried",
      (n) => keeping(tried("open", "requires_payment_method")(n), { after: tried("expired", "canceled")(n) }),
      201,
      6,
      true,
    ],
    ["on a page that was sent", (n) => keeping(tried("complete", "requires_payment_method")(n)), 201, 3, true],
    ["on a page that was sent and is under way", (n) => keeping(tried("complete", "processing")(n)), 409, 2, true],
  ] as const satisfies readonly Case[] as readonly Case[]) {
    const n = next() + 1;
    const known = await there(bench, page ? { created: isPage(n) } : {});
    bench.compare.note(name, known.n === n ? null : "is of another number");
    const { ask } = await paying(bench, {}, { of: known.of });
    const what = `a payment after one ${name}`;
    await does(bench, what, status, ask, { says: says(n), times, ...(status === 409 && { code: inProgress }) });
  }

  // The buyer paid it in the meantime, on a page that was still open.
  const paid = () => keeping({ intent: { status: "succeeded" } });
  for (const [name, body, status, path] of [
    ["another request", {}, 400, undefined],
    ["a request without a name", unnamed, 201, undefined],
    ["a request to try again", {}, 400, recovers],
  ] as const satisfies readonly (readonly [string, Row, number, string | undefined])[]) {
    const { of } = await there(bench);
    const { ask } = await paying(bench, body, { of, ...(path && { path }) });
    const what = `${name} after one that was paid meanwhile`;
    const { native } = await does(bench, what, status, ask, {
      says: paid(),
      times: 1,
      ...(status === 400 && { code: conflict }),
    });
    if (status === 201) tells(bench, what, native, { status: "captured" });
    await both(bench, `${what}, again`, status, ask, status === 400 ? conflict : undefined);
  }

  // Two orders are paid together after one of each was declined.
  for (const [name, says, status, times] of [
    ["both over", ends(), 201, 5],
    ["neither over", keeping(waits), 409, 3],
  ] as const) {
    const orders = [await there(bench), await there(bench)].flatMap(({ of }) => of);
    const { ask } = await paying(bench, {}, { of: orders });
    // The second is asked for while the first is known to be ended, so it is over as well.
    await does(bench, `two orders with ${name}`, status, ask, { says, times });
  }
}

/** A payment of each side's own fails, or whatever else is said of it, and gives its orders back. */
async function becomes(
  bench: Bench,
  answers: Readonly<Record<Side, Answer>>,
  what: "failed" | "cancelled" | "captured",
) {
  for (const side of sides) {
    const { payment_id: paymentId } = paymentIn(answers[side]);
    const { rows } = await on(bench, side).query<{ order_ids: string[] }>(
      "SELECT order_ids FROM payments_payment_creation_reservations WHERE payment_id = $1",
      [paymentId],
    );
    const [kind, payload] = factsOf(0)[what]();
    const own = { ...payload, paymentId, ...("orderIds" in payload && { orderIds: rows[0]!.order_ids }) };
    const whole = "buyerAccountId" in own ? { ...own, buyerAccountId: accounts.owner } : own;
    await tell(bench, `payments.payment-${paymentId}`, [[kind, whole]], "payments", [side]);
    if (what !== "captured")
      await on(bench, side).query(
        "UPDATE payments_payment_creation_reservations SET status = 'failed' WHERE payment_id = $1",
        [paymentId],
      );
  }
}

/** The same orders are tried again from their page, as often as it takes. */
export async function recoveries(bench: Bench) {
  await ready(bench);
  const made = { says: makes(), times: 1 };
  const path = recovers;
  /** What the native side calls the payment it answered with. */
  const nameOf = async (answer: Answer) => {
    const { rows } = await on(bench, "native").query<{ name: string }>(
      `SELECT source_context || ' ' || source_reference_id AS name
        FROM payments_payment_creation_reservations WHERE payment_id = $1`,
      [paymentIn(answer).payment_id],
    );
    return rows[0]!.name;
  };
  const { ask, again } = await paying(bench, {}, { path });
  const first = await does(bench, "a first try", 201, ask, made);
  const name = await nameOf(first.native);
  await both(bench, "a first try, again", 201, ask);
  await does(bench, "a first try with another fee", 400, again({ marketplaceCheckoutFeeQuoteFingerprint: "x" }), {
    code: conflict,
  });

  let before = first;
  for (const [what, end, says, times] of [
    ["a try after one that failed", "failed", keeping(open, { after: over }), 4],
    ["a try after one that was cancelled", "cancelled", makes(), 1],
    ["a try after one that failed and is over", "failed", keeping(over), 2],
  ] as const satisfies readonly (readonly [string, "failed" | "cancelled", Says, number])[]) {
    await becomes(bench, before, end);
    const answers = await does(bench, what, 201, ask, { says, times });
    const is = await nameOf(answers.native);
    const right = `${name}:after:${paymentIn(before.native).payment_id}`;
    bench.compare.note(what, is === right ? null : `is named ${is}, not ${right}`);
    await both(bench, `${what}, again`, 201, ask);
    before = answers;
  }
  await becomes(bench, before, "failed");
  const paid = keeping({ page: { status: "complete", payment_status: "paid" } });
  const { native } = await does(bench, "a try after one that was paid meanwhile", 201, ask, { says: paid, times: 1 });
  tells(bench, "a try after one that was paid meanwhile", native, {
    status: "captured",
    payment_id: paymentIn(before.native).payment_id,
  });
  await both(bench, "a try after one that was paid meanwhile, again", 201, ask);

  for (const [what, body, more] of [
    ["by bank account", {}, { method: "bank-account" }],
    ["with a saved card", await keeps(bench), {}],
    ["that saves its card", { savePaymentMethodForFuture: true }, {}],
    ["with a new card", newCard(), {}],
    ["for something named", inCheckout(next()), {}],
    ["by a guest", {}, { caller: "checkout guest" }],
    ["of two orders", {}, { orders: [{}, {}] }],
  ] as const satisfies readonly (readonly [string, Row, What])[]) {
    const one = await paying(bench, body, { ...more, path });
    await does(bench, `a try ${what}`, 201, one.ask, made);
    sent(bench, `a try ${what}`, { confirmation_token: null });
    await both(bench, `a try ${what}, again`, 201, one.ask);
  }

  const elsewhere = await there(bench);
  const other = await paying(bench, {}, { path, of: elsewhere.of });
  await does(bench, "a try after another request's failed", 201, other.ask, { says: ends(), times: 4 });
  const stuck = await paying(bench, {}, { path, of: (await there(bench)).of });
  await does(bench, "a try after one that is not over", 409, stuck.ask, {
    says: keeping(waits),
    times: 3,
    code: inProgress,
  });
  await does(bench, "a try after one that is over by now", 201, stuck.ask, { says: ends(), times: 4 });

  // Stripe made no payment, or nobody knows whether it did.
  const declined = await paying(bench, await keeps(bench), { path });
  await does(bench, "a try that is declined", 409, declined.ask, { says: declines(), times: 1, code: rejected });
  await does(bench, "a try after one that was declined", 201, declined.ask, made);
  await both(bench, "a try after one that was declined, again", 201, declined.ask);
  const wrong = await paying(bench, {}, { path });
  await does(bench, "a try that Stripe calls wrong", 409, wrong.ask, { says: () => invalid, times: 1, code: rejected });
  await does(bench, "a try after one that Stripe called wrong", 201, wrong.ask, made);
  const lost = await paying(bench, {}, { path });
  const says = () => ({ status: 400, body: { error: { type: "idempotency_error" } } });
  await does(bench, "a try that is refused", 409, lost.ask, { says, times: 1, code: inProgress });
  await both(bench, "a try after one that was refused", 409, lost.ask, inProgress);
}
const open: Stands = { page: { status: "open" } };
const over: Stands = { page: { status: "expired" } };
