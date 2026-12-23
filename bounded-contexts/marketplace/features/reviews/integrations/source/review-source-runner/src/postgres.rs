use crate::eligibility::{self, Clock, Direction, Refused, Support};
use crate::notify::{self, Notice, Role};
use crate::{
    BUYER_EMAIL_SQL, CLOCK_READ_SQL, DELIVERED_ORDER_SQL, DELIVERED_READ_SQL,
    ELIGIBILITY_DELETE_SQL, ELIGIBILITY_UPSERT_SQL, Group, ORDER_READ_SQL, ORDER_REPLAY,
    OUTBOX_SQL, REMEDY_ORDER_SQL, SHIPMENT_REPLAY, SUBJECT_READ_SQL, SUPPORT_READ_SQL,
    SUPPORT_REPLAY, Step, Stop, Then, plan, remedy, time,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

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
entry_points!(Orders => OrderSources, Shipments => ShipmentSources, Support => SupportSources);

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

/// A throw in the incumbent quarantines the stream on both sides. A row the
/// incumbent stalls on itself, or a value this port does not reproduce,
/// stalls.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Bind(_) | Stop::Time => Error::State,
    }
}

fn refused(refused: Refused) -> Error {
    match refused {
        Refused::Throw => Error::Handler,
        Refused::Unknown => Error::State,
    }
}

async fn apply(handler: &mut Handler<'_>, step: Step) -> Result<(), Error> {
    run(handler, step.sql, &step.values).await?;
    match step.then {
        Then::None => Ok(()),
        Then::Sync { order, at } => sync(handler, order.as_deref(), at.as_deref()).await,
        // Both return without a sync when no row, or an empty order id, is read.
        Then::Delivered { shipment, at } => {
            match first_text(&run(handler, DELIVERED_ORDER_SQL, &[shipment]).await?)? {
                Some(order) if !order.is_empty() => {
                    sync(handler, Some(&order), at.as_deref()).await
                }
                _ => Ok(()),
            }
        }
        Then::Remedy { support, at } => {
            match first_text(&run(handler, REMEDY_ORDER_SQL, &[Some(support)]).await?)? {
                Some(order) if !order.is_empty() => sync(handler, Some(&order), Some(&at)).await,
                _ => Ok(()),
            }
        }
    }
}

fn first_text(rows: &[Row]) -> Result<Option<String>, Error> {
    rows.first().map_or(Ok(None), |row| {
        row.try_get::<_, Option<String>>(0)
            .map_err(|_| Error::State)
    })
}

fn get<'a, T: tokio_postgres::types::FromSql<'a>>(row: &'a Row, column: &str) -> Result<T, Error> {
    row.try_get(column).map_err(|_| Error::State)
}

/// `syncReviewEligibilityForOrder(db, order, at, notify)`.
async fn sync(
    handler: &mut Handler<'_>,
    order: Option<&str>,
    at: Option<&str>,
) -> Result<(), Error> {
    let key = [order.map(str::to_owned)];
    let rows = run(handler, ORDER_READ_SQL, &key).await?;
    let Some(row) = rows.first() else {
        return Ok(());
    };
    let buyer: String = get(row, "buyer_account_id")?;
    let seller: String = get(row, "seller_account_id")?;
    let cancelled: Option<String> = get(row, "cancelled_at")?;
    let delivered = first_text(&run(handler, DELIVERED_READ_SQL, &key).await?)?;
    let mut supports = Vec::new();
    let mut held = Vec::new();
    // The remedy reference's parseTypedId checks run as the rows are mapped.
    let mut remedy_throws = false;
    for row in run(handler, SUPPORT_READ_SQL, &key).await? {
        let status: String = get(&row, "status")?;
        let remedy_id: Option<String> = get(&row, "remedy_id")?;
        let coverage_id: Option<String> = get(&row, "coverage_id")?;
        let kind: Option<String> = get(&row, "remedy_kind")?;
        if let (Some(remedy_id), Some(kind)) = (&remedy_id, &kind)
            && remedy::REMEDY_KINDS.contains(&kind.as_str())
            && (!remedy_id.starts_with("rmd_")
                || coverage_id
                    .as_deref()
                    .is_some_and(|c| !c.starts_with("cov_")))
        {
            remedy_throws = true;
        }
        let directions: Vec<Option<String>> = get(&row, "review_directions")?;
        if status == "open" {
            held.extend(directions.into_iter().flatten());
        }
        supports.push(Support {
            status,
            responsibility: get(&row, "responsibility")?,
            resolution_type: get(&row, "resolution_type")?,
            resolved_at: get(&row, "resolved_at")?,
        });
    }
    if remedy_throws {
        return Err(Error::Handler);
    }
    let decision = eligibility::decide(at, delivered.as_deref(), cancelled.as_deref(), &supports)
        .map_err(refused)?;
    let at = at.ok_or(Error::Handler)?;
    let order = order.ok_or(Error::State)?;
    let is_held = |d: &str| held.iter().any(|h| h == d);
    let held_buyer = is_held("buyer-to-seller");
    let held_seller = is_held("seller-to-buyer");
    apply_direction(
        handler,
        order,
        &buyer,
        &seller,
        Role::Buyer,
        decision.buyer_to_seller,
        held_buyer,
        at,
    )
    .await?;
    apply_direction(
        handler,
        order,
        &seller,
        &buyer,
        Role::Seller,
        decision.seller_to_buyer,
        held_seller,
        at,
    )
    .await
}

fn clock(row: &Row) -> Result<Clock, Error> {
    let paused: Option<String> = get(row, "paused_remaining_ms")?;
    Ok(Clock {
        eligible_at: get(row, "eligible_at")?,
        effective_deadline_at: get(row, "effective_deadline_at")?,
        submission_state: get(row, "submission_state")?,
        hold_started_at: get(row, "hold_started_at")?,
        paused_remaining_ms: paused
            .map(|p| p.parse::<i64>().map_err(|_| Error::State))
            .transpose()?,
        reminder_armed_at: get(row, "reminder_armed_at")?,
        reminder_notified_at: get(row, "reminder_notified_at")?,
        hold_cycle: i64::from(get::<i32>(row, "hold_cycle")?),
    })
}

/// `applyDirection`.
#[allow(clippy::too_many_arguments)]
async fn apply_direction(
    handler: &mut Handler<'_>,
    order: &str,
    author: &str,
    subject: &str,
    role: Role,
    direction: Direction,
    held: bool,
    at: &str,
) -> Result<(), Error> {
    let s = |v: &str| Some(v.to_owned());
    let key = [s(order), s(author), s(subject)];
    let Direction::Eligible(eligible_at) = direction else {
        return run(handler, ELIGIBILITY_DELETE_SQL, &key).await.map(drop);
    };
    let existing = run(handler, CLOCK_READ_SQL, &key)
        .await?
        .first()
        .map(clock)
        .transpose()?;
    let next =
        eligibility::transition(existing.as_ref(), &eligible_at, held, at).map_err(refused)?;
    let new_grant = existing.is_none() && next.submission_state == "allowed";
    let values = [
        s(order),
        s(author),
        s(subject),
        s(role.as_str()),
        Some(next.eligible_at),
        Some(next.effective_deadline_at),
        Some(next.submission_state),
        next.hold_started_at,
        next.paused_remaining_ms.map(|p| p.to_string()),
        Some(next.reminder_armed_at),
        next.reminder_notified_at,
        Some(next.hold_cycle.to_string()),
        s(at),
    ];
    run(handler, ELIGIBILITY_UPSERT_SQL, &values).await?;
    if new_grant {
        invite(
            handler,
            &notify::OPPORTUNITY,
            (order, author, subject, role),
            at,
            at,
        )
        .await?;
    }
    Ok(())
}

/// `notifyReviewOpportunity` and what the reminder sweep enqueues: the
/// subject's name, the buyer's email for a buyer, then one outbox row per
/// channel. The direction is its order, author and subject, and the author's
/// role. `at` is the notice's own time and `occurred` its source event's.
pub async fn invite(
    handler: &mut Handler<'_>,
    notice: &Notice,
    (order, author, subject, role): (&str, &str, &str, Role),
    at: &str,
    occurred: &str,
) -> Result<(), Error> {
    let s = |v: &str| Some(v.to_owned());
    let name = first_text(&run(handler, SUBJECT_READ_SQL, &[s(subject)]).await?)?;
    let email = match role {
        Role::Buyer => first_text(&run(handler, BUYER_EMAIL_SQL, &[s(order)]).await?)?,
        Role::Seller => None,
    };
    let message = notify::message(
        notice,
        order,
        author,
        role,
        name.as_deref(),
        email.as_deref(),
        at,
    )
    .ok_or(Error::Handler)?;
    let recorded = now()?;
    for delivery in message.deliveries {
        let values = [
            Some(delivery.delivery_id),
            Some(message.idempotency_key.clone()),
            s(delivery.channel),
            s(notice.message_type),
            s(notify::CRITICALITY),
            Some(message.correlation_id.clone()),
            Some(message.message_json.clone()),
            Some(delivery.channel_json),
            Some(message.source_event_id.clone()),
            s("0"),
            s(occurred),
            s(notice.projection),
            s(notify::MAX_ATTEMPTS),
            Some(recorded.clone()),
            Some(recorded.clone()),
        ];
        run(handler, OUTBOX_SQL, &values).await?;
    }
    Ok(())
}

/// `new Date().toISOString()` on the host's clock.
fn now() -> Result<String, Error> {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| Error::State)?
        .as_millis();
    time::iso(i64::try_from(ms).map_err(|_| Error::State)?).ok_or(Error::State)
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
            Type::TEXT | Type::TIMESTAMPTZ | Type::INT4 | Type::INT8 | Type::TEXT_ARRAY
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
        let bind = TextBind(Some("{\"buyer-to-seller\"}"));
        assert!(matches!(
            bind.encode_format(&Type::TEXT_ARRAY),
            Format::Text
        ));
        assert!(matches!(
            bind.to_sql(&Type::TEXT_ARRAY, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"{\"buyer-to-seller\"}");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [
            Type::TEXT,
            Type::TIMESTAMPTZ,
            Type::INT4,
            Type::INT8,
            Type::TEXT_ARRAY,
        ] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [
            Type::JSONB,
            Type::NUMERIC,
            Type::TIMESTAMP,
            Type::BOOL,
            Type::INT4_ARRAY,
        ] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}
