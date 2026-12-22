use crate::{
    Decision, Fact, Group, INTAKE_REPLAY, RESTOCK_REPLAY, RESTOCK_TABLES, Replay, Reservation,
    Stop, created, intake, returned,
};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    postgres::{
        self, Handler, Projection,
        append::{Context, Decided},
    },
    recovery::Reset,
};

/// `buildInventoryFulfillmentSourceProjectionHandlers`.
const SHIPMENT: &str = "INSERT INTO inventory_fulfillment_shipment_sources (
           shipment_id,
           order_id,
           buyer_account_id,
           seller_account_id,
           created_at,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5::text::timestamptz, $5::text::timestamptz)
         ON CONFLICT (shipment_id) DO UPDATE
         SET order_id = EXCLUDED.order_id,
             buyer_account_id = EXCLUDED.buyer_account_id,
             seller_account_id = EXCLUDED.seller_account_id,
             updated_at = EXCLUDED.updated_at";
/// What the return reads of `getFulfillmentShipmentSource`.
const SOURCE: &str = "SELECT order_id, seller_account_id
     FROM inventory_fulfillment_shipment_sources
     WHERE shipment_id = $1";
const TRUNCATE: &str = "TRUNCATE TABLE inventory_fulfillment_shipment_sources";
const RESERVATIONS: &str =
    "SELECT reservation_request_id, order_id, seller_account_id, inventory_item_id, quantity
         FROM inventory_reservation_pages
         WHERE order_id = $1
           AND seller_account_id = $2
           AND status = 'confirmed'
         ORDER BY reservation_request_id ASC";

pub async fn run_once(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Receipt, Error> {
    match group {
        Group::Restock => postgres::run_once(ReturnedStock, endpoints, owner).await,
        Group::Intake => postgres::run_once(RecoveredIntake, endpoints, owner).await,
    }
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Option<Applied>, Error> {
    match group {
        Group::Restock => postgres::run_fenced(ReturnedStock, endpoints, owner).await,
        Group::Intake => postgres::run_fenced(RecoveredIntake, endpoints, owner).await,
    }
}

/// One leased step of the group's reset and replay (see the shared runner's
/// `recover_fenced`).
pub async fn recover_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    match group {
        Group::Restock => postgres::recover_fenced(ReturnedStock, endpoints, owner, request).await,
        Group::Intake => postgres::recover_fenced(RecoveredIntake, endpoints, owner, request).await,
    }
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    match group {
        Group::Restock => postgres::retry_fenced(ReturnedStock, endpoints, owner, stream).await,
        Group::Intake => postgres::retry_fenced(RecoveredIntake, endpoints, owner, stream).await,
    }
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on the first itself, and this port does not
        // decide the other.
        Stop::Data | Stop::Shape => Error::State,
        Stop::Poison => Error::Handler,
    }
}

/// Public so the host's registry reads that this group signals.
pub struct ReturnedStock;
impl Projection for ReturnedStock {
    const REPLAY: Replay = RESTOCK_REPLAY;
    // context.json: truncate-owned-tables. A replay marks each return again, and
    // one the same stock already has a decision for appends nothing.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    // The incumbent registers a projection whose handler appends, not a
    // reaction, so its ledger records no output position.
    const SIGNALS: bool = true;
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, RESTOCK_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        if let Some([shipment, order, buyer, seller, at]) = created(row).map_err(stopped)? {
            let statement = handler.prepare(SHIPMENT).await?;
            handler
                .execute(&statement, &[&shipment, &order, &buyer, &seller, &at])
                .await?;
            return Ok(());
        }
        let Some(shipment) = returned(row).map_err(stopped)? else {
            return Ok(());
        };
        let reservations = reservations(handler, shipment).await?;
        if reservations.is_empty() {
            return Ok(());
        }
        let context = handler.source_context().await?;
        // Two reservations of one item share a decision, so the second reads
        // what the first appended.
        for reservation in reservations {
            let stream = format!("inventory.restock-decision-{}", reservation.decision());
            command(handler, &context, &stream, |history| {
                reservation.mark(history, &row.payload)
            })
            .await?;
        }
        Ok(())
    }
}

/// The confirmed reservations of a shipment's order and seller. The incumbent
/// throws for a shipment it never saw created.
async fn reservations(handler: &Handler<'_>, shipment: &str) -> Result<Vec<Reservation>, Error> {
    let lookup = handler.prepare(SOURCE).await?;
    let rows = handler.query(&lookup, &[&shipment]).await?;
    let source = rows.first().ok_or(Error::Handler)?;
    let order: String = source.try_get(0).map_err(|_| Error::State)?;
    let seller: String = source.try_get(1).map_err(|_| Error::State)?;
    let lookup = handler.prepare(RESERVATIONS).await?;
    let mut reservations = Vec::new();
    for row in handler.query(&lookup, &[&order, &seller]).await? {
        let column = |index| row.try_get(index).map_err(|_| Error::State);
        reservations.push(Reservation {
            request: column(0)?,
            order: column(1)?,
            seller: column(2)?,
            item: column(3)?,
            quantity: row.try_get(4).map_err(|_| Error::State)?,
        });
    }
    Ok(reservations)
}

/// Public so the host's registry reads that this group signals.
pub struct RecoveredIntake;
impl Projection for RecoveredIntake {
    const REPLAY: Replay = INTAKE_REPLAY;
    // context.json: replay-only. A replay creates each item again, and one the
    // same intake already created appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(intake) = intake(row).map_err(stopped)? else {
            return Ok(());
        };
        let context = handler.source_context().await?;
        let stream = format!("inventory.recovered-item-{}", intake.item());
        command(handler, &context, &stream, |history| intake.create(history)).await
    }
}

/// Loads the stream, decides, and appends what was decided with the applied
/// fact's tenant, audit and trace.
async fn command(
    handler: &mut Handler<'_>,
    context: &Context,
    stream: &str,
    decide: impl FnOnce(&[Fact]) -> Result<Option<Decision>, Stop>,
) -> Result<(), Error> {
    let history = handler.target_stream(stream).await?;
    let Some(Decision { kind, payload }) = decide(&history).map_err(stopped)? else {
        return Ok(());
    };
    let loaded = history.last().map_or(0, |event| event.version);
    handler
        .append(context, stream, loaded, &[Decided { kind, payload }])
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::Shape] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    #[test]
    fn they_signal_and_are_not_reactions() {
        const { assert!(ReturnedStock::SIGNALS && !ReturnedStock::REACTION) }
        const { assert!(RecoveredIntake::SIGNALS && !RecoveredIntake::REACTION) }
        assert!(ReturnedStock::STREAM_PREFIXES.is_empty());
        assert!(RecoveredIntake::STREAM_PREFIXES.is_empty());
    }
}
