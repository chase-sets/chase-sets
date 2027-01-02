use crate::{Cancellation, Command, Decision, RECORDED};
use chase_sets_inventory_order_reservation_runner::postgres::{Followed, followed};
use chase_sets_inventory_order_reservation_runner::stock::MOST_CORRECTED;
use chase_sets_projection_runner::{
    js,
    postgres::{
        Audit, Error, Handler,
        append::{Append, Context, Decided, Named, now},
        steps::Steps,
    },
};
use serde_json::{Value, json};
use tokio_postgres::{Row, types::ToSql};

const INVENTORY: &str = "inventory";
/// The host's `stockReservationConsumerPool`.
const TERMINALS: &str = "marketplace";
/// The tenant every seller's Inventory is stored for. A sale joins the history of
/// the item it takes stock from, and its account keeps the sellers apart.
const TENANT: &str = "tnt_identity";
/// The worker of Channels, whose jobs read the orders.
const ACTOR: &str = "usr_channels_worker";

/// Whether the stream exists, and the account its first event is for.
const KNOWN: &str = "SELECT EXISTS (SELECT 1 FROM event_store_streams WHERE stream_id = $1),
       (SELECT for_account_id FROM event_store_events WHERE stream_id = $1 AND stream_version = 1)";
/// `recordInboundSale`. An earlier attempt's context stays.
pub(crate) const RESOURCE_LOCK: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('owner_resource:' || $1::text, 0))";
const EVIDENCE: &str = "INSERT INTO event_owner_stream_inbound_evidence (evidence_id, resource_key, payload, status, recorded_at)
         VALUES ($1, $2, $3::text::jsonb, 'PENDING', $4::text::timestamptz) ON CONFLICT (evidence_id) DO UPDATE SET evidence_id = EXCLUDED.evidence_id
         RETURNING resource_key, payload -> 'command'";
pub(crate) const APPLIED: &str =
    "UPDATE event_owner_stream_inbound_evidence SET status = 'APPLIED' WHERE evidence_id = $1";
/// The claim and its completion in one, since the sale commits with it. Another
/// attempt's claim stays as it is, as the incumbent leaves it.
const JOURNAL: &str = "INSERT INTO inventory_item_adjustment_idempotency
         (idempotency_key, account_id, item_id, command_fingerprint, claim_generation, status, created_at, result_item_id, result_version, result_collision, completed_at)
         VALUES ($1, $2, $3, $4, $5, 'completed', now(), $3, 1, $6::text::jsonb, now())
         ON CONFLICT (idempotency_key) DO NOTHING";
/// `completeRecoveredJournal`: the claim of an attempt that ended after its sale.
const RECOVER: &str = "UPDATE inventory_item_adjustment_idempotency
     SET status = 'completed', result_item_id = $3, result_version = 1, result_collision = $4::text::jsonb, completed_at = now()
     WHERE idempotency_key = $1 AND status = 'in_progress' AND command_fingerprint = $2";
/// `readInventoryStockCount`, to the millisecond JavaScript keeps. The card is followed from its
/// item's events as a sale follows it, and counts by hand are read from them too.
pub(crate) const COUNT: &str = "WITH RECURSIVE card AS (
       SELECT $2::text AS item_id,1 AS step
       UNION ALL
       SELECT latest.payload->>'correctedToItemId',card.step+1 FROM card
       CROSS JOIN LATERAL (SELECT event.payload FROM event_store_events event
         WHERE event.stream_id='inventory.item-'||card.item_id AND event.event_type='inventory.item.adjusted'
         ORDER BY event.stream_version DESC LIMIT 1) latest
       WHERE latest.payload ? 'correctedToItemId' AND card.step<=$3
     ), imported AS (
       SELECT line.committed_inventory_item_id AS item_id,batch.created_at,line.quantity_mode
       FROM inventory_import_batch_rows line JOIN inventory_import_batches batch ON batch.batch_id=line.batch_id
       WHERE line.committed_inventory_item_id IN (SELECT item_id FROM card) AND batch.account_id=$1
     ), counted AS (
     SELECT GREATEST(
         LEAST(item.created_at,(SELECT min(created_at) FROM imported WHERE imported.item_id=item.item_id)),
         (SELECT max(created_at) FROM imported WHERE quantity_mode='replace')
       ) AS counted_at,
       (SELECT max(hand.counted_at) FROM card
        CROSS JOIN LATERAL (SELECT max(event.occurred_at) AS counted_at FROM event_store_events event
          WHERE event.stream_id='inventory.item-'||card.item_id AND event.event_type='inventory.item.adjusted'
            AND NOT event.payload ? 'correctedToItemId'
            AND COALESCE(event.payload->>'reasonCode','correction')='correction'
            AND event.payload->>'reason'<>ALL(ARRAY['Import quantity adjustment','Import exact quantity'])) hand) AS corrected_at
     FROM inventory_items item WHERE item.account_id=$1 AND item.item_id=$2)
     SELECT floor(extract(epoch FROM counted_at)*1000)::bigint, floor(extract(epoch FROM corrected_at)*1000)::bigint FROM counted";

/// The stock change a sale made, the listing it names and the item it is of.
pub(crate) const CHANGE: &str =
    "SELECT global_position::text AS position,payload->'channelSale'->>'listingId' AS listing_id,
       payload->>'itemId' AS item_id
     FROM event_store_events WHERE event_id=$1";

/// What became of a sale.
#[derive(Debug, PartialEq)]
pub enum Outcome {
    /// As it is committed, by this command or by the same one before.
    Committed(Value),
    /// Its key is another sale's, or its history is not one sale. No later attempt
    /// changes that.
    Conflict,
}

/// Why a sale was not recorded.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// Inventory does not take it as things are, and a later attempt may go
    /// otherwise. The code is fixed and safe to log.
    Refused(&'static str),
    Failed(Error),
}

impl From<Error> for Stop {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

/// For a caller that keeps no code.
impl From<Stop> for Error {
    fn from(stop: Stop) -> Self {
        match stop {
            Stop::Refused(_) => Self::Handler,
            Stop::Failed(error) => error,
        }
    }
}

/// When an item's stock was last counted, in milliseconds: `InventoryStockCount`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Count {
    pub counted: i64,
    /// When the seller last corrected the quantity by hand.
    pub corrected: Option<i64>,
}

/// Records one sale for the command's account. Its evidence commits before
/// anything it changes, so no repricing request reserves the stock in between. Its
/// events, the end of the evidence and its journal row then commit together. After
/// a failure the sale is looked for once more, never written again.
pub async fn record(steps: &mut Steps<'_>, command: &Command) -> Result<Outcome, Stop> {
    let context = acting(command.account());
    let before = steps
        .on(INVENTORY, async |handler: &mut Handler<'_>| {
            refusal(begin(handler, &context, command).await)
        })
        .await;
    if let Some(outcome) = ended(before)? {
        return Ok(outcome);
    }
    let sold = steps
        .on_settling(INVENTORY, TERMINALS, async |handler: &mut Handler<'_>| {
            refusal(sell(handler, &context, command).await)
        })
        .await;
    let stop = match ended(sold) {
        Ok(sale) => return Ok(Outcome::Committed(sale)),
        Err(Stop::Failed(Error::Drain)) => return Err(Error::Drain.into()),
        Err(stop) => stop,
    };
    // Another worker may have recorded it, or this one without a confirmed end.
    let after = steps
        .on(INVENTORY, async |handler: &mut Handler<'_>| {
            find(handler, command).await
        })
        .await?;
    after.ok_or(stop)
}

/// Records once that the channel cancelled a sale, so that Marketplace gives its units
/// back to the listing they came from. Nothing is written for a sale that was never
/// recorded, took nothing out of stock or named no listing. It is safe to repeat.
pub async fn cancel(steps: &mut Steps<'_>, cancellation: &Cancellation) -> Result<(), Stop> {
    let done = steps
        .on(INVENTORY, async |handler: &mut Handler<'_>| {
            refusal(withdraw(handler, cancellation).await)
        })
        .await;
    let failed = match ended(done) {
        Err(Stop::Failed(Error::Database)) => Error::Database,
        done => return done,
    };
    // Another try may have recorded it first, or this one without a confirmed end.
    let there = steps
        .on(INVENTORY, async |handler: &mut Handler<'_>| {
            let history = handler.stored_stream(&cancellation.stream()).await?;
            Ok(!history.is_empty())
        })
        .await?;
    if there { Ok(()) } else { Err(failed.into()) }
}

async fn withdraw(handler: &mut Handler<'_>, cancellation: &Cancellation) -> Result<(), Stop> {
    let unreadable = || Stop::Refused("sale-history-unavailable");
    let history = match handler.stored_stream(&cancellation.sale()).await {
        Err(Error::Handler) => return Err(unreadable()),
        history => history?,
    };
    let taken = cancellation.taken(&history).map_err(|()| unreadable())?;
    let Some(change) = taken else {
        return Ok(());
    };
    let changed = rows(handler, CHANGE, &[&change]).await?;
    let Some(row) = changed.first() else {
        return Ok(());
    };
    let (position, listing): (&str, Option<&str>) = (column(row, 0)?, column(row, 1)?);
    let Some(listing) = listing.filter(|listing| !listing.is_empty()) else {
        return Ok(());
    };
    let item: Option<&str> = column(row, 2)?;
    let stream = cancellation.stream();
    if !handler.stored_stream(&stream).await?.is_empty() {
        return Ok(());
    }
    let event = decided(cancellation.event(item, listing, (&change, position)));
    let context = acting(&cancellation.account);
    handler.append(&context, &stream, 0, &[event]).await?;
    Ok(())
}

/// The context every event of a sale is stored with.
pub(crate) fn acting(account: &str) -> Context {
    Context {
        audit: Audit {
            tenant_id: TENANT.into(),
            performed_by_user_id: ACTOR.into(),
            for_account_id: account.into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}

/// What a transaction that refuses ends with. It changed nothing, so it may commit.
fn refusal<T>(result: Result<T, Stop>) -> Result<Result<T, &'static str>, Error> {
    match result {
        Ok(done) => Ok(Ok(done)),
        Err(Stop::Refused(code)) => Ok(Err(code)),
        Err(Stop::Failed(error)) => Err(error),
    }
}

fn ended<T>(result: Result<Result<T, &'static str>, Error>) -> Result<T, Stop> {
    result?.map_err(Stop::Refused)
}

/// The outcome of a sale that is there already, or its evidence.
async fn begin(
    handler: &Handler<'_>,
    context: &Context,
    command: &Command,
) -> Result<Option<Outcome>, Stop> {
    let found = find(handler, command).await?;
    if found.is_none() {
        evidence(handler, context, command).await?;
    }
    Ok(found)
}

/// The outcome of a sale whose stream already holds something.
async fn find(handler: &Handler<'_>, command: &Command) -> Result<Option<Outcome>, Error> {
    let stream = command.stream();
    let mut history = handler.stored_stream(&stream).await;
    let known = rows(handler, KNOWN, &[&stream]).await?;
    let [known] = known.as_slice() else {
        return Err(Error::State);
    };
    if history.as_ref().is_ok_and(Vec::is_empty) {
        if !column(known, 0)? {
            return Ok(None);
        }
        // It may have been committed between the two reads.
        history = handler.stored_stream(&stream).await;
    }
    let account: Option<&str> = column(known, 1)?;
    let sale = match history {
        // A gap in its versions.
        Err(Error::Handler) => None,
        history => command.committed(&history?, account.unwrap_or_default()),
    };
    let Some(sale) = sale else {
        return Ok(Some(Outcome::Conflict));
    };
    let (fingerprint, result) = (command.fingerprint(), js::stringify(&sale));
    let values: [&(dyn ToSql + Sync); 4] = [&stream, &fingerprint, &command.item(), &result];
    execute(handler, RECOVER, &values).await?;
    Ok(Some(Outcome::Committed(sale)))
}

async fn evidence(handler: &Handler<'_>, context: &Context, command: &Command) -> Result<(), Stop> {
    let resource = format!("stock/{}/{}", command.account(), command.item());
    rows(handler, RESOURCE_LOCK, &[&resource]).await?;
    let given = Value::Object(command.given.clone());
    let audit = &context.audit;
    let mut payload = json!({
        "command": given,
        "context": {
            "tenantId": audit.tenant_id,
            "audit": {
                "performedByUserId": audit.performed_by_user_id,
                "forAccountId": audit.for_account_id,
            },
        },
    });
    // Beside the command, which is what a retry is compared with.
    if let Some(listing) = &command.listing {
        payload["listingId"] = listing.as_str().into();
    }
    let (payload, at) = (js::stringify(&payload), now()?);
    let values: [&(dyn ToSql + Sync); 4] = [&command.stream(), &resource, &payload, &at];
    let kept = rows(handler, EVIDENCE, &values).await?;
    let [kept] = kept.as_slice() else {
        return Err(Error::State.into());
    };
    let (kept_resource, kept): (&str, Option<Value>) = (column(kept, 0)?, column(kept, 1)?);
    let same = kept.is_some_and(|kept| js::identity(&kept) == js::identity(&given));
    // Or the key was given to another sale.
    (same && kept_resource == resource)
        .then_some(())
        .ok_or(Stop::Refused("sale-evidence-reused"))
}

/// `reduceItem` for an external sale, with everything that commits beside it. It
/// refuses before it writes anything.
async fn sell(
    handler: &mut Handler<'_>,
    context: &Context,
    command: &Command,
) -> Result<Value, Stop> {
    let at = now()?;
    let (id, stock) = match followed(handler, TENANT, command.account(), command.item()).await {
        Err(Error::Handler) => return Err(Stop::Refused("stock-history-unavailable")),
        Ok(Followed::TooFar) => return Err(Stop::Refused("corrected-too-often")),
        Ok(Followed::Here(id, stock)) => (id, stock.ok_or(Stop::Refused("item-not-found"))?),
        Err(error) => return Err(error.into()),
    };
    if stock.item.location.as_deref() != Some(command.location()) {
        return Err(Stop::Refused("storage-location-mismatch"));
    }
    let taken = command.take(stock.item.total, stock.held, &stock.holds);
    let orders = taken
        .protected()
        .ok_or(Stop::Refused("protected-orders-invalid"))?;

    let moved = [handler.mint("evt").await?];
    let item = format!("inventory.item-{id}");
    let write = Append {
        stream: &item,
        loaded: stock.item.version,
        events: &[decided(command.item_event(&id, &taken))],
    };
    let named = Named {
        ids: &moved,
        occurred: None,
    };
    handler
        .append_named(context, &[(write, Some(named))])
        .await?;
    let collision = handler.mint("ihc").await?;
    if let Some(collided) = command.collision(&id, &collision, &now()?, &taken) {
        let stream = format!("inventory.hold-collision-{collision}");
        handler
            .append(context, &stream, 0, &[decided(collided)])
            .await?;
    }
    let stream = command.stream();
    let ids = [handler.mint("evt").await?];
    let adjustment = (taken.applied > 0).then_some(moved[0].as_str());
    let sale = command.sale(&ids[0], &at, taken.applied, adjustment, &orders);
    let write = Append {
        stream: &stream,
        loaded: 0,
        events: &[decided((RECORDED, command.event(&sale)))],
    };
    let named = Named {
        ids: &ids,
        occurred: Some(&at),
    };
    handler
        .append_named(context, &[(write, Some(named))])
        .await?;
    execute(handler, APPLIED, &[&stream]).await?;
    let claim = handler.mint("iaj").await?;
    let values: [&(dyn ToSql + Sync); 6] = [
        &stream,
        &command.account(),
        &command.item(),
        &command.fingerprint(),
        &claim,
        &js::stringify(&sale),
    ];
    execute(handler, JOURNAL, &values).await?;
    Ok(sale)
}

/// None while Inventory does not show the item for the account yet.
pub async fn stock_count(
    handler: &Handler<'_>,
    account: &str,
    item: &str,
) -> Result<Option<Count>, Error> {
    let most = i32::try_from(MOST_CORRECTED).unwrap_or(i32::MAX);
    let found = rows(handler, COUNT, &[&account, &item, &most]).await?;
    found
        .first()
        .map(|row| {
            Ok(Count {
                counted: column(row, 0)?,
                corrected: column(row, 1)?,
            })
        })
        .transpose()
}

fn decided((kind, payload): Decision) -> Decided {
    Decided { kind, payload }
}

async fn execute(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[&(dyn ToSql + Sync)],
) -> Result<u64, Error> {
    let statement = handler.prepare(sql).await?;
    handler.execute(&statement, values).await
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
    row.try_get(at).map_err(|_| Error::Database)
}
