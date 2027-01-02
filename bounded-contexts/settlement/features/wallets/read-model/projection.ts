import { resolveProjectionDb, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type {
  WalletPrepaidClawedBackEvent,
  WalletPrepaidDisputeLostRecordedEvent,
  WalletPrepaidFundedEvent,
  WalletPrepaidRefundCommittedEvent,
  WalletPrepaidRefundFailureCreditedEvent,
  WalletPrepaidRefundExceptionRecordedEvent,
  WalletPrepaidRefundReleasedEvent,
  WalletPrepaidRefundReservedEvent,
  WalletSpendHoldExpirySetEvent,
  WalletSpendHoldRetiredEvent,
} from "../domain/domain";
import { sumPrepaidPortions, type WalletPrepaidPortion } from "../domain/prepaid";
import { compareMoney, subtractMoney } from "../../../support/runtime-support/common";

/**
 * Opens one row for a refund reservation, a refund exception or a lost dispute, so an operator can
 * see it. The row's key is the item's own id, so a replayed event opens it once.
 */
async function openPrepaidItem(
  projectionDb: PgQueryable,
  item: Readonly<{
    accountId: string;
    kind: "refund-reservation" | "refund-exception" | "dispute";
    itemId: string;
    fundingId: string;
    refundId: string | null;
    amount: string;
    feeAmount: string | null;
    status: "active" | "open" | "pending";
    reason: string | null;
    openedAt: string;
  }>,
) {
  await projectionDb.query(
    `INSERT INTO settlement_wallet_prepaid_items (
       account_id, item_kind, item_id, funding_id, refund_id, amount, fee_amount, status, reason,
       opened_at, closed_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, $10)
     ON CONFLICT (account_id, item_kind, item_id) DO NOTHING`,
    [
      item.accountId,
      item.kind,
      item.itemId,
      item.fundingId,
      item.refundId,
      item.amount,
      item.feeAmount,
      item.status,
      item.reason,
      item.openedAt,
    ],
  );
}

/** Ends an open reservation or dispute row. A row that has already ended is left as it is. */
async function closePrepaidItem(
  projectionDb: PgQueryable,
  item: Readonly<{
    accountId: string;
    kind: "refund-reservation" | "dispute";
    itemId: string;
    status: "committed" | "released" | "applied";
    closedAt: string;
  }>,
) {
  await projectionDb.query(
    `UPDATE settlement_wallet_prepaid_items
     SET status = $4, closed_at = $5, updated_at = $5
     WHERE account_id = $1 AND item_kind = $2 AND item_id = $3 AND status IN ('active', 'pending')`,
    [item.accountId, item.kind, item.itemId, item.status, item.closedAt],
  );
}

/**
 * Projects one movement of Prepaid Balance that touched no other balance: a funding credit, a refund
 * to the card, or the prepaid part of a lost dispute. The ledger row is the idempotency key, so a
 * replayed event changes the wallet row once.
 */
async function projectPrepaidMovement(
  projectionDb: PgQueryable,
  movement: Readonly<{
    ledgerEntryId: string;
    accountId: string;
    kind: "wallet-funding" | "wallet-funding-refund" | "wallet-funding-refund-failure" | "wallet-funding-clawback";
    direction: "credit" | "debit";
    amount: string;
    currencyCode: string;
    description: string;
    occurredAt: string;
  }>,
) {
  const inserted = await projectionDb.query(
    `INSERT INTO settlement_ledger_entry_pages (
       ledger_entry_id, account_id, kind, direction, amount, currency_code, funds_status,
       order_id, payment_id, payout_id, description, posted_at, available_at, updated_at, prepaid_amount
     ) VALUES ($1, $2, $3, $4, $5, $6, 'prepaid', NULL, NULL, NULL, $7, $8, NULL, $8, $5)
     ON CONFLICT (ledger_entry_id) DO NOTHING
     RETURNING ledger_entry_id`,
    [
      movement.ledgerEntryId,
      movement.accountId,
      movement.kind,
      movement.direction,
      movement.amount,
      movement.currencyCode,
      movement.description,
      movement.occurredAt,
    ],
  );
  if (inserted.rowCount === 0) return;
  await projectionDb.query(
    `UPDATE settlement_wallet_pages
     SET prepaid_balance_amount = prepaid_balance_amount + $2::numeric,
         updated_at = $3
     WHERE account_id = $1`,
    [
      movement.accountId,
      movement.direction === "credit" ? movement.amount : `-${movement.amount}`,
      movement.occurredAt,
    ],
  );
}

export function buildWalletProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return {
    // The receipt is read from the Wallet stream; this fact must not change any balance or lifecycle projection.
    "settlement.wallet.staging-proof-credit-posted": async () => {},
    "settlement.wallet.opened": async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const data = event.data as {
        accountId: string;
        currencyCode: string;
        openedAt: string;
      };

      await projectionDb.query(
        `INSERT INTO settlement_wallet_pages (
           account_id,
           currency_code,
           pending_balance_amount,
           available_balance_amount,
           total_credited_amount,
           total_debited_amount,
           negative_balance_status,
           negative_balance_started_at,
           collections_escalated_at,
           opened_at,
           updated_at
         ) VALUES (
           $1, $2, 0, 0, 0, 0, 'in-good-standing', NULL, NULL, $3, $3
         )
         ON CONFLICT (account_id) DO UPDATE
         SET currency_code = EXCLUDED.currency_code,
             opened_at = COALESCE(settlement_wallet_pages.opened_at, EXCLUDED.opened_at),
             updated_at = EXCLUDED.updated_at`,
        [data.accountId, data.currencyCode, data.openedAt],
      );
    },
    "settlement.wallet.ledger-entry-posted": async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const data = event.data as {
        accountId: string;
        ledgerEntryId: string;
        kind: string;
        direction: string;
        amount: string;
        currencyCode: string;
        fundsStatus: string;
        orderId: string | null;
        paymentId: string | null;
        payoutId: string | null;
        description: string | null;
        postedAt: string;
        prepaidPortions?: readonly WalletPrepaidPortion[];
      };
      // The part of the entry that came from, or went back to, Prepaid Balance moves only that balance.
      const prepaidAmount = sumPrepaidPortions(data.prepaidPortions);
      const movedAmount = subtractMoney(data.amount, prepaidAmount);
      const signedAmount = data.direction === "credit" ? movedAmount : `-${movedAmount}`;
      const pendingDelta = data.fundsStatus === "pending" ? signedAmount : "0.00";
      const availableDelta = data.fundsStatus === "available" ? signedAmount : "0.00";
      const creditedDelta = data.direction === "credit" ? movedAmount : "0.00";
      const debitedDelta = data.direction === "debit" ? movedAmount : "0.00";
      const prepaidDelta = data.direction === "credit" ? prepaidAmount : subtractMoney("0.00", prepaidAmount);

      const insertedEntry = await projectionDb.query(
        `INSERT INTO settlement_ledger_entry_pages (
           ledger_entry_id,
           account_id,
           kind,
           direction,
           amount,
           currency_code,
           funds_status,
           order_id,
           payment_id,
           payout_id,
           description,
           posted_at,
           available_at,
           updated_at,
           prepaid_amount
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NULL, $12, $13
         )
         ON CONFLICT (ledger_entry_id) DO NOTHING
         RETURNING ledger_entry_id`,
        [
          data.ledgerEntryId,
          data.accountId,
          data.kind,
          data.direction,
          data.amount,
          data.currencyCode,
          data.fundsStatus,
          data.orderId,
          data.paymentId,
          data.payoutId,
          data.description,
          data.postedAt,
          prepaidAmount,
        ],
      );

      if (insertedEntry.rowCount === 0) {
        return;
      }

      await projectionDb.query(
        `UPDATE settlement_wallet_pages
         SET pending_balance_amount = pending_balance_amount + $2::numeric,
             available_balance_amount = available_balance_amount + $3::numeric,
             total_credited_amount = total_credited_amount + $4::numeric,
             total_debited_amount = total_debited_amount + $5::numeric,
             prepaid_balance_amount = prepaid_balance_amount + $7::numeric,
             updated_at = $6
         WHERE account_id = $1`,
        [data.accountId, pendingDelta, availableDelta, creditedDelta, debitedDelta, data.postedAt, prepaidDelta],
      );
    },
    "settlement.wallet.ledger-entry-available-recorded": async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const data = event.data as {
        accountId: string;
        ledgerEntryId: string;
        amount: string;
        availableAt: string;
        direction?: "debit";
      };
      const signedAmount = data.direction === "debit" ? `-${data.amount}` : data.amount;

      const releasedEntry = await projectionDb.query(
        `UPDATE settlement_ledger_entry_pages
         SET funds_status = 'available',
             available_at = $2,
             updated_at = $2
         WHERE ledger_entry_id = $1
           AND funds_status <> 'available'`,
        [data.ledgerEntryId, data.availableAt],
      );

      if (releasedEntry.rowCount === 0) {
        return;
      }

      await projectionDb.query(
        `UPDATE settlement_wallet_pages
         SET pending_balance_amount = pending_balance_amount - $2::numeric,
             available_balance_amount = available_balance_amount + $2::numeric,
             updated_at = $3
         WHERE account_id = $1`,
        [data.accountId, signedAmount, data.availableAt],
      );
    },
    "settlement.wallet.negative-balance-entered": async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const data = event.data as {
        accountId: string;
        enteredAt: string;
      };

      await projectionDb.query(
        `UPDATE settlement_wallet_pages
         SET negative_balance_status = 'negative',
             negative_balance_started_at = $2,
             collections_escalated_at = NULL,
             updated_at = $2
         WHERE account_id = $1`,
        [data.accountId, data.enteredAt],
      );
    },
    "settlement.wallet.negative-balance-collections-opened": async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const data = event.data as {
        accountId: string;
        negativeSince: string;
        openedAt: string;
      };

      await projectionDb.query(
        `UPDATE settlement_wallet_pages
         SET negative_balance_status = 'collections',
             negative_balance_started_at = $2,
             collections_escalated_at = $3,
             updated_at = $3
         WHERE account_id = $1`,
        [data.accountId, data.negativeSince, data.openedAt],
      );
    },
    "settlement.wallet.negative-balance-recovered": async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const data = event.data as {
        accountId: string;
        recoveredAt: string;
      };

      await projectionDb.query(
        `UPDATE settlement_wallet_pages
         SET negative_balance_status = 'in-good-standing',
             negative_balance_started_at = NULL,
             collections_escalated_at = NULL,
             updated_at = $2
         WHERE account_id = $1`,
        [data.accountId, data.recoveredAt],
      );
    },
    "settlement.wallet.spend-hold-placed": async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const data = event.data as {
        accountId: string;
        holdId: string;
        paymentId: string | null;
        amount: string;
        currencyCode: string;
        placedAt: string;
        expiresAt: string | null;
        prepaidPortions?: readonly WalletPrepaidPortion[];
      };

      await projectionDb.query(
        `INSERT INTO settlement_wallet_spend_holds (
           hold_id,
           account_id,
           payment_id,
           amount,
           currency_code,
           status,
           placed_at,
           expires_at,
           released_at,
           release_reason,
           updated_at,
           prepaid_amount
         ) VALUES (
           $1, $2, $3, $4, $5, 'active', $6, $7, NULL, NULL, $6, $8
         )
         ON CONFLICT (hold_id) DO NOTHING`,
        [
          data.holdId,
          data.accountId,
          data.paymentId,
          data.amount,
          data.currencyCode,
          data.placedAt,
          data.expiresAt,
          sumPrepaidPortions(data.prepaidPortions),
        ],
      );
    },
    "settlement.wallet.spend-hold-released": async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const data = event.data as {
        accountId: string;
        holdId: string;
        reason: string;
        releasedAt: string;
      };

      await projectionDb.query(
        `UPDATE settlement_wallet_spend_holds
         SET status = 'released',
             release_reason = $2,
             released_at = $3,
             updated_at = $3
         WHERE hold_id = $1
           AND status = 'active'`,
        [data.holdId, data.reason, data.releasedAt],
      );
    },
    "settlement.wallet.spend-hold-retired.v1": async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const data = event.data as WalletSpendHoldRetiredEvent["data"];
      await projectionDb.query(
        `INSERT INTO settlement_wallet_spend_holds (
           hold_id, account_id, payment_id, amount, currency_code, status,
           placed_at, expires_at, released_at, release_reason, updated_at
         ) VALUES ($1, $2, $3, 0, $4, 'released', $5, NULL, $5, $6, $5)
         ON CONFLICT (hold_id) DO NOTHING`,
        [data.holdId, data.accountId, data.paymentId, data.currencyCode, data.retiredAt, data.reason],
      );
    },
    "settlement.wallet.spend-hold-expiry-set.v1": async (event, context) => {
      const projectionDb = resolveProjectionDb(context, db);
      const data = event.data as WalletSpendHoldExpirySetEvent["data"];
      await projectionDb.query(
        `UPDATE settlement_wallet_spend_holds
         SET expires_at = $3, updated_at = $4
         WHERE hold_id = $1 AND account_id = $2 AND status = 'active' AND expires_at IS NULL`,
        [data.holdId, data.accountId, data.expiresAt, data.setAt],
      );
    },
    "settlement.wallet.prepaid-funded.v1": async (event, context) => {
      const data = event.data as WalletPrepaidFundedEvent["data"];
      await projectPrepaidMovement(resolveProjectionDb(context, db), {
        ledgerEntryId: data.ledgerEntryId,
        accountId: data.accountId,
        kind: "wallet-funding",
        direction: "credit",
        amount: data.requestedAmount,
        currencyCode: data.currencyCode,
        description: "Funds added by card",
        occurredAt: data.capturedAt,
      });
    },
    "settlement.wallet.prepaid-refund-committed.v1": async (event, context) => {
      const data = event.data as WalletPrepaidRefundCommittedEvent["data"];
      await closePrepaidItem(resolveProjectionDb(context, db), {
        accountId: data.accountId,
        kind: "refund-reservation",
        itemId: data.reservationId,
        status: "committed",
        closedAt: data.committedAt,
      });
      await projectPrepaidMovement(resolveProjectionDb(context, db), {
        ledgerEntryId: data.ledgerEntryId,
        accountId: data.accountId,
        kind: "wallet-funding-refund",
        direction: "debit",
        amount: data.amount,
        currencyCode: data.currencyCode,
        description: "Added funds refunded to card",
        occurredAt: data.committedAt,
      });
    },
    // The reservation's row stays committed: its debit happened. The money coming back is its own
    // ledger row, keyed by the refund, so a replayed event credits the wallet row once.
    "settlement.wallet.prepaid-refund-failure-credited.v1": async (event, context) => {
      const data = event.data as WalletPrepaidRefundFailureCreditedEvent["data"];
      await projectPrepaidMovement(resolveProjectionDb(context, db), {
        ledgerEntryId: data.ledgerEntryId,
        accountId: data.accountId,
        kind: "wallet-funding-refund-failure",
        direction: "credit",
        amount: data.amount,
        currencyCode: data.currencyCode,
        description: "Refund to card did not go through",
        occurredAt: data.creditedAt,
      });
    },
    "settlement.wallet.prepaid-clawed-back.v1": async (event, context) => {
      const data = event.data as WalletPrepaidClawedBackEvent["data"];
      const prepaidAmount = sumPrepaidPortions(data.prepaidPortions);
      await closePrepaidItem(resolveProjectionDb(context, db), {
        accountId: data.accountId,
        kind: "dispute",
        itemId: data.disputeId,
        status: "applied",
        closedAt: data.appliedAt,
      });
      // What a lost dispute took from available balance is its own ledger entry; only the prepaid part is projected here.
      if (compareMoney(prepaidAmount, "0.00") <= 0) return;
      await projectPrepaidMovement(resolveProjectionDb(context, db), {
        ledgerEntryId: data.ledgerEntryId,
        accountId: data.accountId,
        kind: "wallet-funding-clawback",
        direction: "debit",
        amount: prepaidAmount,
        currencyCode: data.currencyCode,
        description: "Added funds taken back after a lost card dispute",
        occurredAt: data.appliedAt,
      });
    },
    // Refund reservations, refund exceptions and lost disputes waiting to be taken back move no
    // money. The wallet stream stays their authority; each gets a row an operator can read.
    "settlement.wallet.prepaid-refund-reserved.v1": async (event, context) => {
      const data = event.data as WalletPrepaidRefundReservedEvent["data"];
      await openPrepaidItem(resolveProjectionDb(context, db), {
        accountId: data.accountId,
        kind: "refund-reservation",
        itemId: data.reservationId,
        fundingId: data.fundingId,
        refundId: data.refundId,
        amount: data.amount,
        feeAmount: null,
        status: "active",
        reason: null,
        openedAt: data.reservedAt,
      });
    },
    "settlement.wallet.prepaid-refund-released.v1": async (event, context) => {
      const data = event.data as WalletPrepaidRefundReleasedEvent["data"];
      await closePrepaidItem(resolveProjectionDb(context, db), {
        accountId: data.accountId,
        kind: "refund-reservation",
        itemId: data.reservationId,
        status: "released",
        closedAt: data.releasedAt,
      });
    },
    "settlement.wallet.prepaid-refund-exception-recorded.v1": async (event, context) => {
      const data = event.data as WalletPrepaidRefundExceptionRecordedEvent["data"];
      await openPrepaidItem(resolveProjectionDb(context, db), {
        accountId: data.accountId,
        kind: "refund-exception",
        // One wallet records an exception once per reservation, fact and reason.
        itemId: `${data.reservationId}:${data.factId}:${data.reason}`,
        fundingId: data.fundingId,
        refundId: data.refundId,
        amount: data.amount,
        feeAmount: null,
        status: "open",
        reason: data.reason,
        openedAt: data.recordedAt,
      });
    },
    "settlement.wallet.prepaid-dispute-lost-recorded.v1": async (event, context) => {
      const data = event.data as WalletPrepaidDisputeLostRecordedEvent["data"];
      await openPrepaidItem(resolveProjectionDb(context, db), {
        accountId: data.accountId,
        kind: "dispute",
        itemId: data.disputeId,
        fundingId: data.fundingId,
        refundId: null,
        amount: data.disputeAmount,
        feeAmount: data.disputeFeeAmount,
        status: "pending",
        reason: null,
        openedAt: data.recordedAt,
      });
    },
  };
}
