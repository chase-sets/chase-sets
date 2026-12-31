import { atOnce, type Bench } from "./bench";
import { begins, delivery, namesOf, on, stored, type Row } from "./payments-webhook";
import { chargeOf, made, own, paid, refundOf, reserves, warning } from "./payments-webhook-refunds";
import { stripeOf } from "./settlement-stripe";
import type { Reply } from "./stripe";
import { crowded, deaths, writesIn, type Death } from "./writes";

const row = (name: string, table: string, on: "INSERT" | "UPDATE"): Death => [
  name,
  { table, on: `BEFORE ${on} ON ${table}`, when: "true" },
  false,
];
/** What Stripe says to whatever a report of this buyer's is asked for. */
const all =
  (n: number) =>
  (path: string): Reply =>
    path.startsWith("/v1/charges/") ? chargeOf(n) : made(n);
/** How many refunds this host asked for. */
const refunds = (bench: Bench) =>
  stripeOf(bench)
    .asked()
    .native.filter(({ method }) => method === "POST").length;
const unsent = { status: "pending", completed_at: null };
const fraud = (n: number) => `rfd_fraud_issfr_parity_${n}`;

/** The host dies while it stores a refund. Sent again, it ends as if nothing had been. */
export async function interruptions(bench: Bench) {
  let n = 8_700;
  const { compare } = bench;
  const { dies, gaps } = writesIn("payments");
  const stripe = stripeOf(bench);
  const effect = row("what waits for it", "payments_order_cancellation_refund_effects", "UPDATE");
  const operation = row("the operation", "payments_provider_operations", "UPDATE");
  const warned = async (n: number) => {
    await begins(bench, n, paid(n));
    return warning(n);
  };
  for (const [name, sends, begun, found] of [
    [
      "paid out",
      0,
      async (n: number) => {
        await reserves(bench, n, { effect: "processing", operation: unsent });
        return own(n);
      },
      [deaths("payments.refund-issued")[0], effect, operation, ...deaths("payments.payment-refunded")],
    ],
    [
      "undone",
      0,
      async (n: number) => {
        await reserves(bench, n, { effect: "refund-requested" });
        return own(n, { status: "failed" });
      },
      [
        ...deaths("payments.refund-failed"),
        effect,
        operation,
        row("what an operator is told", "payments_reconciliation_runs", "INSERT"),
      ],
    ],
    [
      "a warning",
      1,
      warned,
      [
        deaths("payments.payment-fraud-warning-received")[0],
        deaths("payments.payment-refund-requested")[0],
        deaths("payments.refund-requested")[0],
        row("the operation", "payments_provider_operations", "INSERT"),
      ],
    ],
  ] as const satisfies readonly (readonly [string, number, (n: number) => Promise<Row>, readonly Death[]])[])
    for (const death of found) {
      n += 1;
      const report = await begun(n);
      stripe.answers([], all(n));
      await dies(bench, death, delivery(report), 400);
      const [at, , isStored] = death;
      const what = `${name}, sent again after ${at}`;
      if (isStored) await compare.alone(what, "native", delivery(report), "front", 200);
      else await compare.same(what, 200, delivery(report));
      await stored(bench, what, n);
      const sent = refunds(bench);
      compare.note(what, sent === sends ? null : `asked for ${sent} refunds, not ${sends}`);
    }

  // A refund that is on record and that nobody came to ask for is left to the reconciliation of payments.
  for (const [at, write] of [
    deaths("payments.refund-requested")[1],
    row("the claim", "payments_work_claims", "INSERT"),
  ] as const) {
    n += 1;
    const report = await warned(n);
    stripe.answers([], all(n));
    await dies(bench, [at, write, true], delivery(report), 200);
    const what = `a warning, sent again after ${at}`;
    await compare.alone(what, "native", delivery(report), "front", 200);
    const { rows } = await on(bench, "native").query<{ status: string }>(
      "SELECT status FROM payments_provider_operations WHERE operation_key = $1 AND operation_kind = 'early-fraud-refund'",
      [`payments:refund:${fraud(n)}`],
    );
    const is = rows.map(({ status }) => status).join();
    compare.note(what, is === "pending" ? null : `its operation is "${is}"`);
    const sent = refunds(bench);
    compare.note(what, sent === 0 ? null : `asked for ${sent} refunds`);
  }
  await gaps(bench);
}

/** Many reports of one refund, or many warnings of one fraud, move the money once. */
export async function crowds(bench: Bench) {
  let n = 8_900;
  const { compare } = bench;
  const { gaps } = writesIn("payments");
  const crowd = async (
    name: string,
    reports: readonly Row[],
    sends: number,
    once: readonly (readonly [kind: string, stream: string])[],
  ) => {
    stripeOf(bench).answers([], all(n));
    const many = Array.from({ length: crowded }, (_, at) => delivery(reports[at % reports.length]));
    await atOnce(bench, name, [200, 400], many);
    // Stripe sends again what was not answered with 200.
    for (const report of reports) await compare.alone(`${name}, again`, "native", delivery(report), "front", 200);
    for (const [kind, stream] of once) {
      const { rows } = await on(bench, "native").query<{ events: number }>(
        "SELECT count(*)::int AS events FROM event_store_events WHERE stream_id = $1 AND event_type = $2",
        [`payments.${stream}`, `payments.${kind}`],
      );
      compare.note(name, rows[0]!.events === 1 ? null : `${rows[0]!.events} of ${kind}`);
    }
    const sent = refunds(bench);
    compare.note(name, sent === sends ? null : `asked for ${sent} refunds, not ${sends}`);
  };
  for (const count of [1, 4]) {
    const some = (report: () => Row) => Array.from({ length: count }, report);
    n += 1;
    await reserves(bench, n, { effect: "processing", operation: unsent });
    await crowd(
      `paid out, ${count}`,
      some(() => own(n)),
      0,
      [
        ["refund-issued", `refund-${refundOf(n)}`],
        ["payment-refunded", `payment-${namesOf(n).payment}`],
      ],
    );
    n += 1;
    await reserves(bench, n, { effect: "refund-requested" });
    await crowd(
      `undone, ${count}`,
      some(() => own(n, { status: "failed" })),
      0,
      [["refund-failed", `refund-${refundOf(n)}`]],
    );
    n += 1;
    await begins(bench, n, paid(n));
    await crowd(
      `warned of, ${count}`,
      some(() => warning(n)),
      1,
      [
        ["payment-fraud-warning-received", `payment-${namesOf(n).payment}`],
        ["payment-refund-requested", `payment-${namesOf(n).payment}`],
        ["refund-requested", `refund-${fraud(n)}`],
      ],
    );
  }
  await gaps(bench);
}
