import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { accounts, id } from "./callers";
import type { Ask } from "./compare";
import { under } from "./environment";
import {
  begun,
  both,
  claimed,
  does,
  fact,
  fundingOf,
  intentOf,
  made,
  paid,
  quoted,
  quoteOf,
  ready,
  records,
  refundOf,
  refused,
  returning,
  streamOf,
  type Quote,
} from "./payments-funding";
import { unanswered } from "./payments-saved";
import { on } from "./payments-webhook";
import { tell } from "./settlement-preview";
import { walletOf, type WalletEvent } from "./settlement-wallets";
import type { Reply } from "./stripe";

type Row = Readonly<Record<string, unknown>>;
type Operation = Readonly<{ status: string }>;

const off = { SETTLEMENT_PREPAID_BALANCE_ENABLED: "" };

/** A wallet's own events, with its first where it has none. */
export async function tellWallet(bench: Bench, account: string, events: readonly WalletEvent[]) {
  const wallet = walletOf(account);
  const { rows } = await bench.databases
    .on("native", "settlement")
    .query("SELECT FROM event_store_events WHERE stream_id = $1 LIMIT 1", [wallet.stream]);
  await tell(bench, wallet.stream, rows.length === 0 ? [wallet.opened, ...events] : events);
}
/** A payment that arrived, and the money of it in its account's wallet. */
export async function arrives(bench: Bench, n: number, quote: Quote, change: JsonObject = {}) {
  await records(bench, n, [...begun(n, quote, change), paid()]);
  await tellWallet(bench, accounts.owner, [walletOf(accounts.owner).funded(fundingOf(n), "20.00")]);
}

/** The refund as Stripe has it. */
export const refundAt = (n: number, status: string | null = "succeeded", change: Row = {}, refund = n) => ({
  id: `re_fund_${refund}`,
  object: "refund",
  status,
  amount: 500,
  currency: "usd",
  payment_intent: intentOf(n),
  metadata: { payment_id: fundingOf(n), refund_id: refundOf(refund), order_ids: "", purpose: "wallet-funding" },
  ...change,
});
const named = { "request-id": "req_parity" };
/** Stripe will never make the refund as it was asked for. */
export const unmade = (change: Row = {}, more: Partial<Reply> = {}): Reply => ({
  status: 400,
  headers: named,
  body: {
    error: { type: "invalid_request_error", code: "charge_already_refunded", message: "2 Market St", ...change },
  },
  ...more,
});
export const list = (data: readonly unknown[], goesOn = false, headers: Reply["headers"] = named): Reply => ({
  headers,
  body: { object: "list", has_more: goesOn, data },
});

/** How the refund `refund` stands on the native side. */
export async function operationOf(bench: Bench, n: number, refund = n): Promise<Operation | undefined> {
  const { rows } = await on(bench, "native").query<{ payload: Operation }>(
    `SELECT payload FROM event_store_events WHERE stream_id = $1 AND payload->>'refundId' = $2
        AND event_type = 'payments.wallet-funding-refund-operation-recorded'
      ORDER BY stream_version DESC LIMIT 1`,
    [streamOf(n), refundOf(refund)],
  );
  return rows[0]?.payload;
}
const stands = async (bench: Bench, name: string, right: string, n: number, refund = n) => {
  const is = (await operationOf(bench, n, refund))?.status;
  bench.compare.note(name, is === right ? null : `ends as ${is}, not ${right}`);
};

/** What Stripe may say to a refund, and how the refund stands then. */
export async function refunds(bench: Bench) {
  await ready(bench);
  const quote = await quoteOf(bench);
  const elses = { id: "re_else", metadata: {} };
  const ways: readonly (readonly [string, string, (one: number) => readonly Reply[]])[] = [
    ["one that is paid", "committed", (one) => [{ body: refundAt(one) }]],
    ["one that is on its way", "pending", (one) => [{ body: refundAt(one, "pending") }]],
    ["one that failed at once", "released", (one) => [{ body: refundAt(one, "failed") }]],
    ["one that was canceled", "released", (one) => [{ body: refundAt(one, "canceled") }]],
    ["one that waits for something", "unknown", (one) => [{ body: refundAt(one, "requires_action") }]],
    ["one with no status", "pending", (one) => [{ body: refundAt(one, null) }]],
    ["one that is not there", "released", () => [unmade(), list([])]],
    ["one that is there after all", "committed", (one) => [unmade(), list([refundAt(one)])]],
    ["one that failed before", "released", (one) => [unmade(), list([refundAt(one, "failed")])]],
    ["one beside another", "unknown", (one) => [unmade(), list([refundAt(one, "succeeded", elses)])]],
    ["one beside another that failed", "released", (one) => [unmade(), list([refundAt(one, "failed", elses)])]],
    ["one that is there twice", "unknown", (one) => [unmade(), list([refundAt(one), refundAt(one)])]],
    [
      "one of a long list",
      "committed",
      (one) => [unmade(), list([refundAt(one, "failed", elses)], true), list([refundAt(one)])],
    ],
    ["a list nobody named", "unknown", () => [unmade(), list([], false, {})]],
    ["a list that goes on from nothing", "unknown", () => [unmade(), list([], true)]],
    ["a list that is none", "unknown", () => [unmade(), { headers: named, body: { data: {} } }]],
    ["a refusal nobody named", "unknown", () => [unmade({}, { headers: {} })]],
    ["a refusal of its key", "unknown", () => [unmade({ code: "idempotency_key_in_use" })]],
    ["a refusal for a lock", "unknown", () => [unmade({ code: "lock_timeout" })]],
    ["a refusal of another kind", "unknown", () => [unmade({ type: "api_error" })]],
    ["a refusal of the card", "unknown", () => [unmade({ type: "card_error" }, { status: 402 })]],
    ["an answer that is too late", "unknown", (one) => [{ body: refundAt(one), after: 11_000 }]],
    ...unanswered.map(([name, reply]) => [name, "unknown", () => [reply]] as const),
    ...unanswered.map(([name, reply]) => [`${name} to the list`, "unknown", () => [unmade(), reply]] as const),
  ];
  for (const [at, [name, right, replies]] of ways.entries()) {
    const one = 5_501 + at;
    await arrives(bench, one, quote);
    const ask = returning(bench, one);
    await does(bench, name, 202, ask, replies(one));
    await stands(bench, name, right, one);
    // Stripe is never asked for it again.
    await both(bench, `${name}, again`, 202, ask);
  }
}

/** How much may be asked back and by whom, and what Settlement has to say to it. */
export async function shares(bench: Bench) {
  await ready(bench);
  const quote = await quoteOf(bench);
  const one = 5_601;
  await arrives(bench, one, quote);
  const back = (refund: number, amount: string) => returning(bench, one, { refund, amount });
  const over = "funding_refund_exceeds_requested";
  await refused(bench, "more than was paid", over, back(one, "20.01"));
  await refused(bench, "nothing", "validation_failed", back(one, "0.00"));
  await does(bench, "a part", 202, back(one, "5"), [{ body: refundAt(one) }]);
  await refused(bench, "the same id for another amount", "refund_identity_conflict", back(one, "6.00"));
  await refused(bench, "more than is left", over, back(5_602, "15.01"));
  const rest = { body: refundAt(one, "succeeded", { amount: 1_500 }, 5_602) };
  await does(bench, "all that is left", 202, back(5_602, "15.00"), [rest]);
  await refused(bench, "when nothing is left", "funding_not_refundable", back(5_603, "0.01"));
  const theirs = returning(bench, one, { refund: 5_604, caller: "stranger" });
  await refused(bench, "another account's payment", "refund_identity_conflict", theirs);
  await records(bench, 5_605, begun(5_605, quote));
  await refused(bench, "money that has not arrived", "funding_not_refundable", returning(bench, 5_605));
  await records(bench, 5_606, [...begun(5_606, quote), paid(), fact("parity-noted", {})]);
  await does(bench, "a payment nobody can read", 500, returning(bench, 5_606));

  // Settlement may refuse to set the money aside, or not answer. Stripe is asked for nothing then.
  const bare = (n: number, account: string) =>
    records(bench, n, [quoted(n, quote, { accountId: account }), claimed(), made(n), paid()]);
  await bare(5_611, accounts.owner);
  await both(bench, "money that is in no wallet", 409, returning(bench, 5_611));
  await bare(5_612, accounts.stranger);
  await both(bench, "an account without a wallet", 409, returning(bench, 5_612, { caller: "stranger" }));

  await bare(5_613, accounts.stranger);
  const wallet = walletOf(accounts.stranger);
  await tellWallet(bench, accounts.stranger, [
    wallet.funded(fundingOf(5_613), "20.00"),
    wallet.posted("led_parity_spent", "debit", "17.00"),
  ]);
  await both(bench, "money that was spent", 409, returning(bench, 5_613, { caller: "stranger" }));
  const unspent = returning(bench, 5_613, { refund: 5_614, amount: "3.00", caller: "stranger" });
  const third = { body: refundAt(5_613, "succeeded", { amount: 300 }, 5_614) };
  await does(bench, "what was not spent of it", 202, unspent, [third]);

  await arrives(bench, 5_615, quote);
  await under(bench, off, () => both(bench, "while the setting is off", 409, returning(bench, 5_615)));
  await both(bench, "once the setting is on again", 409, returning(bench, 5_615));

  await bare(5_616, accounts.stranger);
  const odd = [wallet.funded(fundingOf(5_616), "20.00"), wallet.event("parity-noted", {})];
  await tellWallet(bench, accounts.stranger, odd);
  await both(bench, "a wallet nobody can read", 202, returning(bench, 5_616, { caller: "stranger" }));
  await stands(bench, "a wallet nobody can read", "intent", 5_616);
}

/** What a report has told of a refund since, and what Settlement still owes for it. */
export async function settling(bench: Bench) {
  await ready(bench);
  const quote = await quoteOf(bench);
  const told = { processorRefundReference: "re_fund_told", outcomeEvidenceId: id("evt", 1), exception: null };
  const failed = {
    status: "failure-awaiting-credit",
    processorStatus: "failed",
    failure: { reason: "expired_or_canceled_card", balanceTransactionReference: "txn_parity" },
  };
  const now = async (name: string, status: number, ask: Ask) => {
    await under(bench, off, async () => {
      await does(bench, `${name}, while the setting is off`, status, ask);
    });
    await both(bench, name, status, ask);
  };
  for (const [at, [name, isPaid, change, right]] of (
    [
      [
        "paid meanwhile",
        false,
        { ...told, status: "success-awaiting-commit", processorStatus: "succeeded" },
        "committed",
      ],
      [
        "failed meanwhile",
        false,
        { ...told, status: "failure-awaiting-release", processorStatus: "failed" },
        "released",
      ],
      ["failed after it was paid", true, failed, "credited"],
    ] as const satisfies readonly (readonly [string, boolean, JsonObject, string])[]
  ).entries()) {
    const one = 5_701 + at;
    await arrives(bench, one, quote);
    const ask = returning(bench, one);
    await does(bench, `before it is ${name}`, 202, ask, [isPaid ? { body: refundAt(one) } : { ends: "unsaid" }]);
    const operation = { ...(await operationOf(bench, one)), ...change } as JsonObject;
    await records(bench, one, [fact("refund-operation-recorded", operation)]);
    await now(name, 202, ask);
    await stands(bench, name, right, one);
  }
  // Nothing is settled without what proves it.
  await arrives(bench, 5_711, quote);
  const unproven = returning(bench, 5_711);
  await does(bench, "before it fails without proof", 202, unproven, [{ body: refundAt(5_711) }]);
  const operation = { ...(await operationOf(bench, 5_711)), ...failed, outcomeEvidenceId: null } as JsonObject;
  await records(bench, 5_711, [fact("refund-operation-recorded", operation)]);
  await refused(bench, "one that failed without proof", "refund_terminal_evidence_required", unproven);
}
