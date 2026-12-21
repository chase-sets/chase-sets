//! The leased risk alert queue projection: account, listing, review and
//! payment facts feed the velocity sources, each write recounts the account
//! under the risk-alert threshold policy, and an operator's action moves an
//! alert. Its four subscriptions run under the group's one lease, with the
//! group's replay-only reset-and-replay recovery and the operator's
//! blocked-stream retry of any member. No bootstrap, wake or readiness. See
//! the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Number, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod policy;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use policy::Thresholds;

pub const SUBSCRIPTION: &str = "platform-operations.risk-alert-queue-projection";
pub const PROJECTION: &str = "risk-alert-queue-projection";
pub const LEASE: &str = "projection-group:platform-operations.risk-alert-queue-projection";
pub const ACCOUNTS_KEY: &str = "risk-alert-queue-projection:identity:v1";
pub const MARKETPLACE_KEY: &str = "risk-alert-queue-projection:marketplace:v2";
pub const PAYMENTS_KEY: &str = "risk-alert-queue-projection:payments:v1";
pub const ACTIONS_KEY: &str = "risk-alert-queue-projection:platform-operations:v1";
pub const ACCOUNT_CREATED: &str = "identity.account.created";
pub const LISTING_CREATED: &str = "marketplace.listing.created";
pub const REVIEW_SUBMITTED: &str = "marketplace.review.submitted";
pub const PAYMENT_CREATED: &str = "payments.payment-created";
pub const PAYMENT_DISPUTED: &str = "payments.payment-disputed";
pub const ACTION_RECORDED: &str = "platform-operations.risk-alert.action-recorded";
/// The worker graph's order, which each member's event page binds.
pub const ACCOUNTS_EVENT_TYPES: [&str; 1] = [ACCOUNT_CREATED];
pub const MARKETPLACE_EVENT_TYPES: [&str; 2] = [LISTING_CREATED, REVIEW_SUBMITTED];
pub const PAYMENTS_EVENT_TYPES: [&str; 2] = [PAYMENT_CREATED, PAYMENT_DISPUTED];
pub const ACTIONS_EVENT_TYPES: [&str; 1] = [ACTION_RECORDED];
/// The subscriptions' manifest orders.
pub const ACCOUNTS_ORDER: u32 = 62;
pub const MARKETPLACE_ORDER: u32 = 63;
pub const PAYMENTS_ORDER: u32 = 64;
pub const ACTIONS_ORDER: u32 = 65;
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: [&str; 3] = [
    "platform_operations_risk_alert_account_sources",
    "platform_operations_risk_alert_velocity_sources",
    "platform_operations_risk_alert_queue_pages",
];

const fn replay(
    source: &'static str,
    version: i32,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "platform-operations",
        version,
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
        rejected: "risk alert mutation rejected",
        interrupted: "risk alert transaction interrupted",
    }
}

pub const ACCOUNTS: Replay = replay("identity", 1, ACCOUNTS_KEY, &ACCOUNTS_EVENT_TYPES);
pub const MARKETPLACE: Replay =
    replay("marketplace", 2, MARKETPLACE_KEY, &MARKETPLACE_EVENT_TYPES);
pub const PAYMENTS: Replay = replay("payments", 1, PAYMENTS_KEY, &PAYMENTS_EVENT_TYPES);
pub const ACTIONS: Replay = replay("platform-operations", 1, ACTIONS_KEY, &ACTIONS_EVENT_TYPES);

/// The incumbent's statements, verbatim.
pub const ACCOUNT_SQL: &str = r#"INSERT INTO platform_operations_risk_alert_account_sources (account_id, account_created_at, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (account_id) DO UPDATE SET
           account_created_at = COALESCE(
             platform_operations_risk_alert_account_sources.account_created_at,
             EXCLUDED.account_created_at
           ),
           updated_at = EXCLUDED.updated_at"#;
pub const REVIEWER_SQL: &str = r#"UPDATE platform_operations_risk_alert_velocity_sources
         SET reviewer_account_created_at = $2,
             updated_at = $3
         WHERE reviewer_account_id = $1
           AND reviewer_account_created_at IS NULL"#;
pub const TOUCHED_SQL: &str = r#"SELECT DISTINCT account_id
         FROM platform_operations_risk_alert_velocity_sources
         WHERE reviewer_account_id = $1
            OR account_id = $1"#;
pub const SOURCE_SQL: &str = r#"INSERT INTO platform_operations_risk_alert_velocity_sources (
       source_kind,
       source_id,
       account_id,
       occurred_at,
       amount_cents,
       amount_currency_code,
       source_stream_version,
       reviewer_account_id,
       reviewer_account_created_at,
       updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8,
       (SELECT account_created_at FROM platform_operations_risk_alert_account_sources WHERE account_id = $8),
       $9
     )
     ON CONFLICT (source_kind, source_id, account_id) DO UPDATE SET
       occurred_at = EXCLUDED.occurred_at,
       amount_cents = EXCLUDED.amount_cents,
       amount_currency_code = EXCLUDED.amount_currency_code,
       source_stream_version = EXCLUDED.source_stream_version,
       reviewer_account_id = EXCLUDED.reviewer_account_id,
       reviewer_account_created_at = COALESCE(
         EXCLUDED.reviewer_account_created_at,
         platform_operations_risk_alert_velocity_sources.reviewer_account_created_at
       ),
       updated_at = EXCLUDED.updated_at
     WHERE EXCLUDED.source_stream_version IS NULL
        OR platform_operations_risk_alert_velocity_sources.source_stream_version IS NULL
        OR platform_operations_risk_alert_velocity_sources.source_stream_version < EXCLUDED.source_stream_version"#;
pub const COUNTERS_SQL: &str = r#"WITH counters AS (
       SELECT
         COUNT(*) FILTER (
           WHERE source_kind = 'chargeback-received'
             AND occurred_at >= $2::timestamptz - ($3::text || ' days')::interval
         )::integer AS chargeback_30d_count,
         COUNT(*) FILTER (
           WHERE source_kind = 'seller-payment-created'
             AND occurred_at >= $2::timestamptz - ($3::text || ' days')::interval
         )::integer AS seller_payment_30d_count,
         COUNT(*) FILTER (
           WHERE source_kind = 'listing-created'
             AND occurred_at >= $2::timestamptz - ($4::text || ' hours')::interval
         )::integer AS listing_24h_count,
         COALESCE(SUM(amount_cents) FILTER (
           WHERE source_kind = 'listing-created'
             AND occurred_at >= $2::timestamptz - ($4::text || ' hours')::interval
             AND amount_currency_code = $7
         ), 0)::bigint AS listing_24h_value_cents,
         COUNT(*) FILTER (
           WHERE source_kind = 'review-received'
             AND occurred_at >= $2::timestamptz - ($5::text || ' hours')::interval
         )::integer AS review_24h_count,
         ROUND((
           percentile_cont(0.5) WITHIN GROUP (
             ORDER BY EXTRACT(EPOCH FROM (occurred_at - reviewer_account_created_at)) / 86400
           ) FILTER (
             WHERE source_kind = 'review-received'
               AND occurred_at >= $2::timestamptz - ($5::text || ' hours')::interval
               AND reviewer_account_created_at IS NOT NULL
           )
         )::numeric, 2) AS review_24h_median_reviewer_age_days,
         COUNT(*) FILTER (
           WHERE source_kind = 'buyer-payment-created'
             AND occurred_at >= $2::timestamptz - ($6::text || ' hours')::interval
         )::integer AS buyer_order_24h_count,
         COALESCE(SUM(amount_cents) FILTER (
           WHERE source_kind = 'buyer-payment-created'
             AND occurred_at >= $2::timestamptz - ($6::text || ' hours')::interval
         ), 0)::bigint AS buyer_spend_24h_cents
       FROM platform_operations_risk_alert_velocity_sources
       WHERE account_id = $1
     )
     SELECT
       account.account_created_at::text AS account_created_at,
       counters.chargeback_30d_count::text AS chargeback_30d_count,
       CASE
         WHEN counters.seller_payment_30d_count = 0 THEN '0'
         ELSE FLOOR(counters.chargeback_30d_count::numeric * 10000 / counters.seller_payment_30d_count)::text
       END AS chargeback_30d_rate_bps,
       counters.listing_24h_count::text AS listing_24h_count,
       counters.listing_24h_value_cents::text AS listing_24h_value_cents,
       counters.review_24h_count::text AS review_24h_count,
       counters.review_24h_median_reviewer_age_days::text AS review_24h_median_reviewer_age_days,
       counters.buyer_order_24h_count::text AS buyer_order_24h_count,
       counters.buyer_spend_24h_cents::text AS buyer_spend_24h_cents
     FROM counters
     LEFT JOIN platform_operations_risk_alert_account_sources account ON account.account_id = $1"#;
pub const ALERT_SQL: &str = r#"INSERT INTO platform_operations_risk_alert_queue_pages (
       alert_id,
       account_id,
       alert_kind,
       status,
       severity,
       manual_payout_review_candidate,
       evidence,
       threshold,
       first_triggered_at,
       last_triggered_at,
       updated_at
     ) VALUES ($1, $2, $3, 'needs-review', $4, $5, $6::jsonb, $7::jsonb, $8, $8, $9)
     ON CONFLICT (account_id, alert_kind) DO UPDATE SET
       status = CASE
         WHEN platform_operations_risk_alert_queue_pages.status = 'acknowledged' THEN 'needs-review'
         ELSE platform_operations_risk_alert_queue_pages.status
       END,
       severity = EXCLUDED.severity,
       manual_payout_review_candidate = EXCLUDED.manual_payout_review_candidate,
       evidence = EXCLUDED.evidence,
       threshold = EXCLUDED.threshold,
       last_triggered_at = EXCLUDED.last_triggered_at,
       updated_at = EXCLUDED.updated_at"#;
pub const ACTION_SQL: &str = r#"UPDATE platform_operations_risk_alert_queue_pages
         SET status = $2,
             last_action = $3,
             last_action_at = $4,
             last_action_note = $5,
             last_action_by_user_id = $6,
             updated_at = $4
         WHERE alert_id = $1"#;

/// `MONEY_AMOUNT_MAX_CENTS` in `contracts/primitives/money.ts`.
pub const MONEY_AMOUNT_MAX_CENTS: u64 = 999_999_999_999;

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// One awaited step of a handler, in its order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    Run(Statement),
    /// `refreshAccountAlerts` of the account just written.
    Refresh(Option<String>),
    /// `refreshAccountAlerts` of every account with a velocity source by or
    /// about the bound account.
    RefreshTouched(Option<String>),
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its member stalls on it.
    Data,
    /// The incumbent handler throws (a money amount `moneyToCents` refuses),
    /// so the stream is quarantined on both sides.
    Poison,
    /// An array or object bound or put through `String`. This port does not
    /// build either text; the member stalls.
    Coercion(&'static str),
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion(name)),
    })
}

/// A value interpolated into a template literal, `String(value)`.
fn template(value: Option<&Value>, name: &'static str) -> Result<String, Stop> {
    Ok(match value {
        None => "undefined".to_owned(),
        Some(Value::Null) => "null".to_owned(),
        some => bind(some, name)?.unwrap_or_default(),
    })
}

/// `left ?? right`.
fn or<'a>(left: Option<&'a Value>, right: Option<&'a Value>) -> Option<&'a Value> {
    left.filter(|value| !value.is_null()).or(right)
}

/// JavaScript's `Boolean(value)`.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `tryMoneyToCents`: `/^\d+(?:\.\d{1,2})?$/` after `trim`, at or below
/// `MONEY_AMOUNT_MAX_CENTS`.
pub fn money_to_cents(value: &str) -> Option<u64> {
    let text = js::trim(value);
    let (whole, fraction) = match text.split_once('.') {
        Some((whole, fraction)) => (whole, Some(fraction)),
        None => (text, None),
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(whole) || fraction.is_some_and(|f| !digits(f) || f.len() > 2) {
        return None;
    }
    // Leading zeros are allowed; anything longer than the maximum's twelve
    // significant digits is above it.
    let significant = whole.trim_start_matches('0');
    if significant.len() > 10 {
        return None;
    }
    let whole: u64 = if significant.is_empty() {
        0
    } else {
        significant.parse().ok()?
    };
    let fraction: u64 = match fraction {
        None => 0,
        Some(f) if f.len() == 1 => f.parse::<u64>().ok()? * 10,
        Some(f) => f.parse().ok()?,
    };
    let total = whole * 100 + fraction;
    (total <= MONEY_AMOUNT_MAX_CENTS).then_some(total)
}

/// `moneyToCents(value ?? "0")`. A value that is not a string has no `trim`,
/// so it throws like an amount that does not parse.
fn cents(value: Option<&Value>) -> Result<u64, Stop> {
    match value {
        None | Some(Value::Null) => Ok(0),
        Some(Value::String(text)) => money_to_cents(text).ok_or(Stop::Poison),
        Some(_) => Err(Stop::Poison),
    }
}

/// `normalizeSellerPayouts`: each entry with a truthy `sellerAccountId`, as
/// `[orderId, sellerAccountId]` texts.
fn seller_payouts(value: Option<&Value>) -> Result<Vec<[String; 2]>, Stop> {
    let Some(Value::Array(entries)) = value else {
        return Ok(Vec::new());
    };
    entries
        .iter()
        .filter_map(Value::as_object)
        .filter_map(|entry| Some((entry, entry.get("sellerAccountId").filter(|v| truthy(v))?)))
        .map(|(entry, seller)| {
            Ok([
                match or(entry.get("orderId"), None) {
                    None => String::new(),
                    order => template(order, "sellerPayouts.orderId")?,
                },
                template(Some(seller), "sellerPayouts.sellerAccountId")?,
            ])
        })
        .collect()
}

/// `upsertVelocitySource`'s parameters, already bound.
#[derive(Default)]
struct Source {
    kind: &'static str,
    id: Option<String>,
    account: Option<String>,
    occurred_at: Option<String>,
    cents: u64,
    currency: Option<String>,
    stream_version: Option<i64>,
    reviewer: Option<String>,
}

/// `upsertVelocitySource`: the guarded upsert, then the account's recount.
fn velocity(fact: &Fact, source: Source) -> [Step; 2] {
    [
        Step::Run(Statement {
            sql: SOURCE_SQL,
            values: vec![
                Some(source.kind.to_owned()),
                source.id,
                source.account.clone(),
                source.occurred_at,
                Some(source.cents.to_string()),
                source.currency,
                source.stream_version.map(|version| version.to_string()),
                source.reviewer,
                Some(fact.recorded_at.clone()),
            ],
        }),
        Step::Refresh(source.account),
    ]
}

fn account_created(fact: &Fact, data: &Map<String, Value>) -> Result<Vec<Step>, Stop> {
    let account = bind(data.get("accountId"), "accountId")?;
    let recorded = Some(fact.recorded_at.clone());
    let created = bind(data.get("createdAt"), "createdAt")?.or_else(|| recorded.clone());
    let values = vec![account.clone(), created, recorded];
    Ok(vec![
        Step::Run(Statement {
            sql: ACCOUNT_SQL,
            values: values.clone(),
        }),
        Step::Run(Statement {
            sql: REVIEWER_SQL,
            values,
        }),
        Step::RefreshTouched(account),
    ])
}

fn listing_created(fact: &Fact, data: &Map<String, Value>) -> Result<Vec<Step>, Stop> {
    let currency = data
        .get("priceCurrencyCode")
        .and_then(Value::as_str)
        .and_then(policy::currency_code);
    // The amount is read before node-postgres sees a bind, so its throw
    // comes ahead of any refused one.
    let cents = cents(data.get("priceAmount"))?;
    Ok(velocity(
        fact,
        Source {
            kind: "listing-created",
            id: bind(data.get("listingId"), "listingId")?,
            account: bind(data.get("accountId"), "accountId")?,
            occurred_at: Some(fact.occurred_at.clone()),
            cents,
            currency,
            stream_version: Some(fact.version),
            reviewer: None,
        },
    )
    .into())
}

fn review_submitted(fact: &Fact, data: &Map<String, Value>) -> Result<Vec<Step>, Stop> {
    Ok(velocity(
        fact,
        Source {
            kind: "review-received",
            id: bind(data.get("reviewId"), "reviewId")?,
            account: bind(data.get("subjectAccountId"), "subjectAccountId")?,
            occurred_at: bind(data.get("submittedAt"), "submittedAt")?,
            reviewer: bind(data.get("authorAccountId"), "authorAccountId")?,
            ..Source::default()
        },
    )
    .into())
}

/// The payout loop of both payment handlers.
fn payouts(
    fact: &Fact,
    data: &Map<String, Value>,
    kind: &'static str,
    subject: Option<&Value>,
    occurred_at: &Option<String>,
) -> Result<Vec<Step>, Stop> {
    let payouts = seller_payouts(data.get("sellerPayouts"))?;
    if payouts.is_empty() {
        return Ok(Vec::new());
    }
    let subject = template(subject, "paymentId")?;
    Ok(payouts
        .into_iter()
        .flat_map(|[order, seller]| {
            velocity(
                fact,
                Source {
                    kind,
                    id: Some(format!("{subject}:{order}")),
                    account: Some(seller),
                    occurred_at: occurred_at.clone(),
                    ..Source::default()
                },
            )
        })
        .collect())
}

fn payment_created(fact: &Fact, data: &Map<String, Value>) -> Result<Vec<Step>, Stop> {
    let cents = cents(data.get("amount"))?;
    let occurred_at =
        bind(data.get("createdAt"), "createdAt")?.or_else(|| Some(fact.occurred_at.clone()));
    let mut steps: Vec<Step> = velocity(
        fact,
        Source {
            kind: "buyer-payment-created",
            id: bind(data.get("paymentId"), "paymentId")?,
            account: bind(data.get("buyerAccountId"), "buyerAccountId")?,
            occurred_at: occurred_at.clone(),
            cents,
            ..Source::default()
        },
    )
    .into();
    steps.extend(payouts(
        fact,
        data,
        "seller-payment-created",
        data.get("paymentId"),
        &occurred_at,
    )?);
    Ok(steps)
}

fn payment_disputed(fact: &Fact, data: &Map<String, Value>) -> Result<Vec<Step>, Stop> {
    // With no payouts the handler binds nothing, so an unported time or id
    // on such a fact is not read.
    if seller_payouts(data.get("sellerPayouts"))?.is_empty() {
        return Ok(Vec::new());
    }
    let occurred_at =
        bind(data.get("disputedAt"), "disputedAt")?.or_else(|| Some(fact.occurred_at.clone()));
    payouts(
        fact,
        data,
        "chargeback-received",
        or(data.get("providerDisputeId"), data.get("paymentId")),
        &occurred_at,
    )
}

/// `platform-operations.risk-alert.action-recorded`: an action other than
/// the two known ones returns before it writes.
fn action_recorded(data: &Map<String, Value>) -> Result<Vec<Step>, Stop> {
    let action = data.get("action").and_then(Value::as_str);
    let status = match action {
        Some("request-manual-payout-review") => "manual-payout-review-requested",
        Some("acknowledge") => "acknowledged",
        _ => return Ok(Vec::new()),
    };
    Ok(vec![Step::Run(Statement {
        sql: ACTION_SQL,
        values: vec![
            bind(data.get("alertId"), "alertId")?,
            Some(status.to_owned()),
            action.map(str::to_owned),
            bind(data.get("recordedAt"), "recordedAt")?,
            bind(data.get("note"), "note")?,
            bind(data.get("operatorUserId"), "operatorUserId")?,
        ],
    })])
}

/// The incumbent handler's steps for a stored fact; none for another type.
pub fn plan(fact: &Fact) -> Result<Vec<Step>, Stop> {
    let handler = match fact.kind.as_str() {
        ACCOUNT_CREATED => account_created,
        LISTING_CREATED => listing_created,
        REVIEW_SUBMITTED => review_submitted,
        PAYMENT_CREATED => payment_created,
        PAYMENT_DISPUTED => payment_disputed,
        ACTION_RECORDED => |_: &Fact, data: &Map<String, Value>| action_recorded(data),
        _ => return Ok(Vec::new()),
    };
    handler(fact, fact.payload.as_object().ok_or(Stop::Data)?)
}

/// The counters query's binds after the account and the time.
pub fn windows(policy: &Thresholds) -> [String; 5] {
    [
        policy.chargeback_lookback_days.to_string(),
        policy.new_seller_listing_window_hours.to_string(),
        policy.review_window_hours.to_string(),
        policy.young_buyer_spend_window_hours.to_string(),
        policy.new_seller_listing_value_currency_code.clone(),
    ]
}

/// The counters row as `Number` reads its texts.
#[derive(Clone, Debug, PartialEq)]
pub struct Counters {
    /// `new Date(account_created_at).getTime()`, NaN when it is no date.
    pub account_created_ms: Option<f64>,
    pub chargeback_30d_count: f64,
    pub chargeback_30d_rate_bps: f64,
    pub listing_24h_count: f64,
    pub listing_24h_value_cents: f64,
    pub review_24h_count: f64,
    pub review_24h_median_reviewer_age_days: Option<f64>,
    pub buyer_order_24h_count: f64,
    pub buyer_spend_24h_cents: f64,
}

/// A JavaScript number in `JSON.stringify`: null when it is not finite.
fn number(value: f64) -> Value {
    Number::from_f64(value).map_or(Value::Null, Value::Number)
}

/// `alertId`: `replace` without the `u` flag sees UTF-16 code units, so a
/// character outside the basic plane becomes two underscores.
pub fn alert_id(account: &str, kind: &str) -> String {
    format!("risk_{account}_{kind}")
        .chars()
        .flat_map(|c| {
            let kept = c.is_ascii_alphanumeric() || c == '_' || c == '-';
            std::iter::repeat_n(
                if kept { c } else { '_' },
                if kept { 1 } else { c.len_utf16() },
            )
        })
        .collect()
}

/// `refreshAccountAlerts` after its counters read: the `upsertAlert`
/// statements in its order.
pub fn alerts(
    account: &str,
    now: &str,
    now_ms: i64,
    policy: &Thresholds,
    counters: &Counters,
) -> Vec<Statement> {
    let upsert = |kind: &str, severity: &str, review: bool, evidence: Value, threshold: Value| {
        Statement {
            sql: ALERT_SQL,
            values: [
                alert_id(account, kind),
                account.to_owned(),
                kind.to_owned(),
                severity.to_owned(),
                review.to_string(),
                js::stringify(&evidence),
                js::stringify(&threshold),
                now.to_owned(),
                now.to_owned(),
            ]
            .map(Some)
            .into(),
        }
    };
    let mut statements = Vec::new();
    if counters.chargeback_30d_count >= policy.chargeback_min_count as f64
        || counters.chargeback_30d_rate_bps >= policy.chargeback_min_rate_bps as f64
    {
        statements.push(upsert(
            "chargeback-velocity",
            "high",
            true,
            json!({
                "chargeback30dCount": number(counters.chargeback_30d_count),
                "chargeback30dRateBps": number(counters.chargeback_30d_rate_bps),
            }),
            json!({
                "chargeback30dCount": policy.chargeback_min_count,
                "chargeback30dRateBps": policy.chargeback_min_rate_bps,
            }),
        ));
    }
    let age_days = counters
        .account_created_ms
        .map(|created| (now_ms as f64 - created) / 86_400_000.0);
    if let Some(age) = age_days
        && age < policy.new_seller_age_days as f64
        && counters.listing_24h_value_cents >= policy.new_seller_listing_value_24h_cents as f64
    {
        statements.push(upsert(
            "new-seller-listing-velocity",
            "medium",
            false,
            json!({
                "accountAgeDays": number(age.floor()),
                "listing24hCount": number(counters.listing_24h_count),
                "listing24hValueCents": number(counters.listing_24h_value_cents),
            }),
            json!({
                "accountAgeDaysLessThan": policy.new_seller_age_days,
                "listing24hValueCents": policy.new_seller_listing_value_24h_cents,
            }),
        ));
    }
    if let Some(median) = counters.review_24h_median_reviewer_age_days
        && counters.review_24h_count >= policy.review_24h_count as f64
        && median < policy.median_reviewer_age_days as f64
    {
        statements.push(upsert(
            "review-velocity",
            "medium",
            false,
            json!({
                "review24hCount": number(counters.review_24h_count),
                "medianReviewerAgeDays": number(median),
            }),
            json!({
                "review24hCount": policy.review_24h_count,
                "medianReviewerAgeDaysLessThan": policy.median_reviewer_age_days,
            }),
        ));
    }
    if let Some(age) = age_days
        && age < policy.young_buyer_age_days as f64
        && counters.buyer_spend_24h_cents >= policy.young_buyer_spend_24h_cents as f64
    {
        statements.push(upsert(
            "young-buyer-spend-velocity",
            "medium",
            false,
            json!({
                "accountAgeDays": number(age.floor()),
                "buyerOrder24hCount": number(counters.buyer_order_24h_count),
                "buyerSpend24hCents": number(counters.buyer_spend_24h_cents),
            }),
            json!({
                "accountAgeDaysLessThan": policy.young_buyer_age_days,
                "buyerSpend24hCents": policy.young_buyer_spend_24h_cents,
            }),
        ));
    }
    statements
}