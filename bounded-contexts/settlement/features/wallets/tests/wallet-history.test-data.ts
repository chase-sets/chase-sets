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
  "settlement.wallet.prepaid-funded.v1": true,
  "settlement.wallet.prepaid-refund-reserved.v1": true,
  "settlement.wallet.prepaid-refund-committed.v1": true,
  "settlement.wallet.prepaid-refund-failure-credited.v1": true,
  "settlement.wallet.prepaid-refund-released.v1": true,
  "settlement.wallet.prepaid-refund-exception-recorded.v1": true,
  "settlement.wallet.prepaid-dispute-lost-recorded.v1": true,
  "settlement.wallet.prepaid-clawed-back.v1": true,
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

const proofCreditPosted = {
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
};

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
  proofCreditPosted,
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
  // Money added by card, kept in one lot per funding; the wallet also has 50.00 of earnings by now.
  // A purchase of 35.00 reserves both lots and 5.00 of earnings and is charged; 12.00 of it later comes
  // back to the lots it left. A label and a plain debit then spend the older lot.
  // One card refund is reserved and paid, one is reserved and fails, one arrives with no reservation.
  // A lost dispute waits for the purchase that has reserved its lot, then takes what the lots still hold,
  // the rest from earnings, and its fee. A second one finds the lots empty and takes the wallet below zero.
  {
    type: "settlement.wallet.prepaid-funded.v1",
    data: {
      accountId,
      fundingId: "wfp_1",
      ledgerEntryId: "led_wallet_funding_wfp_1",
      requestedAmount: "10.00",
      feeAmount: "0.59",
      grossAmount: "10.59",
      currencyCode: "usd",
      capturedAt: "2026-04-01T00:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-funded.v1",
    data: {
      accountId,
      fundingId: "wfp_2",
      ledgerEntryId: "led_wallet_funding_wfp_2",
      requestedAmount: "20.00",
      feeAmount: "0.88",
      grossAmount: "20.88",
      currencyCode: "usd",
      capturedAt: "2026-04-01T01:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-placed",
    data: {
      accountId,
      holdId: "hold_balance_credit_pay_5",
      paymentId: "pay_5",
      amount: "35.00",
      currencyCode: "usd",
      placedAt: "2026-04-02T00:00:00.000Z",
      expiresAt: null,
      prepaidPortions: [
        { fundingId: "wfp_1", amount: "10.00" },
        { fundingId: "wfp_2", amount: "20.00" },
      ],
    },
  },
  posted({
    ledgerEntryId: "led_balance_credit_pay_5",
    kind: "platform-purchase",
    direction: "debit",
    amount: "35.00",
    paymentId: "pay_5",
    postedAt: "2026-04-02T01:00:00.000Z",
    prepaidPortions: [
      { fundingId: "wfp_1", amount: "10.00" },
      { fundingId: "wfp_2", amount: "20.00" },
    ],
    spendHoldId: "hold_balance_credit_pay_5",
  }),
  {
    type: "settlement.wallet.spend-hold-released",
    data: {
      accountId,
      holdId: "hold_balance_credit_pay_5",
      paymentId: "pay_5",
      amount: "35.00",
      reason: "payment-captured",
      releasedAt: "2026-04-02T01:00:00.000Z",
    },
  },
  posted({
    ledgerEntryId: "led_balance_credit_refund_pay_5_rfd_1",
    kind: "platform-purchase",
    direction: "credit",
    amount: "12.00",
    paymentId: "pay_5",
    postedAt: "2026-04-03T00:00:00.000Z",
    prepaidPortions: [
      { fundingId: "wfp_1", amount: "10.00" },
      { fundingId: "wfp_2", amount: "2.00" },
    ],
    refundOfLedgerEntryId: "led_balance_credit_pay_5",
  }),
  {
    type: "settlement.wallet.spend-hold-placed",
    data: {
      accountId,
      holdId: "hold_channel_label_2",
      paymentId: null,
      amount: "4.50",
      currencyCode: "usd",
      placedAt: "2026-04-04T00:00:00.000Z",
      expiresAt: "2026-04-04T01:00:00.000Z",
      prepaidPortions: [{ fundingId: "wfp_1", amount: "4.50" }],
    },
  },
  {
    type: "settlement.wallet.spend-hold-released",
    data: {
      accountId,
      holdId: "hold_channel_label_2",
      paymentId: null,
      amount: "4.50",
      reason: "channel-label-purchased",
      releasedAt: "2026-04-04T00:10:00.000Z",
    },
  },
  posted({
    ledgerEntryId: "led_channel_label_2",
    kind: "platform-purchase",
    direction: "debit",
    amount: "4.50",
    description: "Shipping label",
    postedAt: "2026-04-04T00:10:00.000Z",
    prepaidPortions: [{ fundingId: "wfp_1", amount: "4.50" }],
  }),
  posted({
    ledgerEntryId: "led_wallet_spend_1",
    kind: "platform-purchase",
    direction: "debit",
    amount: "1.00",
    postedAt: "2026-04-04T12:00:00.000Z",
    prepaidPortions: [{ fundingId: "wfp_1", amount: "1.00" }],
  }),
  {
    type: "settlement.wallet.prepaid-refund-reserved.v1",
    data: {
      accountId,
      reservationId: "prr_wfp_2_wfr_1",
      fundingId: "wfp_2",
      refundId: "wfr_1",
      amount: "1.50",
      currencyCode: "usd",
      reservedAt: "2026-04-05T00:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-refund-committed.v1",
    data: {
      accountId,
      reservationId: "prr_wfp_2_wfr_1",
      fundingId: "wfp_2",
      refundId: "wfr_1",
      ledgerEntryId: "led_wallet_funding_refund_wfp_2_wfr_1",
      amount: "1.50",
      currencyCode: "usd",
      factId: "evt_refund_1",
      committedAt: "2026-04-05T00:05:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-refund-reserved.v1",
    data: {
      accountId,
      reservationId: "prr_wfp_2_wfr_2",
      fundingId: "wfp_2",
      refundId: "wfr_2",
      amount: "0.50",
      currencyCode: "usd",
      reservedAt: "2026-04-06T00:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-refund-released.v1",
    data: {
      accountId,
      reservationId: "prr_wfp_2_wfr_2",
      fundingId: "wfp_2",
      refundId: "wfr_2",
      amount: "0.50",
      processorStatus: "failed",
      evidenceId: "evt_refund_2_failed",
      releasedAt: "2026-04-06T00:05:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-refund-exception-recorded.v1",
    data: {
      accountId,
      reservationId: "wfr_res_unknown",
      fundingId: "wfp_2",
      refundId: "wfr_3",
      amount: "2.00",
      factId: "evt_refund_3",
      reason: "reservation-missing",
      recordedAt: "2026-04-07T00:00:00.000Z",
    },
  },
  // A refund that was paid and then failed: its money is back in its lot.
  {
    type: "settlement.wallet.prepaid-refund-reserved.v1",
    data: {
      accountId,
      reservationId: "prr_wfp_2_wfr_4",
      fundingId: "wfp_2",
      refundId: "wfr_4",
      amount: "0.25",
      currencyCode: "usd",
      reservedAt: "2026-04-07T06:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-refund-committed.v1",
    data: {
      accountId,
      reservationId: "prr_wfp_2_wfr_4",
      fundingId: "wfp_2",
      refundId: "wfr_4",
      ledgerEntryId: "led_wallet_funding_refund_wfp_2_wfr_4",
      amount: "0.25",
      currencyCode: "usd",
      factId: "evt_refund_4",
      processorRefundReference: "re_4",
      committedAt: "2026-04-07T06:05:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-refund-failure-credited.v1",
    data: {
      accountId,
      reservationId: "prr_wfp_2_wfr_4",
      fundingId: "wfp_2",
      refundId: "wfr_4",
      ledgerEntryId: "led_wallet_funding_refund_failure_wfp_2_wfr_4",
      amount: "0.25",
      currencyCode: "usd",
      processorRefundReference: "re_4",
      failureReason: "declined",
      failureBalanceTransactionReference: "txn_4",
      factId: "evt_refund_4_failed",
      creditedAt: "2026-04-07T12:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-placed",
    data: {
      accountId,
      holdId: "hold_balance_credit_pay_6",
      paymentId: "pay_6",
      amount: "6.00",
      currencyCode: "usd",
      placedAt: "2026-04-08T00:00:00.000Z",
      expiresAt: null,
      prepaidPortions: [
        { fundingId: "wfp_1", amount: "4.50" },
        { fundingId: "wfp_2", amount: "0.50" },
      ],
    },
  },
  {
    type: "settlement.wallet.prepaid-dispute-lost-recorded.v1",
    data: {
      accountId,
      disputeId: "dp_1",
      fundingId: "wfp_1",
      disputeAmount: "10.59",
      disputeFeeAmount: "15.00",
      currencyCode: "usd",
      recordedAt: "2026-04-09T00:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-released",
    data: {
      accountId,
      holdId: "hold_balance_credit_pay_6",
      paymentId: "pay_6",
      amount: "6.00",
      reason: "payment-cancelled",
      releasedAt: "2026-04-10T00:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-clawed-back.v1",
    data: {
      accountId,
      disputeId: "dp_1",
      fundingId: "wfp_1",
      ledgerEntryId: "led_wallet_funding_clawback_dp_1",
      disputeAmount: "10.59",
      disputeFeeAmount: "15.00",
      prepaidPortions: [
        { fundingId: "wfp_1", amount: "4.50" },
        { fundingId: "wfp_2", amount: "0.50" },
      ],
      availableAmount: "5.59",
      currencyCode: "usd",
      appliedAt: "2026-04-10T00:00:00.000Z",
    },
  },
  posted({
    ledgerEntryId: "led_wallet_funding_clawback_dp_1_available",
    kind: "wallet-funding-clawback",
    direction: "debit",
    amount: "5.59",
    description: "Lost card dispute on added funds wfp_1",
    postedAt: "2026-04-10T00:00:00.000Z",
  }),
  posted({
    ledgerEntryId: "led_wallet_funding_dispute_fee_dp_1",
    kind: "fee",
    direction: "debit",
    amount: "15.00",
    description: "Card dispute fee for added funds wfp_1",
    postedAt: "2026-04-10T00:00:00.000Z",
  }),
  {
    type: "settlement.wallet.prepaid-dispute-lost-recorded.v1",
    data: {
      accountId,
      disputeId: "dp_2",
      fundingId: "wfp_2",
      disputeAmount: "20.88",
      disputeFeeAmount: "15.00",
      currencyCode: "usd",
      recordedAt: "2026-04-11T00:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-clawed-back.v1",
    data: {
      accountId,
      disputeId: "dp_2",
      fundingId: "wfp_2",
      ledgerEntryId: "led_wallet_funding_clawback_dp_2",
      disputeAmount: "20.88",
      disputeFeeAmount: "15.00",
      prepaidPortions: [],
      availableAmount: "20.88",
      currencyCode: "usd",
      appliedAt: "2026-04-11T00:00:00.000Z",
    },
  },
  posted({
    ledgerEntryId: "led_wallet_funding_clawback_dp_2_available",
    kind: "wallet-funding-clawback",
    direction: "debit",
    amount: "20.88",
    description: "Lost card dispute on added funds wfp_2",
    postedAt: "2026-04-11T00:00:00.000Z",
  }),
  posted({
    ledgerEntryId: "led_wallet_funding_dispute_fee_dp_2",
    kind: "fee",
    direction: "debit",
    amount: "15.00",
    description: "Card dispute fee for added funds wfp_2",
    postedAt: "2026-04-11T00:00:00.000Z",
  }),
  {
    type: "settlement.wallet.negative-balance-entered",
    data: { accountId, balanceAmount: "-11.47", enteredAt: "2026-04-11T00:00:00.000Z" },
  },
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

/** A sale refunded in part while it was pending: the refund is pending too, and both clear together. */
export const PENDING_REFUND_WALLET_HISTORY = [
  {
    type: "settlement.wallet.opened",
    data: { accountId, currencyCode: "usd", openedAt: "2026-05-01T00:00:00.000Z" },
  },
  posted({
    ledgerEntryId: "led_sale_pay_part_ord_part",
    kind: "sale",
    direction: "credit",
    amount: "10.04",
    fundsStatus: "pending",
    orderId: "ord_part",
    paymentId: "pay_part",
    postedAt: "2026-05-02T00:00:00.000Z",
  }),
  posted({
    ledgerEntryId: "led_refund_pay_part_ord_part_4",
    kind: "refund",
    direction: "debit",
    amount: "3.00",
    fundsStatus: "pending",
    orderId: "ord_part",
    paymentId: "pay_part",
    postedAt: "2026-05-03T00:00:00.000Z",
  }),
  {
    type: "settlement.wallet.ledger-entry-available-recorded",
    data: {
      accountId,
      ledgerEntryId: "led_sale_pay_part_ord_part",
      amount: "10.04",
      availableAt: "2026-05-09T00:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.ledger-entry-available-recorded",
    data: {
      accountId,
      ledgerEntryId: "led_refund_pay_part_ord_part_4",
      amount: "3.00",
      availableAt: "2026-05-09T00:00:00.000Z",
      direction: "debit",
    },
  },
] as unknown as readonly WalletEvent[];

/**
 * Events today's commands never write in this order or this shape, though the fold gives each a result: optional
 * fields that are missing rather than null, repeated and unknown IDs, amounts that differ from the entry or hold
 * they name, a date earlier than the last one, activity before the wallet opens and a second opening. The same
 * goes for card money: a lot, hold, refund or dispute that is repeated, unknown or of another amount.
 */
export const IRREGULAR_WALLET_HISTORY = [
  // Before the wallet opens it has no currency of its own.
  {
    type: "settlement.wallet.ledger-entry-posted",
    data: {
      accountId,
      ledgerEntryId: "led_irregular_unopened",
      kind: "adjustment",
      direction: "credit",
      amount: "3.00",
      currencyCode: "usd",
      fundsStatus: "available",
      postedAt: "2026-02-01T00:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-placed",
    data: {
      accountId,
      holdId: "hold_irregular_unopened",
      amount: "1.00",
      currencyCode: "usd",
      placedAt: "2026-02-01T01:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-retired.v1",
    data: {
      accountId,
      holdId: "hold_irregular_unopened_retired",
      currencyCode: "usd",
      reason: "payment-cancelled",
      retiredAt: "2026-02-01T02:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-funded.v1",
    data: {
      accountId,
      fundingId: "wfp_irregular_unopened",
      ledgerEntryId: "led_wallet_funding_wfp_irregular_unopened",
      requestedAmount: "5.00",
      feeAmount: "0.45",
      grossAmount: "5.45",
      currencyCode: "usd",
      capturedAt: "2026-02-01T03:00:00.000Z",
    },
  },
  proofCreditPosted,
  {
    type: "settlement.wallet.opened",
    data: { accountId, currencyCode: "usd", openedAt: "2026-02-02T00:00:00.000Z" },
  },
  proofCreditPosted,
  // Pending money can leave as well as arrive.
  {
    type: "settlement.wallet.ledger-entry-posted",
    data: {
      accountId,
      ledgerEntryId: "led_irregular_pending_debit",
      kind: "refund",
      direction: "debit",
      amount: "4.00",
      currencyCode: "usd",
      fundsStatus: "pending",
      postedAt: "2026-02-03T00:00:00.000Z",
    },
  },
  posted({
    ledgerEntryId: "led_irregular_sale",
    kind: "sale",
    direction: "credit",
    amount: "30.00",
    fundsStatus: "pending",
    postedAt: "2026-02-04T00:00:00.000Z",
  }),
  // The same entry ID again, dated before the entry above.
  posted({
    ledgerEntryId: "led_irregular_sale",
    kind: "sale",
    direction: "credit",
    amount: "2.00",
    fundsStatus: "pending",
    postedAt: "2026-02-03T12:00:00.000Z",
  }),
  // The money that clears is the event's amount, once for each event, whether or not the entry is known.
  {
    type: "settlement.wallet.ledger-entry-available-recorded",
    data: {
      accountId,
      ledgerEntryId: "led_irregular_sale",
      amount: "29.50",
      availableAt: "2026-02-05T00:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.ledger-entry-available-recorded",
    data: { accountId, ledgerEntryId: "led_irregular_sale", amount: "0.50", availableAt: "2026-02-06T00:00:00.000Z" },
  },
  {
    type: "settlement.wallet.ledger-entry-available-recorded",
    data: {
      accountId,
      ledgerEntryId: "led_irregular_unknown",
      amount: "1.25",
      availableAt: "2026-02-07T00:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-placed",
    data: {
      accountId,
      holdId: "hold_irregular",
      amount: "6.00",
      currencyCode: "usd",
      placedAt: "2026-02-08T00:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-placed",
    data: {
      accountId,
      holdId: "hold_irregular",
      paymentId: "pay_irregular",
      amount: "7.00",
      currencyCode: "usd",
      placedAt: "2026-02-08T01:00:00.000Z",
      expiresAt: "2026-02-08T02:00:00.000Z",
    },
  },
  // Every release gives back its own amount, so the held total can fall below zero.
  {
    type: "settlement.wallet.spend-hold-released",
    data: {
      accountId,
      holdId: "hold_irregular",
      amount: "5.00",
      reason: "expired",
      releasedAt: "2026-02-08T03:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-released",
    data: {
      accountId,
      holdId: "hold_irregular",
      paymentId: "pay_irregular",
      amount: "5.50",
      reason: "payment-captured",
      releasedAt: "2026-02-08T04:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-released",
    data: {
      accountId,
      holdId: "hold_irregular_unknown",
      paymentId: null,
      amount: "4.00",
      reason: "expired",
      releasedAt: "2026-02-08T05:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-expiry-set.v1",
    data: {
      accountId,
      holdId: "hold_irregular",
      expiresAt: "2026-02-11T00:00:00.000Z",
      setAt: "2026-02-08T06:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-expiry-set.v1",
    data: {
      accountId,
      holdId: "hold_irregular_unknown",
      expiresAt: "2026-02-11T00:00:00.000Z",
      setAt: "2026-02-08T07:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.spend-hold-retired.v1",
    data: {
      accountId,
      holdId: "hold_irregular",
      paymentId: "pay_irregular",
      currencyCode: "usd",
      reason: "payment-cancelled",
      retiredAt: "2026-02-08T08:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.negative-balance-entered",
    data: { accountId, balanceAmount: "-1.00", enteredAt: "2026-02-09T00:00:00.000Z" },
  },
  {
    type: "settlement.wallet.negative-balance-collections-opened",
    data: {
      accountId,
      balanceAmount: "-1.00",
      negativeSince: "2026-02-08T12:00:00.000Z",
      thresholdAmount: "1.00",
      gracePeriodDays: 14,
      openedAt: "2026-02-23T00:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.negative-balance-entered",
    data: { accountId, balanceAmount: "-2.00", enteredAt: "2026-02-24T00:00:00.000Z" },
  },
  {
    type: "settlement.wallet.negative-balance-collections-opened",
    data: {
      accountId,
      balanceAmount: "-2.00",
      negativeSince: "2026-02-24T00:00:00.000Z",
      thresholdAmount: "1.00",
      gracePeriodDays: 14,
      openedAt: "2026-03-10T00:00:00.000Z",
    },
  },
  // Card money: each event does what it says, whether or not the lot, hold, refund or dispute it names is known.
  {
    type: "settlement.wallet.prepaid-funded.v1",
    data: {
      accountId,
      fundingId: "wfp_irregular",
      ledgerEntryId: "led_wallet_funding_wfp_irregular",
      requestedAmount: "8.00",
      feeAmount: "0.53",
      grossAmount: "8.53",
      currencyCode: "usd",
      capturedAt: "2026-03-10T01:00:00.000Z",
    },
  },
  // A second lot with the same funding: every portion that names it then counts in both.
  {
    type: "settlement.wallet.prepaid-funded.v1",
    data: {
      accountId,
      fundingId: "wfp_irregular",
      ledgerEntryId: "led_wallet_funding_wfp_irregular",
      requestedAmount: "2.00",
      feeAmount: "0.36",
      grossAmount: "2.36",
      currencyCode: "usd",
      capturedAt: "2026-03-10T01:30:00.000Z",
    },
  },
  // Portions larger than the hold, one of them from a lot the wallet does not have.
  {
    type: "settlement.wallet.spend-hold-placed",
    data: {
      accountId,
      holdId: "hold_irregular_prepaid",
      amount: "3.00",
      currencyCode: "usd",
      placedAt: "2026-03-10T02:00:00.000Z",
      prepaidPortions: [
        { fundingId: "wfp_irregular", amount: "2.00" },
        { fundingId: "wfp_irregular_unknown", amount: "4.00" },
      ],
    },
  },
  // A debit whose portions are larger than its amount.
  posted({
    ledgerEntryId: "led_irregular_prepaid_debit",
    kind: "platform-purchase",
    direction: "debit",
    amount: "1.00",
    postedAt: "2026-03-10T02:10:00.000Z",
    prepaidPortions: [{ fundingId: "wfp_irregular", amount: "2.50" }],
    spendHoldId: "hold_irregular_prepaid",
  }),
  posted({
    ledgerEntryId: "led_irregular_prepaid_unknown_hold",
    kind: "platform-purchase",
    direction: "debit",
    amount: "1.00",
    postedAt: "2026-03-10T02:20:00.000Z",
    prepaidPortions: [{ fundingId: "wfp_irregular_unknown", amount: "1.00" }],
    spendHoldId: "hold_irregular_missing",
  }),
  posted({
    ledgerEntryId: "led_irregular_prepaid_credit",
    kind: "platform-purchase",
    direction: "credit",
    amount: "0.75",
    fundsStatus: "pending",
    postedAt: "2026-03-10T02:30:00.000Z",
    prepaidPortions: [{ fundingId: "wfp_irregular", amount: "0.75" }],
    refundOfLedgerEntryId: "led_irregular_missing",
  }),
  {
    type: "settlement.wallet.spend-hold-released",
    data: {
      accountId,
      holdId: "hold_irregular_prepaid",
      amount: "3.00",
      reason: "expired",
      releasedAt: "2026-03-10T02:40:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-refund-reserved.v1",
    data: {
      accountId,
      reservationId: "prr_wfp_irregular_wfr_irregular",
      fundingId: "wfp_irregular",
      refundId: "wfr_irregular",
      amount: "1.00",
      currencyCode: "usd",
      reservedAt: "2026-03-10T03:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-refund-reserved.v1",
    data: {
      accountId,
      reservationId: "prr_wfp_irregular_wfr_irregular",
      fundingId: "wfp_irregular",
      refundId: "wfr_irregular",
      amount: "1.25",
      currencyCode: "usd",
      reservedAt: "2026-03-10T03:10:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-refund-committed.v1",
    data: {
      accountId,
      reservationId: "prr_wfp_irregular_wfr_irregular",
      fundingId: "wfp_irregular",
      refundId: "wfr_irregular",
      ledgerEntryId: "led_wallet_funding_refund_wfp_irregular_wfr_irregular",
      amount: "1.00",
      currencyCode: "usd",
      factId: "evt_irregular_refund",
      committedAt: "2026-03-10T03:20:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-refund-released.v1",
    data: {
      accountId,
      reservationId: "prr_wfp_irregular_wfr_irregular",
      fundingId: "wfp_irregular",
      refundId: "wfr_irregular",
      amount: "1.00",
      processorStatus: "failed",
      evidenceId: "evt_irregular_refund_failed",
      releasedAt: "2026-03-10T03:30:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-refund-committed.v1",
    data: {
      accountId,
      reservationId: "prr_irregular_unknown",
      fundingId: "wfp_irregular_unknown",
      refundId: "wfr_irregular_unknown",
      ledgerEntryId: "led_wallet_funding_refund_wfp_irregular_unknown_wfr_irregular_unknown",
      amount: "0.40",
      currencyCode: "usd",
      factId: "evt_irregular_refund_unknown",
      committedAt: "2026-03-10T03:40:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-refund-released.v1",
    data: {
      accountId,
      reservationId: "prr_irregular_unknown",
      fundingId: "wfp_irregular_unknown",
      refundId: "wfr_irregular_unknown",
      amount: "0.40",
      processorStatus: "canceled",
      evidenceId: "evt_irregular_refund_canceled",
      releasedAt: "2026-03-10T03:50:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-refund-exception-recorded.v1",
    data: {
      accountId,
      reservationId: "prr_irregular_unknown",
      fundingId: "wfp_irregular_unknown",
      refundId: "wfr_irregular_unknown",
      amount: "0.40",
      factId: "evt_irregular_refund_unknown",
      reason: "reservation-missing",
      recordedAt: "2026-03-10T04:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-dispute-lost-recorded.v1",
    data: {
      accountId,
      disputeId: "dp_irregular",
      fundingId: "wfp_irregular",
      disputeAmount: "8.53",
      disputeFeeAmount: "15.00",
      currencyCode: "usd",
      recordedAt: "2026-03-10T05:00:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-dispute-lost-recorded.v1",
    data: {
      accountId,
      disputeId: "dp_irregular",
      fundingId: "wfp_irregular",
      disputeAmount: "2.36",
      disputeFeeAmount: "15.00",
      currencyCode: "usd",
      recordedAt: "2026-03-10T05:10:00.000Z",
    },
  },
  {
    type: "settlement.wallet.prepaid-clawed-back.v1",
    data: {
      accountId,
      disputeId: "dp_irregular",
      fundingId: "wfp_irregular",
      ledgerEntryId: "led_wallet_funding_clawback_dp_irregular",
      disputeAmount: "8.53",
      disputeFeeAmount: "15.00",
      prepaidPortions: [{ fundingId: "wfp_irregular", amount: "3.00" }],
      availableAmount: "5.53",
      currencyCode: "usd",
      appliedAt: "2026-03-10T05:20:00.000Z",
    },
  },
  // A claw-back for a dispute the wallet never recorded, from a lot it does not have.
  {
    type: "settlement.wallet.prepaid-clawed-back.v1",
    data: {
      accountId,
      disputeId: "dp_irregular_unknown",
      fundingId: "wfp_irregular_unknown",
      ledgerEntryId: "led_wallet_funding_clawback_dp_irregular_unknown",
      disputeAmount: "1.00",
      disputeFeeAmount: "15.00",
      prepaidPortions: [{ fundingId: "wfp_irregular_unknown", amount: "1.00" }],
      availableAmount: "0.00",
      currencyCode: "usd",
      appliedAt: "2026-03-10T05:30:00.000Z",
    },
  },
  // A failed refund for a reservation the wallet never made, on a lot it does not have.
  {
    type: "settlement.wallet.prepaid-refund-failure-credited.v1",
    data: {
      accountId,
      reservationId: "prr_irregular_unknown",
      fundingId: "wfp_irregular_unknown",
      refundId: "wfr_irregular_unknown",
      ledgerEntryId: "led_wallet_funding_refund_failure_irregular_unknown",
      amount: "0.75",
      currencyCode: "usd",
      processorRefundReference: "re_irregular_unknown",
      failureReason: null,
      failureBalanceTransactionReference: null,
      factId: "evt_refund_irregular_failed",
      creditedAt: "2026-03-10T05:40:00.000Z",
    },
  },
  // Opening again starts the wallet over, except for its proof credits.
  {
    type: "settlement.wallet.opened",
    data: { accountId, currencyCode: "usd", openedAt: "2026-03-11T00:00:00.000Z" },
  },
] as unknown as readonly WalletEvent[];
