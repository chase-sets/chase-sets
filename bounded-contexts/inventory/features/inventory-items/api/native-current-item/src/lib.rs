//! What Inventory records of an item now: `createInventoryCurrentItemAuthority` and
//! `createInventoryItemGradedCardAuthority`. All of it comes from the events of the item, of its place and
//! of its holds, so no answer waits for a projection. Nothing is stored.

#[cfg(test)]
mod incumbent_tests;

use chase_sets_event_store::{DbError, Param, Pool, Row, Session, Type, column};
use chase_sets_inventory_order_reservation_runner::stock::{self, Held, Stored};
use serde_json::Value;

/// The streams `loadInventoryStockHolds` reads, all of them in one statement. One nobody can say the
/// item of counts as well, and is then refused.
pub const HOLDS: &str = "SELECT stream_id FROM event_store_events \
    WHERE tenant_id = $1 AND stream_context_name = 'inventory' AND stream_category = 'inventory.hold' \
        AND payload ->> 'itemId' = $3 \
    UNION \
    SELECT stream_id FROM event_store_events \
    WHERE tenant_id = $1 AND stream_context_name = 'inventory' AND stream_category = 'inventory.hold' \
        AND payload ->> 'accountId' = $2 AND event_type = 'inventory.hold.placed' AND NOT (payload ? 'itemId') \
    UNION \
    SELECT stream_id FROM event_store_events \
    WHERE tenant_id = $1 AND stream_context_name = 'inventory' AND stream_category = 'inventory.hold' \
        AND event_type <> 'inventory.hold.placed' \
        AND NOT EXISTS (SELECT 1 FROM event_store_events AS placement \
            WHERE placement.stream_id = event_store_events.stream_id \
                AND placement.event_type = 'inventory.hold.placed') \
    ORDER BY stream_id";
/// Whole histories, each with the version its stream has at the same moment.
pub const HISTORIES: &str = "SELECT event.stream_id, event.stream_version, stream.current_version, event.event_type, \
        event.payload, event.tenant_id, event.for_account_id, \
        floor(extract(epoch FROM event.recorded_at) * 1000)::bigint \
    FROM event_store_events AS event \
    LEFT JOIN event_store_streams AS stream ON stream.stream_id = event.stream_id \
    WHERE event.stream_id = ANY($1::text[]) ORDER BY event.stream_id, event.stream_version";
/// How many histories are read at a time.
pub const PAGE: usize = 250;

/// An item as it is now.
#[derive(Clone, Debug, PartialEq)]
pub struct Current {
    pub catalog_item: String,
    pub product: String,
    /// The graded card it was recorded with, or null.
    pub card: Value,
    /// Each Dimension and Option it was recorded with.
    pub options: Vec<Value>,
    pub place: Place,
    pub total: i64,
    /// What no hold keeps.
    pub available: i64,
    /// What it was bought for, and in which currency.
    pub cost: [Option<String>; 2],
    /// The version of the item's history that all of this but its holds and its place is read at.
    pub version: i64,
}

/// Where an item is kept, and what it is sent from there as.
#[derive(Clone, Debug, PartialEq)]
pub struct Place {
    pub id: String,
    pub name: String,
    pub code: String,
    pub address: Value,
    pub is_archived: bool,
}

/// Why nothing can be said of an item. It names no value that is stored.
#[derive(Debug)]
pub enum Error {
    Database(DbError),
    /// A history does not hold together.
    History,
}

impl From<DbError> for Error {
    fn from(error: DbError) -> Self {
        Self::Database(error)
    }
}

/// The item `id` of `account`. None where there is none, or no place of theirs that it is kept at.
pub async fn read(
    db: &Pool,
    tenant: &str,
    account: &str,
    id: &str,
) -> Result<Option<Current>, Error> {
    let mut session = db.session().await?;
    let events = histories(&mut session, tenant, &[format!("inventory.item-{id}")]).await?;
    let Some(item) = stock::item(&events, id, account).map_err(unread)? else {
        return Ok(None);
    };
    let version = events.last().map_or(0, |event| event.version);
    let created = events.first().map(|event| &event.payload);
    let created = created.ok_or(Error::History)?;
    let text = |name: &str| created[name].as_str().map(str::to_owned);
    let known = (text("catalogItemId"), text("productId"), item.location);
    let (Some(catalog_item), Some(product), Some(location)) = known else {
        return Ok(None);
    };
    let stream = format!("inventory.storage-location-{location}");
    let events = histories(&mut session, tenant, &[stream]).await?;
    let Some(place) = place(&events, &location, account)? else {
        return Ok(None);
    };
    let holds = holds(&mut session, tenant, account, id).await?;
    let held = stock::held(&holds).map_err(unread)?;
    if held > item.total {
        return Err(Error::History);
    }
    let options = created["selectedOptions"].as_array().into_iter().flatten();
    let options = options.map(|option| {
        let option = option.as_object().ok_or(Error::History)?;
        let named = option.iter();
        let named = named.filter(|(name, _)| ["dimensionId", "optionId"].contains(&name.as_str()));
        Ok(named.map(|(name, id)| (name.clone(), id.clone())).collect())
    });
    Ok(Some(Current {
        catalog_item,
        product,
        card: created["gradedCard"].clone(),
        options: options.collect::<Result<_, Error>>()?,
        place,
        total: item.total,
        available: item.total - held,
        cost: ["acquisitionCostAmount", "acquisitionCostCurrencyCode"].map(text),
        version,
    }))
}

fn unread<E>(_: E) -> Error {
    Error::History
}

/// `evolveStorageLocation`. None for a place that is not the account's, or that nothing is sent from.
fn place(events: &[Stored], id: &str, account: &str) -> Result<Option<Place>, Error> {
    let is_whole = events
        .iter()
        .zip(1..)
        .all(|(event, at)| event.version == at);
    if !is_whole {
        return Err(Error::History);
    }
    let (mut owner, mut told, mut is_archived) = (None, None, false);
    for event in events {
        let data = &event.payload;
        match event.kind.as_str() {
            "inventory.storage-location.created" => {
                owner = Some((&data["storageLocationId"], &data["accountId"]));
                (told, is_archived) = (Some(data), false);
            }
            "inventory.storage-location.updated" => told = Some(data),
            "inventory.storage-location.archived" => is_archived = true,
            _ => return Err(Error::History),
        }
    }
    let is_theirs = owner.is_some_and(|(place, theirs)| place == id && theirs == account);
    let Some(told) = told.filter(|_| is_theirs) else {
        return Ok(None);
    };
    let (Some(code), address @ Value::Object(_)) =
        (told["shipFromCode"].as_str(), &told["shipFromAddress"])
    else {
        return Ok(None);
    };
    Ok(Some(Place {
        id: id.to_owned(),
        name: told["name"].as_str().unwrap_or_default().to_owned(),
        code: code.to_owned(),
        address: address.clone(),
        is_archived,
    }))
}

/// All that happened to an item, in its order.
pub async fn history(session: &mut Session, tenant: &str, id: &str) -> Result<Vec<Stored>, Error> {
    histories(session, tenant, &[format!("inventory.item-{id}")]).await
}

/// How many of an item are kept for somebody.
pub async fn held(
    session: &mut Session,
    tenant: &str,
    account: &str,
    id: &str,
) -> Result<i64, Error> {
    let holds = holds(session, tenant, account, id).await?;
    stock::held(&holds).map_err(unread)
}

/// What of an item is kept for somebody: `loadInventoryStockHolds`.
async fn holds(
    session: &mut Session,
    tenant: &str,
    account: &str,
    id: &str,
) -> Result<Vec<Held>, Error> {
    let of: [Param<'_>; 3] = [
        (&tenant, Type::TEXT),
        (&account, Type::TEXT),
        (&id, Type::TEXT),
    ];
    let streams = session.query(HOLDS, &of).await?;
    let streams = streams.iter().map(|row| column(row, 0));
    let streams = streams.collect::<Result<Vec<String>, _>>()?;
    let mut active = Vec::new();
    for streams in streams.chunks(PAGE) {
        let events = histories(session, tenant, streams).await?;
        active.extend(stock::active(&events, id, account).map_err(unread)?);
    }
    Ok(active)
}

async fn histories(
    session: &mut Session,
    tenant: &str,
    streams: &[String],
) -> Result<Vec<Stored>, Error> {
    let of: [Param<'_>; 1] = [(&streams, Type::TEXT_ARRAY)];
    let rows = session.query(HISTORIES, &of).await?;
    let events = rows.iter().map(|row| stored(row, tenant));
    let events = events.collect::<Result<Vec<_>, _>>()?;
    let is_read = events.iter().all(|event| event.payload.is_object());
    is_read.then_some(events).ok_or(Error::History)
}

/// A row of `HISTORIES`, as the tenant `ours` reads it.
pub fn stored(row: &Row, ours: &str) -> Result<Stored, DbError> {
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn events(told: &[(&str, Value)]) -> Vec<Stored> {
        let told = told.iter().zip(1..);
        told.map(|((kind, payload), version)| Stored {
            stream: "inventory.storage-location-loc_1".into(),
            version,
            head: None,
            kind: format!("inventory.storage-location.{kind}"),
            payload: payload.clone(),
            recorded: 0,
            ours: true,
            tenant: "tnt_1".into(),
            account: "acc_1".into(),
        })
        .collect()
    }

    fn said(name: &str) -> Value {
        json!({
            "storageLocationId": "loc_1",
            "accountId": "acc_1",
            "name": name,
            "shipFromCode": "MAIN",
            "shipFromAddress": { "line1": "1 Main" },
        })
    }

    #[test]
    fn a_place_is_as_it_was_told_last() {
        let mut history = events(&[
            ("created", said("Shop")),
            ("updated", said("Shed")),
            ("archived", json!({ "storageLocationId": "loc_1" })),
        ]);
        let told = place(&history, "loc_1", "acc_1").unwrap().unwrap();
        assert_eq!((told.name.as_str(), told.code.as_str()), ("Shed", "MAIN"));
        assert!(told.is_archived);
        assert!(
            !place(&history[..2], "loc_1", "acc_1")
                .unwrap()
                .unwrap()
                .is_archived
        );
        for (id, account) in [("loc_2", "acc_1"), ("loc_1", "acc_2")] {
            assert_eq!(place(&history, id, account).unwrap(), None);
        }
        assert_eq!(place(&[], "loc_1", "acc_1").unwrap(), None);
        history.remove(1);
        assert!(matches!(
            place(&history, "loc_1", "acc_1"),
            Err(Error::History)
        ));
        let odd = events(&[("created", said("Shop")), ("moved", json!({}))]);
        assert!(matches!(place(&odd, "loc_1", "acc_1"), Err(Error::History)));
    }

    #[test]
    fn nothing_is_sent_from_a_place_without_an_address() {
        for name in ["shipFromCode", "shipFromAddress"] {
            let mut bare = said("Shop");
            bare[name] = Value::Null;
            let told = place(&events(&[("created", bare)]), "loc_1", "acc_1");
            assert_eq!(told.unwrap(), None, "{name}");
        }
    }
}
