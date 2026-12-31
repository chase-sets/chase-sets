use crate::policy::{self, Candidate, Outcome};
use crate::{
    Counts, DISPUTE_REPLAY, DISPUTED_SELLERS_SQL, Group, ORDER_COUNTS_SQL, ORDER_REPLAY, Refresh,
    SELLER_CANCELLED, SHIPMENT_COUNTS_SQL, SHIPMENT_REPLAY, SUMMARY_SQL, SUPPORT_COUNTS_SQL,
    SUPPORT_REPLAY, Step, Stop, plan, summary,
};
use bytes::BytesMut;
use chase_sets_payment_dispute_report_runner::{self as disputes, Report, Statement};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use chrono::{DateTime, Datelike, Utc};
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, Json, ToSql, Type, to_sql_checked};

macro_rules! entry_points {
    ($($group:ident => $projection:ident),*) => {
        /// The replay contract the group's entry points run, from the same
        /// mapping they dispatch on, so a host can attest exactly what it runs.
        pub const fn replay(group: Group) -> &'static Replay {
            match group { $(Group::$group => &<$projection as Projection>::REPLAY),* }
        }
        pub async fn run_once(group: Group, endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
            match group { $(Group::$group => postgres::run_once($projection, endpoints, owner).await),* }
        }
        /// None means contention. The receipt is returned only once the drain
        /// and the lease release are confirmed (see the shared runner's `run_fenced`).
        pub async fn run_fenced(group: Group, endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
            match group { $(Group::$group => postgres::run_fenced($projection, endpoints, owner).await),* }
        }
        /// One leased step of the group's replay-only reset and replay (see the
        /// shared runner's `recover_fenced`).
        pub async fn recover_fenced(
            group: Group,
            endpoints: Endpoints<'_>,
            owner: &str,
            request: Request,
        ) -> Result<Option<Recovered>, Error> {
            match group { $(Group::$group => postgres::recover_fenced($projection, endpoints, owner, request).await),* }
        }
        /// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
        pub async fn retry_fenced(
            group: Group,
            endpoints: Endpoints<'_>,
            owner: &str,
            stream: &str,
        ) -> Result<Option<Retried>, Error> {
            match group { $(Group::$group => postgres::retry_fenced($projection, endpoints, owner, stream).await),* }
        }
    };
}
entry_points!(
    Orders => OrderSources,
    Shipments => ShipmentSources,
    Support => SupportSources,
    Disputes => DisputeSources
);

macro_rules! projection {
    ($name:ident, $replay:ident) => {
        struct $name;
        impl Projection for $name {
            const REPLAY: Replay = $replay;
            // context.json: replay-only. A replay re-applies each fact over
            // the kept rows, as the incumbent's own replay does.
            const RESET: Option<Reset> = Some(Reset::ReplayOnly);
            async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
                if !$replay.event_types.contains(&row.kind.as_str()) {
                    return Ok(());
                }
                match plan(row) {
                    Ok(Some(step)) => apply(handler, step).await,
                    Ok(None) => Ok(()),
                    Err(stop) => Err(stopped(stop)),
                }
            }
        }
    };
}
projection!(OrderSources, ORDER_REPLAY);
projection!(ShipmentSources, SHIPMENT_REPLAY);
projection!(SupportSources, SUPPORT_REPLAY);

struct DisputeSources;
impl Projection for DisputeSources {
    const REPLAY: Replay = DISPUTE_REPLAY;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        if row.kind != disputes::DISPUTED {
            return Ok(());
        }
        let report = Report::read(row).map_err(|_| Error::State)?;
        let kept = Statement {
            sql: disputes::SELLER_METRICS_SQL,
            values: report.held(),
        };
        disputes::postgres::write(handler, &kept).await?;
        for (seller, now) in disputed_sellers(handler, &report).await? {
            refresh(handler, &seller, &now, policy::instant(&now)).await?;
        }
        Ok(())
    }
}

async fn disputed_sellers(
    handler: &mut Handler<'_>,
    report: &Report,
) -> Result<Vec<(String, String)>, Error> {
    let stmt = handler.prepare(DISPUTED_SELLERS_SQL).await?;
    if stmt.params() != [Type::TEXT_ARRAY, Type::TIMESTAMPTZ] {
        return Err(Error::State);
    }
    let at = TextBind(report.at.as_deref());
    let rows = handler.query(&stmt, &[&report.orders, &at]).await?;
    let read = |row: &Row| Ok((row.try_get(0)?, row.try_get(1)?));
    let sellers: Result<_, tokio_postgres::Error> = rows.iter().map(read).collect();
    sellers.map_err(|_| Error::State)
}

/// A throw in the incumbent quarantines the stream on both sides. A row the
/// incumbent stalls on itself, or a bind this port does not render, stalls.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Bind(_) => Error::State,
    }
}

async fn apply(handler: &mut Handler<'_>, step: Step) -> Result<(), Error> {
    let rows = run(handler, step.sql, &step.values).await?;
    let seller = match step.refresh {
        Refresh::None => return Ok(()),
        Refresh::Seller(seller) => seller,
        // The incumbent refreshes a seller read back from the row only when it
        // is truthy: no row, NULL and the empty string all skip it.
        Refresh::Returned => match rows.first() {
            None => return Ok(()),
            Some(row) => match row
                .try_get::<_, Option<String>>(0)
                .map_err(|_| Error::State)?
            {
                Some(seller) if !seller.is_empty() => Some(seller),
                _ => return Ok(()),
            },
        },
    };
    // A NULL seller or time fails the NOT NULL write above on both sides.
    let (Some(seller), Some(now)) = (seller, step.now.text) else {
        return Err(Error::State);
    };
    let at_ms = step.now.string.as_deref().and_then(policy::instant);
    refresh(handler, &seller, &now, at_ms).await
}

/// `refreshSellerBehavioralMetrics(db, seller, now, resolvePolicy)`.
async fn refresh(
    handler: &mut Handler<'_>,
    seller: &str,
    now: &str,
    at_ms: Option<i64>,
) -> Result<(), Error> {
    let key = Some(policy::POLICY_KEY.to_owned());
    let candidates = run(handler, policy::ACTIVE_SQL, &[key])
        .await?
        .iter()
        .map(candidate)
        .collect::<Result<Vec<_>, _>>()?;
    let policy = match policy::resolve(&candidates, at_ms) {
        Outcome::Value(policy) => policy,
        Outcome::Throw => return Err(Error::Handler),
        Outcome::Unknown => return Err(Error::State),
    };
    let text = |s: &str| Some(s.to_owned());
    let (days, hours) = (
        text(&policy.window_days.to_string()),
        text(&policy.dispatch_window_hours.to_string()),
    );
    let orders = run(
        handler,
        ORDER_COUNTS_SQL,
        &[
            text(seller),
            text(now),
            days.clone(),
            text(SELLER_CANCELLED),
        ],
    )
    .await?;
    let shipments = run(
        handler,
        SHIPMENT_COUNTS_SQL,
        &[text(seller), text(now), days.clone(), hours],
    )
    .await?;
    let support = run(
        handler,
        SUPPORT_COUNTS_SQL,
        &[text(seller), text(now), days],
    )
    .await?;
    let int = |rows: &[Row], i: usize| -> Result<i32, Error> {
        rows.first()
            .ok_or(Error::State)?
            .try_get::<_, i32>(i)
            .map_err(|_| Error::State)
    };
    let counts = Counts {
        orders_created: int(&orders, 0)?,
        seller_cancelled: int(&orders, 1)?,
        shipments_dispatched: int(&shipments, 0)?,
        shipments_on_time: int(&shipments, 1)?,
        resolved: int(&support, 0)?,
        resolved_orders: int(&support, 1)?,
        seller_responsible_orders: int(&support, 2)?,
        missing_responsibility: int(&support, 3)?,
    };
    // The incumbent's double-count guard throws.
    let values = summary(seller, policy.window_days, &counts, now).ok_or(Error::Handler)?;
    run(handler, SUMMARY_SQL, &values).await.map(drop)
}

/// A candidate row: the jsonb value and `Date.parse` of each bound's
/// `toISOString()`, which keeps whole milliseconds. Years outside 100-9999,
/// which postgres-date and `toISOString` treat specially, are not rendered.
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

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT | Type::TIMESTAMPTZ | Type::INT4 | Type::NUMERIC
        )
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, DriverError> {
        Ok(match self.0 {
            None => IsNull::Yes,
            Some(text) => {
                out.extend_from_slice(text.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

/// Runs one fixed statement, refusing a placeholder of another type.
async fn run(
    handler: &mut Handler<'_>,
    sql: &'static str,
    values: &[Option<String>],
) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(sql).await?;
    if stmt.params().len() != values.len() || !stmt.params().iter().all(TextBind::accepts) {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = values.iter().map(|v| TextBind(v.as_deref())).collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("0.0313"));
        assert!(matches!(bind.encode_format(&Type::NUMERIC), Format::Text));
        assert!(matches!(
            bind.to_sql(&Type::NUMERIC, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"0.0313");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [Type::TEXT, Type::TIMESTAMPTZ, Type::INT4, Type::NUMERIC] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [
            Type::JSONB,
            Type::INT8,
            Type::TEXT_ARRAY,
            Type::TIMESTAMP,
            Type::BOOL,
        ] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}
