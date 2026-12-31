import { atOnce, type Bench } from "./bench";
import * as held from "./identity-attempts";
import { holds, keyOf, parked, resuming, sameOf } from "./payments-resumed";
import { namesOf, on } from "./payments-webhook";
import { stripeOf } from "./settlement-stripe";
import { times, writesIn, type Death } from "./writes";

const { dies } = writesIn("payments");
const row = (name: string, table: string, on: "INSERT" | "UPDATE"): Death => [
  name,
  { table, on: `BEFORE ${on} ON ${table}`, when: "true" },
  false,
];
const runs = "payments_reconciliation_runs";
const lists = (bench: Bench) => stripeOf(bench).asked().native.length;

/** How often it was resumed, and how it stands since. */
async function stands(bench: Bench, name: string, n: number) {
  const { rows } = await on(bench, "native").query<{ status: string; resumed: number }>(
    `SELECT status, (SELECT count(*)::int FROM ${runs} WHERE kind = 'refund-resume' AND summary->>'payment_id' = $2) AS resumed
      FROM payments_provider_operations WHERE operation_key = $1`,
    [keyOf(n), namesOf(n).payment],
  );
  const { status, resumed } = rows[0]!;
  bench.compare.note(
    name,
    status === "pending" && resumed === 1 ? null : `is ${status} and was resumed ${resumed} times`,
  );
}

/** Somebody else changes the payment, and the refund is looked at again once they are done. */
export async function heldUp(bench: Bench) {
  const { compare } = bench;
  const lock = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
  let n = 9_400;
  for (const [name, status, meanwhile] of [
    ["nothing else changes", 200, "SELECT $1::text"],
    ["it is sent", 200, "UPDATE payments_provider_operations SET status = 'pending' WHERE operation_key = $1"],
    ["it is gone", 409, "DELETE FROM payments_provider_operations WHERE operation_key = $1"],
  ] as const) {
    n += 1;
    await parked(bench, n);
    stripeOf(bench).answers([], holds());
    await held.blocking(
      bench,
      async (client) => {
        await client.query(lock, [`payments:payment:${namesOf(n).payment}`]);
        await client.query(meanwhile, [keyOf(n)]);
      },
      async (release) => {
        const answer = compare.same(`${name} meanwhile`, status, resuming(bench, n), {
          told: ({ text }) => text.replace(/:resumed:\d+/gu, ":resumed:now"),
        });
        await held.waiting(bench, "payments");
        await release();
        await answer;
      },
      "payments",
    );
    await sameOf(bench, `${name} meanwhile`, n, name === "nothing else changes");
  }
}

/** The host dies while it stores what was decided. All of that is stored or nothing is, and nothing was sent. */
export async function interruptions(bench: Bench) {
  const { compare } = bench;
  let n = 9_450;
  const commit = "AFTER INSERT ON payments_reconciliation_runs DEFERRABLE INITIALLY DEFERRED";
  for (const death of [
    row("the operation", "payments_provider_operations", "UPDATE"),
    row("the claim", "payments_work_claims", "UPDATE"),
    row("what waits for it", "payments_order_cancellation_refund_effects", "UPDATE"),
    row("the other that may wait for it", "payments_support_refund_effects", "UPDATE"),
    row("the record of it", runs, "INSERT"),
    ["the commit", { table: runs, kind: "CONSTRAINT", on: commit, when: "true" }, true],
  ] as const satisfies readonly Death[]) {
    n += 1;
    const [at, , isStored] = death;
    const name = `resumed again after a death at ${at}`;
    await parked(bench, n);
    stripeOf(bench).answers([], holds());
    await dies(bench, death, resuming(bench, n), 500);
    const again = await compare.alone(name, "native", resuming(bench, n), "front", 200);
    const { outcome } = again.json<{ outcome: string }>();
    compare.note(name, outcome === (isStored ? "not-parked" : "resumed") ? null : `is ${outcome}`);
    if (!isStored) await compare.alone(name, "typescript", resuming(bench, n), "front", 200);
    await stands(bench, name, n);
    await sameOf(bench, name, n, true);
  }
}

/** Many at once, half of them at either host. One of them puts it back in line. */
export async function crowds(bench: Bench) {
  const { compare } = bench;
  for (const n of [9_470, 9_471, 9_472]) {
    await parked(bench, n);
    stripeOf(bench).answers([], { ...holds(), after: (n % 3) * 40 });
    const name = `resumed by many, ${n}`;
    const answers = await atOnce(
      bench,
      name,
      [200],
      times((at) => resuming(bench, n, `Checked by ${at}.`)),
    );
    const resumed = answers.filter(({ text }) => text.includes('"outcome":"resumed"')).length;
    compare.note(name, resumed === 1 ? null : `${resumed} of them resumed it`);
    compare.note(name, lists(bench) <= answers.length ? null : `asked Stripe ${lists(bench)} times`);
    await stands(bench, name, n);
  }
}

/** Without an account at Stripe, or with the changes excepted, the TypeScript API answers. */
export async function handedBack(bench: Bench) {
  let n = 9_480;
  for (const [name, settings, relayed] of [
    ["no account at Stripe", { NATIVE_STRIPE_SECRET_KEY: "" }, true],
    ["the changes excepted", { PLATFORM_API_NATIVE_EXCEPT: "payments:writes" }, true],
    ["no database of proofs", { PLATFORM_CONTROL_DATABASE_URL: "" }, false],
  ] as const) {
    n += 1;
    await bench.restart(settings);
    await parked(bench, n);
    stripeOf(bench).answers([], holds());
    await bench.compare.same(`with ${name}`, 200, resuming(bench, n), {
      relayed,
      told: ({ text }) => text.replace(/:resumed:\d+/gu, ":resumed:now"),
    });
    bench.compare.note(`with ${name}`, stripeOf(bench).difference(1));
    await sameOf(bench, `with ${name}`, n, true);
  }
  await bench.restart();
}
