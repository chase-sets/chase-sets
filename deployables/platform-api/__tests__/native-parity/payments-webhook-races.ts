import { atOnce, type Bench } from "./bench";
import { id } from "./callers";
import type { Ask } from "./compare";
import { payment } from "./payments-fixtures";
import {
  add,
  askedFor,
  begins,
  declined,
  delivery,
  factsOf,
  namesOf,
  on,
  refused,
  sessionOf,
  standings,
  stored,
  succeeded,
  then,
  type Row,
} from "./payments-webhook";
import { disputed } from "./payments-webhook-intents";
import { stripeOf } from "./settlement-stripe";
import { keys, type Reply } from "./stripe";
import { event, outcomeOf, type Outcome } from "./stripe-deliveries";
import { crowded, deaths, writesIn, type Death } from "./writes";

const method = (n: number): Reply => ({
  body: {
    id: namesOf(n).method,
    object: "payment_method",
    type: "card",
    customer: namesOf(n).customer,
    card: { brand: "visa", last4: "4242", fingerprint: `fp_parity_${n}` },
  },
});
/** What Stripe says of all that a report of this buyer's may be asked for. */
const all =
  (n: number) =>
  (path: string): Reply => {
    if (path.startsWith("/v1/payment_methods/")) return method(n);
    if (path.startsWith("/v1/setup_intents/"))
      return { body: { id: namesOf(n).setup, status: "succeeded", payment_method: namesOf(n).method } };
    if (path.startsWith("/v1/checkout/sessions/")) return { body: sessionOf(n, { payment_intent: namesOf(n).intent }) };
    return askedFor(n, { payment_method: namesOf(n).method });
  };
const saving = async (bench: Bench, n: number) => {
  await add(bench, "payments_saved_checkout_setup_sessions", {
    setup_reference_id: `setup_parity_${n}`,
    account_id: namesOf(n).account,
    provider: "stripe",
    provider_customer_reference: namesOf(n).customer,
    processor_setup_reference: namesOf(n).session,
    processor_status: "open",
    consent_id: `consent_${n}`,
    consent_text: "Save it.",
    created_at: then,
    updated_at: then,
  });
  return event(
    "checkout.session.completed",
    sessionOf(n, { mode: "setup", setup_intent: namesOf(n).setup, metadata: null }),
  );
};

/** The host dies or its caller leaves while a report is stored. Sent again, it ends as if nothing had been. */
export async function interruptions(bench: Bench) {
  let n = 7_000;
  const { dies, leaves, gaps } = writesIn("payments");
  const stripe = stripeOf(bench);
  const row = (name: string, table: string, on: "INSERT" | "UPDATE"): Death => [
    name,
    { table, on: `BEFORE ${on} ON ${table}`, when: "true" },
    false,
  ];
  const inbox = row("the inbox", "payments_provider_webhook_events", "INSERT");
  const captured = async (n: number) => {
    await begins(bench, n);
    return succeeded(n);
  };
  const failed = async (n: number) => {
    await begins(bench, n);
    return refused(n);
  };
  const paidAfterAll = async (n: number) => {
    await begins(bench, n, {
      events: [factsOf(n).created(), factsOf(n).failed()],
      reservation: { status: "failed" },
    });
    return succeeded(n);
  };
  const reservation = row("what holds its orders", "payments_payment_creation_reservations", "UPDATE");
  for (const [name, begun, found] of [
    ["captured", captured, [...deaths("payments.payment-captured"), inbox]],
    [
      "failed",
      failed,
      [
        ...deaths("payments.payment-failed"),
        inbox,
        reservation,
        row("the receipt of a declined card", "payments_card_decline_events", "INSERT"),
        row("the count of a declined card", "payments_card_decline_counters", "INSERT"),
      ],
    ],
    ["paid after all", paidAfterAll, [reservation]],
    [
      "saved",
      (n: number) => saving(bench, n),
      [
        ...deaths("payments.checkout-affordances-published"),
        inbox,
        row("the setup", "payments_saved_checkout_setup_sessions", "UPDATE"),
        row("the method", "payments_saved_checkout_instruments", "INSERT"),
        row("the note", "payments_saved_checkout_instrument_audit", "INSERT"),
      ],
    ],
  ] as const satisfies readonly (readonly [string, (n: number) => Promise<Row>, readonly Death[]])[])
    for (const death of found) {
      n += 1;
      const report = await begun(n);
      stripe.answers([], all(n));
      await dies(bench, death, delivery(report), 400);
      const [at, , isStored] = death;
      const again = delivery(report);
      const what = `${name}, sent again after ${at}`;
      if (isStored) await bench.compare.alone(what, "native", again, "front", 200);
      else await bench.compare.same(what, 200, again);
      await stored(bench, what, n);
    }
  for (const [name, begun, kind] of [
    ["captured", captured, "payments.payment-captured"],
    ["saved", (n: number) => saving(bench, n), "payments.checkout-affordances-published"],
  ] as const) {
    n += 1;
    const report = await begun(n);
    stripe.answers([], all(n));
    const ask = { ...delivery(report), body: report } satisfies Ask;
    await leaves(bench, deaths(kind)[0][1], ask, 1);
    await stored(bench, `${name}, and nobody waits`, n);
  }
  await gaps(bench);
}

/** A host whose login may not store something answers so that Stripe sends it again, and has stored nothing. */
export async function withheld(bench: Bench) {
  let n = 7_500;
  const native = on(bench, "native");
  const stripe = stripeOf(bench);
  const { align } = writesIn("payments");
  for (const [table, right, begun] of [
    ["payments_provider_webhook_events", "INSERT", (n: number) => begins(bench, n).then(() => succeeded(n))],
    ["event_store_events", "INSERT", (n: number) => begins(bench, n).then(() => succeeded(n))],
    ["payments_payment_creation_reservations", "UPDATE", (n: number) => begins(bench, n).then(() => refused(n))],
    ["payments_wallet_funding_pages", "SELECT", (n: number) => begins(bench, n).then(() => succeeded(n))],
    ["payments_saved_checkout_instrument_audit", "INSERT", (n: number) => saving(bench, n)],
  ] as const) {
    n += 1;
    const report = await begun(n);
    stripe.answers([], all(n));
    const name = `without ${right} on ${table}`;
    await native.query(`REVOKE ${right} ON ${table} FROM platform_api_native`);
    const answer = await bench.compare.alone(name, "native", delivery(report), "front", 400);
    await native.query(`GRANT ${right} ON ${table} TO platform_api_native`);
    bench.compare.note(name, outcomeOf(answer.text) === "handler-failure" ? null : `says ${answer.text}`);
    // What was rolled back has used up positions.
    await align(bench);
    await bench.compare.same(`${name}, sent again`, 200, delivery(report));
    await stored(bench, name, n);
  }
}

/** Many reports at once, at either host, end as one of each would. */
export async function crowds(bench: Bench) {
  let n = 7_700;
  const { gaps } = writesIn("payments");
  const stripe = stripeOf(bench);
  const count = async (kind: string) => {
    const { rows } = await on(bench, "native").query<{ events: number }>(
      "SELECT count(*)::int AS events FROM event_store_events WHERE stream_id LIKE $1 AND event_type = $2",
      [`%${namesOf(n).account.slice("acc_".length)}`, `payments.${kind}`],
    );
    return rows[0]!.events;
  };
  const crowd = async (name: string, reports: readonly Row[], expected: Readonly<Record<string, number>>) => {
    stripe.answers([], all(n));
    const many = Array.from({ length: crowded }, (_, at) => delivery(reports[Math.floor(at / 2) % reports.length]));
    await atOnce(bench, name, [200, 400], many);
    // Stripe sends again what was not answered with 200.
    for (const report of reports) await bench.compare.alone(`${name}, again`, "native", delivery(report), "front", 200);
    for (const [kind, times] of Object.entries(expected)) {
      const is = await count(kind);
      bench.compare.note(name, is === times ? null : `${is} of ${kind}, not ${times}`);
    }
  };
  const some = (report: (n: number) => Row, times: number) => Array.from({ length: times }, () => report(n));
  for (const reports of [1, 3]) {
    n += 1;
    await begins(bench, n);
    await crowd(`paid ${reports}`, some(succeeded, reports), { "payment-captured": 1 });
    n += 1;
    await begins(bench, n);
    await crowd(`refused ${reports}`, some(refused, reports), { "payment-failed": 1, "payment-captured": 0 });
    n += 1;
    await begins(bench, n, { page: null, events: [factsOf(n).recorded("saved")] });
    await crowd(`made and paid ${reports}`, some(succeeded, reports), {
      "payment.provider-session-attached.v1": 1,
      "payment-captured": 1,
    });
    n += 1;
    const saved = await saving(bench, n);
    const told = Array.from({ length: reports }, (_, at) => ({ ...saved, id: `evt_saved_${n}_${at}` }));
    await crowd(`saved ${reports}`, told, { "checkout-affordances-published": reports });
    const { rows } = await on(bench, "native").query<{ is_default: boolean }>(
      "SELECT is_default FROM payments_saved_checkout_instruments WHERE account_id = $1",
      [namesOf(n).account],
    );
    const isOne = rows.length === 1 && rows[0]!.is_default;
    bench.compare.note(`saved ${reports}`, isOne ? null : `${rows.length} methods`);
  }
  n += 1;
  await begins(bench, n);
  // Whichever is first, the payment is paid in the end.
  await crowd("paid and refused", [succeeded(n), refused(n), succeeded(n)], { "payment-captured": 1 });
  n += 1;
  const { session } = namesOf(n);
  await begins(bench, n, {
    page: {
      status: "captured",
      captured_at: then,
      processor_payment_kind: "checkout-session",
      processor_payment_reference: session,
    },
    events: [
      factsOf(n).created({ processorPaymentKind: "checkout-session", processorPaymentReference: session }),
      factsOf(n).captured(),
    ],
  });
  await crowd("in dispute", [disputed(n)], { "payment-disputed": 1 });
  await gaps(bench);
}

/** What this host leaves to the TypeScript API, before it asks Stripe or stores anything. */
export async function handedOver(bench: Bench) {
  let n = 7_900;
  await writesIn("payments").align(bench);
  const stripe = stripeOf(bench);
  const says = async (name: string, report: Row, outcome: Outcome, replies: readonly Reply[] = []) => {
    stripe.answers(replies);
    const status = outcome === "handler-failure" ? 400 : 200;
    const { native } = await bench.compare.same(name, status, delivery(report), { relayed: true });
    const is = outcomeOf(native.text);
    bench.compare.note(name, is === outcome ? null : `is ${is}, not ${outcome}`);
    bench.compare.note(name, stripe.difference(replies.length));
    await stored(bench, name, n);
  };
  n += 1;
  const ofFunding = (n: number) => ({ metadata: { payment_id: id("wfp", n) } });
  await says("money for a balance", succeeded(n, ofFunding(n)), "handler-failure");
  await add(bench, "payments_wallet_funding_pages", {
    funding_id: id("wfp", n),
    account_id: namesOf(n).account,
    state: JSON.stringify({ fundingId: id("wfp", n) }),
    status: "pending",
    processor_payment_reference: namesOf(n).intent,
    last_stream_version: 1,
    updated_at: then,
  });
  await says("money for a balance, by its name at Stripe", succeeded(n, { metadata: null }), "handler-failure");
  // Only Stripe knows that this intent is for a balance, so both hosts ask it, one after the other.
  n += 1;
  stripe.answers([], askedFor(n, ofFunding(n)));
  await bench.compare.same("a dispute of money for a balance", 400, delivery(disputed(n)), { relayed: true });
  const { typescript: behind, native: here } = stripe.asked();
  const is = here.map(({ path }) => path).join();
  const own = `/v1/payment_intents/${namesOf(n).intent}`;
  bench.compare.note("a dispute of money for a balance", is.startsWith(own) ? null : `asked for ${is}`);
  bench.compare.note(
    "a dispute of money for a balance",
    JSON.stringify(here.slice(1)) === JSON.stringify(behind) ? null : "was not left as it came",
  );
  await stored(bench, "a dispute of money for a balance", n);
}

/** A host that does not know how Stripe signs leaves its reports to the TypeScript API. */
export async function leftAlone(bench: Bench) {
  let n = 7_950;
  await writesIn("payments").align(bench);
  const stripe = stripeOf(bench);
  for (const [name, settings] of [
    ["no secret", { STRIPE_WEBHOOK_SECRET: "" }],
    ["no account", { NATIVE_STRIPE_SECRET_KEY: "" }],
  ] as const) {
    await bench.restart(settings);
    stripe.answers([]);
    n += 1;
    await begins(bench, n);
    const report = succeeded(n);
    const { native } = await bench.compare.same(name, 200, delivery(report), { relayed: true });
    bench.compare.note(name, outcomeOf(native.text) === "taken" ? null : `says ${native.text}`);
    await bench.compare.same(`${name}, not signed`, 400, delivery(report, null), { relayed: true });
    await stored(bench, name, n);
  }
  await bench.restart();
  for (const text of [bench.hosts.logs(), bench.hosts.exported()])
    for (const hidden of [keys.webhook, keys.secret, declined, "fp_parity_", "cus_parity_", "_secret"])
      bench.compare.note("what is logged", text.includes(hidden) ? `holds ${hidden}` : null);
}
