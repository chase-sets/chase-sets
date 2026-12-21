use crate::policy::{self, Candidate, Thresholds, Unread};
use crate::{
    ACCOUNT_SQL, ACCOUNTS, ACCOUNTS_ORDER, ACTION_SQL, ACTIONS, ACTIONS_ORDER, ALERT_SQL,
    COUNTERS_SQL, Counters, MARKETPLACE, MARKETPLACE_ORDER, PAYMENTS, PAYMENTS_ORDER, REVIEWER_SQL,
    SOURCE_SQL, Statement, Step, Stop, TOUCHED_SQL, alerts, plan, windows,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use chrono::{DateTime, Datelike, Utc};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, Json, ToSql, Type, to_sql_checked};

/// The group's source endpoints, one per member in its order.
pub struct Sources<'a> {
    pub identity: Endpoint<'a>,
    pub marketplace: Endpoint<'a>,
    pub payments: Endpoint<'a>,
    pub platform_operations: Endpoint<'a>,
}

impl<'a> Sources<'a> {
    fn members(self) -> [Endpoint<'a>; 4] {
        [
            self.identity,
            self.marketplace,
            self.payments,
            self.platform_operations,
        ]
    }
}

/// Identity, Marketplace, Payments, then Platform Operations under the group
/// lease, each from its own source endpoint. None means contention. The
/// result is returned only once the drain and the lease release are
/// confirmed.
pub async fn run_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Accounts, Marketplace, Payments, Actions),
        &sources.members(),
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's replay-only reset and replay over its four
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Accounts, Marketplace, Payments, Actions),
        &sources.members(),
        target,
        control,
        owner,
        request,
    )
    .await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
pub async fn retry_group_fenced(
    sources: Sources<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        (Accounts, Marketplace, Payments, Actions),
        &sources.members(),
        target,
        control,
        owner,
        checkpoint,
        stream,
    )
    .await
}

/// A value bound as node-postgres binds it: in text format, with null and
/// undefined as SQL NULL, for the types the server infers for the statement's
/// placeholders.
struct TextBind<'a>(Option<&'a str>);

impl std::fmt::Debug for TextBind<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TextBind")
    }
}
impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT | Type::BOOL | Type::INT4 | Type::INT8 | Type::TIMESTAMPTZ | Type::JSONB
        )
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(
        &self,
        _: &Type,
        out: &mut BytesMut,
    ) -> Result<IsNull, Box<dyn std::error::Error + Sync + Send>> {
        Ok(match self.0 {
            None => IsNull::Yes,
            Some(s) => {
                out.extend_from_slice(s.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

/// The placeholder types PostgreSQL infers for each statement.
const STATEMENTS: [(&str, &[Type]); 8] = [
    (ACCOUNT_SQL, &[Type::TEXT, Type::TIMESTAMPTZ, Type::TIMESTAMPTZ]),
    (REVIEWER_SQL, &[Type::TEXT, Type::TIMESTAMPTZ, Type::TIMESTAMPTZ]),
    (TOUCHED_SQL, &[Type::TEXT]),
    (
        SOURCE_SQL,
        &[
            Type::TEXT,
            Type::TEXT,
            Type::TEXT,
            Type::TIMESTAMPTZ,
            Type::INT8,
            Type::TEXT,
            Type::INT4,
            Type::TEXT,
            Type::TIMESTAMPTZ,
        ],
    ),
    (
        COUNTERS_SQL,
        &[
            Type::TEXT,
            Type::TIMESTAMPTZ,
            Type::TEXT,
            Type::TEXT,
            Type::TEXT,
            Type::TEXT,
            Type::TEXT,
        ],
    ),
    (
        ALERT_SQL,
        &[
            Type::TEXT,
            Type::TEXT,
            Type::TEXT,
            Type::TEXT,
            Type::BOOL,
            Type::JSONB,
            Type::JSONB,
            Type::TIMESTAMPTZ,
            Type::TIMESTAMPTZ,
        ],
    ),
    (
        ACTION_SQL,
        &[
            Type::TEXT,
            Type::TEXT,
            Type::TEXT,
            Type::TIMESTAMPTZ,
            Type::TEXT,
            Type::TEXT,
        ],
    ),
    (policy::ACTIVE_SQL, &[Type::TEXT]),
];

/// Runs one of this port's statements in the pass's transaction.
async fn query(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[Option<String>],
) -> Result<Vec<Row>, Error> {
    let types = STATEMENTS
        .iter()
        .find(|(known, _)| *known == sql)
        .map(|(_, types)| *types)
        .ok_or(Error::State)?;
    let stmt = handler.prepare(sql).await?;
    if values.len() != types.len() || stmt.params() != types {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = values.iter().map(|v| TextBind(v.as_deref())).collect();
    let params: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &params).await
}

/// A throw in the incumbent handler quarantines the stream on both sides. A
/// row the incumbent's page read refuses itself, or a value this port does
/// not coerce, stalls the member.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Coercion(_) => Error::State,
    }
}

/// The handler's steps in the order it awaits them.
async fn apply(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    for step in plan(row).map_err(stopped)? {
        match step {
            Step::Run(Statement { sql, values }) => {
                query(handler, sql, &values).await?;
            }
            Step::Refresh(account) => {
                // The source just written has a NOT NULL account.
                let account = account.ok_or(Error::State)?;
                refresh(handler, account, &row.recorded_at).await?;
            }
            Step::RefreshTouched(account) => {
                for touched in query(handler, TOUCHED_SQL, &[account]).await? {
                    let account = touched
                        .try_get::<_, String>(0)
                        .map_err(|_| Error::State)?;
                    refresh(handler, account, &row.recorded_at).await?;
                }
            }
        }
    }
    Ok(())
}

/// `refreshAccountAlerts(db, accountId, now, policies)`.
async fn refresh(handler: &Handler<'_>, account: String, now: &str) -> Result<(), Error> {
    let policy = thresholds(handler).await?;
    let mut values = vec![Some(account.clone()), Some(now.to_owned())];
    values.extend(windows(&policy).map(Some));
    let rows = query(handler, COUNTERS_SQL, &values).await?;
    let [row] = rows.as_slice() else {
        return Err(Error::State);
    };
    let now_ms = DateTime::parse_from_rfc3339(now)
        .map_err(|_| Error::State)?
        .timestamp_millis();
    for Statement { sql, values } in alerts(&account, now, now_ms, &policy, &counters(row)?) {
        query(handler, sql, &values).await?;
    }
    Ok(())
}

/// The counters row, each text as `Number` reads it.
fn counters(row: &Row) -> Result<Counters, Error> {
    let text = |name: &str| {
        row.try_get::<_, Option<&str>>(name)
            .map_err(|_| Error::State)
    };
    let number = |name: &str| number(text(name)?.ok_or(Error::State)?);
    Ok(Counters {
        account_created_ms: text("account_created_at")?.map(time).transpose()?,
        chargeback_30d_count: number("chargeback_30d_count")?,
        chargeback_30d_rate_bps: number("chargeback_30d_rate_bps")?,
        listing_24h_count: number("listing_24h_count")?,
        listing_24h_value_cents: number("listing_24h_value_cents")?,
        review_24h_count: number("review_24h_count")?,
        review_24h_median_reviewer_age_days: text("review_24h_median_reviewer_age_days")?
            .map(self::number)
            .transpose()?,
        buyer_order_24h_count: number("buyer_order_24h_count")?,
        buyer_spend_24h_cents: number("buyer_spend_24h_cents")?,
    })
}

/// `Number(text)` of an integer or numeric as PostgreSQL writes it, its
/// `NaN`, `Infinity` and `-Infinity` included.
fn number(text: &str) -> Result<f64, Error> {
    text.parse().map_err(|_| Error::State)
}

/// `new Date(text).getTime()` of a timestamptz as PostgreSQL writes it: whole
/// milliseconds, the fraction truncated, and NaN for the infinities. A year
/// outside 100 through 9999, which V8 reads differently, stalls the member.
fn time(text: &str) -> Result<f64, Error> {
    if matches!(text, "infinity" | "-infinity") {
        return Ok(f64::NAN);
    }
    let at = DateTime::parse_from_str(text, "%Y-%m-%d %H:%M:%S%.f%#z").map_err(|_| Error::State)?;
    if text.as_bytes().get(4) != Some(&b'-') || !(100..=9999).contains(&at.year()) {
        return Err(Error::State);
    }
    Ok(at.timestamp_millis() as f64)
}

/// `resolveRiskAlertThresholdPolicy` now, over the documents as the pass's
/// transaction sees them.
async fn thresholds(handler: &Handler<'_>) -> Result<Thresholds, Error> {
    // `Date.now()`: whole milliseconds since the epoch.
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|since| i64::try_from(since.as_millis()).ok())
        .ok_or(Error::State)?;
    let candidates = query(
        handler,
        policy::ACTIVE_SQL,
        &[Some(policy::POLICY_KEY.to_owned())],
    )
    .await?
    .iter()
    .map(candidate)
    .collect::<Result<Vec<_>, _>>()?;
    policy::resolve(&candidates, now).map_err(|Unread| Error::State)
}

/// One active document: its value and `Date.parse` of each window bound as
/// node-postgres parses them, `None` outside the years read plainly.
fn candidate(row: &Row) -> Result<Candidate, Error> {
    let millis = |at: DateTime<Utc>| {
        (100..=9999)
            .contains(&at.year())
            .then(|| at.timestamp_millis())
    };
    let value = row
        .try_get::<_, Json<serde_json::Value>>(0)
        .map_err(|_| Error::State)?
        .0;
    let from = row
        .try_get::<_, DateTime<Utc>>(1)
        .map_err(|_| Error::State)?;
    let until = row
        .try_get::<_, Option<DateTime<Utc>>>(2)
        .map_err(|_| Error::State)?;
    Ok(Candidate {
        value,
        from_ms: millis(from),
        until_ms: match until {
            None => Some(None),
            Some(until) => millis(until).map(Some),
        },
    })
}

macro_rules! member {
    ($name:ident, $replay:expr, $order:expr) => {
        struct $name;
        impl Projection for $name {
            const REPLAY: Replay = $replay;
            const ORDER: u32 = $order;
            // context.json: the group resets by replay alone, over its four subscriptions.
            const RESET: Option<Reset> = Some(Reset::ReplayOnly);
            async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
                apply(handler, row).await
            }
        }
    };
}
member!(Accounts, ACCOUNTS, ACCOUNTS_ORDER);
member!(Marketplace, MARKETPLACE, MARKETPLACE_ORDER);
member!(Payments, PAYMENTS, PAYMENTS_ORDER);
member!(Actions, ACTIONS, ACTIONS_ORDER);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("acc_1"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"acc_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for (sql, types) in STATEMENTS {
            assert!(types.iter().all(TextBind::accepts), "{sql}");
            let placeholders = (1..=types.len())
                .filter(|n| sql.contains(&format!("${n}")))
                .count();
            assert_eq!(placeholders, types.len(), "{sql}");
            assert!(!sql.contains(&format!("${}", types.len() + 1)), "{sql}");
        }
        for ty in [Type::JSON, Type::TEXT_ARRAY, Type::NUMERIC, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_handler_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::Coercion("accountId")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    /// The values Node 24's `new Date(text).getTime()` returns for these texts.
    #[test]
    fn a_timestamptz_text_reads_as_a_javascript_date() {
        for (text, expected) in [
            ("2026-12-01 00:00:00+00", 1_796_083_200_000.0),
            ("2026-12-01 00:00:00.123999+00", 1_796_083_200_123.0),
            ("2026-12-01 05:30:00.5+05:30", 1_796_083_200_500.0),
            ("2026-11-30 19:00:00-05", 1_796_083_200_000.0),
            ("1969-12-31 23:59:59.999999+00", -1.0),
        ] {
            assert_eq!(time(text).unwrap(), expected, "{text}");
        }
        for text in ["infinity", "-infinity"] {
            assert!(time(text).unwrap().is_nan());
        }
        for text in [
            "0099-12-31 00:00:00+00",
            "10000-01-01 00:00:00+00",
            "0044-03-15 00:00:00+00 BC",
            "",
        ] {
            assert!(matches!(time(text), Err(Error::State)), "{text}");
        }
    }

    #[test]
    fn a_numeric_text_reads_as_number() {
        assert_eq!(number("3.50").unwrap(), 3.5);
        assert_eq!(
            number("9007199254740993").unwrap(),
            9_007_199_254_740_992.0
        );
        assert_eq!(number("-Infinity").unwrap(), f64::NEG_INFINITY);
        assert!(number("NaN").unwrap().is_nan());
        assert!(number("").is_err());
    }
}