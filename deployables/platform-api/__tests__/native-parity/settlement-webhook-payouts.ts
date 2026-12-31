import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { id } from "./callers";
import { sides } from "./databases";
import { refusal, words } from "./settlement-preview";
import { stripeOf } from "./settlement-stripe";
import { tellWallet } from "./settlement-wallets";
import {
  add,
  asked,
  begins,
  closed,
  delivery,
  did,
  everywhere,
  factsOf,
  failed,
  hears,
  namesOf,
  pageOf,
  paid,
  paidFrom,
  then,
  type Known,
  type Row,
} from "./settlement-webhook";
import type { Reply } from "./stripe";
import { lately, type Outcome } from "./stripe-deliveries";
import { day, hour } from "./times";

/** What a person may have been asked about a payout: what its end answers, what only a failure does, and the rest. */
const questions = [
  "A payout has not been sent after repeated attempts.",
  "The provider refused a payout that was already sent or has a provider payout on record.",
  "The provider has no payout by this reference on the account it was sent from.",
  "A payout has no provider account to be sent to.",
  "A payout has no provider account to be checked on.",
  "A payout that must not be sent has a transfer on record.",
  "The provider did not return a failed payout's transfer.",
  "An earlier transfer attempt could not be confirmed. Stripe said nothing.",
  "A closed payout still has a transfer that was not returned.",
  "Stripe's payout does not match this one.",
  "Parity.",
];
const askedAll = async (bench: Bench, n: number) => {
  for (const [at, question] of questions.entries()) await asked(bench, n, at, question);
};

const unnamed = { provider_payout_reference: null, provider_transfer_reference: null };
const forget = (bench: Bench, n: number, part: "transfer" | "payout") =>
  everywhere(bench, "DELETE FROM settlement_provider_operations WHERE operation_key = $1", [
    `payout:${namesOf(n).payout}:${part}`,
  ]);
const change = (bench: Bench, n: number, part: "transfer" | "payout", request: Row) =>
  everywhere(
    bench,
    "UPDATE settlement_provider_operations SET request_json = request_json || $2::jsonb WHERE operation_key = $1",
    [`payout:${namesOf(n).payout}:${part}`, JSON.stringify(request)],
  );

/** A payout that reached the seller's bank. */
export async function completions(bench: Bench) {
  let n = 3_000;
  /** One more payout, and what comes of a report of it. */
  const case_ = async (
    name: string,
    outcome: Outcome,
    known: Known = {},
    { is = {}, more = {}, first }: Readonly<{ is?: Row; more?: Row; first?: (n: number) => Promise<unknown> }> = {},
  ) => {
    n += 1;
    await begins(bench, n, known);
    await first?.(n);
    const report = paid(n, is, more);
    await hears(bench, name, n, report, outcome);
    return report;
  };

  const report = await case_("it is on its way", "taken", {}, { first: (n) => askedAll(bench, n) });
  await hears(bench, "the same again", n, report, "inbox-conflict");
  await hears(bench, "another report of it", n, paid(n), "ignored");
  await hears(bench, "a third with another status", n, paid(n, { status: "canceled" }), "ignored");

  await case_("no page yet", "taken", { page: null });
  await case_("no page and nothing asked", "taken", { page: null, isAsked: false });
  await case_("a page without a name, by what was asked", "taken", { page: unnamed }, { is: { metadata: null } });
  const facts = factsOf(n + 1);
  await case_("no name anywhere", "taken", { page: unnamed, events: [facts.requested()], isAsked: false });
  await case_("not sent as far as is known", "taken", { events: [factsOf(n + 1).requested()] });
  await case_("without its name here", "taken", {}, { is: { metadata: {} } });
  await case_("a name here that is none", "taken", {}, { is: { metadata: { payout_id: 5 } } });

  for (const [name, is] of [
    ["another amount", { amount: 9_499 }],
    ["the amount with its fee", { amount: 10_000 }],
    ["no amount", { amount: null }],
    ["half a cent", { amount: 9_500.5 }],
    ["an amount that is text", { amount: "9500" }],
    ["another currency", { currency: "eur" }],
    ["no currency", { currency: null }],
    ["the name of another payout", { metadata: { payout_id: id("pyo", 1) } }],
  ] as const satisfies readonly (readonly [string, Row])[])
    await case_(name, "ignored", {}, { is });
  await case_("a currency in capitals", "taken", {}, { is: { currency: " USD " } });

  const other = () => ({ id: `po_other_${n + 1}` });
  await case_("another payout at Stripe than on record", "ignored", {}, { is: other() });
  await case_(
    "another payout at Stripe than was asked for",
    "ignored",
    { events: [factsOf(n + 1).requested()], page: unnamed },
    { is: other() },
  );
  await case_(
    "another payout at Stripe, with nothing on record",
    "taken",
    { events: [factsOf(n + 1).requested()], page: unnamed, isAsked: false },
    { is: other() },
  );

  const gone = () => {
    const facts = factsOf(n + 1);
    return [facts.requested(), facts.named(), facts.failed()];
  };
  await case_("it failed here", "ignored", { events: gone(), page: { status: "failed", failed_at: then } });
  await hears(bench, "it failed here, and is told again", n, paid(n), "ignored");
  await case_("it failed here, and its page does not say so yet", "ignored", { events: gone() });
  const ended = () => {
    const facts = factsOf(n + 1);
    return [facts.requested(), facts.named(), facts.completed()];
  };
  await case_("it was completed before", "ignored", { events: ended(), page: { status: "completed" } });
  await case_(
    "another one was completed before",
    "ignored",
    { events: ended(), page: { status: "completed" } },
    { is: other() },
  );

  for (const [name, part, request] of [
    ["its requests name two accounts", "payout", { providerReference: "acct_else" }],
    ["another amount was asked for", "transfer", { amount: "95.01" }],
    ["it was asked for somebody else", "payout", { accountId: id("acc", 1) }],
    ["another currency was asked for", "transfer", { currencyCode: "eur" }],
  ] as const)
    await case_(name, "taken", {}, { first: (n) => change(bench, n, part, request) });

  for (const [name, is] of [
    ["no status", { status: null }],
    ["an empty status", { status: "  " }],
    ["a status with space", { status: " paid " }],
    ["a status that is a number", { status: 5 }],
    ["another status", { status: "in_transit" }],
  ] as const satisfies readonly (readonly [string, Row])[])
    await case_(name, "taken", {}, { is });
  for (const [name, created] of [
    ["seconds as text", ` ${lately} `],
    ["a time in words", new Date(lately * 1_000 + 5).toISOString()],
    ["a day", new Date(lately * 1_000).toISOString().slice(0, 10)],
    ["parts of a second", lately + 0.0625],
    ["no time", null],
    ["a time that is none", true],
    ["words that are no time", "soon"],
  ] as const)
    await case_(name, "taken", {}, { more: { created } });
  await case_("a time nobody lives to see", "handler-failure", {}, { more: { created: 1e14 } });
  const nameless = paid(n + 1, {}, { id: "  " });
  await begins(bench, (n += 1));
  await hears(bench, "an event without a name", n, { ...nameless, account: namesOf(n).connected }, "taken");
  await hears(bench, "an event without a name, again", n, paid(n, {}, { id: " " }), "inbox-conflict");

  const old = { requestedAmount: null, feeAmount: null, netAmount: null, amount: "95.00" };
  await case_("asked for before payouts cost anything", "taken", {
    events: [factsOf(n + 1).requested(old), factsOf(n + 1).named()],
    page: { fee_amount: "0.00", amount: "95.00", requested_amount: "95.00" },
  });
  await case_("nobody to write to", "taken", {
    events: [factsOf(n + 1).requested({ notificationEmail: null }), factsOf(n + 1).sent()],
  });
  for (const [name, events] of [
    ["a payout that was never asked for", []],
    ["a payout nobody can read", [factsOf(n + 2).requested(), factsOf(n + 2).fact("else", {})]],
  ] as const)
    await case_(name, "handler-failure", { events });
}

const transfer = (n: number, change: Row = {}): Reply => ({
  body: { id: namesOf(n).transfer, object: "transfer", amount: 9_500, amount_reversed: 0, reversed: false, ...change },
});
const returned = (n: number): Reply => ({ body: { id: `trr_parity_${n}`, object: "transfer_reversal" } });
const back = (n: number) =>
  transfer(n, { amount_reversed: 9_500, reversed: true, reversals: { data: [{ id: ` trr_parity_${n} ` }] } });
/** Its transfer is there, and comes back. */
export const comesBack = (n: number) => [transfer(n), returned(n)];

/** A payout that did not reach the seller's bank, whose money goes back to their wallet once the platform has it. */
export async function failures(bench: Bench) {
  let n = 4_000;
  type More = Readonly<{
    is?: Row;
    more?: Row;
    first?: (n: number) => Promise<unknown>;
    replies?: (n: number) => readonly Reply[];
  }>;
  const case_ = async (
    name: string,
    outcome: Outcome,
    known: Known = {},
    { is = {}, more = {}, first, replies = comesBack }: More = {},
  ) => {
    n += 1;
    await begins(bench, n, known);
    await first?.(n);
    const report = failed(n, is, more);
    await hears(bench, name, n, report, outcome, replies(n));
    return report;
  };
  /** Another report of the last one. */
  const again = (name: string, outcome: Outcome, replies: readonly Reply[] = []) =>
    hears(bench, `${name}, and another report`, n, failed(n), outcome, replies);
  const nothing = () => [];

  for (const [name, status] of [
    ["no status", null],
    ["an empty status", "  "],
    ["a status with space", " failed "],
  ] as const)
    await case_(`it comes back with ${name}`, "taken", {}, { is: { status } });

  const report = await case_("it comes back", "taken", {}, { first: (n) => askedAll(bench, n) });
  await hears(bench, "the same again", n, report, "inbox-conflict");
  await again("it came back", "ignored");
  await hears(bench, "it is paid after all", n, paid(n), "ignored");

  await case_("it is back already", "taken", {}, { replies: (n) => [back(n)] });
  await case_(
    "it is back, nobody says how",
    "taken",
    {},
    { replies: (n) => [transfer(n, { amount_reversed: 9_501 })] },
  );
  await case_(
    "a part of it is back",
    "taken",
    {},
    {
      replies: (n) => [transfer(n, { amount_reversed: 1 }), returned(n)],
    },
  );
  for (const [name, replies] of [
    ["another amount was sent", (n) => [transfer(n, { amount: 9_499 })]],
    ["no amount was sent", (n) => [transfer(n, { amount: null })]],
    ["another transfer", (n) => [transfer(n, { id: "tr_else" })]],
    ["a transfer nobody knows", () => [refusal(404)]],
    ["a key that may not", () => [refusal(403)]],
    ["a failure of Stripe's", () => [refusal(500)]],
    ["no answer", () => [{ ends: "unsaid" }]],
    ["a page", () => [{ body: "<html></html>" }]],
    ["it cannot come back", (n) => [transfer(n), refusal(400)]],
    ["too many requests", (n) => [transfer(n), refusal(429)]],
    ["Stripe fails when it is to come back", (n) => [transfer(n), refusal(503)]],
    ["nobody says whether it came back", (n) => [transfer(n), { ends: "unsaid" }]],
    ["half of that is said", (n) => [transfer(n), { ...returned(n), ends: "early" }]],
    ["it comes back without a name", (n) => [transfer(n), { body: { id: " " } }]],
  ] as const satisfies readonly (readonly [string, (n: number) => readonly Reply[]])[]) {
    await case_(name, "taken", {}, { replies });
    // Stripe did it when it was asked, or does it now.
    await again(name, "taken", name.startsWith("nobody") || name.startsWith("half") ? [back(n)] : comesBack(n));
    await again(`${name}, then done`, "ignored");
  }
  await case_(
    "an answer that is too late",
    "taken",
    {},
    {
      replies: (n) => [transfer(n), { ...returned(n), after: 11_000 }],
    },
  );
  await again("an answer that was too late", "taken", [back(n)]);

  const claim = (n: number, until: number) =>
    add(bench, "settlement_work_claims", {
      work_kind: "payout-provider-attempt",
      entity_id: namesOf(n).payout,
      owner_id: "parity",
      claim_expires_at: new Date(Date.now() + until).toISOString(),
      attempts: 1,
      updated_at: then,
    });
  await case_("somebody may be sending it", "taken", {}, { first: (n) => claim(n, day), replies: nothing });
  await again("somebody may still be sending it", "ignored");
  await everywhere(bench, "UPDATE settlement_work_claims SET claim_expires_at = $2 WHERE entity_id = $1", [
    namesOf(n).payout,
    then,
  ]);
  await again("nobody is sending it any more", "taken", comesBack(n));
  await case_("somebody was sending it", "taken", {}, { first: (n) => claim(n, -hour) });

  const walletOf = (pick: (from: ReturnType<typeof paidFrom>) => NonNullable<Known["wallet"]>): Known => ({
    wallet: pick(paidFrom(n + 1)),
  });
  await case_(
    "the wallet has it back, and the platform has not",
    "taken",
    walletOf((from) => [...from.before, from.net, from.fee, from.back, from.feeBack]),
    { replies: nothing },
  );
  await case_(
    "the wallet has it back, and so has the platform",
    "taken",
    walletOf((from) => [...from.before, from.net, from.fee, from.back, from.feeBack]),
    { first: (n) => did(bench, n, "transfer-reversal"), replies: nothing },
  );
  await case_(
    "the wallet has back what was sent alone",
    "taken",
    walletOf((from) => [...from.before, from.net, from.fee, from.back]),
    { first: (n) => did(bench, n, "transfer-reversal"), replies: nothing },
  );
  await case_(
    "the platform has it back",
    "taken",
    {},
    {
      first: (n) => did(bench, n, "transfer-reversal"),
      replies: nothing,
    },
  );
  await case_(
    "it cost nothing",
    "taken",
    walletOf((from) => [...from.before, from.net]),
  );
  await case_(
    "the wallet never paid for it",
    "taken",
    walletOf((from) => [...from.before]),
    { replies: nothing },
  );
  await case_(
    "the wallet paid under another name",
    "taken",
    walletOf((from) => [...from.before, from.old]),
    {
      replies: nothing,
    },
  );
  await case_("there is no wallet", "taken", { wallet: [] }, { replies: nothing });
  await case_(
    "the wallet owes money",
    "taken",
    walletOf((from) => [
      ...from.before,
      from.net,
      from.fee,
      from.wallet.posted(`led_debt_${n + 1}`, "debit", "950.00", { kind: "adjustment" }),
    ]),
  );
  // The native host reads the wallet before the transfer comes back, and the TypeScript API after it.
  n += 1;
  await begins(bench, n);
  await tellWallet(bench, namesOf(n).account, [paidFrom(n).wallet.event("else", {})], 4);
  const stripe = stripeOf(bench);
  stripe.answers(comesBack(n));
  for (const side of sides)
    await bench.compare.alone("a wallet nobody can read", side, delivery(failed(n)), "front", 400);
  const times = sides.map((side) => stripe.asked()[side].length);
  bench.compare.note(
    "a wallet nobody can read",
    times.join() === "2,0" ? null : `asked Stripe ${times.join(" and ")} times`,
  );

  const month = then.slice(0, 7);
  const begun = Date.parse(`${month}-01T00:00:00.000Z`);
  await case_(
    "a month nobody counted yet",
    "taken",
    { month: [] },
    {
      first: async (n) => {
        for (const [at, change] of [
          [1, {}],
          [2, { requested_at: new Date(begun).toISOString() }],
          [3, { requested_at: new Date(begun - 1).toISOString() }],
          [4, { status: "failed", failed_at: then }],
          [5, { status: "completed" }],
          [6, { account_id: id("acc", 1) }],
        ] as const)
          await add(bench, "settlement_payout_pages", {
            ...pageOf(n),
            payout_id: id("pyo", n * 10 + at),
            display_reference: `PO-MONTH-${n}-${at}`,
            provider_transfer_reference: `tr_month_${n}_${at}`,
            provider_payout_reference: `po_month_${n}_${at}`,
            ...change,
          });
      },
    },
  );
  const monthly = (kind: string, more: Row = {}) =>
    [
      `settlement.payout.monthly-${kind}`,
      { accountId: namesOf(n + 1).account, payoutId: namesOf(n + 1).payout, ...more },
    ] as const;
  await case_("a month that knows nothing of it", "taken", {
    month: [monthly("baseline-recorded", { payoutId: undefined, activePayoutIds: [], recordedAt: then })],
  });
  await case_("a month that let go of it", "taken", {
    month: [
      monthly("baseline-recorded", { payoutId: undefined, activePayoutIds: [namesOf(n + 1).payout], recordedAt: then }),
      monthly("request-released", { failedAt: then }),
    ],
  });
  await case_("a month nobody can read", "handler-failure", { month: [monthly("else")] }, { replies: nothing });

  const ends = (kind: "completed" | "failed", change: JsonObject = {}) => {
    const facts = factsOf(n + 1);
    const events = [
      facts.requested(),
      facts.named(),
      facts.sent(),
      kind === "failed" ? facts.failed(change) : facts.completed(),
    ];
    return { events, page: { status: kind, [`${kind}_at`]: then } };
  };
  await case_("it was completed before", "taken", ends("completed"));
  await case_("it failed before", "taken", ends("failed"));
  await case_("it was refused before", "taken", ends("failed", { cause: "payout-refused" }));
  await case_("it failed before, and its page does not say so yet", "taken", { events: ends("failed").events });
  await case_("no page yet", "taken", { page: null });
  await case_("no page and nothing asked", "taken", { page: null, isAsked: false });
  await case_("no name on record", "taken", { page: unnamed, events: [factsOf(n + 1).requested()] });
  await case_(
    "no name on record and nothing asked",
    "taken",
    { page: unnamed, events: [factsOf(n + 1).requested()], isAsked: false },
    { replies: nothing },
  );
  await case_("a page behind that has no name", "taken", { page: unnamed });
  await case_("its transfer is only in its own events", "taken", {}, { first: (n) => forget(bench, n, "transfer") });
  await case_(
    "a page without a name, of one that is completed",
    "handler-failure",
    {
      ...ends("completed"),
      page: unnamed,
    },
    { replies: nothing },
  );

  for (const [name, is] of [
    ["another amount", { amount: 1 }],
    ["another currency", { currency: "cad" }],
    ["the name of another payout", { metadata: { payout_id: id("pyo", 1) } }],
    ["another payout at Stripe", { id: `po_other_${n + 4}` }],
  ] as const satisfies readonly (readonly [string, Row])[])
    await case_(name, "ignored", {}, { is, replies: nothing });
  for (const [name, part, request] of [
    ["its requests name two accounts", "transfer", { providerReference: "acct_else" }],
    ["another amount was asked for", "payout", { amount: "9.50" }],
  ] as const)
    await case_(name, "ignored", {}, { first: (n) => change(bench, n, part, request), replies: nothing });

  for (const [name, is] of [
    ["no word why", { failure_code: null, failure_message: null }],
    ["empty words", { failure_code: " ", failure_message: " " }],
    ["words with space", { failure_code: " no_account ", failure_message: ` ${closed} \u00e9 ` }],
    ["words that are none", { failure_code: 5, failure_message: ["x"] }],
    ["many words", { failure_message: closed.repeat(500) }],
    ["no status", { status: null }],
    ["another status", { status: " canceled " }],
  ] as const satisfies readonly (readonly [string, Row])[])
    await case_(name, "taken", {}, { is });
  await case_(
    "more words than an event holds",
    "handler-failure",
    {},
    {
      is: { failure_message: closed.repeat(5_000) },
      replies: nothing,
    },
  );
  await case_("told of a time before it was asked for", "taken", {}, { more: { created: 1 } });

  for (const text of [bench.hosts.logs(), bench.hosts.exported()])
    for (const hidden of [words, closed, "seller@example.test", "acct_parity_"])
      bench.compare.note("what is logged", text.includes(hidden) ? `holds ${hidden}` : null);
}
