//! What there is of an item and what is kept of it, as its own events and those of its holds say:
//! `stock-snapshot.ts` and `stock-history.ts`. The rules of a history are those the native order
//! reservations go by. Whoever changes any of it closes it first: `stock-reservations.ts`.

use crate::{
    mutations::{Stop, Work, text},
    turnaround::compared,
};
use chase_sets_event_store::{DbError, Type, column};
use chase_sets_inventory_current_item::{HISTORIES, HOLDS, PAGE, stored};
use chase_sets_inventory_order_reservation_runner::stock::{self, Stored};
pub use chase_sets_inventory_order_reservation_runner::stock::{Held, Item};
use chase_sets_owner_writes::predicate;
use serde_json::Value;
use std::collections::HashMap;

pub const NOT_FOUND: &str = "Inventory item not found.";
pub const UNREADABLE: &str = "Inventory stock history is unavailable; reconciliation is required.";

pub fn stream(item: &str) -> String {
    format!("inventory.item-{item}")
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

/// `enroll`: a price or an offer rests on what there is of an item, so whoever changes it closes it
/// to them first.
pub async fn close(work: &mut Work<'_>, account: &str, id: &str) -> Result<(), Stop> {
    let stock = predicate("repricing-stock", &[account, id]);
    let allocation = format!("inventory.channel-stock-allocation-{id}");
    work.fence(&[stock], &[allocation, stream(id)]).await
}
