import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import type { Subscribed } from "./freshness";
import { decided, held, jobs, noted, payouts as paid } from "./settlement-fixtures";
import { hold, job, payout } from "./settlement-reads";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** Runs one statement on the settlement database of both sides. */
const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "settlement").query(sql, [...values]);
};
const written = async ({ databases }: Bench, table: string, row: Row) => {
  for (const side of sides) await insert(databases.on(side, "settlement"), table, row);
};

/** An account that has everything it needs to be paid, once it has a wallet. */
const ready: Row = {
  account_id: accounts.recovery,
  status: "ready",
  missing_requirements: "[]",
  advisory_requirements: "[]",
  provider_reference: "acct_parity_1",
  contact_email: "seller-contact@example.test",
  onboarding_status: "complete",
  transfer_capability_status: "active",
  payout_capability_status: "active",
  payout_destination_status: "ready",
  payout_destination_fingerprint: "fingerprint",
  payout_destination_changed_at: ago(day),
  payout_account_dashboard: "express",
  losses_collector: "application",
  fees_collector: "application",
  requirements_collector: "stripe",
  updated_at: ago(hour),
};

/** The setup of one account through every state, on the pages that tell of it. */
export async function setup(bench: Bench) {
  const { compare, at } = bench;
  const told = async (name: string) => {
    for (const path of ["/payout-readiness", "/payout-setup/progress", "/account-status", "/payouts"])
      await compare.same(`${path}: ${name}`, 200, at(path, "recovery"));
  };
  const wallet = async (balance: string, change: Row = {}) => {
    await everywhere(bench, "DELETE FROM settlement_wallet_pages WHERE account_id = $1", [accounts.recovery]);
    await written(bench, "settlement_wallet_pages", {
      account_id: accounts.recovery,
      currency_code: "usd",
      pending_balance_amount: "0.00",
      available_balance_amount: balance,
      total_credited_amount: "50.00",
      total_debited_amount: "0.00",
      opened_at: ago(day),
      updated_at: ago(day),
      ...change,
    });
  };
  const shaped = async (name: string, change: Row = {}) => {
    await everywhere(bench, "DELETE FROM settlement_payout_readiness_pages WHERE account_id = $1", [accounts.recovery]);
    await written(bench, "settlement_payout_readiness_pages", { ...ready, ...change });
    await told(name);
  };
  const may = async (name: string, expected: boolean) => {
    const { native } = await compare.same(name, 200, at("/payouts", "recovery"));
    const { can_request } = native.json<Readonly<{ availability: Readonly<{ can_request: boolean }> }>>().availability;
    compare.note(name, can_request === expected ? null : `can_request is ${can_request}`);
  };

  await told("no wallet and no setup");
  await wallet("50.00");
  await told("a wallet and no setup");
  await shaped("all is well");
  await may("all is well", true);
  await wallet("0.00");
  await told("nothing in the wallet");
  await wallet("-1.00", { negative_balance_status: "negative", negative_balance_started_at: ago(day) });
  await told("less than nothing in the wallet");
  await may("less than nothing in the wallet", false);
  await wallet("50.00", { negative_balance_status: "collections" });
  await told("in collections with money in the wallet");
  await wallet("50.00");

  for (const [name, age] of [
    ["23 hours", 23 * hour],
    ["25 hours", 25 * hour],
    ["29 days", 29 * day],
    ["31 days", 31 * day],
  ] as const)
    await shaped(`checked ${name} ago`, { updated_at: ago(age) });
  await shaped("no provider account", { provider_reference: null });
  await shaped("an empty provider account", { provider_reference: "" });
  for (const status of ["not-started", "pending", "ready", "restricted", "nonsense", ""])
    for (const onboarding_status of ["not-started", "pending", "complete", "nonsense"])
      await shaped(`${status} and ${onboarding_status}`, { status, onboarding_status });
  for (const state of ["inactive", "pending", "missing", "nonsense"])
    await shaped(`every part is ${state}`, {
      status: "pending",
      transfer_capability_status: state,
      payout_capability_status: state,
      payout_destination_status: state,
      payout_account_dashboard: state,
      losses_collector: state,
      fees_collector: state,
      requirements_collector: state,
    });
  for (const disabled_reason of [
    "",
    "requirements.PAST_DUE",
    "under_review",
    "requirements.pending_verification",
    "rejected.fraud",
    "platform_paused",
    "Inactivity",
    "else",
  ])
    await shaped(`restricted for ${disabled_reason}`, {
      status: "restricted",
      disabled_reason,
      requirements_deadline: ago(-3 * day),
    });
  for (const [name, requirements] of [
    [
      "one of each group",
      ["external_account", "PERSON.id_number", "tos_acceptance.date", "provider_fees_posture", "x"],
    ],
    ["the same one twice", ["external_account", " external_account ", "bank", "payout"]],
    ["the platform's only", ["provider_losses_posture", "provider_fees_posture"]],
    ["nothing but spaces", [" ", ""]],
    ["what is no text", [5, null, ["bank"], { url: 1 }, "url"]],
    ["no list", { "0": "bank" }],
    ["a text", "bank"],
    ["nothing", null],
    ["other letters", ["\u0130dentity", "TOS\u00a0", "\u00a0provider_x_posture", "\ufb01le", "business_profile.mcc"]],
  ] as const)
    for (const status of ["pending", "ready"])
      await shaped(`${status} and missing ${name}`, {
        status,
        missing_requirements: JSON.stringify(requirements),
        advisory_requirements: JSON.stringify(requirements),
      });
}

/** Stored data that cannot be read. The two servers use different statuses for it. */
async function unreadable({ compare }: Bench, name: string, ask: Ask) {
  await compare.alone(name, "typescript", ask, "front", 400);
  await compare.alone(name, "native", ask, "front", 500);
}

/** What may be asked for goes by the wallet, by what is held of it and by the bounds in force. */
export async function quickAmounts(bench: Bench) {
  const { compare, at } = bench;
  const ask = at("/payouts/quick-amounts", "owner");
  const asked = async (name: string, full: string) => {
    const { native } = await compare.same(name, 200, ask);
    const { full_available_amount } = native.json<Readonly<{ full_available_amount: string }>>();
    compare.note(name, full_available_amount === full ? null : `is ${full_available_amount}, not ${full}`);
  };
  // Long enough for both servers to go by what was just written.
  const known = () => new Promise((resolve) => setTimeout(resolve, 1_100));
  const bounds = async (name: string, value: unknown, change: Row = {}) => {
    await written(bench, "platform_policy_documents", {
      document_id: name,
      policy_key: "settlement.payout-bounds",
      context_name: "settlement",
      schema_summary: "",
      status: "active",
      value: JSON.stringify(value),
      effective_from: ago(day),
      created_at: ago(day),
      updated_at: ago(day),
      ...change,
    });
    await known();
  };
  const unread = (name: string) => unreadable(bench, name, ask);
  const between = (minimumAmount: unknown, maximumAmount: unknown) => ({
    currencyCode: "usd",
    minimumAmount,
    maximumAmount,
  });

  // 900.10, less the 10.00 of a sale somebody asked support about and the 20.25 of it held for a
  // payment, which money added by card pays the rest of.
  await asked("the launch bounds", "869.85");
  await bounds("expired", between("1.00", "2.00"), { effective_until: ago(hour) });
  await bounds("future", between("1.00", "3.00"), { effective_from: ago(-hour) });
  await bounds("retired", between("1.00", "4.00"), { status: "superseded" });
  await bounds("other", between("1.00", "5.00"), { policy_key: "settlement.payout-fee" });
  await asked("bounds that are not in force", "869.85");
  await bounds("current", between("7", "500.5"), { effective_until: ago(-hour) });
  await asked("bounds in force", "500.50");
  await bounds("later", between(8, 600), { effective_from: ago(hour) });
  await asked("bounds that came later", "600.00");
  await bounds("updated", between("6.00", "700.00"), { effective_from: ago(hour), updated_at: ago(minute) });
  await asked("bounds that were written later", "700.00");
  for (const [name, value] of [
    ["a text", "none"],
    ["in another currency", { ...between("1.00", "2.00"), currencyCode: "eur" }],
    ["the wrong way round", between("2.00", "1.00")],
    ["without a maximum", { currencyCode: "usd", minimumAmount: "1.00" }],
  ] as const) {
    await bounds(name, value, { effective_from: ago(0), updated_at: ago(0) });
    await unread(`bounds that are ${name}`);
    await everywhere(bench, "DELETE FROM platform_policy_documents WHERE document_id = $1", [name]);
  }
  await everywhere(bench, "DELETE FROM platform_policy_documents WHERE policy_key LIKE 'settlement.payout-%'");
  await known();

  const balance = (amount: string, currency = "usd") =>
    everywhere(
      bench,
      "UPDATE settlement_wallet_pages SET available_balance_amount = $2, currency_code = $3 WHERE account_id = $1",
      [accounts.owner, amount, currency],
    );
  for (const [amount, full] of [
    ["30.25", "0.00"],
    ["30.26", "0.01"],
    ["0.00", "0.00"],
    ["-4.00", "0.00"],
    ["9999999999.99", "10000.00"],
  ] as const) {
    await balance(amount);
    await asked(`a balance of ${amount}`, full);
  }
  await balance("900.10", " USD ");
  await asked("a currency in capitals", "869.85");
  await balance("900.10", "eur");
  await unread("a wallet in euros");
  await balance("900.10");

  // The refunds of the held sale take from what is held for it, and never from what others hold.
  const refund = (n: number, amount: string) =>
    written(bench, "settlement_ledger_entry_pages", {
      ledger_entry_id: id("led", n),
      account_id: accounts.owner,
      kind: "refund",
      direction: "debit",
      amount,
      currency_code: "usd",
      funds_status: "available",
      order_id: id("ord", 7),
      posted_at: ago(hour),
      available_at: ago(hour),
      updated_at: ago(hour),
    });
  await refund(9_001, "4.00");
  await asked("a held sale refunded in part", "873.85");
  await refund(9_002, "7.00");
  await asked("a held sale refunded for more than it brought", "879.85");
  await everywhere(bench, "DELETE FROM settlement_ledger_entry_pages WHERE ledger_entry_id = ANY($1)", [
    [id("led", 9_001), id("led", 9_002)],
  ]);
  // A hold that was released withholds nothing, though its own row still says it is active.
  await written(bench, "settlement_support_hold_releases", {
    support_request_id: id("sup", 3),
    release_reason: "stripe-dispute-won",
    released_at: ago(hour),
  });
  await asked("a held sale whose hold was released", "879.85");
  await everywhere(bench, "DELETE FROM settlement_support_hold_releases WHERE support_request_id = $1", [id("sup", 3)]);
  // An operator's release ends the version of the hold they saw, and no other.
  const heldAt = (version: number) =>
    everywhere(bench, "UPDATE settlement_support_holds SET last_stream_version = $2 WHERE support_request_id = $1", [
      id("sup", 3),
      version,
    ]);
  await heldAt(4);
  await written(bench, "settlement_support_hold_operator_releases", {
    support_request_id: id("sup", 3),
    hold_stream_version: 4,
    release_reason: "The buyer confirmed the purchase.",
    released_at: ago(hour),
  });
  await asked("a held sale an operator released", "879.85");
  await heldAt(5);
  await asked("a held sale whose hold changed after an operator released it", "869.85");
  await everywhere(bench, "DELETE FROM settlement_support_hold_operator_releases", []);
}

/** What a wallet with money added by card can spend, which its own stream says. */
export async function addedFunds(bench: Bench) {
  const { compare, at, databases } = bench;
  const account = accounts.recovery;
  const stream = `settlement.wallet-${account}`;
  const when = ago(day);
  const forget = () => everywhere(bench, "DELETE FROM event_store_streams WHERE stream_id = $1", [stream]);
  const shown = (change: Row) =>
    everywhere(
      bench,
      "UPDATE settlement_wallet_pages SET available_balance_amount = $2, prepaid_balance_amount = $3 WHERE account_id = $1",
      [account, change.available ?? "50.00", change.prepaid ?? "30.00"],
    );
  type Event = readonly [kind: string, payload: JsonObject];
  const event = (kind: string, payload: JsonObject): Event => [
    `settlement.wallet.${kind}`,
    { accountId: account, ...payload },
  ];
  const funded = (fundingId: string, requestedAmount: string) =>
    event("prepaid-funded.v1", {
      fundingId,
      requestedAmount,
      feeAmount: "0.89",
      grossAmount: "10.89",
      currencyCode: "usd",
      capturedAt: when,
    });
  const posted = (ledgerEntryId: string, direction: "credit" | "debit", amount: string, more: JsonObject = {}) =>
    event("ledger-entry-posted", {
      ledgerEntryId,
      kind: direction === "credit" ? "sale" : "purchase",
      direction,
      amount,
      currencyCode: "usd",
      fundsStatus: "available",
      orderId: null,
      paymentId: null,
      payoutId: null,
      description: null,
      postedAt: when,
      ...more,
    });
  const parts = (first: string, second: string) => [
    { fundingId: "wfp_1", amount: first },
    { fundingId: "wfp_2", amount: second },
  ];
  const held = (holdId: string, amount: string, more: JsonObject = {}) =>
    event("spend-hold-placed", { holdId, paymentId: "pmt_1", amount, placedAt: when, expiresAt: null, ...more });
  const reserved = event("prepaid-refund-reserved.v1", {
    reservationId: "prr_wfp_1_wfr_1",
    fundingId: "wfp_1",
    refundId: "wfr_1",
    amount: "6.00",
    reservedAt: when,
  });
  const lost = event("prepaid-dispute-lost-recorded.v1", {
    disputeId: "dp_1",
    fundingId: "wfp_1",
    disputeAmount: "10.89",
    disputeFeeAmount: "15.00",
    currencyCode: "usd",
    recordedAt: when,
  });
  /** 50.00 earned, and 10.00 and 20.00 added. */
  const begun = [
    event("opened", { currencyCode: "usd", openedAt: when }),
    funded("wfp_1", "10.00"),
    funded("wfp_2", "20.00"),
    posted("led_earned", "credit", "50.00"),
  ];
  const written = async (events: readonly Event[]) => {
    await forget();
    for (const side of sides) {
      const store = createPostgresEventStore({ pool: databases.on(side, "settlement") });
      for (let from = 0; from < events.length; from += 200)
        await store.appendToStream({
          streamId: stream,
          expectedVersion: from === 0 ? "no_stream" : from,
          context: {
            tenantId: "tnt_identity",
            audit: { performedByUserId: id("usr", 9), forAccountId: account },
          } as unknown as EventStoreContext,
          events: events.slice(from, from + 200).map(([eventType, payload]) => ({ eventType, payload })),
        });
    }
  };
  const told = async (name: string, spendable: string) => {
    const { native } = await compare.same(`/wallet: ${name}`, 200, at("/wallet", "recovery"));
    const said = native.json<Readonly<{ spendable_balance_amount: string }>>().spendable_balance_amount;
    compare.note(name, said === spendable ? null : `is ${said}, not ${spendable}`);
    for (const path of ["/account-status", "/payouts"])
      await compare.same(`${path}: ${name}`, 200, at(path, "recovery"));
  };

  await shown({});
  for (const [name, since, spendable] of [
    ["nothing is set aside", [], "80.00"],
    ["a hold of both", [held("wsh_1", "35.00", { prepaidPortions: parts("10.00", "20.00") })], "45.00"],
    [
      "a hold that was released",
      [
        held("wsh_1", "35.00", { prepaidPortions: parts("10.00", "20.00") }),
        event("spend-hold-released", {
          holdId: "wsh_1",
          paymentId: "pmt_1",
          amount: "35.00",
          reason: "payment-captured",
          releasedAt: when,
        }),
      ],
      "80.00",
    ],
    ["a hold of what was earned", [held("wsh_2", "12.34")], "67.66"],
    ["a refund to the card", [reserved], "74.00"],
    ["a lost dispute", [lost], "70.00"],
    ["both", [reserved, lost], "70.00"],
    [
      "money that was spent",
      [posted("led_spend", "debit", "12.00", { prepaidPortions: parts("10.00", "2.00") })],
      "68.00",
    ],
    ["money owed", [posted("led_out", "debit", "60.00")], "20.00"],
    ["more owed than was added", [posted("led_out", "debit", "90.00")], "0.00"],
    ["a long history", Array.from({ length: 1_100 }, (_, n) => posted(`led_small_${n}`, "credit", "0.01")), "91.00"],
  ] as const satisfies readonly (readonly [string, readonly Event[], string])[]) {
    await written([...begun, ...since]);
    await told(name, spendable);
  }
  // Only a wallet that holds some asks its stream, and it says the rest as the page does.
  await shown({ prepaid: "0.00", available: "-3.00" });
  await told("none is left", "-3.00");
  await shown({});
  await written([...begun, event("nobody-knows", {})]);
  for (const path of ["/wallet", "/account-status"])
    await compare.same(`${path}: a history nobody can read`, 500, at(path, "recovery"));
  await forget();
  await told("no history", "0.00");
  await shown({ prepaid: "0.00" });
}

const ofPayouts: Subscribed = ["settlement-payout-projection", 1];
const ofSetup: Subscribed = ["settlement-payout-readiness-projection", 1];
const ofEither: readonly Subscribed[] = [
  ["settlement-support-hold-projection", 1],
  ["settlement-account-risk-source-projection", 1],
];
/** What follows Settlement's own events besides the two above, and what follows those of Payments. */
const rest: readonly Subscribed[] = [
  ["settlement-wallet-projection", 1],
  ["settlement-protection-coverage-projection", 1],
  ["settlement-payout-transactional-email-projection", 1],
  ["platform-policy-document-projection", 1],
  ["settlement-support-hold-release-projection", 2],
  ...ofEither,
];
const ofPayments: readonly Subscribed[] = [
  ["settlement-payment-input-projection", 3],
  ["settlement-wallet-funding-source-projection", 1],
  ["settlement-support-hold-release-projection", 1],
  ...ofEither,
];

/** A read that names what was just stored waits for the projections it is made of. */
export async function readAfterWrite(bench: Bench) {
  const { compare } = bench;
  const applied = (source: string, position: number, projections: readonly Subscribed[]) =>
    fresh.applied(bench, "settlement", source, position, projections);
  const after = (path: string, sources: Readonly<Record<string, number>>, caller?: CallerName) =>
    fresh.after(bench, path, sources, caller);
  const [aPayout, aSetup, aWallet] = [payout(paid.busy), "/payout-readiness", "/wallet"];

  for (const path of [aPayout, aSetup, aWallet])
    await compare.same(`${path} before it began`, 503, after(path, { settlement: decided }));
  await applied("settlement", decided - 1, [ofPayouts]);
  await compare.same("the payouts are one event behind", 503, after(aPayout, { settlement: decided }));
  await compare.same("up to the event before", 200, after(aPayout, { settlement: decided - 1 }));
  await applied("settlement", decided, [ofPayouts]);
  for (const [caller, path] of [
    ["owner", aPayout],
    ["owner", "/payouts/quick-amounts"],
    ["platform admin", "/payouts/reconciliation"],
    ["platform admin", "/payouts/provider-idempotency"],
  ] as const)
    await compare.same(`${path} waits for payouts only`, 200, after(path, { settlement: decided }, caller));
  await compare.same("a setup waits for its own", 503, after(aSetup, { settlement: decided }));
  await applied("settlement", decided, [ofSetup]);
  await compare.same("a setup when it is there", 200, after(aSetup, { settlement: decided }));
  await compare.same("a wallet waits for the rest", 503, after(aWallet, { settlement: decided }));
  await applied("settlement", decided, rest);

  for (const [caller, path] of [
    ["owner", aWallet],
    ["owner", "/account-status"],
    ["owner", "/wallet/entries"],
    ["owner", "/payouts"],
    ["owner", "/payout-setup/progress"],
    ["owner", `${aPayout}/timeline`],
    ["platform admin", "/payouts/reconciliation/runs"],
    ["platform admin", job(jobs.completed)],
    ["platform admin", hold(held.placed)],
    ["platform admin", "/wallet-adjustments"],
    ["platform admin", "/wallet-adjustments/reconciliation"],
  ] as const) {
    await compare.same(`${path} when all is there`, 200, after(path, { settlement: decided }, caller));
    await compare.same(`${path} after a payment`, 503, after(path, { payments: 1 }, caller));
  }
  await compare.same("a payout does not wait for a payment", 200, after(aPayout, { payments: 1 }));
  await applied("payments", noted - 1, ofPayments);
  await compare.same("one payment behind", 503, after(aWallet, { payments: noted }));
  await applied("payments", noted, ofPayments);
  await compare.same("the payment is there", 200, after(aWallet, { payments: noted, settlement: decided }));
  // Only the workers know whether the projection that reads them runs.
  await compare.same("nothing waits for a shipment", 200, after(aWallet, { fulfillment: noted }));
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  for (const [name, status, ask] of [
    ["the platform's balance", 200, at("/payouts/platform-balance-forecast", "platform admin")],
    ["the platform's balance for a seller", 403, at("/payouts/platform-balance-forecast", "owner")],
    ["the health of money", 200, at("/money-health", "platform admin")],
    ["the health of the provider", 200, at("/provider-health", "platform admin")],
    ["the payout bounds", 200, at("/payout-bounds-policy", "platform admin")],
    ["the clearance policy", 200, at("/clearance-policy", "platform admin")],
    ["a proof credit nobody asked for", 200, at(`/wallet/staging-proof-credits/${accounts.owner}`, "platform admin")],
    ["a payout looked at first", 200, at("/payouts/preview", "owner", { body: { amount: "10.00" } })],
    ["a path with a slash at its end", 404, at("/wallet/", "owner")],
    ["no such path", 404, at("/nothing", "owner")],
    ["an escape a path does not need", 404, at("/wallet/adjustments/W%41-0", "owner")],
    ["a method the path does not have", 404, at("/wallet", "owner", { method: "DELETE" })],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "GET /api/settlement/wallet" });
  await compare.same("handed back", 200, at("/wallet", "owner"), relay);
  await compare.same("not handed back", 200, at("/wallet/entries", "owner"));
  await bench.restart();
}

/** Nothing has been written, and nothing private is in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts }: Bench) {
  for (const [table, key] of [
    ["settlement_wallet_pages", "account_id"],
    ["settlement_ledger_entry_pages", "ledger_entry_id"],
    ["settlement_wallet_adjustment_pages", "adjustment_id"],
    ["settlement_payout_pages", "payout_id"],
    ["settlement_payout_readiness_pages", "account_id"],
    ["settlement_provider_idempotency_keys", "operation_key"],
    ["settlement_provider_operations", "operation_key"],
    ["settlement_reconciliation_runs", "reconciliation_run_id"],
    ["settlement_payout_reconciliation_jobs", "job_id"],
    ["event_store_events", "event_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, "settlement");
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text, told] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/settlement/payouts/{id}/timeline"],
  ] as const) {
    compare.note(name, text.includes(told) ? null : `do not hold ${told}`);
    for (const secret of fixture.secrets)
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}
