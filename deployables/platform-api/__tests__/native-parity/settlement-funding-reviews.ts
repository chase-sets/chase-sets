import type { JsonObject } from "@chase-sets/primitives/json";
import { atOnce, everyCaller, type Bench, type Subject } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { under } from "./environment";
import {
  align,
  begun,
  both,
  claimed,
  codeOf,
  does,
  fact,
  fundingOf,
  gaps,
  made,
  paid,
  quoted,
  records,
  refundOf,
  same,
  stored,
  streamOf,
  type Quote,
} from "./payments-funding";
import { list, operationOf, refundAt, tellWallet } from "./payments-funding-refunds";
import { unanswered } from "./payments-saved";
import { on } from "./payments-webhook";
import { posted } from "./settlement-fixtures";
import { settlementAtStripe, stripeOf } from "./settlement-stripe";
import { walletOf } from "./settlement-wallets";
import type { Reply } from "./stripe";
import { ago, day, hour } from "./times";
import { deaths, times, writesIn, type Death } from "./writes";

type Row = Readonly<Record<string, unknown>>;

/** An operator decides about refunds of added money that Stripe refused to make. */
export const settlementReviews: Subject = {
  ...settlementAtStripe,
  grants: {
    ...settlementAtStripe.grants,
    payments: [
      ...(settlementAtStripe.grants.payments ?? []),
      "SELECT, INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
  },
};

const operator: CallerName = "platform admin";
const off = { SETTLEMENT_PREPAID_BALANCE_ENABLED: "" };
const quote: Quote = {
  marketplace_checkout_fee_amount: "0.89",
  processor_amount: "20.89",
  quote_fingerprint: "ab".repeat(32),
};
const reason = "Looked at with the seller.";

type To = Readonly<{ funding?: string; refund?: string; index?: string }>;
const acknowledging = ({ at }: Bench, body: unknown, { funding = fundingOf(1), index = "0" }: To = {}) =>
  at(`/wallet/prepaid/funding-refund-attention/${funding}/${index}/acknowledge`, operator, { method: "POST", body });
const onRefund =
  (action: string) =>
  ({ at }: Bench, body: unknown, { funding = fundingOf(1), refund = refundOf(1) }: To = {}) =>
    at(`/wallet/prepaid/funding-refunds/${funding}/${refund}/${action}`, operator, { method: "POST", body });
const rechecking = onRefund("recheck");
const settling = onRefund("settle-outside-refund");
const of = (n: number, refund = n) => ({ funding: fundingOf(n), refund: refundOf(refund) });
const recheck = (bench: Bench, n: number, said = reason) => rechecking(bench, { reason: said }, of(n));
const settle = (bench: Bench, n: number, references: readonly string[], unrelated?: readonly string[]) =>
  settling(
    bench,
    { reason, processor_refund_references: references, ...(unrelated && { unrelated_adjustment_ids: unrelated }) },
    of(n),
  );

/** Everyone who may see it: who may do it, and what they are told of a request that says nothing. */
export const callers = (bench: Bench) =>
  everyCaller(bench, "payouts.reconcile", [
    ["POST", "/wallet/prepaid/funding-refund-attention/wfp_1/0/acknowledge", 400],
    ["POST", "/wallet/prepaid/funding-refunds/wfp_1/wfr_1/recheck", 400],
    ["POST", "/wallet/prepaid/funding-refunds/wfp_1/wfr_1/settle-outside-refund", 400],
  ]);

/** What an operator has to say, and of what. Nothing is stored for what is refused, and Stripe is not asked. */
export async function requests(bench: Bench) {
  const before = await stored(bench);
  const reasons: readonly (readonly [string, unknown, boolean])[] = [
    ["no body", "", false],
    ["no JSON", "{", false],
    ["null", "null", false],
    ["a list", "[]", false],
    ["a text", '"reason"', false],
    ["nothing", {}, false],
    ["a number", { reason: 5 }, false],
    ["nothing but room", { reason: " \u00a0\ufeff" }, false],
    ["too much", { reason: "x".repeat(501) }, false],
    ["too much that is not letters", { reason: "\u{1f409}".repeat(251) }, false],
    ["as much as there may be", { reason: ` ${"\u{1f409}".repeat(250)} ` }, true],
  ];
  for (const [name, body, is] of reasons) {
    await does(bench, `an acknowledgement that says ${name}`, 400, acknowledging(bench, body));
    await does(bench, `a recheck that says ${name}`, is ? 404 : 400, rechecking(bench, body));
    const whole = body !== null && typeof body === "object" ? { processor_refund_references: ["re_1"], ...body } : body;
    await does(bench, `a settlement that says ${name}`, is ? 404 : 400, settling(bench, whole));
  }
  const long = "x".repeat(200);
  const many = Array.from({ length: 51 }, (_, n) => `re_${n}`);
  for (const field of ["processor_refund_references", "unrelated_adjustment_ids"] as const)
    for (const [name, ids, is] of [
      ["null", null, false],
      ["a text", "re_1", false],
      ["an object", {}, false],
      ["none", [], field === "unrelated_adjustment_ids"],
      ["a number", [1], false],
      ["an empty one", ["re_1", " "], false],
      ["one twice", ["re_1", " re_1 "], false],
      ["one that is too long", [`${long}x`], false],
      ["one that is as long as it may be", [` ${long} `], true],
      ["too many", many, false],
      ["as many as there may be", many.slice(1), true],
    ] as readonly (readonly [string, unknown, boolean])[]) {
      const body = { reason, processor_refund_references: ["re_1"], [field]: ids };
      await does(bench, `a settlement with ${name} for ${field}`, is ? 404 : 400, settling(bench, body));
    }
  const said = { reason };
  for (const index of ["-1", "+1", "1.0", "0x1", "1e1", "%201", "1000000", "%D9%A3", "x"])
    await does(bench, `the matter ${index}`, 400, acknowledging(bench, said, { index }));
  const references = { ...said, processor_refund_references: ["re_1"] };
  for (const [name, funding, refund, status] of [
    ["another kind of id for a payment", id("pay", 1), refundOf(1), 400],
    ["no id for a payment", "x", refundOf(1), 400],
    ["another kind of id for a refund", fundingOf(1), id("rfd", 1), 400],
    ["neither", "x", "y", 400],
    ["room around them", `%20${fundingOf(1)}%20`, `%20${refundOf(1)}`, 404],
    ["a payment nobody made", fundingOf(4_999), refundOf(1), 404],
  ] as const) {
    await does(bench, `a recheck of ${name}`, status, rechecking(bench, said, { funding, refund }));
    await does(bench, `a settlement of ${name}`, status, settling(bench, references, { funding, refund }));
    // That there is no payment is a rule of Payments' without an answer of its own here.
    await does(bench, `a matter of ${name}`, 400, acknowledging(bench, said, { funding }));
  }
  bench.compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");
}

const named = { httpStatus: 400, type: "invalid_request_error", messageCode: null, declineCode: null, param: null };
/** The refund `n` as it is on record since Stripe refused to make it. */
const refusedBy = (n: number, change: JsonObject = {}, account: string = accounts.owner): JsonObject => ({
  accountId: account,
  fundingId: fundingOf(n),
  refundId: refundOf(n),
  currencyCode: "usd",
  amount: "5.00",
  status: "unknown",
  reservationId: `prr_${fundingOf(n)}_${refundOf(n)}`,
  processorRefundReference: null,
  providerIdempotencyKey: `payments:wallet-funding:${fundingOf(n)}:refund:${refundOf(n)}`,
  processorStatus: "unknown",
  outcomeEvidenceId: null,
  updatedAt: ago(hour),
  exception: "create-rejected-proof-pending",
  rejectedAt: ago(hour),
  rejection: { ...named, providerRequestId: "req_refused", code: "charge_already_refunded" },
  ...change,
});

type Held = Readonly<{
  operation?: JsonObject;
  account?: string;
  /** What the payment has on record before the refund. */
  more?: Parameters<typeof records>[2];
  /** Whether the wallet has set the money aside. */
  isReserved?: boolean;
  isFunded?: boolean;
}>;
/** Money that arrived, and a refund of 5.00 of it that Stripe refused to make and that is on hold. */
async function holds(
  bench: Bench,
  n: number,
  { operation = {}, account = accounts.owner, more = [], isReserved = true, isFunded = true }: Held = {},
) {
  const begins =
    account === accounts.owner ? begun(n, quote) : [quoted(n, quote, { accountId: account }), claimed(), made(n)];
  const refused = fact("refund-operation-recorded", refusedBy(n, operation, account));
  await records(bench, n, [...begins, paid(), ...more, refused]);
  const wallet = walletOf(account);
  const reserved = wallet.refund("reserved", fundingOf(n), "5.00", {
    refundId: refundOf(n),
    reservationId: `prr_${fundingOf(n)}_${refundOf(n)}`,
    currencyCode: "usd",
    reservedAt: ago(2 * hour),
  });
  if (isFunded)
    await tellWallet(bench, account, [wallet.funded(fundingOf(n), "20.00"), ...(isReserved ? [reserved] : [])]);
}
const stands = async (bench: Bench, name: string, right: string, n: number) => {
  const is = (await operationOf(bench, n))?.status;
  bench.compare.note(name, is === right ? null : `ends as ${is}, not ${right}`);
};
/** Refused for this reason on both sides. */
async function told(
  bench: Bench,
  name: string,
  status: number,
  code: string,
  ask: Ask,
  replies: readonly Reply[] = [],
) {
  const { native } = await does(bench, name, status, ask, replies);
  const is = codeOf(native);
  bench.compare.note(name, is === code ? null : `is refused for ${is}, not ${code}`);
}

const seen = { by: id("usr", 7), reason: "Seen before.", at: ago(hour) };
const conflict = (n: number, change: JsonObject = {}) =>
  fact("refund-attention-recorded", {
    reason: "refund_terminal_outcome_conflict",
    observation: {
      fundingId: fundingOf(n),
      refundId: refundOf(n),
      processorRefundReference: `re_fund_${n}`,
      amount: "5.00",
      currencyCode: "usd",
      status: "succeeded",
      evidenceId: "evt_parity",
      at: ago(hour),
    },
    at: ago(hour),
    ...change,
  });

/** Somebody takes a matter on. The first who does stays on record. */
export async function matters(bench: Bench) {
  await holds(bench, 7_001, { more: [conflict(7_001), conflict(7_001, { reason: "another", acknowledgement: seen })] });
  const matter = (index: string, said = reason) =>
    acknowledging(bench, { reason: said }, { funding: fundingOf(7_001), index });
  await does(bench, "a matter", 200, matter("0", `  ${reason} \u{1f409} `));
  await both(bench, "a matter somebody took on", 200, matter("000", "Me too."));
  await both(bench, "a matter that was taken on before", 200, matter("1"));
  await told(bench, "a matter that is not there", 404, "refund_attention_not_found", matter("2"));
  await records(bench, 7_002, begun(7_002, quote));
  const none = acknowledging(bench, { reason }, { funding: fundingOf(7_002) });
  await told(bench, "a payment without a matter", 404, "refund_attention_not_found", none);
  await records(bench, 7_003, [...begun(7_003, quote), fact("parity-noted", {})]);
  await does(bench, "a payment nobody can read", 500, acknowledging(bench, { reason }, { funding: fundingOf(7_003) }));
  await under(bench, off, async () => {
    await records(bench, 7_001, [conflict(7_001, { reason: "third" })]);
    await does(bench, "a matter while the setting is off", 200, matter("2"));
  });
}

const elses = (n: number, change: Row = {}) =>
  refundAt(n, "succeeded", { id: "re_else", metadata: {}, amount: 700, ...change });

/** What Stripe's list says of a refund it refused to make, once somebody has it read again. */
export async function rechecks(bench: Bench) {
  const ways: readonly (readonly [string, string, (n: number) => readonly Reply[]])[] = [
    ["an empty list", "released", () => [list([])]],
    ["the refund itself", "committed", (n) => [list([refundAt(n)])]],
    ["the refund on its way", "pending", (n) => [list([refundAt(n, "pending")])]],
    ["the refund that failed", "released", (n) => [list([refundAt(n, "failed")])]],
    ["the refund twice", "unknown", (n) => [list([refundAt(n), refundAt(n)])]],
    ["the refund of another amount", "unknown", (n) => [list([refundAt(n, "succeeded", { amount: 400 })])]],
    ["another refund", "unknown", (n) => [list([elses(n)])]],
    ["another refund that failed", "released", (n) => [list([elses(n, { status: "failed" })])]],
    [
      "others in another currency and on their way",
      "unknown",
      (n) => [list([elses(n, { currency: "eur" }), elses(n, { id: "re_more", status: "pending", amount: 1 })])],
    ],
    ["another refund without an amount", "unknown", (n) => [list([elses(n, { amount: null })])]],
    ["another refund of this payment", "unknown", (n) => [list([refundAt(n, "succeeded", {}, 7_999)])]],
    ["a list nobody named", "unknown", () => [list([], false, {})]],
    ...unanswered.map(([name, reply]) => [name, "unknown", () => [reply]] as const),
  ];
  for (const [at, [name, right, replies]] of ways.entries()) {
    const n = 7_101 + at;
    await holds(bench, n);
    await does(bench, `a recheck that finds ${name}`, 200, recheck(bench, n), replies(n));
    await stands(bench, `a recheck that finds ${name}`, right, n);
    const again = recheck(bench, n, "Once more.");
    await both(bench, `${name}, once more`, 200, again, right === "unknown" ? replies(n) : []);
  }

  for (const [at, [name, operation]] of (
    [
      ["one that was not refused", { rejection: null, exception: null }],
      ["one that is paid", { rejection: null, status: "committed", processorRefundReference: "re_1" }],
      ["one that was not sent yet", { rejection: null, status: "reserved", exception: null }],
    ] as const satisfies readonly (readonly [string, JsonObject])[]
  ).entries()) {
    await holds(bench, 7_141 + at, { operation });
    await told(bench, name, 409, "refund_recheck_not_applicable", recheck(bench, 7_141 + at));
  }
  await told(bench, "a refund nobody asked for", 404, "refund_not_found", rechecking(bench, { reason }, of(7_141, 1)));

  // Its end is on record, and Settlement does not know of it yet.
  const ended = { status: "failure-awaiting-release", absenceEvidenceId: "req_list" };
  await holds(bench, 7_151, { operation: ended });
  await under(bench, off, async () => {
    await does(bench, "an end while the setting is off", 200, recheck(bench, 7_151));
  });
  await stands(bench, "an end while the setting is off", "failure-awaiting-release", 7_151);
  await does(bench, "an end once the setting is on", 200, recheck(bench, 7_151));
  await stands(bench, "an end once the setting is on", "released", 7_151);
  await holds(bench, 7_152, { operation: { ...ended, absenceEvidenceId: null } });
  await told(bench, "an end without proof", 409, "refund_terminal_evidence_required", recheck(bench, 7_152));
  await holds(bench, 7_153, { isReserved: false });
  await does(bench, "one no wallet set money aside for", 200, recheck(bench, 7_153), [list([])]);
  await records(bench, 7_154, [...begun(7_154, quote), paid(), fact("parity-noted", {})]);
  await does(bench, "a recheck of a payment nobody can read", 500, recheck(bench, 7_154));
}

/** Refunds that somebody made at Stripe come off the balance, and the refund that was on hold for them ends. */
export async function outside(bench: Bench) {
  const one = 7_201;
  await holds(bench, one);
  const listed = (n: number) => [list([elses(n)])];
  const differs = "refund_outside_settlement_list_differs";
  await told(bench, "another refund than the list has", 409, differs, settle(bench, one, ["re_1"]), listed(one));
  const more = settle(bench, one, ["re_else", "re_1"]);
  await told(bench, "more refunds than the list has", 409, differs, more, listed(one));
  const two = [list([elses(one), elses(one, { id: "re_more", amount: 1 })])];
  await told(bench, "fewer refunds than the list has", 409, differs, settle(bench, one, ["re_else"]), two);
  await does(bench, "a refund that was made outside", 200, settle(bench, one, [" re_else "]), listed(one));
  await stands(bench, "a refund that was made outside", "released", one);
  await both(bench, "the same again", 200, settle(bench, one, ["re_else"]));
  const already = "refund_outside_settlement_already_settled";
  for (const [name, references] of [
    ["another refund", ["re_1"]],
    ["one more refund", ["re_else", "re_1"]],
  ] as const)
    await told(bench, `${name} once it is settled`, 409, already, settle(bench, one, references));
  await does(bench, "a recheck once it is settled", 200, recheck(bench, one));

  const unread = "refund_outside_settlement_list_unavailable";
  const notPaid = "refund_outside_settlement_refund_not_paid";
  const notHeld = "refund_outside_settlement_not_held";
  const only = (n: number, change: Row) => [list([elses(n, change)])];
  for (const [at, [name, status, code, replies]] of (
    [
      ["one on its way", 409, notPaid, (n) => only(n, { status: "pending" })],
      ["one that waits", 409, notPaid, (n) => only(n, { status: "requires_action" })],
      ["one that failed", 409, differs, (n) => only(n, { status: "failed" })],
      ["one in another currency", 409, notPaid, (n) => only(n, { currency: "eur" })],
      ["one of nothing", 409, notPaid, (n) => only(n, { amount: 0 })],
      ["one without an amount", 409, notPaid, (n) => only(n, { amount: null })],
      [
        "one of this payment that is not on record",
        409,
        differs,
        (n) => [list([elses(n), refundAt(n, "succeeded", {}, 7_999)])],
      ],
      ["the refund that was refused", 409, notHeld, (n) => [list([refundAt(n)])]],
      ["an empty list", 409, differs, () => [list([])]],
      ["a list nobody named", 503, unread, () => [list([], false, {})]],
      ...unanswered.map(([what, reply]) => [what, 503, unread, () => [reply]] as const),
    ] as readonly (readonly [string, number, string, (n: number) => readonly Reply[]])[]
  ).entries()) {
    const n = 7_211 + at;
    await holds(bench, n);
    await told(bench, `outside, ${name}`, status, code, settle(bench, n, ["re_else"]), replies(n));
    await stands(bench, `outside, ${name}`, "unknown", n);
  }

  // Another refund of this payment, which Stripe has with another amount than ours.
  const other = { refundId: refundOf(7_999), reservationId: `prr_${fundingOf(7_249)}_${refundOf(7_999)}` };
  const ours = { ...other, status: "committed", amount: "3.00", processorRefundReference: "re_fund_7999" };
  const known = refusedBy(7_249, { ...ours, exception: null, rejectedAt: null, rejection: null });
  await holds(bench, 7_249, { more: [fact("refund-operation-recorded", known)] });
  const unexplained = "refund_outside_settlement_list_unexplained";
  const differing = [list([elses(7_249), refundAt(7_249, "succeeded", { amount: 400 }, 7_999)])];
  await told(
    bench,
    "outside, beside one of another amount",
    409,
    unexplained,
    settle(bench, 7_249, ["re_else"]),
    differing,
  );
  await stands(bench, "outside, beside one of another amount", "unknown", 7_249);

  for (const [at, [name, held]] of (
    [
      ["one that is paid", { operation: { status: "committed", processorRefundReference: "re_1" } }],
      ["one that was not refused", { operation: { rejection: null } }],
      ["one without a reservation", { operation: { reservationId: null } }],
    ] as const satisfies readonly (readonly [string, Held])[]
  ).entries()) {
    const n = 7_241 + at;
    await holds(bench, n, held);
    await told(bench, `outside, ${name}`, 409, notHeld, settle(bench, n, ["re_else"]));
  }
  const nobodys = settling(bench, { reason, processor_refund_references: ["re_else"] }, of(7_241, 1));
  await told(bench, "outside, a refund nobody asked for", 404, "refund_not_found", nobodys);

  // What Settlement refuses is dropped, and can be asked for again.
  for (const [at, [name, held, change]] of (
    [
      ["more than was added", {}, { amount: 2_001 }],
      ["money the wallet has not set aside", { isReserved: false }, {}],
      ["money that never came to the wallet", { isFunded: false }, {}],
    ] as const satisfies readonly (readonly [string, Held, Row])[]
  ).entries()) {
    const n = 7_251 + at;
    await holds(bench, n, held);
    await does(bench, name, 409, settle(bench, n, ["re_else"]), only(n, change));
    await both(bench, `${name}, again`, 409, settle(bench, n, ["re_else"]), only(n, change));
    await stands(bench, name, "unknown", n);
  }
  const all = 7_254;
  await holds(bench, all);
  const twice = [list([elses(all, { amount: 1_900 }), elses(all, { id: "re_more", amount: 100 })])];
  await does(bench, "two refunds of all that was added", 200, settle(bench, all, ["re_more", "re_else"]), twice);
  await both(bench, "the two again, in another order", 200, settle(bench, all, ["re_else", "re_more"]));

  // Nobody can say what the balance shows, so the request stays and is asked about first.
  const waits = 7_261;
  await holds(bench, waits);
  const unconfirmed = "refund_outside_settlement_unconfirmed";
  await under(bench, off, async () => {
    const ask = settle(bench, waits, ["re_else"]);
    await told(bench, "while the setting is off", 503, unconfirmed, ask, listed(waits));
    await told(bench, "while the setting is still off", 503, unconfirmed, ask);
  });
  await does(bench, "once the setting is on", 200, settle(bench, waits, ["re_else"]), listed(waits));
}

/** Money that came off a balance by hand may have stood for the refund already. */
export async function debits(bench: Bench) {
  const account = accounts.stranger;
  const wallet = walletOf(account);
  const byHand = (n: number, postedAt: string, more: JsonObject = {}) =>
    wallet.posted(id("led", n), "debit", "1.00", { kind: "adjustment", postedAt, ...more });
  const page = async (n: number, change: Row = {}) => {
    const row = posted(n, { target_account_id: account, direction: "debit", amount: "1.00", ...change });
    for (const side of sides)
      await insert(bench.databases.on(side, "settlement"), "settlement_wallet_adjustment_pages", row);
  };
  const review = "outside_refund_adjustment_review_required";
  const one = 7_301;
  await holds(bench, one, { account });
  await tellWallet(bench, account, [
    wallet.posted(id("led", 8_000), "credit", "50.00", { kind: "adjustment", postedAt: ago(hour) }),
    byHand(8_001, ago(2 * day)),
    byHand(8_002, ago(hour), { orderId: id("ord", 1) }),
    byHand(8_003, ago(hour)),
    byHand(8_004, ago(hour)),
  ]);
  const ask = (unrelated?: readonly string[]) => settle(bench, one, ["re_else"], unrelated);
  const listed = [list([elses(one)])];
  await told(bench, "debits the pages do not have", 409, review, ask(), listed);
  await page(8_003);
  await told(bench, "a debit the pages have", 409, review, ask(), listed);
  await told(bench, "one of them stands for something else", 409, review, ask([id("wad", 8_003)]), listed);
  await told(bench, "one the pages do not have, by name", 409, review, ask([id("wad", 8_004)]), listed);
  await page(8_004, { status: "reversed" });
  await told(bench, "another adjustment by name", 409, review, ask([id("wad", 8_001)]), listed);
  await does(bench, "none of them stands for it", 200, ask([id("wad", 8_003)]), listed);

  await holds(bench, 7_302, { account });
  await tellWallet(bench, account, [byHand(8_005, ago(hour))]);
  await page(8_005, { reversal_of_adjustment_id: id("wad", 8_000) });
  const second = settle(bench, 7_302, ["re_else"], [id("wad", 8_003), id("wad", 1)]);
  await does(bench, "a debit that reverses a credit", 200, second, [list([elses(7_302)])]);

  await holds(bench, 7_303, { account });
  await tellWallet(bench, account, [wallet.event("parity-noted", {})]);
  const third = settle(bench, 7_303, ["re_else"], [id("wad", 8_003)]);
  const unconfirmed = "refund_outside_settlement_unconfirmed";
  await told(bench, "a wallet nobody can read", 503, unconfirmed, third, [list([elses(7_303)])]);
  await told(bench, "a wallet nobody can read, again", 503, unconfirmed, third);
}

/** Without an account at Stripe the native host leaves what asks it to the TypeScript API. */
export async function handedBack(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  for (const [at, [name, settings, isAll]] of (
    [
      ["no account at Stripe", { NATIVE_STRIPE_SECRET_KEY: "" }, false],
      ["the changes excepted", { PLATFORM_API_NATIVE_EXCEPT: "settlement:writes" }, true],
    ] as const
  ).entries()) {
    const n = 7_401 + 10 * at;
    await holds(bench, n, { more: [conflict(n)] });
    await holds(bench, n + 1);
    await under(bench, settings, async () => {
      for (const [what, ask, one, isRelayed] of [
        ["a matter", acknowledging(bench, { reason }, { funding: fundingOf(n) }), n, isAll],
        ["a recheck", recheck(bench, n), n, true],
        ["a settlement", settle(bench, n + 1, ["re_else"]), n + 1, true],
      ] as const) {
        await align(bench);
        stripe.answers([], () => list([elses(one)]));
        await compare.same(`${what} with ${name}`, 200, ask, { relayed: isRelayed });
        compare.note(`${what} with ${name}`, stripe.difference(undefined, { twins: compare.twins }));
        await same(bench, `${what} with ${name}`);
      }
    });
  }
}

const settlement = writesIn("settlement");
const payments = writesIn("payments");
/** How many events of a kind the native side's wallets have of the payment `n`. */
const once = async (bench: Bench, name: string, n: number, kind: string) => {
  const { rows } = await bench.databases.on("native", "settlement").query<{
    count: number;
  }>("SELECT count(*)::int AS count FROM event_store_events WHERE event_type = $1 AND payload->>'fundingId' = $2", [`settlement.wallet.prepaid-refund-${kind}.v1`, fundingOf(n)]);
  const is = rows[0]!.count;
  bench.compare.note(name, is === 1 ? null : `${kind} ${is} times`);
};

/** The host dies while a step is stored. The same request again ends it, and the balance changes once. */
export async function interruptions(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  /** A step that Payments records of the refund. */
  const recorded = (when: string) =>
    deaths("payments.wallet-funding-refund-operation-recorded").map(
      ([name, write, isStored]): Death => [name, { ...write, when: `${write.when} AND ${when}` }, isStored],
    );
  const status = (is: string) => `NEW.payload->>'status' = '${is}'`;
  const isRechecked = "NEW.payload->'recheck' IS NOT NULL";
  const taken = (kind: string) => deaths(`settlement.wallet.prepaid-refund-${kind}.v1`);
  type Step = readonly [string, "payments" | "settlement", readonly Death[], number];
  const settlements: readonly Step[] = [
    ["the request", "payments", recorded("NEW.payload->'outsideSettlement'->>'evidenceId' IS NOT NULL"), 500],
    ["the end of the hold", "settlement", taken("released"), 503],
    ["what is taken", "settlement", taken("committed"), 503],
    ["the end", "payments", recorded(status("released")), 500],
  ];
  const lookedAt: readonly Step[] = [
    ["the proof", "payments", recorded(`${status("failure-awaiting-release")} AND NOT (${isRechecked})`), 500],
    ["who asked", "payments", recorded(`${status("failure-awaiting-release")} AND ${isRechecked}`), 500],
    ["the end of the hold", "settlement", taken("released"), 200],
    ["the end", "payments", recorded(status("released")), 200],
  ];
  let n = 7_500;
  for (const [what, steps] of [
    ["a settlement", settlements],
    ["a recheck", lookedAt],
  ] as const)
    for (const [step, at, all, refused] of steps)
      for (const death of all) {
        n += 1;
        const one = n;
        const name = `${what} after a death at ${step}, ${death[0]}`;
        await holds(bench, one);
        const isSettled = what === "a settlement";
        const ask = isSettled ? settle(bench, one, ["re_else"]) : recheck(bench, one);
        stripe.answers([], () => list(isSettled ? [elses(one)] : []));
        await (at === "payments" ? payments : settlement).dies(bench, death, ask, refused);
        for (const door of ["front", "back"] as const) await compare.alone(name, "native", ask, door, 200);
        await stands(bench, name, "released", one);
        await once(bench, name, one, "released");
        if (isSettled) await once(bench, name, one, "committed");
      }

  for (const death of deaths("payments.wallet-funding-refund-attention-recorded")) {
    n += 1;
    const name = `a matter after a death at ${death[0]}`;
    await holds(bench, n, { more: [conflict(n)] });
    const ask = acknowledging(bench, { reason }, { funding: fundingOf(n) });
    await payments.dies(bench, death, ask, 500);
    await compare.alone(name, "native", ask, "front", 200);
    const { rows } = await on(bench, "native").query<{ count: number }>(
      `SELECT count(*)::int AS count FROM event_store_events
        WHERE stream_id = $1 AND payload->'acknowledgement'->>'by' IS NOT NULL`,
      [streamOf(n)],
    );
    compare.note(name, rows[0]!.count === 1 ? null : `was taken on ${rows[0]!.count} times`);
  }
  await gaps(bench);
  await settlement.gaps(bench);
}

/** Many at once, half of them at either host. Who is overtaken is told so, or how the refund stands since. */
export async function races(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  const says = (...data: readonly unknown[]) => stripe.answers([], () => ({ ...list(data), after: 50 }));
  const ended = async (name: string, n: number, ask: Ask, isTaken = true) => {
    await compare.alone(`${name}, again`, "native", ask, "front", 200);
    await stands(bench, name, "released", n);
    await once(bench, name, n, "released");
    if (isTaken) await once(bench, name, n, "committed");
  };

  await holds(bench, 7_601);
  says(elses(7_601));
  const one = settle(bench, 7_601, ["re_else"]);
  await atOnce(
    bench,
    "one settlement many ask for",
    [200, 409, 503],
    times(() => one),
  );
  await ended("one settlement many ask for", 7_601, one);

  await holds(bench, 7_602);
  says(elses(7_602));
  const two = settle(bench, 7_602, ["re_else"]);
  await atOnce(
    bench,
    "settlements among rechecks",
    [200, 409, 503],
    times((n) => (n % 3 ? recheck(bench, 7_602) : two)),
  );
  await ended("settlements among rechecks", 7_602, two);

  await holds(bench, 7_603);
  says();
  const three = recheck(bench, 7_603);
  await atOnce(
    bench,
    "one recheck many ask for",
    [200, 409],
    times(() => three),
  );
  await ended("one recheck many ask for", 7_603, three, false);

  await holds(bench, 7_604, { more: [conflict(7_604)] });
  const four = (n: number) => acknowledging(bench, { reason: `${n}` }, { funding: fundingOf(7_604) });
  const answers = await atOnce(bench, "one matter many take on", [200], times(four));
  // One tells it as it was made, the others as it was stored: with the same words in another order.
  const said = answers.map(({ text }) => JSON.parse(text).acknowledgement ?? {});
  const ways = new Set(said.map(({ by, reason: why, at: when }) => [by, why, when].join())).size;
  compare.note("one matter many take on", ways === 1 ? null : `is told in ${ways} ways`);
  await gaps(bench);
  await settlement.gaps(bench);
}
