use crate::{
    Cancelled, Convert, DISPATCH_REPLAY, Decision, Fact, Group, Kept, Place, REPLAY, Replay,
    Request as Asked, Stop, cancelled, created,
    dispatch::{self, Ends},
    receipt::{Attempt, fingerprint},
    reservation,
    stock::{self, Held, Item, Stored},
};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    js,
    postgres::{
        self, Handler, Projection, Terminals,
        append::{Append, Context, Decided, now},
    },
    recovery::Reset,
};
use serde_json::{Value, json};
use tokio_postgres::{Row, types::ToSql};

/// The statements of `createInventoryMutationRuntime`.
const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
const RECEIPT: &str = "SELECT tenant_id, actor_user_id, account_id, COALESCE(requesting_account_id, account_id), family, target_id, fingerprint_version, intent_hash, receipt_version, status, result, result_hash
     FROM inventory_mutation_attempts WHERE attempt_key = $1";
const ACCEPT: &str = "INSERT INTO inventory_mutation_attempts
          (attempt_key, tenant_id, actor_user_id, account_id, family, target_id, fingerprint_version, intent_hash, receipt_version, status, requesting_account_id)
          VALUES ($1, $2, $3, $4, $5, $6, 1, $7, 1, 'accepted', $8)";
const COMPLETE: &str = "UPDATE inventory_mutation_attempts SET status = 'succeeded', result = $8::text::jsonb, result_hash = $9, completed_at = now()
          WHERE attempt_key = $1 AND tenant_id = $2 AND actor_user_id = $3 AND account_id = $4 AND family = $5 AND target_id = $6
            AND fingerprint_version = 1 AND intent_hash = $7 AND receipt_version = 1 AND status = 'accepted'";

/// The hold streams `loadInventoryStockHolds` folds, in one read rather than a
/// page at a time. Its parts keep the incumbent's text, so the planner can
/// use the same indexes.
const CANDIDATES: &str = "SELECT stream_id FROM event_store_events
         WHERE tenant_id = $1 AND stream_context_name = 'inventory'
           AND stream_category = 'inventory.hold'
           AND payload ->> 'itemId' = $3
         UNION
         SELECT stream_id FROM event_store_events
         WHERE tenant_id = $1 AND stream_context_name = 'inventory'
           AND stream_category = 'inventory.hold'
           AND payload ->> 'accountId' = $2 AND event_type = 'inventory.hold.placed'
           AND NOT (payload ? 'itemId')
         UNION
         SELECT stream_id FROM event_store_events
         WHERE tenant_id = $1 AND stream_context_name = 'inventory'
           AND stream_category = 'inventory.hold'
           AND event_type <> 'inventory.hold.placed'
           AND NOT EXISTS (SELECT 1 FROM event_store_events AS placement
             WHERE placement.stream_id = event_store_events.stream_id
               AND placement.event_type = 'inventory.hold.placed')
         ORDER BY stream_id";
/// Whole histories, each with its stream's version as of the same snapshot.
const HISTORIES: &str = "SELECT event.stream_id, event.stream_version, stream.current_version, event.event_type, event.payload, event.metadata, event.tenant_id = $2, event.tenant_id, event.for_account_id,
       floor(extract(epoch FROM event.recorded_at) * 1000)::bigint
     FROM event_store_events AS event
     LEFT JOIN event_store_streams AS stream ON stream.stream_id = event.stream_id
     WHERE event.stream_id = ANY($1::text[])
     ORDER BY event.stream_id, event.stream_version";
/// How many streams one read of `HISTORIES` takes, as many as the incumbent
/// lists at a time.
const STREAMS: usize = 250;

/// Every hold placed for or converted to one order, however many it has.
const ORDER_HOLDS: &str = "SELECT DISTINCT stream_id
     FROM event_store_events
     WHERE tenant_id = $1
       AND event_type IN ('inventory.hold.placed', 'inventory.hold.converted')
       AND payload -> 'sourceRef' ->> 'orderId' = $2
     ORDER BY stream_id";

pub async fn run_once(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Receipt, Error> {
    match group {
        Group::Reservation => postgres::run_once(OrderReservations, endpoints, owner).await,
        Group::Dispatch => postgres::run_once(OrderDispatches, endpoints, owner).await,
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
        Group::Reservation => postgres::run_fenced(OrderReservations, endpoints, owner).await,
        Group::Dispatch => postgres::run_fenced(OrderDispatches, endpoints, owner).await,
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
        Group::Reservation => {
            postgres::recover_fenced(OrderReservations, endpoints, owner, request).await
        }
        Group::Dispatch => {
            postgres::recover_fenced(OrderDispatches, endpoints, owner, request).await
        }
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
            postgres::retry_fenced(OrderReservations, endpoints, owner, stream).await
        }
        Group::Dispatch => postgres::retry_fenced(OrderDispatches, endpoints, owner, stream).await,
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
pub struct OrderReservations;
impl Projection for OrderReservations {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay finds each request's receipt, or
    // without it the reservation its stream already resolved.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // The incumbent registers a projection whose handler appends, not a
    // reaction, so its ledger records no output position.
    const SIGNALS: bool = true;
    // The host's `stockReservationConsumerPool`.
    const TERMINALS: Terminals = Terminals::Context("marketplace");
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        if let Some(requests) = created(row).map_err(stopped)? {
            if requests.is_empty() {
                return Ok(());
            }
            let source = handler.source_context().await?;
            for request in &requests {
                reserve(handler, &source, &row.id, request).await?;
            }
            return Ok(());
        }
        let Some((data, ids)) = cancelled(row).map_err(stopped)? else {
            return Ok(());
        };
        if ids.is_empty() {
            return Ok(());
        }
        let source = handler.source_context().await?;
        for id in ids {
            release(handler, &source, &row.id, data, id).await?;
        }
        Ok(())
    }
}

/// Public so the host's registry reads that this group signals.
pub struct OrderDispatches;
impl Projection for OrderDispatches {
    const REPLAY: Replay = DISPATCH_REPLAY;
    // context.json: replay-only. A replay finds each hold consumed already.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // Registered as a projection whose handler appends, as the group above is.
    const SIGNALS: bool = true;
    const TERMINALS: Terminals = Terminals::Context("marketplace");
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(at) = dispatch::left(row).map_err(stopped)? else {
            return Ok(());
        };
        let history = handler.source_prefix().await?;
        let (order, seller) = dispatch::order(&history).map_err(stopped)?;
        let mut context = handler.source_context().await?;
        context.audit.for_account_id = seller.to_owned();
        let holds = rows(handler, ORDER_HOLDS, &[&context.audit.tenant_id, &order]).await?;
        for row in &holds {
            let stream: String = column(row, 0)?;
            consume(handler, &context, &stream, Ends::shipped(&at)).await?;
        }
        Ok(())
    }
}

/// Ends one of an order's active holds and lowers its item's total with it, so
/// what is available stays the same. Tells whether there was one.
async fn consume(
    handler: &mut Handler<'_>,
    context: &Context,
    stream: &str,
    ends: Ends<'_>,
) -> Result<bool, Error> {
    // `inventoryHoldIdFromStreamId`: any other stream is passed over.
    let id = stream.strip_prefix("inventory.hold-");
    let Some(id) = id.filter(|id| !id.is_empty()) else {
        return Ok(false);
    };
    let seller = &context.audit.for_account_id;
    let history = handler.target_stream(stream).await?;
    let Some(leaving) = dispatch::leaving(&history, seller).map_err(stopped)? else {
        return Ok(false);
    };
    let tenant = &context.audit.tenant_id;
    let stock = snapshot(handler, tenant, seller, leaving.item).await?;
    // What is held is never more than there is, so this covers the total too.
    let stock = stock.filter(|stock| stock.held >= leaving.quantity);
    let stock = stock.ok_or(Error::Handler)?;
    let writes = leaving.consume(id, ends, stock.item.version, version(&history));
    let events = writes
        .each_ref()
        .map(|write| [decided(write.event.clone())]);
    let appends: Vec<_> = writes
        .iter()
        .zip(&events)
        .map(|(write, events)| {
            let append = Append {
                stream: &write.stream,
                loaded: write.loaded,
                events,
            };
            (append, &write.metadata)
        })
        .collect();
    handler.append_all_with(context, &appends).await?;
    Ok(true)
}

/// The context a receipt and what it covers are written with: the one its command
/// was asked in, for the seller.
pub struct Scope {
    pub context: Context,
    /// The account the source event is for.
    requesting: String,
}

impl Scope {
    /// `withInventoryMutationTargetAccount` and `assertInventoryMutationAuthority`.
    pub fn new(source: &Context, seller: &str) -> Result<Self, Error> {
        let mut context = source.clone();
        let audit = &mut context.audit;
        if [&audit.tenant_id, &audit.performed_by_user_id]
            .iter()
            .any(|id| id.is_empty())
            || seller.is_empty()
        {
            return Err(Error::Handler);
        }
        let requesting = std::mem::replace(&mut audit.for_account_id, seller.to_owned());
        Ok(Self {
            context,
            requesting,
        })
    }

    /// The start of an attempt: what a completed one returned, or none once
    /// this one is accepted. A receipt of another command refuses it.
    pub async fn begin(
        &self,
        handler: &Handler<'_>,
        attempt: &Attempt,
    ) -> Result<Option<Value>, Error> {
        let audit = &self.context.audit;
        let (tenant, actor, account) = (
            &audit.tenant_id,
            &audit.performed_by_user_id,
            &audit.for_account_id,
        );
        let Attempt {
            key,
            family,
            target,
            intent,
            ..
        } = attempt;
        rows(handler, LOCK, &[&format!("inventory-attempt:{key}")]).await?;
        let found = rows(handler, RECEIPT, &[key]).await?;
        if let Some(row) = found.first() {
            let is = |at: usize, value: &str| {
                column::<Option<&str>>(row, at).map(|found| found == Some(value))
            };
            let first = |at: usize| column::<i32>(row, at).map(|version| version == 1);
            let result: Option<Value> = column(row, 10)?;
            let result = result.ok_or(Error::Handler)?;
            let same = is(0, tenant)?
                && is(1, actor)?
                && is(2, account)?
                && is(3, &self.requesting)?
                && is(4, family)?
                && is(5, target)?
                && first(6)?
                && is(7, intent)?
                && first(8)?
                && is(9, "succeeded")?
                && is(11, &fingerprint(&result))?;
            return if same {
                Ok(Some(result))
            } else {
                Err(Error::Handler)
            };
        }
        let lock = format!("inventory-target:{tenant}:{account}:{family}:{target}");
        rows(handler, LOCK, &[&lock]).await?;
        let accept = handler.prepare(ACCEPT).await?;
        let values: [&(dyn ToSql + Sync); 8] = [
            key,
            tenant,
            actor,
            account,
            family,
            target,
            intent,
            &self.requesting,
        ];
        handler.execute(&accept, &values).await?;
        Ok(None)
    }

    /// The end of an accepted attempt.
    pub async fn complete(
        &self,
        handler: &Handler<'_>,
        attempt: &Attempt,
        result: &Value,
    ) -> Result<(), Error> {
        let audit = &self.context.audit;
        let complete = handler.prepare(COMPLETE).await?;
        let values: [&(dyn ToSql + Sync); 9] = [
            &attempt.key,
            &audit.tenant_id,
            &audit.performed_by_user_id,
            &audit.for_account_id,
            &attempt.family,
            &attempt.target,
            &attempt.intent,
            &js::stringify(result),
            &fingerprint(result),
        ];
        match handler.execute(&complete, &values).await? {
            1 => Ok(()),
            _ => Err(Error::Handler),
        }
    }
}

/// One request of a created order, under its two receipts.
async fn reserve(
    handler: &mut Handler<'_>,
    source: &Context,
    event: &str,
    request: &Asked<'_>,
) -> Result<(), Error> {
    let target = request.target().map_err(stopped)?;
    let scope = Scope::new(source, request.seller)?;
    let operation = format!("reserve/{}", request.id);
    let intent = request.intent(&target);
    let attempt = Attempt::new(event, &operation, "hold-create", &target, &intent);
    if scope.begin(handler, &attempt).await?.is_some() {
        return Ok(());
    }
    let step = attempt.child("planned-reservation");
    let result = match scope.begin(handler, &step).await? {
        Some(result) => result,
        None => {
            let status = resolve(handler, &scope.context, request).await?;
            let result = request.result(&target, status);
            scope.complete(handler, &step, &result).await?;
            result
        }
    };
    scope.complete(handler, &attempt, &result).await
}

/// `reserveOrderInventoryRequest`: the status it leaves the reservation in.
async fn resolve(
    handler: &mut Handler<'_>,
    context: &Context,
    request: &Asked<'_>,
) -> Result<&'static str, Error> {
    let reservation_stream = format!("inventory.reservation-{}", request.id);
    let history = handler.target_stream(&reservation_stream).await?;
    if let Some(reservation) = reservation(&history).map_err(stopped)? {
        return Ok(reservation.status);
    }
    let mut kept = None;
    if let Some(checkout) = request.checkout() {
        let stream = format!("inventory.hold-{checkout}");
        let history = handler.target_stream(&stream).await?;
        kept = match request.convert(&history, &now()?).map_err(stopped)? {
            Convert::Converted => Some((checkout, stream, None)),
            Convert::Append(converted) => {
                Some((checkout, stream, Some((version(&history), converted))))
            }
            Convert::Unavailable => None,
        };
    }
    let (hold, hold_stream);
    let item_stream = format!("inventory.item-{}", request.item);
    let mut appends = Vec::new();
    if let Some((checkout, stream, converted)) = kept {
        hold = checkout.to_owned();
        hold_stream = stream;
        if let Some((loaded, converted)) = converted {
            appends.push((&hold_stream, loaded, [decided(converted)]));
        }
    } else {
        hold = request.derived().map_err(stopped)?;
        hold_stream = format!("inventory.hold-{hold}");
        let history = handler.target_stream(&hold_stream).await?;
        if !request.placed(&history).map_err(stopped)? {
            let tenant = &context.audit.tenant_id;
            let stock = snapshot(handler, tenant, request.seller, request.item).await?;
            match request.place(&hold, stock.as_ref().map(Stock::available)) {
                Ok(Place::Append { claim, placed }) => {
                    let loaded = stock.map_or(0, |stock| stock.item.version);
                    appends.push((&item_stream, loaded, [decided(claim)]));
                    appends.push((&hold_stream, version(&history), [decided(placed)]));
                }
                Ok(Place::Reject(rejected)) => {
                    handler
                        .append(context, &reservation_stream, 0, &[decided(rejected)])
                        .await?;
                    return Ok("rejected");
                }
                Err(stop) => return Err(stopped(stop)),
            }
        }
    }
    appends.push((&reservation_stream, 0, [decided(request.confirm(&hold))]));
    let writes: Vec<Append<'_>> = appends
        .iter()
        .map(|(stream, loaded, events)| Append {
            stream,
            loaded: *loaded,
            events,
        })
        .collect();
    handler.append_all(context, &writes).await?;
    Ok("confirmed")
}

/// A seller's item, and the active holds on it.
pub struct Stock {
    pub item: Item,
    pub holds: Vec<Held>,
    /// What they keep, which is no more than there is.
    pub held: i64,
}

impl Stock {
    pub fn available(&self) -> i64 {
        self.item.total - self.held
    }
}

/// `loadAuthoritativeInventoryStockSnapshot`: the item's stock as its own stream
/// and its holds' record it for the tenant, or none when the seller has no such
/// item. A file import reads it too.
pub async fn snapshot(
    handler: &Handler<'_>,
    tenant: &str,
    seller: &str,
    item: &str,
) -> Result<Option<Stock>, Error> {
    let events = item_history(handler, tenant, item).await?;
    stock_of(handler, tenant, seller, item, &events).await
}

/// Where a card is that a sale names by the item it was.
pub enum Followed {
    /// The item it is now, with its stock, or none when the seller has no such item.
    Here(String, Option<Stock>),
    /// It was corrected too often to follow.
    TooFar,
}

/// `loadReducedItem` of a channel sale: the item named or, where that is empty since
/// its card's details were corrected, the one the card became. The stock is of the same
/// read that says so, so a correction in between is a conflict for whoever stores next.
pub async fn followed(
    handler: &Handler<'_>,
    tenant: &str,
    seller: &str,
    item: &str,
) -> Result<Followed, Error> {
    let mut item = item.to_owned();
    for _ in 0..=stock::MOST_CORRECTED {
        let events = item_history(handler, tenant, &item).await?;
        let Some(later) = stock::corrected_to(&events) else {
            let stock = stock_of(handler, tenant, seller, &item, &events).await?;
            return Ok(Followed::Here(item, stock));
        };
        item = later.to_owned();
    }
    Ok(Followed::TooFar)
}

async fn item_history(
    handler: &Handler<'_>,
    tenant: &str,
    item: &str,
) -> Result<Vec<Stored>, Error> {
    histories(handler, tenant, &[format!("inventory.item-{item}")]).await
}

/// An item's stock as these events of its own and its holds' streams say.
async fn stock_of(
    handler: &Handler<'_>,
    tenant: &str,
    seller: &str,
    item: &str,
    events: &[Stored],
) -> Result<Option<Stock>, Error> {
    let Some(found) = stock::item(events, item, seller).map_err(stopped)? else {
        return Ok(None);
    };
    let streams = rows(handler, CANDIDATES, &[&tenant, &seller, &item]).await?;
    let streams: Vec<String> = streams
        .iter()
        .map(|row| column(row, 0))
        .collect::<Result<_, _>>()?;
    let mut holds = Vec::new();
    for streams in streams.chunks(STREAMS) {
        let events = histories(handler, tenant, streams).await?;
        holds.extend(stock::active(&events, item, seller).map_err(stopped)?);
    }
    let held = stock::held(&holds).map_err(stopped)?;
    if held > found.total {
        return Err(Error::Handler);
    }
    Ok(Some(Stock {
        item: found,
        holds,
        held,
    }))
}

/// Whole histories, one stream after another. A row the incumbent's mapping
/// refuses is the permanent failure it throws.
async fn histories(
    handler: &Handler<'_>,
    tenant: &str,
    streams: &[String],
) -> Result<Vec<Stored>, Error> {
    let found = rows(handler, HISTORIES, &[&streams, &tenant]).await?;
    found
        .iter()
        .map(|row| {
            let (payload, metadata) = (column::<Value>(row, 4)?, column::<Option<Value>>(row, 5)?);
            if !payload.is_object()
                || !metadata.is_none_or(|data| data.is_object() || data.is_null())
            {
                return Err(Error::Handler);
            }
            Ok(Stored {
                stream: column(row, 0)?,
                version: column(row, 1)?,
                head: column(row, 2)?,
                kind: column(row, 3)?,
                payload,
                ours: column(row, 6)?,
                tenant: column(row, 7)?,
                account: column(row, 8)?,
                recorded: column(row, 9)?,
            })
        })
        .collect()
}

/// One request of a cancelled order.
async fn release(
    handler: &mut Handler<'_>,
    source: &Context,
    event: &str,
    data: &Value,
    id: &str,
) -> Result<(), Error> {
    let stream = format!("inventory.reservation-{id}");
    let history = handler.target_stream(&stream).await?;
    let Some(reservation) = reservation(&history).map_err(stopped)? else {
        return Ok(());
    };
    // Inventory's own reservation decides, not what the order had recorded.
    let Some(request) = reservation.cancelled(data, id).map_err(stopped)? else {
        return Ok(());
    };
    let request = &request;
    // The hold's own stream, not `inventory_holds`: the read model has no row
    // while it rebuilds or is behind.
    let hold = format!("inventory.hold-{}", request.hold);
    let holding = handler.target_stream(&hold).await?;
    let kept = request.kept(&holding).map_err(stopped)?;
    if kept == Kept::Consumed {
        return mark(handler, source, request).await;
    }
    if let (Kept::Active(_), Some(at)) = (&kept, request.packed().map_err(stopped)?) {
        // The units lie in a parcel, so they don't go back on sale before the seller says they are back.
        let mut context = source.clone();
        context.audit.for_account_id = request.seller.to_owned();
        let why = dispatch::ENDED_WHILE_PACKED;
        if !consume(handler, &context, &hold, Ends { at: &at, why }).await? {
            return Err(Error::Handler);
        }
        return mark(handler, source, request).await;
    }
    let intent = request.intent().map_err(stopped)?;
    let scope = Scope::new(source, request.seller)?;
    let operation = format!("release/{}", request.id);
    let attempt = Attempt::new(event, &operation, "hold-release", request.hold, &intent);
    if scope.begin(handler, &attempt).await?.is_some() {
        return Ok(());
    }
    if let Kept::Active(item) = kept {
        let step = attempt.child("release-hold");
        if scope.begin(handler, &step).await?.is_none() {
            let version = release_hold(handler, &scope.context, request, &hold, item).await?;
            let result = json!({ "holdId": request.hold, "version": version });
            scope.complete(handler, &step, &result).await?;
        }
    }
    let loaded = version(&history);
    let released = request.release().map_err(stopped)?;
    handler
        .append(&scope.context, &stream, loaded, &[decided(released)])
        .await?;
    let result = json!({
        "holdId": request.hold,
        "reservationRequestId": request.id,
        "version": loaded + 1,
    });
    scope.complete(handler, &attempt, &result).await
}

/// `releaseHold` with the system's authority: the version it leaves the hold at.
async fn release_hold(
    handler: &mut Handler<'_>,
    context: &Context,
    request: &Cancelled<'_>,
    stream: &String,
    item: &Value,
) -> Result<i64, Error> {
    let item = item
        .as_str()
        .filter(|item| !item.is_empty())
        .ok_or(Error::Handler)?;
    let tenant = &context.audit.tenant_id;
    let events = histories(handler, tenant, std::slice::from_ref(stream)).await?;
    let hold = stock::hold(&events, item, request.seller).map_err(stopped)?;
    // It was active a moment ago, so it moved: the next try decides from there.
    if !hold.active {
        return Err(Error::Database);
    }
    let loaded = events.last().map_or(0, |event| event.version);
    let released = decided(request.release_hold(&now()?));
    handler.append(context, stream, loaded, &[released]).await?;
    Ok(loaded + 1)
}

/// `markPending`, which records no receipt and keeps the source event's account.
async fn mark(
    handler: &mut Handler<'_>,
    source: &Context,
    request: &Cancelled<'_>,
) -> Result<(), Error> {
    let decision = request.decision().map_err(stopped)?;
    let stream = format!("inventory.restock-decision-{decision}");
    let history = handler.target_stream(&stream).await?;
    let Some(marked) = request.mark(&history).map_err(stopped)? else {
        return Ok(());
    };
    handler
        .append(source, &stream, version(&history), &[decided(marked)])
        .await
}

fn decided(Decision { kind, payload }: Decision) -> Decided {
    Decided { kind, payload }
}

/// The version a command loaded.
fn version(history: &[Fact]) -> i64 {
    history.last().map_or(0, |event| event.version)
}

async fn rows(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, Error> {
    let statement = handler.prepare(sql).await?;
    handler.query(&statement, values).await
}

fn column<'a, T: tokio_postgres::types::FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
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
    fn both_signal_and_settle_on_marketplace() {
        fn check<P: Projection>(_: P) {
            const { assert!(P::SIGNALS && !P::REACTION) }
            assert_eq!(P::TERMINALS, Terminals::Context("marketplace"));
            assert!(P::STREAM_PREFIXES.is_empty());
        }
        check(OrderReservations);
        check(OrderDispatches);
    }
}
