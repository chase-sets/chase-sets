import type { WalletEvent } from "../domain/domain";

/**
 * Wallet histories as they are stored. They are written out rather than produced by today's commands, so a
 * change to a command cannot rewrite the past they stand for.
 */

export const WALLET_ACCOUNT_ID = "acc_wallet_history";

/** Fails to compile until a new event type is listed here; the test then requires it in the history below. */
export const EVERY_WALLET_EVENT_TYPE = {
  "settlement.wallet.opened": true,
  "settlement.wallet.staging-proof-credit-posted": true,
  "settlement.wallet.ledger-entry-posted": true,
  "settlement.wallet.ledger-entry-available-recorded": true,
  "settlement.wallet.negative-balance-entered": true,
  "settlement.wallet.negative-balance-collections-opened": true,
  "settlement.wallet.negative-balance-recovered": true,
  "settlement.wallet.spend-hold-placed": true,
  "settlement.wallet.spend-hold-released": true,
  "settlement.wallet.spend-hold-retired.v1": true,
  "settlement.wallet.spend-hold-expiry-set.v1": true,
} satisfies Record<WalletEvent["type"], true>;

const accountId = WALLET_ACCOUNT_ID;

function posted(entry: Readonly<Record<string, unknown>>) {
  return {
    type: "settlement.wallet.ledger-entry-posted",
    data: {
      accountId,
      currencyCode: "usd",
      fundsStatus: "available",
      orderId: null,
      paymentId: null,
      payoutId: null,
      description: null,
      ...entry,
    },
  };
}

/** One wallet that has seen every event type. */
export const COMPLETE_WALLET_HISTORY = [
  {
    type: "settlement.wallet.opened",
    data: { accountId, currencyCode: "usd", openedAt: "2026-03-01T00:00:00.000Z" },
  },
  posted({
    ledgerEntryId: "led_26cf018bddc11aad1ec655c79c",
    kind: "adjustment",
    direction: "credit",
    amount: "25.00",
    description: "staging-operator-proof",
    postedAt: "2026-03-01T00:01:00.000Z",
  }),
  {
    type: "settlement.wallet.staging-proof-credit-posted",
    data: {
      actorUserId: "usr_wallet_history",
      accountId,
      environment: "staging",
      proof: "7806-ac6",
      amount: "25.00",
      currencyCode: "usd",
      cap: "25.00",
      policyDocumentId: "settlement-staging-proof-credit-7806-ac6",
      policyVersion: 2,
      recentlyAuthenticated: true,
      authenticatedAt: "2026-03-01T00:00:30.000Z",
      recentAuthMaxAgeMinutes: 15,
      reason: "staging-operator-proof",
      ruling: "https://github.com/chase-sets/chase-sets/issues/7806#issuecomment-6041721954",
      postedAt: "2026-03-01T00:01:00.000Z",
      ledgerEntryId: "led_26cf018bddc11aad1ec655c79c",
    },
  },
  posted({
    ledgerEntryId: "led_sale_pay_1_ord_1",
    kind: "sale",
    direction: "credit",
    amount: "40.10",
    fundsStatus: "pending",
    orderId: "ord_1",
    paymentId: "pay_1",
    description: "Item sale proceeds for order ord_1",
    postedAt: "2026-03-02T00:00:00.000Z",
  }),
  posted({
    ledgerEntryId: "led_shipping_allowance_pay_1_ord_1",
    kind: "rebate",
    direction: "credit",
    amount: "3.05",
    fundsStatus: "pending",
    orderId: "ord_1",
    paymentId: "pay_1",
    description: "Shipping allowance for order ord_1",
    postedAt: "2026-03-02T00:00:00.000Z",
  }),
  {
    type: "settlement.wallet.ledger-entry-available-recorded",
    data: {
      accountId,
      ledgerEntryId: "led_sale_pay_1_ord_1",
      amount: "40.10",
      availableAt: "2026-03-05T00:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-placed",
    data: {
      accountId,
      holdId: "hold_balance_credit_pay_2",
      paymentId: "pay_2",
      amount: "10.00",
      currencyCode: "usd",
      placedAt: "2026-03-06T00:00:00.000Z",
      expiresAt: null,
    },
  },
  {
    type: "settlement.wallet.spend-hold-expiry-set.v1",
    data: {
      accountId,
      holdId: "hold_balance_credit_pay_2",
      expiresAt: "2026-03-09T00:00:00.000Z",
      setAt: "2026-03-06T01:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-placed",
    data: {
      accountId,
      holdId: "hold_channel_label_1",
      paymentId: null,
      amount: "5.25",
      currencyCode: "usd",
      placedAt: "2026-03-06T02:00:00.000Z",
      expiresAt: "2026-03-06T03:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-released",
    data: {
      accountId,
      holdId: "hold_channel_label_1",
      paymentId: null,
      amount: "5.25",
      reason: "expired",
      releasedAt: "2026-03-06T04:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-released",
    data: {
      accountId,
      holdId: "hold_balance_credit_pay_2",
      paymentId: "pay_2",
      amount: "10.00",
      reason: "payment-captured",
      releasedAt: "2026-03-06T05:00:00.000Z",
    },
  },
  posted({
    ledgerEntryId: "led_balance_credit_pay_2",
    kind: "platform-purchase",
    direction: "debit",
    amount: "10.00",
    paymentId: "pay_2",
    postedAt: "2026-03-06T05:00:00.000Z",
  }),
  posted({
    ledgerEntryId: "led_payout_pyo_1",
    kind: "payout",
    direction: "debit",
    amount: "50.00",
    payoutId: "pyo_1",
    postedAt: "2026-03-07T00:00:00.000Z",
  }),
  posted({
    ledgerEntryId: "led_refund_pay_1_ord_1",
    kind: "refund",
    direction: "debit",
    amount: "40.10",
    orderId: "ord_1",
    paymentId: "pay_1",
    postedAt: "2026-03-08T00:00:00.000Z",
  }),
  {
    type: "settlement.wallet.negative-balance-entered",
    data: { accountId, balanceAmount: "-35.00", enteredAt: "2026-03-08T00:00:00.000Z" },
  },
  {
    type: "settlement.wallet.negative-balance-collections-opened",
    data: {
      accountId,
      balanceAmount: "-35.00",
      negativeSince: "2026-03-08T00:00:00.000Z",
      thresholdAmount: "25.00",
      gracePeriodDays: 14,
      openedAt: "2026-03-22T00:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-retired.v1",
    data: {
      accountId,
      holdId: "hold_balance_credit_pay_3",
      paymentId: "pay_3",
      currencyCode: "usd",
      reason: "payment-cancelled",
      retiredAt: "2026-03-23T00:00:00.000Z",
    },
  },
  // One sale credit split in two: part repays the negative balance, the rest waits to clear.
  posted({
    ledgerEntryId: "led_sale_pay_4_ord_4_pending",
    kind: "sale",
    direction: "credit",
    amount: "15.00",
    fundsStatus: "pending",
    orderId: "ord_4",
    paymentId: "pay_4",
    description: "Item sale proceeds for order ord_4",
    postedAt: "2026-03-24T00:00:00.000Z",
  }),
  posted({
    ledgerEntryId: "led_sale_pay_4_ord_4",
    kind: "sale",
    direction: "credit",
    amount: "35.00",
    orderId: "ord_4",
    paymentId: "pay_4",
    description: "Negative balance offset from item sale proceeds for order ord_4",
    postedAt: "2026-03-24T00:00:00.000Z",
  }),
  {
    type: "settlement.wallet.negative-balance-recovered",
    data: { accountId, balanceAmount: "0.00", recoveredAt: "2026-03-24T00:00:00.000Z" },
  },
  posted({
    ledgerEntryId: "led_payout_reversal_pyo_1",
    kind: "payout-reversal",
    direction: "credit",
    amount: "50.00",
    payoutId: "pyo_1",
    postedAt: "2026-03-25T00:00:00.000Z",
  }),
] as unknown as readonly WalletEvent[];

/**
 * A wallet from before negative balances, spend holds and proof credits had events of their own: it went
 * below zero and back with ledger entries only, so its standing never left good.
 */
export const EARLY_WALLET_HISTORY = [
  {
    type: "settlement.wallet.opened",
    data: { accountId, currencyCode: "usd", openedAt: "2026-01-01T00:00:00.000Z" },
  },
  posted({
    ledgerEntryId: "led_early_sale",
    kind: "sale",
    direction: "credit",
    amount: "12.00",
    fundsStatus: "pending",
    orderId: "ord_early",
    paymentId: "pay_early",
    postedAt: "2026-01-02T00:00:00.000Z",
  }),
  {
    type: "settlement.wallet.ledger-entry-available-recorded",
    data: { accountId, ledgerEntryId: "led_early_sale", amount: "12.00", availableAt: "2026-01-04T00:00:00.000Z" },
  },
  posted({
    ledgerEntryId: "led_early_payout",
    kind: "payout",
    direction: "debit",
    amount: "12.00",
    payoutId: "pyo_early",
    postedAt: "2026-01-05T00:00:00.000Z",
  }),
  posted({
    ledgerEntryId: "led_early_refund",
    kind: "refund",
    direction: "debit",
    amount: "12.00",
    orderId: "ord_early",
    paymentId: "pay_early",
    postedAt: "2026-01-06T00:00:00.000Z",
  }),
  posted({
    ledgerEntryId: "led_early_adjustment",
    kind: "adjustment",
    direction: "credit",
    amount: "20.00",
    description: "Goodwill",
    postedAt: "2026-01-07T00:00:00.000Z",
  }),
] as unknown as readonly WalletEvent[];
