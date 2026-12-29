//! Payments that were announced and never begun (`sweepPaymentCreationReservations`).
//! Their orders are freed for another payment, and the wallet credit that may be held for
//! one is given back.
use super::{
    COMMAND, Error, Fault, Handler, PAYMENTS, RESERVING, Reach, Tally, lock,
    wallet::{Need, acknowledge},
};
use crate::Reason;
use serde_json::json;

/// `listPaymentCreationReservationsForSweep`, with `RESERVATION_STALE_MS`.
pub(crate) const LIST: &str = "SELECT payment_id FROM (
       (SELECT reservation.payment_id, reservation.created_at AS eligible_at
        FROM payments_payment_creation_reservations AS reservation
        WHERE creation_protocol IS NOT NULL AND status = 'active'
          AND created_at < now() - interval '15 minutes'
          AND NOT EXISTS (
            SELECT 1 FROM event_store_streams AS stream
            WHERE stream.stream_id = 'payments.payment-' || reservation.payment_id AND stream.current_version > 0
          )
        ORDER BY created_at, payment_id LIMIT 100)
       UNION ALL
       (SELECT reservation.payment_id, reservation.updated_at AS eligible_at
        FROM payments_payment_creation_reservations AS reservation
        WHERE creation_protocol IS NOT NULL AND status = 'failed' AND release_pending IS TRUE
          AND NOT EXISTS (
            SELECT 1 FROM event_store_streams AS stream
            WHERE stream.stream_id = 'payments.payment-' || reservation.payment_id AND stream.current_version > 0
          )
        ORDER BY updated_at, payment_id LIMIT 100)
     ) AS candidates
     ORDER BY eligible_at, payment_id LIMIT 100";
/// `lockMarkedPaymentCreationReservation`, for one that still belongs in the list.
pub(crate) const HOLD: &str = "SELECT buyer_account_id, status = 'active'
     FROM payments_payment_creation_reservations
     WHERE payment_id = $1 AND creation_protocol IS NOT NULL
       AND ((status = 'active' AND created_at < now() - interval '15 minutes')
         OR (status = 'failed' AND release_pending IS TRUE))
     FOR UPDATE";
/// The payment can begin while the list waits for its reservation, so this is asked only
/// with the reservation in hand.
pub(crate) const BEGUN: &str =
    "SELECT EXISTS (SELECT FROM event_store_events WHERE stream_id = 'payments.payment-' || $1)";
/// `failMarkedPaymentCreationReservation`.
pub(crate) const FAIL: &str = "UPDATE payments_payment_creation_reservations
     SET status = 'failed', release_pending = CASE WHEN hold_intent_at IS NOT NULL THEN TRUE END, updated_at = now()
     WHERE payment_id = $1 AND status = 'active' AND creation_protocol IS NOT NULL
     RETURNING release_pending IS TRUE";
/// `recordReservationHoldCleanup`.
pub(crate) const CLEANED: &str = "UPDATE payments_payment_creation_reservations
     SET release_pending = CASE WHEN $2 THEN NULL ELSE TRUE END,
         release_failures = CASE WHEN $2 THEN release_failures ELSE LEAST(release_failures + 1, 3) END,
         updated_at = now()
     WHERE payment_id = $1 AND status = 'failed' AND creation_protocol IS NOT NULL AND release_pending IS TRUE
     RETURNING release_failures";

const GIVE_UP: &str = "Payment creation spend hold cleanup has not been acknowledged after three reconciliation attempts.";

pub(super) async fn retire(reach: &mut Reach<'_, '_>, tally: &mut Tally) -> Result<(), Error> {
    let list = async |handler: &mut Handler<'_>| {
        let list = handler.prepare(LIST).await?;
        let rows = handler.query(&list, &[]).await?;
        rows.iter()
            .map(|row| row.try_get(0).map_err(|_| Error::State))
            .collect::<Result<Vec<String>, Error>>()
    };
    let announced = reach.steps.on(PAYMENTS, list).await?;
    tally.due += announced.len() as u64;
    for (started, id) in announced.iter().enumerate() {
        if !reach.starts(started, RESERVING) {
            break;
        }
        let told = json!({ "kind": "creation-reservation", "payment_id": id });
        match retire_one(reach, id).await {
            Ok(Retired::Done(acted)) => tally.done(acted),
            Ok(Retired::Kept(reason, 3)) => {
                let words = GIVE_UP;
                tally.tell(id, told, Reason { words, ..reason });
            }
            Ok(Retired::Kept(reason, _)) => tally.left(id, reason),
            Err(fault) => match fault.said(COMMAND) {
                Fault::Left(reason) => tally.tell(id, told, reason),
                Fault::Ends(error) => return Err(error),
            },
        }
    }
    Ok(())
}

/// What became of one.
enum Retired {
    /// It is over, or was by the time its turn came. Whether this did anything.
    Done(bool),
    /// Settlement has not given the credit back, for a reason, so many times.
    Kept(Reason, i32),
}

async fn retire_one(reach: &mut Reach<'_, '_>, id: &str) -> Result<Retired, Fault> {
    let fail = async |handler: &mut Handler<'_>| {
        lock(handler, &format!("payment:{id}")).await?;
        let hold = handler.prepare(HOLD).await?;
        let rows = handler.query(&hold, &[&id]).await?;
        let Some(row) = rows.first() else {
            return Ok(Ok((false, None)));
        };
        let buyer: String = row.try_get(0).map_err(|_| Error::State)?;
        let active: bool = row.try_get(1).map_err(|_| Error::State)?;
        let begun = handler.prepare(BEGUN).await?;
        let rows = handler.query(&begun, &[&id]).await?;
        let row = rows.first().ok_or(Error::State)?;
        if row.try_get(0).map_err(|_| Error::State)? {
            return Ok(Ok((false, None)));
        }
        if !active {
            return Ok(Ok((false, Some(buyer))));
        }
        let fail = handler.prepare(FAIL).await?;
        let rows = handler.query(&fail, &[&id]).await?;
        let row = rows.first().ok_or(Error::State)?;
        let held: bool = row.try_get(0).map_err(|_| Error::State)?;
        Ok(Ok((true, held.then_some(buyer))))
    };
    let (failed, buyer) = reach.on(fail).await?;
    // Nothing was ever to be held for it, or it is somebody else's.
    let Some(buyer) = buyer else {
        return Ok(Retired::Done(failed));
    };
    let kept = match acknowledge(reach, id, &buyer, Need::Retire).await {
        Ok(()) => None,
        Err(Fault::Left(reason)) => Some(reason),
        Err(ends) => return Err(ends),
    };
    let acknowledged = kept.is_none();
    let clean = async |handler: &mut Handler<'_>| {
        let cleaned = handler.prepare(CLEANED).await?;
        let rows = handler.query(&cleaned, &[&id, &acknowledged]).await?;
        let failures = rows.first().map_or(Ok(0), |row| row.try_get(0));
        failures.map(Ok).map_err(|_| Error::State)
    };
    let failures = reach.on(clean).await?;
    Ok(match kept {
        None => Retired::Done(true),
        Some(reason) => Retired::Kept(reason, failures),
    })
}
