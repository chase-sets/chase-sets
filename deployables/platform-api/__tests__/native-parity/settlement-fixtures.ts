import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { composeTypeScriptApi } from "./hosts";

type Row = Readonly<Record<string, unknown>>;

export const minute = 60_000;
export const hour = 60 * minute;
export const day = 24 * hour;
const start = Date.now();
/** A time so long before the run, to the microsecond. */
export const ago = (milliseconds: number) => new Date(start - milliseconds).toISOString().replace("Z", "456Z");

/** How many entries the owner's wallet has: more than the largest page holds. */
export const entries = 260;
/** How many payouts of the stranger are open: more than a summary counts. */
export const openOfStranger = 252;
/** How many runs, and how many keys: more than the largest page holds. */
export const operations = 110;
/** How many events each other context has. */
export const noted = 3;

const words = "Sold: “Rúnir” 🐉 <b>&amp;</b> \\ \"\t'";
/** What the provider said. A seller is not told, and no log holds it. */
const providerWords = "parity-provider-words";

const wallet = (account: string, change: Row = {}) => ({
  account_id: account,
  currency_code: "usd",
  pending_balance_amount: "120.50",
  available_balance_amount: "900.10",
  total_credited_amount: "5000.00",
  total_debited_amount: "3979.40",
  prepaid_balance_amount: "0.00",
  opened_at: ago(300 * day),
  updated_at: ago(hour),
  ...change,
});

const entry = (n: number, change: Row = {}) => ({
  ledger_entry_id: id("led", n),
  account_id: accounts.owner,
  kind: "sale",
  direction: "credit",
  amount: "10.00",
  currency_code: "usd",
  funds_status: "available",
  order_id: id("ord", n),
  // Three at a time are of the same microsecond.
  posted_at: ago(30 * day + Math.floor(n / 3) * hour),
  available_at: ago(20 * day),
  updated_at: ago(20 * day),
  ...change,
});

const payout = (n: number, change: Row = {}) => ({
  payout_id: id("pay", n),
  account_id: accounts.owner,
  amount: "25.00",
  requested_amount: "25.00",
  fee_amount: "0.31",
  net_amount: "24.69",
  currency_code: "usd",
  display_reference: `PO-${n}`,
  status: "completed",
  provider_transfer_reference: `tr_parity_${n}`,
  provider_payout_reference: `po_parity_${n}`,
  provider_status: "paid",
  requested_at: ago((60 + n) * day),
  // Two at a time are of the same microsecond.
  updated_at: ago((50 + Math.floor(n / 2)) * day),
  sent_at: ago((60 + n) * day - hour),
  completed_at: ago((58 + n) * day),
  ...change,
});

const failed = (since: number, change: Row = {}) => ({
  status: "failed",
  provider_status: "failed",
  completed_at: null,
  failed_at: ago(since),
  updated_at: ago(since),
  ...change,
});

/** Payouts a test names. */
export const payouts = {
  recent: 1,
  stale: 2,
  sent: 3,
  unnamed: 4,
  emptyName: 5,
  returned: 6,
  notReturned: 7,
  longReturned: 8,
  longNotReturned: 9,
  legacy: 10,
  busy: 11,
  transferLeft: 12,
  transferSent: 13,
  transferReversed: 14,
  reversalFailed: 15,
  nothingSent: 16,
} as const;

/** The codes a seller is told something of, and one nobody knows. */
const codes = [
  "account_closed",
  "account_frozen",
  "bank_ownership_changed",
  "no_account",
  "invalid_account_number",
  "invalid_account_number_length",
  "incorrect_account_holder_name",
  "incorrect_account_holder_address",
  "incorrect_account_holder_tax_id",
  "bank_account_restricted",
  "incorrect_account_type",
  "debit_not_authorized",
  "invalid_currency",
  "unsupported_card",
  "could_not_process",
  "declined",
  "Account_closed",
  "parity-unknown",
] as const;

const reasons: readonly Row[] = [
  { failure_reason: "Payout was not sent." },
  { failure_reason: "Payout account details need review." },
  { failure_reason: providerWords },
  { failure_reason: "" },
  { failure_reason: "", provider_failure_code: "", provider_failure_message: "" },
  { provider_failure_message: providerWords },
  { failure_reason: "Payout was not sent.", provider_failure_code: "account_closed" },
  { failure_reason: "Payout was not sent.", provider_failure_code: "parity-unknown" },
  {},
];

const adjustment = (n: number, change: Row = {}) => ({
  adjustment_id: id("wad", n),
  status: "rejected",
  target_account_id: accounts.owner,
  display_reference: `WA-${n}`,
  direction: "credit",
  amount: "12.30",
  currency_code: "usd",
  reason_code: "goodwill",
  explanation: words,
  evidence_references: JSON.stringify(["support:sup_1", { odd: [1, null] }]),
  requested_by: id("usr", 9),
  requested_at: ago((10 + Math.floor(n / 2)) * day),
  rejected_by: id("usr", 1),
  rejected_at: ago(9 * day),
  rejection_reason: "Not needed.",
  updated_at: ago((5 + Math.floor(n / 2)) * day),
  ...change,
});

const posted = (n: number, change: Row = {}) =>
  adjustment(n, {
    status: "posted",
    rejected_by: null,
    rejected_at: null,
    rejection_reason: null,
    approved_by: id("usr", 1),
    approved_at: ago(9 * day),
    posted_ledger_entry_id: id("led", n),
    posted_at: ago(9 * day - minute),
    available_balance_before: "100.00",
    available_balance_after: "112.30",
    ...change,
  });

/** Adjustments a test names. */
export const adjustments = { posted: 1, reversed: 10, reversal: 11, ofStranger: 40, last: 145 } as const;

/** Every way an adjustment and its money can disagree, and those that agree. */
const adjusted: readonly Row[] = [
  posted(1),
  posted(2, { posted_ledger_entry_id: id("led", 9_001) }),
  posted(3, { posted_ledger_entry_id: id("led", 9_002) }),
  posted(4, { posted_ledger_entry_id: id("led", 9_002) }),
  posted(5, { available_balance_after: "112.31" }),
  posted(6, { direction: "debit", available_balance_after: "87.70" }),
  posted(7, { direction: "debit" }),
  posted(8, { available_balance_before: "-20.05", available_balance_after: "-7.75" }),
  posted(9, { available_balance_after: null, posted_ledger_entry_id: null }),
  posted(10, { status: "reversed", reversed_at: ago(8 * day), reversed_by_adjustment_id: id("wad", 11) }),
  posted(11, { direction: "debit", available_balance_after: "87.70", reversal_of_adjustment_id: id("wad", 10) }),
  posted(12, { status: "reversed", reversed_at: ago(8 * day) }),
  posted(13, { status: "reversed", reversed_by_adjustment_id: id("wad", 9_003) }),
  posted(14, { status: "reversed", reversed_by_adjustment_id: id("wad", 15) }),
  posted(15, { reversal_of_adjustment_id: id("wad", 14) }),
  posted(16, { reversal_of_adjustment_id: id("wad", 9_004) }),
  posted(17, { direction: "debit", available_balance_after: "87.70", reversal_of_adjustment_id: id("wad", 10) }),
  adjustment(18, { status: "requested", requested_at: ago(47 * hour), rejected_at: null }),
  adjustment(19, { status: "requested", requested_at: ago(49 * hour), rejected_at: null }),
  posted(20, { status: "approved", approved_at: ago(10 * minute), posted_ledger_entry_id: null, posted_at: null }),
  posted(21, {
    status: "approved",
    approved_at: ago(40 * minute),
    posted_ledger_entry_id: null,
    posted_at: null,
    elevation_required: true,
    elevation_reasons: JSON.stringify(["high-value-credit"]),
    elevation_approved_by: id("usr", 9),
    self_benefiting: true,
    creates_or_increases_negative_balance: true,
    reversal_after_funds_settled: true,
    high_value_credit_threshold_amount: "100.00",
    high_value_debit_threshold_amount: "0.50",
    recent_auth_max_age_minutes: 15,
    amount: "9999999999.99",
  }),
  adjustment(22, { display_reference: "", explanation: null }),
  adjustment(23, { display_reference: "", evidence_references: "[]" }),
  posted(40, { target_account_id: accounts.stranger, posted_ledger_entry_id: id("led", 1_001) }),
];

/** What Stripe was asked for a payout: whether a transfer was made, and whether it came back. */
const providerOperations: readonly (readonly [n: number, kind: string, status: string, reference: string | null])[] = [
  [payouts.transferSent, "platform-transfer-create", "succeeded", "tr_parity_sent"],
  [payouts.transferReversed, "platform-transfer-create", "succeeded", "tr_parity_back"],
  [payouts.transferReversed, "platform-transfer-reversal", "succeeded", "trr_parity_back"],
  [payouts.reversalFailed, "platform-transfer-create", "succeeded", "tr_parity_stuck"],
  [payouts.reversalFailed, "platform-transfer-reversal", "failed", null],
  [payouts.nothingSent, "platform-transfer-create", "failed", null],
];

export async function seedSettlement(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
    const db = api.pools.settlement;
    await seedWallets(db);
    await seedPayouts(db);
    await seedOperations(db);
    await seedHolds(db);
    for (const source of ["payments", "fulfillment"] as const) await seedEvents(api.pools[source], source);
    return { callers, secrets: [...tokens, providerWords, "_parity_", "Rúnir", "seller-contact", "goodwill"] };
  } finally {
    await api.close();
  }
}

async function seedWallets(db: PgTransactionalPool) {
  await insert(db, "settlement_wallet_pages", wallet(accounts.owner));
  await insert(
    db,
    "settlement_wallet_pages",
    wallet(accounts.stranger, {
      available_balance_amount: "-15.00",
      negative_balance_status: "collections",
      negative_balance_started_at: ago(40 * day),
      collections_escalated_at: ago(9 * day),
      opened_at: null,
    }),
  );
  const enter = (row: Row) => insert(db, "settlement_ledger_entry_pages", row);
  const kinds: readonly Row[] = [
    {},
    { funds_status: "pending", available_at: null },
    { kind: "rebate", amount: "0.01" },
    { kind: "adjustment", order_id: null, description: words },
    { kind: "refund", direction: "debit", payment_id: id("pmt", 1), description: "", prepaid_amount: "4.25" },
    { kind: "wallet-funding", funds_status: "prepaid", order_id: null, prepaid_amount: "10.00" },
    { kind: "hold", amount: "9999999999.99" },
  ];
  for (let n = 1; n <= entries; n += 1) await enter(entry(n, kinds[n % kinds.length]));
  await enter(entry(1_001, { account_id: accounts.stranger, kind: "adjustment" }));
  const debited = [
    payouts.returned,
    payouts.notReturned,
    payouts.longReturned,
    payouts.longNotReturned,
    payouts.busy,
    payouts.transferLeft,
    payouts.transferSent,
    payouts.transferReversed,
    payouts.reversalFailed,
    payouts.nothingSent,
  ];
  for (const n of debited) {
    const of = { kind: "payout", order_id: null, amount: "25.00", payout_id: id("pay", n) };
    await enter(entry(2_000 + n, { ...of, direction: "debit", posted_at: ago(9 * day) }));
    if (n !== payouts.notReturned && n !== payouts.longNotReturned)
      await enter(entry(3_000 + n, { ...of, description: providerWords, posted_at: ago(8 * day) }));
  }

  // The first two are available sales of the owner, and the third is not available yet.
  for (const [n, order, seller, active] of [
    [1, 6, accounts.owner, true],
    [2, 12, accounts.owner, false],
    [3, 7, accounts.owner, true],
    [4, 18, accounts.stranger, true],
  ] as const)
    await insert(db, "settlement_support_holds", {
      support_request_id: id("sup", n),
      hold_id: id("hold", n),
      order_id: id("ord", order),
      buyer_account_id: accounts.stranger,
      seller_account_id: seller,
      flow_type: "return",
      status: "open",
      active,
      opened_at: ago(day),
      updated_at: ago(day),
    });
  for (const [n, account, status, amount, prepaid_amount] of [
    [1, accounts.owner, "active", "50.25", "30.00"],
    [2, accounts.owner, "released", "300.00", "100.00"],
    [3, accounts.stranger, "active", "1.00", "0.00"],
  ] as const)
    await insert(db, "settlement_wallet_spend_holds", {
      hold_id: id("wsh", n),
      account_id: account,
      amount,
      prepaid_amount,
      currency_code: "usd",
      status,
      placed_at: ago(hour),
      updated_at: ago(hour),
    });

  for (const row of adjusted) await insert(db, "settlement_wallet_adjustment_pages", row);
  for (let n = 41; n <= adjustments.last; n += 1) await insert(db, "settlement_wallet_adjustment_pages", adjustment(n));
}

async function seedPayouts(db: PgTransactionalPool) {
  const pay = (n: number, change?: Row) => insert(db, "settlement_payout_pages", payout(n, change));
  const open = { completed_at: null, provider_status: null };
  const unsent = { ...open, status: "requested", sent_at: null, provider_payout_reference: null };
  await pay(payouts.recent, { ...unsent, requested_at: ago(2 * minute), updated_at: ago(2 * minute) });
  await pay(payouts.stale, { ...unsent, requested_at: ago(hour), updated_at: ago(hour) });
  await pay(payouts.sent, {
    ...open,
    status: "in-transit",
    sent_at: ago(2 * day),
    updated_at: ago(2 * day),
    last_provider_event_at: ago(2 * day),
    last_reconciled_at: ago(10 * minute),
  });
  await pay(payouts.unnamed, {
    ...open,
    status: "in-transit",
    sent_at: null,
    requested_at: ago(3 * day),
    updated_at: ago(3 * day),
    provider_payout_reference: null,
    last_reconciled_at: ago(hour),
    display_reference: "",
  });
  await pay(payouts.emptyName, {
    ...open,
    status: "in-transit",
    sent_at: ago(4 * day),
    updated_at: ago(4 * day),
    provider_payout_reference: "",
    display_reference: "",
  });
  await pay(
    payouts.returned,
    failed(day, { failure_reason: "Payout was not sent.", provider_transfer_reference: null }),
  );
  await pay(
    payouts.notReturned,
    failed(2 * day, {
      failure_reason: providerWords,
      provider_failure_code: "declined",
      provider_failure_message: providerWords,
      retry_count: 2,
      next_retry_at: ago(-hour),
      retry_reason: providerWords,
      provider_payout_reference: null,
    }),
  );
  await pay(payouts.longReturned, failed(8 * day, { provider_transfer_reference: null }));
  await pay(payouts.longNotReturned, failed(9 * day, { failed_at: null, provider_transfer_reference: null }));
  await pay(payouts.legacy, { requested_amount: "0.00", fee_amount: "0.00", net_amount: "0.00" });
  // Everything a timeline can hold, some of it at the same time.
  await pay(payouts.busy, {
    note: words,
    destination_reference: "ba_parity_1",
    requested_at: ago(9 * day),
    sent_at: ago(9 * day),
    completed_at: ago(8 * day),
    failed_at: ago(8 * day),
  });
  for (const n of [
    payouts.transferLeft,
    payouts.transferSent,
    payouts.transferReversed,
    payouts.reversalFailed,
    payouts.nothingSent,
  ])
    await pay(
      n,
      failed((20 + n) * day, {
        provider_transfer_reference: n === payouts.transferLeft ? "tr_parity_left" : null,
      }),
    );
  for (const [index, change] of [...codes.map((code) => ({ provider_failure_code: code })), ...reasons].entries())
    await pay(20 + index, failed((60 + index) * day, { ...change, provider_transfer_reference: null }));
  for (let n = 60; n < 90; n += 1) await pay(n);

  for (let n = 1; n <= openOfStranger; n += 1)
    await pay(1_000 + n, {
      ...open,
      account_id: accounts.stranger,
      status: n % 3 === 0 ? "requested" : "in-transit",
      updated_at: ago((1 + n) * hour),
    });

  for (const [index, [n, kind, status, reference]] of providerOperations.entries())
    await insert(db, "settlement_provider_operations", {
      operation_key: `operation-${index}`,
      provider_name: "stripe",
      operation_kind: kind,
      account_id: accounts.owner,
      payout_id: id("pay", n),
      idempotency_key: `parity-key-${index}`,
      status,
      provider_object_reference: reference,
      created_at: ago(day),
      updated_at: ago(day),
    });
}

/** A run's summary and a job's progress are what was written, whatever it was. */
const summaries = [
  "{}",
  JSON.stringify({ checked: 5, items: [{ reason: words }, null, true, -0.25] }),
  '{ "whole": 1.0, "small": 1e-7, "large": 1e21, "exact": 12345678901234567890 }',
  "[]",
  '"text"',
  "null",
] as const;

export const jobs = { queued: 1, running: 2, completed: 3, failed: 4, ofStranger: 5, ofNobody: 6 } as const;

async function seedOperations(db: PgTransactionalPool) {
  for (let n = 1; n <= operations; n += 1) {
    await insert(db, "settlement_reconciliation_runs", {
      reconciliation_run_id: id("rec", n),
      kind: n % 2 === 0 ? "payout" : "provider-event",
      checked_count: n,
      reconciled_count: n - 1,
      ignored_count: 0,
      skipped_count: 1,
      error_count: n % 3,
      status: n % 3 === 0 ? "completed" : "completed-with-errors",
      summary: summaries[n % summaries.length],
      started_at: ago(n * hour + minute),
      completed_at: ago(Math.floor(n / 2) * hour),
    });
    const [account, of] = [
      [accounts.owner, payouts.busy],
      [accounts.stranger, 1_001],
      [null, null],
    ][n % 3]!;
    await insert(db, "settlement_provider_idempotency_keys", {
      operation_key: `parity-operation-${String(n).padStart(3, "0")}`,
      provider_name: "stripe",
      operation_kind: n % 2 === 0 ? "payout-create" : "platform-transfer-create",
      account_id: account,
      payout_id: of === null ? null : id("pay", of as number),
      provider_object_reference: n % 4 === 0 ? null : `po_parity_key_${n}`,
      idempotency_key: `parity-key-${n}`,
      created_at: ago(8 * day + Math.floor(n / 9) * hour),
    });
  }
  for (const [name, status, account, change] of [
    ["queued", "queued", accounts.owner, {}],
    ["running", "running", accounts.owner, { started_at: ago(minute), progress: summaries[2] }],
    ["completed", "completed", accounts.owner, { result: summaries[1], started_at: ago(2 * minute) }],
    ["failed", "failed", accounts.owner, { error_message: words, completed_at: ago(minute) }],
    ["ofStranger", "completed", accounts.stranger, { result: "null", completed_at: ago(minute) }],
    ["ofNobody", "queued", null, {}],
  ] as const)
    await insert(db, "settlement_payout_reconciliation_jobs", {
      job_id: id("job", jobs[name]),
      job_kind: "payout-reconciliation",
      status,
      payload: JSON.stringify(account === null ? {} : { accountId: account }),
      // Nothing takes it.
      next_eligible_at: ago(-365 * day),
      created_at: ago(3 * minute),
      updated_at: ago(minute),
      ...change,
    });
}

/** Accounts whose payouts somebody has decided about, by what is known of it. */
export const held = { placed: 101, released: 102, migrated: 103, odd: 104 } as const;
/** How many events Settlement has itself. */
export const decided = 6;

async function seedHolds(db: PgTransactionalPool) {
  const store = createPostgresEventStore({ pool: db });
  const decide = (n: number, facts: readonly (readonly ["placed" | "released", Row])[]) =>
    store.appendToStream({
      streamId: `settlement.payout-review-hold-${id("acc", n)}`,
      expectedVersion: "no_stream",
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: id("usr", 9), forAccountId: id("acc", n) },
      } as unknown as EventStoreContext,
      events: facts.map(([kind, payload]) => ({
        eventType: `settlement.payout-review-hold.${kind}`,
        payload: { accountId: id("acc", n), ...payload },
      })),
    });
  const placed = { reason: words, source: "operator", sourceReference: null };
  await decide(held.placed, [["placed", placed]]);
  await decide(held.released, [
    ["placed", { ...placed, source: "risk-alert", sourceReference: "alert-1" }],
    ["released", placed],
  ]);
  await decide(held.migrated, [["placed", { ...placed, source: "badge-migration" }]]);
  await decide(held.odd, [
    ["placed", { reason: 5, source: "elsewhere", sourceReference: ["x"] }],
    ["placed", { source: "badge-migration", sourceReference: "" }],
  ]);
}

/** Events for a read to wait for. */
async function seedEvents(pool: PgTransactionalPool, source: string) {
  await createPostgresEventStore({ pool }).appendToStream({
    streamId: `${source}.parity-${id("ord", 1)}`,
    expectedVersion: "no_stream",
    context: {
      tenantId: "tnt_identity",
      audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
    } as unknown as EventStoreContext,
    events: Array.from({ length: noted }, (_, n) => ({ eventType: `${source}.parity.noted`, payload: { n } })),
  });
}
