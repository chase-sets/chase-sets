//! The leased Pricing market trades group: Ordering's, Fulfillment's,
//! Identity's, Payments', Authenticity's and Settlement's facts into the
//! Trades Tape (`pricing_market_trades`) and the tables beside it, all six
//! subscriptions under the group's one lease, with the group's replay-only
//! reset-and-replay recovery and the operator's blocked-stream retry of any
//! member. No bootstrap, wake or readiness.
pub const SUBSCRIPTION: &str = "pricing.market-trades-projection";
pub const PROJECTION: &str = "pricing-market-trades-projection";
pub const LEASE: &str = "projection-group:pricing.pricing-market-trades-projection";
pub const REVISION: u32 = 2;
pub const ORDERING_KEY: &str = "pricing-market-trades-projection:ordering:v3";
pub const FULFILLMENT_KEY: &str = "pricing-market-trades-projection:fulfillment:v1";
pub const IDENTITY_KEY: &str = "pricing-market-trades-projection:identity:v1";
pub const PAYMENTS_KEY: &str = "pricing-market-trades-projection:payments:v1";
pub const AUTHENTICITY_KEY: &str = "pricing-market-trades-projection:authenticity:v1";
pub const SETTLEMENT_KEY: &str = "pricing-market-trades-projection:settlement:v2";
/// The subscriptions' manifest orders.
pub const ORDERING_ORDER: u32 = 60;
pub const FULFILLMENT_ORDER: u32 = 70;
pub const IDENTITY_ORDER: u32 = 80;
pub const PAYMENTS_ORDER: u32 = 90;
pub const AUTHENTICITY_ORDER: u32 = 100;
pub const SETTLEMENT_ORDER: u32 = 110;
pub const OWNED_TABLES: [&str; 6] = [
    "pricing_market_trades",
    "pricing_market_trade_denominations",
    "pricing_market_trade_authenticity_cases",
    "pricing_market_trade_linkage_clusters",
    "pricing_market_trade_payout_review_cutoffs",
    "pricing_market_trade_rollup_rederive_queue",
];

pub const ORDER_CREATED: &str = "ordering.order.created";
pub const ORDER_CANCELLED: &str = "ordering.order.cancelled";
pub const ORDER_READY: &str = "ordering.order.ready-for-fulfillment-recorded";
pub const SHIPMENT_CREATED: &str = "fulfillment.shipment.created";
pub const SHIPMENT_DELIVERED: &str = "fulfillment.shipment.delivered";
pub const SHIPMENT_RETURNED: &str = "fulfillment.shipment.returned";
pub const BADGE_ASSIGNED: &str = "identity.account.badge-assigned";
pub const PAYMENT_CAPTURED: &str = "payments.payment-captured";
pub const FRAUD_WARNING: &str = "payments.payment-fraud-warning-received";
pub const CASE_OPENED: &str = "authenticity.case.opened";
pub const VERDICT_RECORDED: &str = "authenticity.case.verdict-recorded";
pub const LINKAGE_FLAGGED: &str = "settlement.account-linkage.flagged";
pub const LINKAGE_CLEARED: &str = "settlement.account-linkage.cleared";
pub const HOLD_PLACED: &str = "settlement.payout-review-hold.placed";
pub const ORDERING_EVENT_TYPES: [&str; 3] = [ORDER_CREATED, ORDER_CANCELLED, ORDER_READY];
pub const FULFILLMENT_EVENT_TYPES: [&str; 3] =
    [SHIPMENT_CREATED, SHIPMENT_DELIVERED, SHIPMENT_RETURNED];
pub const IDENTITY_EVENT_TYPES: [&str; 1] = [BADGE_ASSIGNED];
pub const PAYMENTS_EVENT_TYPES: [&str; 2] = [PAYMENT_CAPTURED, FRAUD_WARNING];
pub const AUTHENTICITY_EVENT_TYPES: [&str; 2] = [CASE_OPENED, VERDICT_RECORDED];
pub const SETTLEMENT_EVENT_TYPES: [&str; 3] = [LINKAGE_FLAGGED, LINKAGE_CLEARED, HOLD_PLACED];
/// `extractIdFromStreamId(event.streamId, "identity.account-")`.
pub const ACCOUNT_STREAM_PREFIX: &str = "identity.account-";

// The incumbent's statements, verbatim, with their two interpolated fragments
// written out.
/// `lockPayoutReviewAccounts`: the account locks Ordering and Settlement both take.
pub const LOCK_SQL: &str = r#"SELECT pg_advisory_xact_lock(lock_key)
     FROM (
       SELECT DISTINCT hashtextextended('pricing:payout-review:' || account_id, 0) AS lock_key
       FROM unnest($1::text[]) AS accounts(account_id)
       ORDER BY lock_key
     ) AS locks"#;
/// Drops the order's lines a repeated creation no longer names.
pub const RETAIN_LINES_SQL: &str = r#"DELETE FROM pricing_market_trades WHERE order_id = $1 AND NOT (line_id = ANY($2::text[]))"#;
/// One order line, excluded when an active cluster covers both accounts.
pub const INSERT_LINE_SQL: &str = r#"WITH linkage AS (
             SELECT EXISTS (
               SELECT 1
               FROM pricing_market_trade_linkage_clusters AS cluster
               WHERE cluster.flagged = true
                 AND cluster.account_ids @> ARRAY[$4, $5]::text[]
             ) AS self_dealing
           )
           INSERT INTO pricing_market_trades AS trade (
             order_id,
             line_id,
             inventory_item_id,
             seller_account_id,
             buyer_account_id,
             catalog_catalog_item_id,
             product_id,
             unit_price_amount,
             currency_code,
             quantity,
             sale_channel,
             order_created_at,
             shipment_id,
             sold_at,
             settled_at,
             verified,
             excluded,
             exclusion_reason,
             updated_at
           )
           SELECT
             $1, $2, $3, $4, $5, $6, $7, $8, denomination.currency_code, $9, $10, $11, NULL, NULL, NULL, false,
             linkage.self_dealing,
             CASE WHEN linkage.self_dealing THEN 'self-dealing' ELSE NULL END,
             GREATEST($11::timestamptz, denomination.captured_at)
           FROM linkage
           LEFT JOIN pricing_market_trade_denominations AS denomination ON denomination.order_id = $1
           ON CONFLICT (order_id, line_id) DO UPDATE
           SET inventory_item_id = EXCLUDED.inventory_item_id,
               seller_account_id = EXCLUDED.seller_account_id,
               buyer_account_id = EXCLUDED.buyer_account_id,
               catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
               product_id = EXCLUDED.product_id,
               unit_price_amount = EXCLUDED.unit_price_amount,
               quantity = EXCLUDED.quantity,
               sale_channel = EXCLUDED.sale_channel,
               order_created_at = COALESCE(trade.order_created_at, EXCLUDED.order_created_at)"#;
/// Excludes the order when either account's hold was placed at or after it.
pub const CREATION_CUTOFF_SQL: &str = r#"WITH cutoff AS (
           SELECT MAX(placed_at) AS placed_at
           FROM pricing_market_trade_payout_review_cutoffs
           WHERE account_id = ANY($2::text[])
         ), affected AS (
           UPDATE pricing_market_trades AS trade
           SET excluded = true,
               exclusion_reason = 'fraud-flagged',
               updated_at = GREATEST(trade.updated_at, cutoff.placed_at)
           FROM cutoff
           WHERE trade.order_id = $1
             AND trade.order_created_at <= cutoff.placed_at
             AND (trade.excluded = false OR trade.exclusion_reason = 'self-dealing')
           RETURNING catalog_catalog_item_id, product_id, sold_at, cutoff.placed_at
         )
         INSERT INTO pricing_market_trade_rollup_rederive_queue (
           catalog_catalog_item_id, product_id, day, queued_at, generation
         )
         SELECT DISTINCT catalog_catalog_item_id, product_id,
                (sold_at AT TIME ZONE 'UTC')::date, placed_at, 1
         FROM affected
         WHERE sold_at IS NOT NULL
         ON CONFLICT (catalog_catalog_item_id, product_id, day) DO UPDATE
         SET queued_at = GREATEST(pricing_market_trade_rollup_rederive_queue.queued_at, EXCLUDED.queued_at),
             generation = pricing_market_trade_rollup_rederive_queue.generation + 1"#;
/// The line's sale time, set once.
pub const SOLD_SQL: &str = r#"WITH affected AS (
           UPDATE pricing_market_trades
           SET sold_at = $2,
               updated_at = $2
           WHERE order_id = $1
             AND sold_at IS NULL
           RETURNING catalog_catalog_item_id, product_id, sold_at
         )
         INSERT INTO pricing_market_trade_rollup_rederive_queue (
           catalog_catalog_item_id, product_id, day, queued_at, generation
         )
         SELECT DISTINCT catalog_catalog_item_id, product_id,
                (sold_at AT TIME ZONE 'UTC')::date, $2, 1
         FROM affected
         ON CONFLICT (catalog_catalog_item_id, product_id, day) DO UPDATE
         SET queued_at = GREATEST(
               pricing_market_trade_rollup_rederive_queue.queued_at,
               EXCLUDED.queued_at
             ),
             generation = pricing_market_trade_rollup_rederive_queue.generation + 1"#;
/// The capture's currency for each of its orders.
pub const DENOMINATION_SQL: &str = r#"INSERT INTO pricing_market_trade_denominations (order_id, currency_code, captured_at)
         SELECT DISTINCT order_id, upper($2), $3::timestamptz
         FROM unnest($1::text[]) AS orders(order_id)
         ON CONFLICT (order_id) DO UPDATE
         SET currency_code = EXCLUDED.currency_code,
             captured_at = EXCLUDED.captured_at"#;
/// The currency of the lines already on the tape.
pub const CURRENCY_SQL: &str = r#"WITH affected AS (
           UPDATE pricing_market_trades AS trade
           SET currency_code = denomination.currency_code,
               updated_at = GREATEST(trade.updated_at, $2::timestamptz)
           FROM pricing_market_trade_denominations AS denomination
           WHERE trade.order_id = denomination.order_id
             AND trade.order_id = ANY($1::text[])
             AND trade.currency_code IS DISTINCT FROM denomination.currency_code
           RETURNING trade.catalog_catalog_item_id, trade.product_id, trade.sold_at
         )
         INSERT INTO pricing_market_trade_rollup_rederive_queue (
           catalog_catalog_item_id, product_id, day, queued_at, generation
         )
         SELECT DISTINCT catalog_catalog_item_id, product_id,
                (sold_at AT TIME ZONE 'UTC')::date, $2, 1
         FROM affected
         WHERE sold_at IS NOT NULL
         ON CONFLICT (catalog_catalog_item_id, product_id, day) DO UPDATE
         SET queued_at = GREATEST(pricing_market_trade_rollup_rederive_queue.queued_at, EXCLUDED.queued_at),
             generation = pricing_market_trade_rollup_rederive_queue.generation + 1"#;
/// Excludes a cancelled order's lines.
pub const CANCELLED_SQL: &str = r#"WITH affected AS (
           UPDATE pricing_market_trades
           SET excluded = true,
               exclusion_reason = 'cancelled',
               updated_at = $2
           WHERE order_id = $1
             AND (excluded = false OR exclusion_reason = 'self-dealing')
           RETURNING catalog_catalog_item_id, product_id, sold_at
         )
         INSERT INTO pricing_market_trade_rollup_rederive_queue (
           catalog_catalog_item_id, product_id, day, queued_at, generation
         )
         SELECT DISTINCT catalog_catalog_item_id, product_id,
                (sold_at AT TIME ZONE 'UTC')::date, $2, 1
         FROM affected
         WHERE sold_at IS NOT NULL
         ON CONFLICT (catalog_catalog_item_id, product_id, day) DO UPDATE
         SET queued_at = GREATEST(
               pricing_market_trade_rollup_rederive_queue.queued_at,
               EXCLUDED.queued_at
             ),
             generation = pricing_market_trade_rollup_rederive_queue.generation + 1"#;
/// The shipment that carries one line.
pub const SHIPMENT_SQL: &str = r#"UPDATE pricing_market_trades
           SET shipment_id = $3,
               updated_at = $4
           WHERE order_id = $1
             AND line_id = $2"#;
/// The delivery time of a shipment's lines, set once.
pub const SETTLED_SQL: &str = r#"UPDATE pricing_market_trades
         SET settled_at = $2,
             updated_at = $2
         WHERE shipment_id = $1
           AND settled_at IS NULL"#;
/// Excludes a returned shipment's lines.
pub const RETURNED_SQL: &str = r#"WITH affected AS (
           UPDATE pricing_market_trades
           SET excluded = true,
               exclusion_reason = 'refunded',
               updated_at = $2
           WHERE shipment_id = $1
             AND (excluded = false OR exclusion_reason = 'self-dealing')
           RETURNING catalog_catalog_item_id, product_id, sold_at
         )
         INSERT INTO pricing_market_trade_rollup_rederive_queue (
           catalog_catalog_item_id, product_id, day, queued_at, generation
         )
         SELECT DISTINCT catalog_catalog_item_id, product_id,
                (sold_at AT TIME ZONE 'UTC')::date, $2, 1
         FROM affected
         WHERE sold_at IS NOT NULL
         ON CONFLICT (catalog_catalog_item_id, product_id, day) DO UPDATE
         SET queued_at = GREATEST(
               pricing_market_trade_rollup_rederive_queue.queued_at,
               EXCLUDED.queued_at
             ),
             generation = pricing_market_trade_rollup_rederive_queue.generation + 1"#;
/// `excludeAccountTradesForFraud` for a frozen Identity badge.
pub const ACCOUNT_FRAUD_SQL: &str = r#"WITH affected AS (
       UPDATE pricing_market_trades
       SET excluded = true,
           exclusion_reason = 'fraud-flagged',
           updated_at = GREATEST(updated_at, $2)
       WHERE (seller_account_id = $1 OR buyer_account_id = $1)
         
         AND (excluded = false OR exclusion_reason = 'self-dealing')
       RETURNING catalog_catalog_item_id, product_id, sold_at
     )
     INSERT INTO pricing_market_trade_rollup_rederive_queue (
       catalog_catalog_item_id, product_id, day, queued_at, generation
     )
     SELECT DISTINCT catalog_catalog_item_id, product_id,
            (sold_at AT TIME ZONE 'UTC')::date, $2, 1
     FROM affected
     WHERE sold_at IS NOT NULL
     ON CONFLICT (catalog_catalog_item_id, product_id, day) DO UPDATE
     SET queued_at = GREATEST(
           pricing_market_trade_rollup_rederive_queue.queued_at,
           EXCLUDED.queued_at
         ),
         generation = pricing_market_trade_rollup_rederive_queue.generation + 1"#;
/// `excludeAccountTradesForFraud` with the hold's placement as its cutoff.
pub const HOLD_FRAUD_SQL: &str = r#"WITH affected AS (
       UPDATE pricing_market_trades
       SET excluded = true,
           exclusion_reason = 'fraud-flagged',
           updated_at = GREATEST(updated_at, $2)
       WHERE (seller_account_id = $1 OR buyer_account_id = $1)
         AND order_created_at <= $2
         AND (excluded = false OR exclusion_reason = 'self-dealing')
       RETURNING catalog_catalog_item_id, product_id, sold_at
     )
     INSERT INTO pricing_market_trade_rollup_rederive_queue (
       catalog_catalog_item_id, product_id, day, queued_at, generation
     )
     SELECT DISTINCT catalog_catalog_item_id, product_id,
            (sold_at AT TIME ZONE 'UTC')::date, $2, 1
     FROM affected
     WHERE sold_at IS NOT NULL
     ON CONFLICT (catalog_catalog_item_id, product_id, day) DO UPDATE
     SET queued_at = GREATEST(
           pricing_market_trade_rollup_rederive_queue.queued_at,
           EXCLUDED.queued_at
         ),
         generation = pricing_market_trade_rollup_rederive_queue.generation + 1"#;
/// Excludes the lines of the orders a fraud warning names.
pub const ORDER_FRAUD_SQL: &str = r#"WITH affected AS (
           UPDATE pricing_market_trades
           SET excluded = true,
               exclusion_reason = 'fraud-flagged',
               updated_at = $2
           WHERE order_id = ANY($1::text[])
             AND (excluded = false OR exclusion_reason = 'self-dealing')
           RETURNING catalog_catalog_item_id, product_id, sold_at
         )
         INSERT INTO pricing_market_trade_rollup_rederive_queue (
           catalog_catalog_item_id, product_id, day, queued_at, generation
         )
         SELECT DISTINCT catalog_catalog_item_id, product_id,
                (sold_at AT TIME ZONE 'UTC')::date, $2, 1
         FROM affected
         WHERE sold_at IS NOT NULL
         ON CONFLICT (catalog_catalog_item_id, product_id, day) DO UPDATE
         SET queued_at = GREATEST(
               pricing_market_trade_rollup_rederive_queue.queued_at,
               EXCLUDED.queued_at
             ),
             generation = pricing_market_trade_rollup_rederive_queue.generation + 1"#;
/// The latest hold placement of an account.
pub const HOLD_CUTOFF_SQL: &str = r#"INSERT INTO pricing_market_trade_payout_review_cutoffs (account_id, placed_at)
         VALUES ($1, $2)
         ON CONFLICT (account_id) DO UPDATE SET placed_at = EXCLUDED.placed_at
         WHERE pricing_market_trade_payout_review_cutoffs.placed_at < EXCLUDED.placed_at"#;
/// Records a flagged cluster and excludes or restores the pairs it changes.
pub const FLAGGED_SQL: &str = r#"WITH linkage_state AS (
           INSERT INTO pricing_market_trade_linkage_clusters (
             cluster_hash, signal_kind, account_ids, flagged, updated_at, stream_version
           ) VALUES ($1, $2, $3::text[], true, $4, $5)
           ON CONFLICT (cluster_hash) DO UPDATE SET
             signal_kind = EXCLUDED.signal_kind,
             account_ids = EXCLUDED.account_ids,
             flagged = true,
             updated_at = EXCLUDED.updated_at,
             stream_version = EXCLUDED.stream_version
           WHERE pricing_market_trade_linkage_clusters.stream_version < EXCLUDED.stream_version
             AND (pricing_market_trade_linkage_clusters.stream_version <> 0 OR NOT EXISTS (
               SELECT 1 FROM event_subscription_checkpoints AS legacy
               WHERE legacy.checkpoint_key = 'pricing-market-trades-projection:settlement:v1'
                 AND legacy.last_global_position >= $7::bigint
                 AND NOT EXISTS (
                   SELECT 1 FROM event_subscription_applications AS application
                   WHERE application.projection_key = legacy.checkpoint_key
                     AND application.event_id = $8 AND application.status <> 'applied'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM event_projection_poison_events AS poison
                   WHERE poison.projection_key = legacy.checkpoint_key
                     AND poison.event_id = $8 AND poison.state <> 'resolved'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM event_projection_blocked_streams AS blocked
                   WHERE blocked.projection_key = legacy.checkpoint_key
                     AND blocked.stream_id = $6 AND blocked.state IN ('blocked', 'retrying')
                     AND blocked.first_blocked_global_position <= $7::bigint
                 )
             ))
           RETURNING cluster_hash
         ), newly_excluded AS (
           UPDATE pricing_market_trades
           SET excluded = true,
               exclusion_reason = 'self-dealing',
               updated_at = $4
           WHERE excluded = false
             AND EXISTS (SELECT 1 FROM linkage_state)
             AND buyer_account_id = ANY($3::text[])
             AND seller_account_id = ANY($3::text[])
           RETURNING catalog_catalog_item_id, product_id, sold_at
         ), stale_reincluded AS (
           UPDATE pricing_market_trades AS trade
           SET excluded = false,
               exclusion_reason = NULL,
               updated_at = $4
           WHERE trade.exclusion_reason = 'self-dealing'
             AND EXISTS (SELECT 1 FROM linkage_state)
             AND NOT (
               (trade.buyer_account_id = ANY($3::text[])
                AND trade.seller_account_id = ANY($3::text[]))
               OR EXISTS (
                 SELECT 1
                 FROM pricing_market_trade_linkage_clusters AS cluster
                 WHERE cluster.flagged = true
                   AND cluster.cluster_hash <> $1
                   AND cluster.account_ids @> ARRAY[
                     trade.buyer_account_id,
                     trade.seller_account_id
                   ]::text[]
               )
             )
           RETURNING catalog_catalog_item_id, product_id, sold_at
         ), affected AS (
           SELECT * FROM newly_excluded
           UNION ALL
           SELECT * FROM stale_reincluded
         )
         INSERT INTO pricing_market_trade_rollup_rederive_queue (
           catalog_catalog_item_id, product_id, day, queued_at, generation
         )
         SELECT DISTINCT catalog_catalog_item_id, product_id,
                (sold_at AT TIME ZONE 'UTC')::date, $4, 1
         FROM affected
         WHERE sold_at IS NOT NULL
         ON CONFLICT (catalog_catalog_item_id, product_id, day) DO UPDATE
         SET queued_at = GREATEST(
               pricing_market_trade_rollup_rederive_queue.queued_at,
               EXCLUDED.queued_at
             ),
             generation = pricing_market_trade_rollup_rederive_queue.generation + 1"#;
/// Records a cleared cluster and restores the pairs nothing else covers.
pub const CLEARED_SQL: &str = r#"WITH linkage_state AS (
           INSERT INTO pricing_market_trade_linkage_clusters (
             cluster_hash, signal_kind, account_ids, flagged, updated_at, stream_version
           ) VALUES ($1, $2, $3::text[], false, $4, $5)
           ON CONFLICT (cluster_hash) DO UPDATE SET
             signal_kind = EXCLUDED.signal_kind,
             account_ids = EXCLUDED.account_ids,
             flagged = false,
             updated_at = EXCLUDED.updated_at,
             stream_version = EXCLUDED.stream_version
           WHERE pricing_market_trade_linkage_clusters.stream_version < EXCLUDED.stream_version
             AND (pricing_market_trade_linkage_clusters.stream_version <> 0 OR NOT EXISTS (
               SELECT 1 FROM event_subscription_checkpoints AS legacy
               WHERE legacy.checkpoint_key = 'pricing-market-trades-projection:settlement:v1'
                 AND legacy.last_global_position >= $7::bigint
                 AND NOT EXISTS (
                   SELECT 1 FROM event_subscription_applications AS application
                   WHERE application.projection_key = legacy.checkpoint_key
                     AND application.event_id = $8 AND application.status <> 'applied'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM event_projection_poison_events AS poison
                   WHERE poison.projection_key = legacy.checkpoint_key
                     AND poison.event_id = $8 AND poison.state <> 'resolved'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM event_projection_blocked_streams AS blocked
                   WHERE blocked.projection_key = legacy.checkpoint_key
                     AND blocked.stream_id = $6 AND blocked.state IN ('blocked', 'retrying')
                     AND blocked.first_blocked_global_position <= $7::bigint
                 )
             ))
           RETURNING cluster_hash
         ), affected AS (
           UPDATE pricing_market_trades AS trade
           SET excluded = false,
               exclusion_reason = NULL,
               updated_at = $4
           WHERE trade.exclusion_reason = 'self-dealing'
             AND EXISTS (SELECT 1 FROM linkage_state)
             AND NOT EXISTS (
               SELECT 1
               FROM pricing_market_trade_linkage_clusters AS cluster
               WHERE cluster.flagged = true
                 AND cluster.cluster_hash <> $1
                 AND cluster.account_ids @> ARRAY[
                   trade.buyer_account_id,
                   trade.seller_account_id
                 ]::text[]
             )
           RETURNING catalog_catalog_item_id, product_id, sold_at
         )
         INSERT INTO pricing_market_trade_rollup_rederive_queue (
           catalog_catalog_item_id, product_id, day, queued_at, generation
         )
         SELECT DISTINCT catalog_catalog_item_id, product_id,
                (sold_at AT TIME ZONE 'UTC')::date, $4, 1
         FROM affected
         WHERE sold_at IS NOT NULL
         ON CONFLICT (catalog_catalog_item_id, product_id, day) DO UPDATE
         SET queued_at = GREATEST(
               pricing_market_trade_rollup_rederive_queue.queued_at,
               EXCLUDED.queued_at
             ),
             generation = pricing_market_trade_rollup_rederive_queue.generation + 1"#;
/// The order an authenticity case is about.
pub const CASE_SQL: &str = r#"INSERT INTO pricing_market_trade_authenticity_cases (case_id, order_id, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (case_id) DO UPDATE SET
           order_id = EXCLUDED.order_id,
           updated_at = EXCLUDED.updated_at"#;
/// Marks the lines of a passed case's order.
pub const VERIFIED_SQL: &str = r#"UPDATE pricing_market_trades
         SET verified = true,
             updated_at = $2
         WHERE order_id = (
           SELECT order_id FROM pricing_market_trade_authenticity_cases WHERE case_id = $1
         )"#;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

const fn replay(
    source: &'static str,
    version: u32,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "pricing",
        version,
        revision: REVISION,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "market trades mutation rejected",
        interrupted: "market trades transaction interrupted",
    }
}

pub const ORDERING: Replay = replay("ordering", 3, ORDERING_KEY, &ORDERING_EVENT_TYPES);
pub const FULFILLMENT: Replay = replay(
    "fulfillment",
    1,
    FULFILLMENT_KEY,
    &FULFILLMENT_EVENT_TYPES,
);
pub const IDENTITY: Replay = replay("identity", 1, IDENTITY_KEY, &IDENTITY_EVENT_TYPES);
pub const PAYMENTS: Replay = replay("payments", 1, PAYMENTS_KEY, &PAYMENTS_EVENT_TYPES);
pub const AUTHENTICITY: Replay = replay(
    "authenticity",
    1,
    AUTHENTICITY_KEY,
    &AUTHENTICITY_EVENT_TYPES,
);
pub const SETTLEMENT: Replay = replay("settlement", 2, SETTLEMENT_KEY, &SETTLEMENT_EVENT_TYPES);

/// One incumbent statement and the values node-postgres would bind: SQL NULL
/// or its text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    /// The handler's statements in order; none for a fact it skips.
    Run(Vec<Statement>),
    /// A shape this port does not bind (a payload that is not an object, or an
    /// array or object where the incumbent binds one value): the member stalls
    /// without writing.
    Stall(&'static str),
    /// The incumbent's handler throws: both sides quarantine the stream. A
    /// throw after an earlier statement discards it with the fact, so it is
    /// planned before anything runs.
    Throw(&'static str),
}

/// Where the handler stops: `Step::Stall` or `Step::Throw`.
#[derive(Debug)]
enum Halt {
    Stall(&'static str),
    Throw(&'static str),
}

type Bind = Option<String>;

/// node-postgres's `prepareValue` for one value: null and undefined are NULL,
/// a string itself, and a number or boolean its JavaScript `toString`.
fn scalar(value: Option<&Value>, member: &'static str) -> Result<Bind, Halt> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(n @ Value::Number(_)) => Some(js::stringify(n)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Halt::Stall(member)),
    })
}

/// node-postgres's `arrayString` over values it has prepared.
fn array(items: &[Bind]) -> Bind {
    let items: Vec<String> = items
        .iter()
        .map(|item| match item {
            None => "NULL".to_owned(),
            Some(s) => format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\"")),
        })
        .collect();
    Some(format!("{{{}}}", items.join(",")))
}

/// A string member trimmed as the incumbent's normalizers read it; anything
/// else is the empty string.
fn trimmed(value: Option<&Value>) -> &str {
    value.and_then(Value::as_str).map_or("", js::trim)
}

const fn run(sql: &'static str, values: Vec<Bind>) -> Statement {
    Statement { sql, values }
}

fn order_created(fact: &Fact, data: &Map<String, Value>) -> Result<Vec<Statement>, Halt> {
    let read = |key: &'static str| scalar(data.get(key), key);
    // `SALE_CHANNEL_BY_ORDER_SOURCE_TYPE[sourceType]`. Anything else is not a
    // channel, and the table refuses the line on both sides.
    let channel = match read("sourceType")?.as_deref() {
        Some("cart-checkout") => Some("listing"),
        Some("buy-now") => Some("buy-now"),
        Some("offer-acceptance") => Some("offer-accepted"),
        _ => None,
    };
    let order = read("orderId")?;
    let (seller, buyer) = (read("sellerAccountId")?, read("buyerAccountId")?);
    let accounts = array(&[seller.clone(), buyer.clone()]);
    let Some(Value::Array(lines)) = data.get("lines") else {
        return Err(Halt::Throw("lines"));
    };
    let member = |line: &Value, key: &'static str| match line {
        Value::Null => Err(Halt::Throw("lines")),
        line => scalar(line.get(key), key),
    };
    let ids = lines
        .iter()
        .map(|line| member(line, "lineId"))
        .collect::<Result<Vec<_>, _>>()?;
    let mut statements = vec![
        run(LOCK_SQL, vec![accounts.clone()]),
        run(RETAIN_LINES_SQL, vec![order.clone(), array(&ids)]),
    ];
    for (line, id) in lines.iter().zip(ids) {
        statements.push(run(
            INSERT_LINE_SQL,
            vec![
                order.clone(),
                id,
                member(line, "inventoryItemId")?,
                seller.clone(),
                buyer.clone(),
                member(line, "catalogItemId")?,
                member(line, "productId")?,
                member(line, "unitPriceAmount")?,
                member(line, "quantity")?,
                channel.map(str::to_owned),
                Some(fact.recorded_at.clone()),
            ],
        ));
    }
    statements.push(run(CREATION_CUTOFF_SQL, vec![order, accounts]));
    Ok(statements)
}

/// `data.orderIds`, or None where `data.orderIds.length === 0` returns. A
/// value without a length binds as it is, for PostgreSQL to refuse.
fn order_ids(data: &Map<String, Value>) -> Result<Option<Bind>, Halt> {
    const MEMBER: &str = "orderIds";
    Ok(match data.get(MEMBER) {
        None | Some(Value::Null) => return Err(Halt::Throw(MEMBER)),
        Some(Value::Array(ids)) if ids.is_empty() => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(Value::Array(ids)) => {
            let ids = ids
                .iter()
                .map(|id| scalar(Some(id), MEMBER))
                .collect::<Result<Vec<_>, _>>()?;
            Some(array(&ids))
        }
        value => Some(scalar(value, MEMBER)?),
    })
}

fn shipment_created(fact: &Fact, data: &Map<String, Value>) -> Result<Vec<Statement>, Halt> {
    let lines = match data.get("lines") {
        Some(Value::Array(lines)) => lines,
        // `for...of` over a string: its characters have no `orderLineId`, and
        // an update for a null line matches nothing.
        Some(Value::String(_)) => return Ok(vec![]),
        _ => return Err(Halt::Throw("lines")),
    };
    lines
        .iter()
        .map(|line| {
            if line.is_null() {
                return Err(Halt::Throw("lines"));
            }
            Ok(run(
                SHIPMENT_SQL,
                vec![
                    scalar(data.get("orderId"), "orderId")?,
                    scalar(line.get("orderLineId"), "orderLineId")?,
                    scalar(data.get("shipmentId"), "shipmentId")?,
                    Some(fact.recorded_at.clone()),
                ],
            ))
        })
        .collect()
}

/// `normalizePayoutReviewHoldPayload`: the trimmed account id, or a throw.
fn hold_account(data: &Map<String, Value>) -> Result<&str, Halt> {
    let account = trimmed(data.get("accountId"));
    if account.is_empty() {
        return Err(Halt::Throw("accountId"));
    }
    if !(1..=500).contains(&js::length(trimmed(data.get("reason")))) {
        return Err(Halt::Throw("reason"));
    }
    if !matches!(
        data.get("source").and_then(Value::as_str),
        Some("operator" | "risk-alert" | "badge-migration")
    ) {
        return Err(Halt::Throw("source"));
    }
    match data.get("sourceReference") {
        None | Some(Value::Null) => {}
        reference if !trimmed(reference).is_empty() => {}
        _ => return Err(Halt::Throw("sourceReference")),
    }
    Ok(account)
}

/// `normalizeAccountLinkageFlaggedPayload`, which a clear shares, as the
/// statement's binds: the hash, the kind and the distinct trimmed accounts in
/// JavaScript's order, then the fact's time, version, stream, position and id.
fn linkage(fact: &Fact, data: &Map<String, Value>) -> Result<Vec<Bind>, Halt> {
    let hash = data
        .get("clusterHash")
        .and_then(Value::as_str)
        .filter(|h| {
            h.len() == 64 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        })
        .ok_or(Halt::Throw("clusterHash"))?;
    let kind = data
        .get("signalKind")
        .and_then(Value::as_str)
        .filter(|k| matches!(*k, "shared-instrument" | "shared-address"))
        .ok_or(Halt::Throw("signalKind"))?;
    let Some(Value::Array(entries)) = data.get("accountIds") else {
        return Err(Halt::Throw("accountIds"));
    };
    let mut accounts: Vec<String> = Vec::new();
    for entry in entries {
        let account = trimmed(Some(entry));
        if !accounts.iter().any(|a| a == account) {
            accounts.push(account.to_owned());
        }
    }
    js::sort(&mut accounts);
    if accounts.len() < 2 || accounts.iter().any(String::is_empty) {
        return Err(Halt::Throw("accountIds"));
    }
    let accounts: Vec<Bind> = accounts.into_iter().map(Some).collect();
    Ok(vec![
        Some(hash.to_owned()),
        Some(kind.to_owned()),
        array(&accounts),
        Some(fact.recorded_at.clone()),
        Some(fact.version.to_string()),
        Some(fact.stream.clone()),
        Some(fact.position.to_string()),
        Some(fact.id.clone()),
    ])
}

/// The incumbent's handler for a fact of this group, as a plan, or None for a
/// type the group does not handle.
pub fn plan(fact: &Fact) -> Option<Step> {
    let kind = fact.kind.as_str();
    if ![
        &ORDERING_EVENT_TYPES[..],
        &FULFILLMENT_EVENT_TYPES,
        &IDENTITY_EVENT_TYPES,
        &PAYMENTS_EVENT_TYPES,
        &AUTHENTICITY_EVENT_TYPES,
        &SETTLEMENT_EVENT_TYPES,
    ]
    .iter()
    .any(|types| types.contains(&kind))
    {
        return None;
    }
    let Value::Object(data) = &fact.payload else {
        return Some(Step::Stall("payload"));
    };
    Some(match statements(kind, fact, data) {
        Ok(statements) => Step::Run(statements),
        Err(Halt::Stall(member)) => Step::Stall(member),
        Err(Halt::Throw(member)) => Step::Throw(member),
    })
}

fn statements(
    kind: &str,
    fact: &Fact,
    data: &Map<String, Value>,
) -> Result<Vec<Statement>, Halt> {
    let recorded = || Some(fact.recorded_at.clone());
    // One statement over two members of the payload.
    let pair = |sql, a: &'static str, b: &'static str| {
        Ok(vec![run(
            sql,
            vec![scalar(data.get(a), a)?, scalar(data.get(b), b)?],
        )])
    };
    match kind {
        ORDER_CREATED => order_created(fact, data),
        ORDER_READY => pair(SOLD_SQL, "orderId", "readyForFulfillmentAt"),
        ORDER_CANCELLED => pair(CANCELLED_SQL, "orderId", "cancelledAt"),
        SHIPMENT_CREATED => shipment_created(fact, data),
        SHIPMENT_DELIVERED => pair(SETTLED_SQL, "shipmentId", "deliveredAt"),
        SHIPMENT_RETURNED => pair(RETURNED_SQL, "shipmentId", "returnedAt"),
        BADGE_ASSIGNED => {
            if data.get("badgeKey").and_then(Value::as_str) != Some("manual-payout-review") {
                return Ok(vec![]);
            }
            let account = fact
                .stream
                .strip_prefix(ACCOUNT_STREAM_PREFIX)
                .ok_or(Halt::Throw("streamId"))?;
            Ok(vec![run(
                ACCOUNT_FRAUD_SQL,
                vec![Some(account.to_owned()), recorded()],
            )])
        }
        PAYMENT_CAPTURED => {
            let Some(orders) = order_ids(data)? else {
                return Ok(vec![]);
            };
            let currency = scalar(data.get("currencyCode"), "currencyCode")?;
            let captured = scalar(data.get("capturedAt"), "capturedAt")?;
            Ok(vec![
                run(
                    DENOMINATION_SQL,
                    vec![orders.clone(), currency, captured.clone()],
                ),
                run(CURRENCY_SQL, vec![orders, captured]),
            ])
        }
        FRAUD_WARNING => {
            let Some(orders) = order_ids(data)? else {
                return Ok(vec![]);
            };
            let received = scalar(data.get("receivedAt"), "receivedAt")?;
            Ok(vec![run(ORDER_FRAUD_SQL, vec![orders, received])])
        }
        CASE_OPENED => Ok(vec![run(
            CASE_SQL,
            vec![
                scalar(data.get("caseId"), "caseId")?,
                scalar(data.get("orderId"), "orderId")?,
                scalar(data.get("openedAt"), "openedAt")?,
            ],
        )]),
        VERDICT_RECORDED => {
            if data.get("verdict").and_then(Value::as_str) != Some("passed") {
                return Ok(vec![]);
            }
            Ok(vec![run(
                VERIFIED_SQL,
                vec![scalar(data.get("caseId"), "caseId")?, recorded()],
            )])
        }
        LINKAGE_FLAGGED => Ok(vec![run(FLAGGED_SQL, linkage(fact, data)?)]),
        LINKAGE_CLEARED => Ok(vec![run(CLEARED_SQL, linkage(fact, data)?)]),
        _ => {
            let account = Some(hold_account(data)?.to_owned());
            Ok(vec![
                run(LOCK_SQL, vec![array(std::slice::from_ref(&account))]),
                run(HOLD_CUTOFF_SQL, vec![account.clone(), recorded()]),
                run(HOLD_FRAUD_SQL, vec![account, recorded()]),
            ])
        }
    }
}
