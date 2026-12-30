use crate::{
    Decision, Group, PAYMENT_REPLAY, Payment, RESERVATION_REPLAY, Stop, awaiting, grace, outcome,
    payment, ready, started_deadline,
};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Handler, Projection,
        append::{Context, Decided},
    },
    recovery::Reset,
};

/// The orders of a started payment that await one.
const PENDING: &str = "SELECT order_id, pending_payment_at::text AS pending_payment_at
         FROM ordering_order_pages
         WHERE order_id = ANY($1)
           AND pending_payment_at IS NOT NULL";
const START: &str = "INSERT INTO ordering_payment_deadline_inputs (
             order_id,
             payment_id,
             payment_method_category,
             payment_deadline_at,
             payment_deadline_policy,
             terminal_failure_at,
             failure_code,
             updated_at
           ) VALUES ($1, $2, $3, $4::text::timestamptz, $5, NULL, NULL, $6::text::timestamptz)
           ON CONFLICT (order_id) DO UPDATE
           SET payment_id = EXCLUDED.payment_id,
               payment_method_category = EXCLUDED.payment_method_category,
               payment_deadline_at = EXCLUDED.payment_deadline_at,
               payment_deadline_policy = EXCLUDED.payment_deadline_policy,
               terminal_failure_at = NULL,
               failure_code = NULL,
               updated_at = EXCLUDED.updated_at";
const CAPTURE: &str = "INSERT INTO ordering_payment_capture_inputs (
                 payment_id,
                 buyer_account_id,
                 order_ids,
                 amount,
                 currency_code,
                 processor_name,
                 processor_payment_reference,
                 processor_status,
                 captured_at,
                 updated_at
               ) VALUES ($1, $2, to_jsonb($3::text[]), $4::text::numeric, $5, $6, $7, $8, $9::text::timestamptz, $9::text::timestamptz)
               ON CONFLICT (payment_id) DO UPDATE
               SET buyer_account_id = EXCLUDED.buyer_account_id,
                   order_ids = EXCLUDED.order_ids,
                   amount = EXCLUDED.amount,
                   currency_code = EXCLUDED.currency_code,
                   processor_name = EXCLUDED.processor_name,
                   processor_payment_reference = EXCLUDED.processor_payment_reference,
                   processor_status = EXCLUDED.processor_status,
                   captured_at = EXCLUDED.captured_at,
                   updated_at = EXCLUDED.updated_at";
const STATUSES: &str = "SELECT order_id, status
     FROM ordering_order_pages
     WHERE order_id = ANY($1)";
const PAID_ORDERS: &str = "SELECT order_id
                   FROM ordering_payment_deadline_inputs
                   WHERE payment_id = $1";
const END: &str = "INSERT INTO ordering_payment_deadline_inputs (
           order_id,
           payment_id,
           payment_method_category,
           payment_deadline_at,
           payment_deadline_policy,
           terminal_failure_at,
           failure_code,
           updated_at
         )
         SELECT
           order_id,
           $2::text,
           NULL,
           $3::text::timestamptz,
           $4::text,
           $5::text::timestamptz,
           $6::text,
           $5::text::timestamptz
         FROM unnest($1::text[]) AS order_id
         ON CONFLICT (order_id) DO UPDATE
         SET payment_id = EXCLUDED.payment_id,
             payment_deadline_at = EXCLUDED.payment_deadline_at,
             payment_deadline_policy = EXCLUDED.payment_deadline_policy,
             terminal_failure_at = EXCLUDED.terminal_failure_at,
             failure_code = EXCLUDED.failure_code,
             updated_at = EXCLUDED.updated_at";

pub async fn run_once(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Receipt, Error> {
    match group {
        Group::Reservation => postgres::run_once(ReservationOutcomes, endpoints, owner).await,
        Group::Payment => postgres::run_once(PaymentCapture, endpoints, owner).await,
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
        Group::Reservation => postgres::run_fenced(ReservationOutcomes, endpoints, owner).await,
        Group::Payment => postgres::run_fenced(PaymentCapture, endpoints, owner).await,
    }
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    match group {
        Group::Reservation => {
            postgres::recover_fenced(ReservationOutcomes, endpoints, owner, request).await
        }
        Group::Payment => postgres::recover_fenced(PaymentCapture, endpoints, owner, request).await,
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
        Group::Reservation => {
            postgres::retry_fenced(ReservationOutcomes, endpoints, owner, stream).await
        }
        Group::Payment => postgres::retry_fenced(PaymentCapture, endpoints, owner, stream).await,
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

/// Public so the host's registry reads that this group is a reaction.
pub struct ReservationOutcomes;
impl Projection for ReservationOutcomes {
    const REPLAY: Replay = RESERVATION_REPLAY;
    // context.json: replay-only. A replay dispatches each command again, and an
    // outcome the order already recorded appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(outcome) = outcome(row).map_err(stopped)? else {
            return Ok(());
        };
        let context = handler.source_context().await?;
        command(handler, &context, &outcome.stream, |history| {
            outcome.decide(history)
        })
        .await
    }
}

/// Public so the host's registry reads that this group is a reaction.
pub struct PaymentCapture;
impl Projection for PaymentCapture {
    const REPLAY: Replay = PAYMENT_REPLAY;
    // context.json: replay-only, so the reset keeps both tables' rows. A replay
    // writes each again, and an order already ready appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        match payment(row).map_err(stopped)? {
            None => Ok(()),
            Some(Payment::Started {
                orders,
                payment,
                category,
                at,
            }) => {
                let lookup = handler.prepare(PENDING).await?;
                let mut pending = Vec::<(String, String)>::new();
                for page in handler.query(&lookup, &[&orders]).await? {
                    let id = page.try_get(0).map_err(|_| Error::State)?;
                    pending.push((id, page.try_get(1).map_err(|_| Error::State)?));
                }
                // An order's page can be behind the order, which then says itself since
                // when it waits.
                for order in orders {
                    if pending.iter().any(|(id, _)| id == order) {
                        continue;
                    }
                    let stream = format!("ordering.order-{order}");
                    let history = handler.target_stream(&stream).await?;
                    if let Some(since) = awaiting(&history).map_err(stopped)? {
                        pending.push((order.to_owned(), since));
                    }
                }
                let start = handler.prepare(START).await?;
                for (id, since) in pending {
                    let deadline = started_deadline(&since, at.as_deref(), category.as_deref())
                        .map_err(stopped)?;
                    let policy = &deadline.policy;
                    handler
                        .execute(
                            &start,
                            &[&id, &payment, &category, &deadline.at, policy, &at],
                        )
                        .await?;
                }
                Ok(())
            }
            Some(Payment::Captured { orders, binds, at }) => {
                let [
                    payment,
                    buyer,
                    amount,
                    currency,
                    processor,
                    reference,
                    status,
                    time,
                ] = &binds;
                let capture = handler.prepare(CAPTURE).await?;
                handler
                    .execute(
                        &capture,
                        &[
                            payment, buyer, &orders, amount, currency, processor, reference,
                            status, time,
                        ],
                    )
                    .await?;
                if orders.is_empty() {
                    return Ok(());
                }
                let cancelled = cancelled(handler, &orders).await?;
                let context = handler.source_context().await?;
                // Any order that throws takes the row and the others back with
                // it, as the incumbent's one refusal of the capture does.
                for order in orders {
                    if cancelled.iter().any(|id| id == order) {
                        continue;
                    }
                    let stream = format!("ordering.order-{order}");
                    command(handler, &context, &stream, |history| ready(history, at)).await?;
                }
                Ok(())
            }
            Some(Payment::Ended {
                orders,
                payment,
                at,
                code,
            }) => {
                let orders: Vec<String> = match orders {
                    Some(orders) => orders.into_iter().map(str::to_owned).collect(),
                    None => {
                        let lookup = handler.prepare(PAID_ORDERS).await?;
                        let rows = handler.query(&lookup, &[&payment]).await?;
                        rows.iter()
                            .map(|row| row.try_get(0).map_err(|_| Error::State))
                            .collect::<Result<_, _>>()?
                    }
                };
                if orders.is_empty() {
                    return Ok(());
                }
                let grace = grace(at.as_deref()).map_err(stopped)?;
                let end = handler.prepare(END).await?;
                handler
                    .execute(
                        &end,
                        &[&orders, &payment, &grace.at, &grace.policy, &at, &code],
                    )
                    .await?;
                Ok(())
            }
        }
    }
}

/// `filterCancelledOrderIds`: those of the orders whose page is cancelled.
async fn cancelled(handler: &Handler<'_>, orders: &[&str]) -> Result<Vec<String>, Error> {
    let lookup = handler.prepare(STATUSES).await?;
    let mut cancelled = Vec::new();
    for row in handler.query(&lookup, &[&orders]).await? {
        let status: String = row.try_get(1).map_err(|_| Error::State)?;
        if status == "cancelled" {
            cancelled.push(row.try_get(0).map_err(|_| Error::State)?);
        }
    }
    Ok(cancelled)
}

/// Loads the order's stream, decides, and appends what was decided with the
/// applied fact's tenant, audit and trace.
async fn command(
    handler: &mut Handler<'_>,
    context: &Context,
    stream: &str,
    decide: impl FnOnce(&[Fact]) -> Result<Vec<Decision>, Stop>,
) -> Result<(), Error> {
    let history = handler.target_stream(stream).await?;
    let events: Vec<_> = decide(&history)
        .map_err(stopped)?
        .into_iter()
        .map(|Decision { kind, payload }| Decided { kind, payload })
        .collect();
    let loaded = history.last().map_or(0, |event| event.version);
    // Deciding nothing appends nothing.
    handler.append(context, stream, loaded, &events).await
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
    fn they_are_reactions_over_whole_contexts() {
        const { assert!(ReservationOutcomes::REACTION && PaymentCapture::REACTION) }
        assert!(ReservationOutcomes::STREAM_PREFIXES.is_empty());
        assert!(PaymentCapture::STREAM_PREFIXES.is_empty());
    }

    /// Each statement is the incumbent's text, but for the casts that let a
    /// bind arrive as text and the columns that need a type of their own.
    #[test]
    fn the_statements_are_the_incumbent_text() {
        let plain = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let index = plain(include_str!("../../../../../../index.ts"));
        let runtime = plain(include_str!("../../../../api/runtime.ts"));
        for (source, statement) in [
            (&runtime, PENDING),
            (&runtime, START),
            (&runtime, END),
            (&index, CAPTURE),
            (&index, STATUSES),
            (&index, PAID_ORDERS),
        ] {
            let statement = plain(statement)
                .replace("::text::timestamptz", "")
                .replace("::text::numeric", "")
                .replace("::text,", ",");
            assert_eq!(
                source.matches(&format!("`{statement}`")).count(),
                1,
                "{statement}"
            );
        }
    }
}
