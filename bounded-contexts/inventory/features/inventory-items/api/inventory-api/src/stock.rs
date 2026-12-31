//! What there is of an item and what is kept of it, as its own events and those of its holds say:
//! `stock-snapshot.ts` and `stock-history.ts`. The rules of a history are those the native order
//! reservations go by. Whoever changes any of it closes it first: `stock-reservations.ts`.

use crate::{
    mutations::{Stop, Work, text},
    turnaround::compared,
};
use chase_sets_event_store::{DbError, Row, Type, column};
use chase_sets_inventory_order_reservation_runner::stock::{self, Stored};
pub use chase_sets_inventory_order_reservation_runner::stock::{Held, Item, item as item_of};
use chase_sets_owner_writes::predicate;
use serde_json::Value;
use std::collections::HashMap;

pub const NOT_FOUND: &str = "Inventory item not found.";
pub const UNREADABLE: &str = "Inventory stock history is unavailable; reconciliation is required.";

/// The streams `loadInventoryStockHolds` reads, all of them in one statement. One nobody can say the
/// item of counts as well, and is then refused.
const HOLDS: &str = "SELECT DISTINCT stream_id FROM event_store_events \
    WHERE tenant_id = $1 AND stream_context_name = 'inventory' AND stream_category = 'inventory.hold' \
        AND (payload ->> 'itemId' = $3 OR \
            NOT EXISTS (SELECT 1 FROM event_store_events AS placement \
                WHERE placement.stream_id = event_store_events.stream_id \
                    AND placement.event_type = 'inventory.hold.placed') OR \
            (payload ->> 'accountId' = $2 AND event_type = 'inventory.hold.placed' AND NOT (payload ? 'itemId'))) \
    ORDER BY stream_id";
const OWNED: &str = "SELECT FROM event_store_events \
    WHERE stream_id = $1 AND stream_version = 1 AND event_type = 'inventory.item.created' \
        AND tenant_id = $2 AND payload ->> 'accountId' = $3";
/// Whole histories, each with the version its stream has at the same moment.
const HISTORIES: &str = "SELECT event.stream_id, event.stream_version, stream.current_version, event.event_type, \
        event.payload, event.tenant_id, event.for_account_id, \
        floor(extract(epoch FROM event.recorded_at) * 1000)::bigint \
    FROM event_store_events AS event \
    LEFT JOIN event_store_streams AS stream ON stream.stream_id = event.stream_id \
    WHERE event.stream_id = ANY($1::text[]) ORDER BY event.stream_id, event.stream_version";
pub const EXTENDED: &str = "inventory.hold.extended";
/// How many histories are read at a time.
const PAGE: usize = 250;

pub fn stream(item: &str) -> String {
    format!("inventory.item-{item}")
}

pub fn hold_stream(hold: &str) -> String {
    format!("inventory.hold-{hold}")
}

/// An item of the seller's, the graded card it is of and what it was first bought for.
pub struct Stock {
    pub item: Item,
    pub card: Value,
    pub cost: Option<Value>,
}

/// What of an item is kept for somebody, the earliest first.
pub struct Holds {
    pub active: Vec<Held>,
    versions: HashMap<String, i64>,
}

impl Holds {
    /// How many events a hold has.
    pub fn version(&self, hold: &str) -> i64 {
        self.versions.get(hold).copied().unwrap_or_default()
    }
}

/// A history that does not hold together is refused, whatever is wrong with it.
fn unreadable<E>(_: E) -> Stop {
    Stop::refused(UNREADABLE)
}

pub async fn item(work: &mut Work<'_>, account: &str, id: &str) -> Result<Stock, Stop> {
    let events = histories(work, &[stream(id)]).await?;
    let item = stock::item(&events, id, account).map_err(unreadable)?;
    let item = item.ok_or(Stop::refused(NOT_FOUND))?;
    let created = events.first().map(|event| &event.payload);
    let told = |name| created.and_then(|created| created.get(name)).cloned();
    Ok(Stock {
        item,
        card: told("gradedCard").unwrap_or_default(),
        cost: told("acquisitionCostAmount"),
    })
}

/// `loadInventoryStockHolds` of an item there are `total` of, which is no less than they keep.
pub async fn holds(
    work: &mut Work<'_>,
    account: &str,
    id: &str,
    total: i64,
) -> Result<Holds, Stop> {
    let tenant = work.context().tenant_id.clone();
    let of = [text(&tenant), text(&account), text(&id)];
    let streams = work.session().query(HOLDS, &of).await?;
    let streams = streams.iter().map(|row| column(row, 0));
    let streams = streams.collect::<Result<Vec<String>, _>>()?;
    let (mut active, mut versions) = (Vec::new(), HashMap::new());
    for streams in streams.chunks(PAGE) {
        let events = histories(work, streams).await?;
        active.extend(stock::active(&events, id, account).map_err(unreadable)?);
        for event in &events {
            if let Some(hold) = event.stream.strip_prefix("inventory.hold-") {
                versions.insert(hold.to_owned(), event.version);
            }
        }
    }
    if stock::held(&active).map_err(unreadable)? > total {
        return Err(Stop::refused(UNREADABLE));
    }
    active.sort_by(|a, b| a.since.cmp(&b.since).then_with(|| compared(&a.id, &b.id)));
    Ok(Holds { active, versions })
}

/// All that happened to a hold.
pub struct History(Vec<Stored>);

/// A hold as it was placed.
pub struct Placed<'a> {
    pub item: &'a str,
    /// Whether a seller placed it, and not an order or a checkout. It stays so.
    pub is_by_hand: bool,
}

/// A hold nobody placed has no events.
pub async fn hold(work: &mut Work<'_>, id: &str) -> Result<History, Stop> {
    histories(work, &[hold_stream(id)]).await.map(History)
}

impl History {
    pub fn version(&self) -> i64 {
        self.0.last().map_or(0, |event| event.version)
    }

    pub fn placed_for(&self, account: &str) -> Option<Placed<'_>> {
        let placed = &self.0.first()?.payload;
        let item = placed["itemId"].as_str().filter(|item| !item.is_empty())?;
        (placed["accountId"] == account).then(|| Placed {
            item,
            is_by_hand: placed["purpose"] == "manual",
        })
    }

    /// Whether it still keeps something, once its whole history holds together.
    pub fn is_active(&self, item: &str, account: &str) -> Result<bool, Stop> {
        let hold = stock::hold(&self.0, item, account).map_err(unreadable)?;
        Ok(hold.active)
    }

    /// When what a checkout keeps is free again. None for any other hold, and once it is an order's.
    pub fn until(&self) -> Option<i64> {
        let told = |event: &Stored| event.payload.get("expiresAt").cloned();
        let until = self.0.iter().rev().find_map(told)?;
        stock::instant(&until).ok()
    }

    /// How often a checkout asked for more time.
    pub fn extensions(&self) -> usize {
        let is_extended = |event: &&Stored| event.kind == EXTENDED;
        self.0.iter().filter(is_extended).count()
    }
}

/// Whether an item is the seller's, as the event says that made it.
pub async fn is_theirs(work: &mut Work<'_>, account: &str, id: &str) -> Result<bool, Stop> {
    let tenant = work.context().tenant_id.clone();
    let stream = stream(id);
    let of = [text(&stream), text(&tenant), text(&account)];
    let rows = work.session().query(OWNED, &of).await?;
    Ok(!rows.is_empty())
}

/// All that happened in one stream.
pub async fn history(work: &mut Work<'_>, stream: &str) -> Result<Vec<Stored>, Stop> {
    histories(work, &[stream.to_owned()]).await
}

async fn histories(work: &mut Work<'_>, streams: &[String]) -> Result<Vec<Stored>, Stop> {
    let tenant = work.context().tenant_id.clone();
    let of = [(&streams as _, Type::TEXT_ARRAY)];
    let rows = work.session().query(HISTORIES, &of).await?;
    let events = rows.iter().map(|row| stored(row, &tenant));
    let events: Vec<Stored> = events.collect::<Result<_, DbError>>()?;
    if events.iter().all(|event| event.payload.is_object()) {
        Ok(events)
    } else {
        Err(Stop::refused(UNREADABLE))
    }
}

fn stored(row: &Row, ours: &str) -> Result<Stored, DbError> {
    let tenant: String = column(row, 5)?;
    Ok(Stored {
        stream: column(row, 0)?,
        version: column(row, 1)?,
        head: column(row, 2)?,
        kind: column(row, 3)?,
        payload: column(row, 4)?,
        ours: tenant == ours,
        tenant,
        account: column(row, 6)?,
        recorded: column(row, 7)?,
    })
}

/// `enroll`: a price or an offer rests on what there is of an item, so whoever changes it closes it
/// to them first.
pub async fn close(work: &mut Work<'_>, account: &str, id: &str) -> Result<(), Stop> {
    let stock = predicate("repricing-stock", &[account, id]);
    let allocation = format!("inventory.channel-stock-allocation-{id}");
    work.fence(&[stock], &[allocation, stream(id)]).await
}
