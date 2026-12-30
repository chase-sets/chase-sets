//! The statements of `projection.ts` and `wallet-adjustment-projection.ts`, as they stand
//! there.

/// Opens a refund reservation, a refund exception or a lost dispute once.
pub const OPEN_ITEM: &str = r#"INSERT INTO settlement_wallet_prepaid_items (
       account_id, item_kind, item_id, funding_id, refund_id, amount, fee_amount, status, reason,
       opened_at, closed_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, $10)
     ON CONFLICT (account_id, item_kind, item_id) DO NOTHING"#;

/// Ends an open reservation or dispute.
pub const CLOSE_ITEM: &str = r#"UPDATE settlement_wallet_prepaid_items
     SET status = $4, closed_at = $5, updated_at = $5
     WHERE account_id = $1 AND item_kind = $2 AND item_id = $3 AND status IN ('active', 'pending')"#;

/// A movement of Prepaid Balance alone.
pub const MOVEMENT: &str = r#"INSERT INTO settlement_ledger_entry_pages (
       ledger_entry_id, account_id, kind, direction, amount, currency_code, funds_status,
       order_id, payment_id, payout_id, description, posted_at, available_at, updated_at, prepaid_amount
     ) VALUES ($1, $2, $3, $4, $5, $6, 'prepaid', NULL, NULL, NULL, $7, $8, NULL, $8, $5)
     ON CONFLICT (ledger_entry_id) DO NOTHING
     RETURNING ledger_entry_id"#;

/// What that movement does to the wallet.
pub const MOVE_PREPAID: &str = r#"UPDATE settlement_wallet_pages
     SET prepaid_balance_amount = prepaid_balance_amount + $2::numeric,
         updated_at = $3
     WHERE account_id = $1"#;

/// A wallet, or the same one opened again.
pub const OPENED: &str = r#"INSERT INTO settlement_wallet_pages (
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
             updated_at = EXCLUDED.updated_at"#;

/// A ledger entry.
pub const ENTRY: &str = r#"INSERT INTO settlement_ledger_entry_pages (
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
         RETURNING ledger_entry_id"#;

/// What a posted entry does to the wallet.
pub const MOVE_BALANCES: &str = r#"UPDATE settlement_wallet_pages
         SET pending_balance_amount = pending_balance_amount + $2::numeric,
             available_balance_amount = available_balance_amount + $3::numeric,
             total_credited_amount = total_credited_amount + $4::numeric,
             total_debited_amount = total_debited_amount + $5::numeric,
             prepaid_balance_amount = prepaid_balance_amount + $7::numeric,
             updated_at = $6
         WHERE account_id = $1"#;

/// An entry whose money is no longer pending.
pub const ENTRY_AVAILABLE: &str = r#"UPDATE settlement_ledger_entry_pages
         SET funds_status = 'available',
             available_at = $2,
             updated_at = $2
         WHERE ledger_entry_id = $1
           AND funds_status <> 'available'"#;

/// What that does to the wallet.
pub const RELEASE_PENDING: &str = r#"UPDATE settlement_wallet_pages
         SET pending_balance_amount = pending_balance_amount - $2::numeric,
             available_balance_amount = available_balance_amount + $2::numeric,
             updated_at = $3
         WHERE account_id = $1"#;

/// A balance below zero.
pub const NEGATIVE: &str = r#"UPDATE settlement_wallet_pages
         SET negative_balance_status = 'negative',
             negative_balance_started_at = $2,
             collections_escalated_at = NULL,
             updated_at = $2
         WHERE account_id = $1"#;

/// One that is being collected.
pub const COLLECTIONS: &str = r#"UPDATE settlement_wallet_pages
         SET negative_balance_status = 'collections',
             negative_balance_started_at = $2,
             collections_escalated_at = $3,
             updated_at = $3
         WHERE account_id = $1"#;

/// One that is no longer below zero.
pub const RECOVERED: &str = r#"UPDATE settlement_wallet_pages
         SET negative_balance_status = 'in-good-standing',
             negative_balance_started_at = NULL,
             collections_escalated_at = NULL,
             updated_at = $2
         WHERE account_id = $1"#;

/// Money set aside for a payment.
pub const HOLD: &str = r#"INSERT INTO settlement_wallet_spend_holds (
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
         ON CONFLICT (hold_id) DO NOTHING"#;

/// A hold that has ended.
pub const HOLD_RELEASED: &str = r#"UPDATE settlement_wallet_spend_holds
         SET status = 'released',
             release_reason = $2,
             released_at = $3,
             updated_at = $3
         WHERE hold_id = $1
           AND status = 'active'"#;

/// A hold id that can never be placed.
pub const HOLD_RETIRED: &str = r#"INSERT INTO settlement_wallet_spend_holds (
           hold_id, account_id, payment_id, amount, currency_code, status,
           placed_at, expires_at, released_at, release_reason, updated_at
         ) VALUES ($1, $2, $3, 0, $4, 'released', $5, NULL, $5, $6, $5)
         ON CONFLICT (hold_id) DO NOTHING"#;

/// When a hold that had no end ends.
pub const HOLD_EXPIRY: &str = r#"UPDATE settlement_wallet_spend_holds
         SET expires_at = $3, updated_at = $4
         WHERE hold_id = $1 AND account_id = $2 AND status = 'active' AND expires_at IS NULL"#;

/// An adjustment somebody asked for.
pub const REQUESTED_PAGE: &str = r#"INSERT INTO settlement_wallet_adjustment_pages (
             adjustment_id,
             status,
             target_account_id,
             display_reference,
             direction,
             amount,
             currency_code,
             reason_code,
             explanation,
             evidence_references,
             reversal_of_adjustment_id,
             requested_by,
             requested_at,
             self_benefiting,
             updated_at
           ) VALUES (
             $1, 'requested', $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $12
           )
           ON CONFLICT (adjustment_id) DO NOTHING"#;

/// One of two approvals, with the limits of that time.
pub const FIRST_APPROVED_PAGE: &str = r#"UPDATE settlement_wallet_adjustment_pages
         SET approved_by = $2,
             approved_at = $3,
             elevation_required = TRUE,
             elevation_reasons = $4::jsonb,
             creates_or_increases_negative_balance = $5,
             reversal_after_funds_settled = $6,
             high_value_credit_threshold_amount = $7,
             high_value_debit_threshold_amount = $8,
             recent_auth_max_age_minutes = $9,
             updated_at = $3
         WHERE adjustment_id = $1
           AND status = 'requested'"#;

/// One that was approved, with the limits of that time.
pub const APPROVED_PAGE: &str = r#"UPDATE settlement_wallet_adjustment_pages
         SET status = 'approved',
             approved_by = $2,
             approved_at = $3,
             elevation_required = $4,
             elevation_reasons = $5::jsonb,
             elevation_approved_by = $6,
             creates_or_increases_negative_balance = $7,
             reversal_after_funds_settled = $8,
             high_value_credit_threshold_amount = $9,
             high_value_debit_threshold_amount = $10,
             recent_auth_max_age_minutes = $11,
             updated_at = $3
         WHERE adjustment_id = $1
           AND status = 'requested'"#;

/// One that was turned down.
pub const REJECTED_PAGE: &str = r#"UPDATE settlement_wallet_adjustment_pages
         SET status = 'rejected',
             rejected_by = $2,
             rejected_at = $3,
             rejection_reason = $4,
             updated_at = $3
         WHERE adjustment_id = $1
           AND status = 'requested'"#;

/// One that has moved money.
pub const POSTED_PAGE: &str = r#"UPDATE settlement_wallet_adjustment_pages
         SET status = 'posted',
             posted_ledger_entry_id = $2,
             posted_at = $3,
             available_balance_before = $4,
             available_balance_after = $5,
             updated_at = $3
         WHERE adjustment_id = $1
           AND status = 'approved'
         RETURNING target_account_id, direction, amount::text AS amount, currency_code, reason_code, reversal_of_adjustment_id"#;

/// One that a later adjustment took back.
pub const REVERSED_PAGE: &str = r#"UPDATE settlement_wallet_adjustment_pages
         SET status = 'reversed',
             reversed_by_adjustment_id = $2,
             reversed_at = $3,
             updated_at = $3
         WHERE adjustment_id = $1
           AND status = 'posted'
         RETURNING target_account_id, direction, amount::text AS amount, currency_code"#;

/// What the adjustment that took it back left available.
pub const BALANCE_AFTER: &str = r#"SELECT available_balance_after::text AS available_balance_after
           FROM settlement_wallet_adjustment_pages
           WHERE adjustment_id = $1"#;

/// `createPostgresNotificationOutbox`'s enqueue over the default table.
pub const ENQUEUE: &str = r#"INSERT INTO notification_outbox (
             delivery_id,
             idempotency_key,
             channel,
             message_type,
             criticality,
             correlation_id,
             message_json,
             channel_json,
             source_event_id,
             source_global_position,
             source_occurred_at,
             projection_name,
             status,
             attempt_count,
             max_attempts,
             next_attempt_at,
             created_at,
             updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::bigint, $11, $12, 'pending', 0, $13, $14, $15, $15)
           ON CONFLICT (delivery_id) DO UPDATE SET
             message_type = EXCLUDED.message_type,
             criticality = EXCLUDED.criticality,
             correlation_id = EXCLUDED.correlation_id,
             message_json = CASE
               WHEN notification_outbox.status = 'sent' THEN notification_outbox.message_json
               ELSE EXCLUDED.message_json
             END,
             channel_json = CASE
               WHEN notification_outbox.status = 'sent' THEN notification_outbox.channel_json
               ELSE EXCLUDED.channel_json
             END,
             source_event_id = EXCLUDED.source_event_id,
             source_global_position = EXCLUDED.source_global_position,
             source_occurred_at = EXCLUDED.source_occurred_at,
             projection_name = EXCLUDED.projection_name,
             max_attempts = GREATEST(notification_outbox.max_attempts, EXCLUDED.max_attempts),
             next_attempt_at = CASE
               WHEN notification_outbox.status = 'sent' THEN notification_outbox.next_attempt_at
               ELSE LEAST(notification_outbox.next_attempt_at, EXCLUDED.next_attempt_at)
             END,
             updated_at = EXCLUDED.updated_at"#;

/// The one column of `getPayoutReadiness` a notice uses.
pub const CONTACT: &str =
    "SELECT contact_email FROM settlement_payout_readiness_pages WHERE account_id = $1";
