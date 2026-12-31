use crate::policy::{self, Candidate, Outcome};
use crate::{COMMANDS, Case, Order, REPLAY, Stop, evolve, fold, release};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, append::Decided},
    recovery::Reset,
    time::input_may_follow,
};
use chrono::{DateTime, Datelike, Utc};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio_postgres::{Row, types::FromSql};

/// `getOrderSource`.
pub(crate) const ORDER_SOURCE: &str = "SELECT
       order_id,
       buyer_account_id,
       seller_account_id,
       status,
       total_amount::text AS total_amount,
       (
         SELECT MAX(shipment.delivered_at)::text
         FROM support_shipment_sources AS shipment
         WHERE shipment.order_id = source.order_id
       ) AS delivered_at,
       return_context,
       COALESCE(
         (
           SELECT jsonb_agg(
             jsonb_build_object(
               'lineId', line.line_id,
               'amount', line.amount::text,
               'currencyCode', COALESCE(line.currency_code, '')
             ) ORDER BY line.line_id
           )
           FROM support_order_affected_line_amounts AS line
           WHERE line.order_id = source.order_id
         ),
         '[]'::jsonb
       ) AS affected_line_amounts
     FROM support_order_sources AS source
     WHERE source.order_id = $1";

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(HoldCollision, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(HoldCollision, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(HoldCollision, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(HoldCollision, endpoints, owner, stream).await
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on the first itself, and this port does not
        // decide the other.
        Stop::Data | Stop::Shape => Error::State,
        Stop::Poison => Error::Handler,
    }
}

/// Public so the host's registry reads that this group is a reaction.
pub struct HoldCollision;
impl Projection for HoldCollision {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay dispatches each command again, and a
    // case that already holds what they decide appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        // An order the page does not have yet: a recent release waits for it, before
        // anything else about the release is judged.
        let missing = || match input_may_follow(&row.recorded_at) {
            true => Error::Source,
            false => Error::Handler,
        };
        let release = match release(row) {
            Ok(Some(release)) => release,
            Ok(None) => return Ok(()),
            // Its order id names none.
            Err(Stop::Poison) => return Err(missing()),
            Err(stop) => return Err(stopped(stop)),
        };
        // Whether it is there is asked with the id as it was recorded, so spaces around it
        // cost the wait too.
        if row.payload["orderId"] != release.order && input_may_follow(&row.recorded_at) {
            return Err(Error::Source);
        }
        let order = order(handler, release.order).await?.ok_or_else(missing)?;
        release.sold_by(&order).map_err(stopped)?;
        let hours = review_hours(handler).await?;
        let collision = release.collision(&order, hours).map_err(stopped)?;
        let stream = collision.stream();
        let history = handler.target_stream(&stream).await?;
        let mut version = history.last().map_or(0, |event| event.version);
        let mut case: Option<Case> = fold(&history).map_err(stopped)?;
        for command in COMMANDS {
            let decided = command(&collision, case.as_ref()).map_err(stopped)?;
            if decided.is_empty() {
                continue;
            }
            let events: Vec<_> = decided
                .into_iter()
                .map(|event| Decided {
                    kind: event.kind,
                    payload: event.payload,
                })
                .collect();
            let context = handler.source_context().await?;
            handler
                .append_at(&context, &stream, version, None, &events)
                .await?;
            for event in &events {
                version += 1;
                case = evolve(case, event.kind, &event.payload).map_err(stopped)?;
            }
        }
        Ok(())
    }
}

fn get<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}

/// The order's page, if it has the order.
async fn order(handler: &Handler<'_>, id: &str) -> Result<Option<Order>, Error> {
    let read = handler.prepare(ORDER_SOURCE).await?;
    let rows = handler.query(&read, &[&id]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    Ok(Some(Order {
        id: get(row, 0)?,
        buyer: get(row, 1)?,
        seller: get(row, 2)?,
        total: get(row, 4)?,
        delivered: get(row, 5)?,
        return_context: get(row, 6)?,
        lines: get(row, 7)?,
    }))
}

/// `Date.now()`: whole milliseconds since the epoch.
fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|since| i64::try_from(since.as_millis()).ok())
        .unwrap_or_default()
}

/// The review hours of the support deadlines in force now.
async fn review_hours(handler: &Handler<'_>) -> Result<i64, Error> {
    let active = handler.prepare(policy::ACTIVE_SQL).await?;
    let candidates = handler
        .query(&active, &[&policy::POLICY_KEY])
        .await?
        .iter()
        .map(candidate)
        .collect::<Result<Vec<_>, _>>()?;
    match policy::resolve(&candidates, now_ms()) {
        Outcome::Hours(hours) => Ok(hours),
        Outcome::Throw => Err(Error::Handler),
        Outcome::Unknown => Err(Error::State),
    }
}

/// One active document: its value and `Date.parse` of each window bound as
/// node-postgres parses them, `None` outside the years read plainly.
fn candidate(row: &Row) -> Result<Candidate, Error> {
    let millis = |at: DateTime<Utc>| {
        (100..=9999)
            .contains(&at.year())
            .then(|| at.timestamp_millis())
    };
    let until: Option<DateTime<Utc>> = get(row, 2)?;
    Ok(Candidate {
        value: get(row, 0)?,
        from_ms: millis(get(row, 1)?),
        until_ms: match until {
            None => Some(None),
            Some(until) => millis(until).map(Some),
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_handler_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::Shape] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
