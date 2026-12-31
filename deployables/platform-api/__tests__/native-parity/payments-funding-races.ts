import { atOnce, type Bench } from "./bench";
import { accounts } from "./callers";
import type { Caught } from "./collections-failures";
import type { Ask } from "./compare";
import { under } from "./environment";
import {
  align,
  asking,
  atStripe,
  begun,
  checking,
  dies,
  forget,
  fundingOf,
  gaps,
  quoteOf,
  ready,
  records,
  returning,
  same,
  starting,
  streamOf,
  type Quote,
} from "./payments-funding";
import { arrives, operationOf, refundAt } from "./payments-funding-refunds";
import { on } from "./payments-webhook";
import { stripeOf } from "./settlement-stripe";
import { walletOf } from "./settlement-wallets";
import type { Reply } from "./stripe";
import { deaths, times, writesIn, type Death } from "./writes";

const settlement = writesIn("settlement");
const { leaves } = writesIn("payments");
const reservations = "payments_wallet_funding_creation_reservations";

/** What Stripe says to anything that is asked of the payment `n` and of its refund. */
const says =
  (n: number, quote: Quote, status?: string) =>
  (path: string): Reply =>
    path.startsWith("/v1/refunds") ? { body: refundAt(n) } : { body: atStripe(n, quote, status) };
/** How often the native side has asked Stripe to make this since it was last told what it says. */
const madeAt = (bench: Bench, what: "payment_intents" | "refunds") =>
  stripeOf(bench)
    .asked()
    .native.filter(({ method, path }) => method === "POST" && path === `/v1/${what}`).length;
/** How many events the payment `n` has of this kind on the native side. */
async function events(bench: Bench, streamId: string, kind: string) {
  const { rows } = await on(bench, "native").query<{ count: number }>(
    "SELECT count(*)::int AS count FROM event_store_events WHERE stream_id = $1 AND event_type = $2",
    [streamId, `payments.wallet-funding-${kind}`],
  );
  return rows[0]!.count;
}

/** The host dies or its caller leaves while a step is stored. Stripe is never asked for the same again. */
export async function interruptions(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await ready(bench);
  const quote = await quoteOf(bench);
  let n = 6_000;
  /** The same request again at either host, and how often Stripe was asked for it in all. */
  const again = async (name: string, status: number, ask: Ask, what: "payment_intents" | "refunds", right: number) => {
    for (const door of ["front", "back"] as const) await compare.alone(name, "native", ask, door, status);
    const is = madeAt(bench, what);
    compare.note(name, is === right ? null : `asked Stripe ${is} times, not ${right}`);
  };

  const reserved: Caught = { table: reservations, on: `BEFORE INSERT ON ${reservations}`, when: "true" };
  const [quotes, isQuoted] = deaths("payments.wallet-funding-quoted");
  const [claims, isClaimed] = deaths("payments.wallet-funding-submission-claimed");
  const [makes, isMade] = deaths("payments.wallet-funding-created");
  for (const [step, death, asked] of [
    ["the quote", quotes, 1],
    ["the quote", isQuoted, 1],
    ["the limit", ["the row", reserved, false], 1],
    ["the claim", claims, 1],
    ["the claim", isClaimed, 0],
    ["the payment", makes, 1],
    ["the payment", isMade, 1],
  ] as readonly (readonly [string, Death, number])[]) {
    n += 1;
    const ask = starting(bench, n, quote);
    stripe.answers([], says(n, quote));
    await dies(bench, death, ask, 500, 201);
    await again(`a start after a death at ${step}, ${death[0]}`, 201, ask, "payment_intents", asked);
  }

  /** One of the refund's own steps, by how it stands then. */
  const stepTo = (status: string) => {
    const [event, commit] = deaths("payments.wallet-funding-refund-operation-recorded");
    const only = ([name, write, isStored]: Death): Death => [
      name,
      { ...write, when: `${write.when} AND NEW.payload->>'status' = '${status}'` },
      isStored,
    ];
    return [only(event), only(commit)] as const;
  };
  const [asks, isAsked] = stepTo("intent");
  const [holds, isHeld] = stepTo("reserved");
  const [submits, isSubmitted] = stepTo("submitting");
  const [pays, isPaid] = stepTo("success-awaiting-commit");
  const [ends, isEnded] = stepTo("committed");
  const [sets, isSet] = deaths("settlement.wallet.prepaid-refund-reserved.v1");
  const [takes, isTaken] = deaths("settlement.wallet.prepaid-refund-committed.v1");
  for (const [step, at, death, refused, asked, right] of [
    ["the request", "payments", asks, 500, 1, "committed"],
    ["the request", "payments", isAsked, 500, 1, "committed"],
    ["the money set aside", "settlement", sets, 202, 1, "committed"],
    ["the money set aside", "settlement", isSet, 202, 1, "committed"],
    ["what was set aside", "payments", holds, 500, 1, "committed"],
    ["what was set aside", "payments", isHeld, 500, 1, "committed"],
    ["the claim", "payments", submits, 500, 1, "committed"],
    ["the claim", "payments", isSubmitted, 500, 0, "submitting"],
    ["what Stripe said", "payments", pays, 500, 1, "submitting"],
    ["what Stripe said", "payments", isPaid, 500, 1, "committed"],
    ["the money taken", "settlement", takes, 202, 1, "committed"],
    ["the money taken", "settlement", isTaken, 202, 1, "committed"],
    ["its end", "payments", ends, 202, 1, "committed"],
    ["its end", "payments", isEnded, 202, 1, "committed"],
  ] as readonly (readonly [string, "payments" | "settlement", Death, number, number, string])[]) {
    n += 1;
    const name = `a refund after a death at ${step}, ${death[0]}`;
    await arrives(bench, n, quote);
    const ask = returning(bench, n);
    stripe.answers([], says(n, quote));
    await (at === "payments" ? dies : settlement.dies)(bench, death, ask, refused, 202);
    await again(name, 202, ask, "refunds", asked);
    const is = (await operationOf(bench, n))?.status;
    compare.note(name, is === right ? null : `stands as ${is}, not ${right}`);
  }

  n += 1;
  stripe.answers([], says(n, quote));
  const alone = starting(bench, n, quote);
  await leaves(bench, claims[1], alone, 3, 201);
  await again("a start nobody waited for", 201, alone, "payment_intents", 1);
  await gaps(bench);
  await settlement.gaps(bench);
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await ready(bench);
  const quote = await quoteOf(bench);
  const is = (name: string, one: unknown, right: unknown) =>
    compare.note(name, one === right ? null : `there are ${String(one)}, not ${String(right)}`);

  const later = (reply: (path: string) => Reply) => (path: string) => ({ ...reply(path), after: 100 });
  stripe.answers([], later(says(6_101, quote)));
  await atOnce(
    bench,
    "one start asked for many times",
    [201],
    times(() => starting(bench, 6_101, quote)),
  );
  is("the payments of one start", madeAt(bench, "payment_intents"), 1);
  for (const kind of ["quoted", "submission-claimed", "created"])
    is(`one start: ${kind}`, await events(bench, streamOf(6_101), kind), 1);

  // An account may ask for four times 500.00 in thirty days.
  await forget(bench);
  const most = await quoteOf(bench, "500.00");
  stripe.answers([], (path) => ({ body: { ...atStripe(1, most), id: `pi_many_${path.length}_${Math.random()}` } }));
  const starts = await atOnce(
    bench,
    "many starts at the limit",
    [201, 400],
    times((n) => starting(bench, 6_110 + n, most, { requestedAmount: "500.00" })),
  );
  is("the starts within the limit", starts.filter(({ status }) => status === 201).length, 4);
  is("the payments within the limit", madeAt(bench, "payment_intents"), 4);
  const { rows } = await on(bench, "native").query<{ sum: string }>(
    `SELECT sum(requested_amount)::text AS sum FROM ${reservations} WHERE account_id = $1`,
    [accounts.owner],
  );
  is("what counts against the limit", rows[0]!.sum, "2000.00");
  await forget(bench);

  await records(bench, 6_130, begun(6_130, quote));
  stripe.answers([], says(6_130, quote, "succeeded"));
  await atOnce(
    bench,
    "many checks of money that arrives",
    [200],
    times(() => checking(bench, 6_130)),
  );
  is("the arrivals of one payment", await events(bench, streamOf(6_130), "captured"), 1);

  await arrives(bench, 6_131, quote);
  stripe.answers([], later(says(6_131, quote)));
  const back = returning(bench, 6_131);
  await atOnce(
    bench,
    "one refund asked for many times",
    [202],
    times(() => back),
  );
  await compare.alone("that refund again", "native", back, "front", 202);
  is("the refunds of one request", madeAt(bench, "refunds"), 1);
  is("one refund: refunded", await events(bench, streamOf(6_131), "refunded"), 1);
  is("one refund", (await operationOf(bench, 6_131))?.status, "committed");

  // Six times 3.00 fit in what was paid, and no more.
  await arrives(bench, 6_132, quote);
  const { asked } = stripe;
  stripe.answers([], () => ({
    body: refundAt(6_132, "pending", { amount: 300, id: `re_many_${asked().native.length}` }),
  }));
  const several = times((n) => returning(bench, 6_132, { refund: 6_140 + n, amount: "3.00" }));
  await atOnce(bench, "many refunds of one payment", [202, 400, 500], several);
  for (const ask of several) await compare.alone("one of many refunds, again", "native", ask, "back");
  const keys = asked()
    .native.filter(({ method }) => method === "POST")
    .map(({ headers }) => headers.find((one) => one.startsWith("idempotency-key")));
  is("the keys of many refunds", new Set(keys).size, keys.length);
  is("many refunds of one payment", keys.length, 6);
  const { rows: held } = await bench.databases.on("native", "settlement").query<{ count: number }>(
    `SELECT count(*)::int AS count FROM event_store_events
      WHERE stream_id = $1 AND event_type = 'settlement.wallet.prepaid-refund-reserved.v1' AND payload->>'fundingId' = $2`,
    [walletOf(accounts.owner).stream, fundingOf(6_132)],
  );
  is("the money set aside for them", held[0]!.count, 6);
  await gaps(bench);
  await settlement.gaps(bench);
}

/** Without an account at Stripe the native host leaves all of it to the TypeScript API. */
export async function handedBack(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  const quote = await quoteOf(bench);
  let n = 6_200;
  for (const [name, settings, startsOnly] of [
    ["no database of proofs", { PLATFORM_CONTROL_DATABASE_URL: "" }, true],
    ["no account at Stripe", { NATIVE_STRIPE_SECRET_KEY: "" }, false],
    ["the changes excepted", { PLATFORM_API_NATIVE_EXCEPT: "payments:writes" }, false],
  ] as const) {
    await ready(bench);
    n += 1;
    await arrives(bench, n + 50, quote);
    await records(bench, n + 100, begun(n + 100, quote));
    await under(bench, settings, async () => {
      for (const [what, status, ask, one, relayed] of [
        ["a quote", 200, asking(bench, {}), n, true],
        ["a start", 201, starting(bench, n, quote), n, true],
        ["a check", 200, checking(bench, n + 100), n + 100, !startsOnly],
        ["a refund", 202, returning(bench, n + 50), n + 50, !startsOnly],
      ] as const) {
        await align(bench);
        stripe.answers([], says(one, quote));
        await compare.same(`${what} with ${name}`, status, ask, { relayed });
        compare.note(`${what} with ${name}`, stripe.difference(undefined, { twins: compare.twins }));
        await same(bench, `${what} with ${name}`);
      }
    });
  }
}
