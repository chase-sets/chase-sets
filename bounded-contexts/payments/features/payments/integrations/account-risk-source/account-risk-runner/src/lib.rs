//! The leased Payments account risk source group: Settlement's payout review
//! hold facts and Payments' own fraud facts into `payments_account_risk_sources`,
//! both subscriptions under the group's one lease, with the group's
//! truncating reset-and-replay recovery and the operator's blocked-stream retry
//! of either member. No bootstrap, wake or readiness.
pub const SUBSCRIPTION: &str = "payments.account-risk-source-projection";
pub const PROJECTION: &str = "payments-account-risk-source-projection";
pub const LEASE: &str = "projection-group:payments.payments-account-risk-source-projection";
pub const SETTLEMENT_KEY: &str = "payments-account-risk-source-projection:settlement:v1";
pub const PAYMENTS_KEY: &str = "payments-account-risk-source-projection:payments:v1";
pub const SETTLEMENT_EVENT_TYPES: [&str; 2] = [HOLD_PLACED, HOLD_RELEASED];
pub const PAYMENTS_EVENT_TYPES: [&str; 3] = [FRAUD_WARNING, REVIEW_OPENED, REVIEW_CLOSED];
/// The subscriptions' manifest orders.
pub const SETTLEMENT_ORDER: u32 = 30;
pub const PAYMENTS_ORDER: u32 = 31;
/// The group's `ownedTables`. Its reset truncates them: the fraud counts add to
/// the stored row, so a replay over kept rows would count each fact again.
pub const OWNED_TABLES: &[&str] = &["payments_account_risk_sources"];
pub const TRUNCATE: &str = "TRUNCATE TABLE payments_account_risk_sources";

pub const HOLD_PLACED: &str = "settlement.payout-review-hold.placed";
pub const HOLD_RELEASED: &str = "settlement.payout-review-hold.released";
pub const FRAUD_WARNING: &str = "payments.payment-fraud-warning-received";
pub const REVIEW_OPENED: &str = "payments.payment-fraud-review-opened";
pub const REVIEW_CLOSED: &str = "payments.payment-fraud-review-closed";

/// The incumbent's statements, verbatim.
pub const HOLD_SQL: &str = r#"INSERT INTO payments_account_risk_sources (
       account_id,
       payout_review_hold,
       updated_at
     ) VALUES ($1, $2, $3)
     ON CONFLICT (account_id) DO UPDATE SET
       payout_review_hold = EXCLUDED.payout_review_hold,
       updated_at = EXCLUDED.updated_at"#;
pub const WARNING_SQL: &str = r#"INSERT INTO payments_account_risk_sources (
           account_id,
           stripe_fraud_flag,
           stripe_fraud_flagged_at,
           stripe_fraud_signal_count,
           updated_at
         ) VALUES ($1, TRUE, $2, 1, $2)
         ON CONFLICT (account_id) DO UPDATE SET
           stripe_fraud_flag = TRUE,
           stripe_fraud_flagged_at = COALESCE(
             payments_account_risk_sources.stripe_fraud_flagged_at,
             EXCLUDED.stripe_fraud_flagged_at
           ),
           stripe_fraud_signal_count = payments_account_risk_sources.stripe_fraud_signal_count + 1,
           updated_at = EXCLUDED.updated_at"#;
pub const OPENED_SQL: &str = r#"INSERT INTO payments_account_risk_sources (
           account_id,
           stripe_fraud_flag,
           stripe_fraud_flagged_at,
           stripe_review_open_count,
           updated_at
         ) VALUES ($1, TRUE, $2, 1, $2)
         ON CONFLICT (account_id) DO UPDATE SET
           stripe_fraud_flag = TRUE,
           stripe_fraud_flagged_at = COALESCE(
             payments_account_risk_sources.stripe_fraud_flagged_at,
             EXCLUDED.stripe_fraud_flagged_at
           ),
           stripe_review_open_count = payments_account_risk_sources.stripe_review_open_count + 1,
           updated_at = EXCLUDED.updated_at"#;
pub const CLOSED_SQL: &str = r#"INSERT INTO payments_account_risk_sources (
           account_id,
           stripe_fraud_flag,
           stripe_review_open_count,
           updated_at
         ) VALUES ($1, $2, 0, $3)
         ON CONFLICT (account_id) DO UPDATE SET
           stripe_fraud_flag = CASE
             WHEN $2 = FALSE AND payments_account_risk_sources.stripe_fraud_signal_count = 0 THEN FALSE
             ELSE payments_account_risk_sources.stripe_fraud_flag
           END,
           stripe_review_open_count = GREATEST(0, payments_account_risk_sources.stripe_review_open_count - 1),
           updated_at = EXCLUDED.updated_at"#;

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
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "payments",
        version: 1,
        revision: 1,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "account risk source mutation rejected",
        interrupted: "account risk source transaction interrupted",
    }
}

pub const SETTLEMENT: Replay = replay("settlement", SETTLEMENT_KEY, &SETTLEMENT_EVENT_TYPES);
pub const PAYMENTS: Replay = replay("payments", PAYMENTS_KEY, &PAYMENTS_EVENT_TYPES);

/// One incumbent statement and the values node-postgres would bind: SQL NULL
/// or its text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    Run(Statement),
    /// A shape this port does not bind (a payload that is not an object, or a
    /// member node-postgres would send as JSON text or an array literal): the
    /// member stalls without writing.
    Stall(&'static str),
    /// The incumbent's handler throws: both sides poison the stream.
    Throw(&'static str),
}

/// node-postgres's `prepareValue` for a member read from the payload: a
/// missing or null value is NULL, a string itself, and a number or boolean
/// its JavaScript `toString`. Objects and arrays are not ported.
fn bind(value: Option<&Value>) -> Result<Option<String>, ()> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(n @ Value::Number(_)) => Some(js::stringify(n)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(()),
    })
}

/// A string member trimmed as the incumbent's normalizer reads it; anything
/// else is the empty string.
fn trimmed<'v>(data: &'v Map<String, Value>, key: &str) -> &'v str {
    match data.get(key) {
        Some(Value::String(s)) => js::trim(s),
        _ => "",
    }
}

/// `normalizePayoutReviewHoldPayload`: the trimmed account id, or the check
/// it fails, in the incumbent's order.
fn hold_account(data: &Map<String, Value>) -> Result<&str, &'static str> {
    let account = trimmed(data, "accountId");
    let reason = js::length(trimmed(data, "reason"));
    let reference_empty = match data.get("sourceReference") {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) => js::trim(s).is_empty(),
        Some(_) => true,
    };
    if account.is_empty() {
        return Err("accountId");
    }
    if !(1..=500).contains(&reason) {
        return Err("reason");
    }
    if !matches!(
        data.get("source").and_then(Value::as_str),
        Some("operator" | "risk-alert" | "badge-migration")
    ) {
        return Err("source");
    }
    if reference_empty {
        return Err("sourceReference");
    }
    Ok(account)
}

/// The payload members a statement binds, in bind order.
fn members(data: &Map<String, Value>, reads: &[&'static str]) -> Result<Vec<Option<String>>, Step> {
    reads
        .iter()
        .map(|key| bind(data.get(*key)).map_err(|()| Step::Stall(key)))
        .collect()
}

/// The incumbent's handler for a fact of this group, as a plan, or None for a
/// type the group does not handle.
pub fn plan(fact: &Fact) -> Option<Step> {
    let kind = fact.kind.as_str();
    if !SETTLEMENT_EVENT_TYPES.contains(&kind) && !PAYMENTS_EVENT_TYPES.contains(&kind) {
        return None;
    }
    let Value::Object(data) = &fact.payload else {
        return Some(Step::Stall("payload"));
    };
    let run = |sql, values| Some(Step::Run(Statement { sql, values }));
    match kind {
        HOLD_PLACED | HOLD_RELEASED => match hold_account(data) {
            Ok(account) => run(
                HOLD_SQL,
                vec![
                    Some(account.to_owned()),
                    Some((kind == HOLD_PLACED).to_string()),
                    Some(fact.recorded_at.clone()),
                ],
            ),
            Err(check) => Some(Step::Throw(check)),
        },
        FRAUD_WARNING => match members(data, &["buyerAccountId", "receivedAt"]) {
            Ok(values) => run(WARNING_SQL, values),
            Err(step) => Some(step),
        },
        REVIEW_OPENED => match members(data, &["buyerAccountId", "openedAt"]) {
            Ok(values) => run(OPENED_SQL, values),
            Err(step) => Some(step),
        },
        _ => match members(data, &["buyerAccountId", "closedAt"]) {
            Ok(values) => {
                // `data.outcome !== "approved"`, bound between the account and the time.
                let flagged = data.get("outcome").and_then(Value::as_str) != Some("approved");
                run(
                    CLOSED_SQL,
                    vec![
                        values[0].clone(),
                        Some(flagged.to_string()),
                        values[1].clone(),
                    ],
                )
            }
            Err(step) => Some(step),
        },
    }
}
