//! What Channels asks Inventory for while a seller makes stock of the graded cards they have on eBay:
//! which of them are in stock already, and one item with its draft listing for each they confirm
//! (`listed-slab-intake.ts`). Marketplace makes the draft later.

use crate::{
    NAME,
    acquired::{self, Acquired},
    certificates::{self, key},
    digest,
    location_changes::{ARCHIVED, CREATED, UPDATED, stream as place_stream},
    mutations::{Making, Stop, Work, text},
    new_items::{self, Item},
    routes, selection, stock,
};
use chase_sets_api_mounts::{Caller, Commits, Failed, Hosted, rows};
use chase_sets_event_store::{Pool, Stored, Trace, Type, column, read_stream};
use chase_sets_inventory_draft_listing_message::{Authority, Message, VERSION, has_place};
use chase_sets_projection_runner::{js, postgres::row::node_row, time};
use serde_json::{Value, json};
use std::collections::BTreeSet;

/// `findCertifiedSlabs`
pub const KNOWN: &str = concat!(
    "SELECT DISTINCT item.graded_card->>'gradingCompany' AS \"gradingCompany\",wanted.number AS \"certificationNumber\"
     FROM unnest($2::text[]) AS wanted(number)
     JOIN inventory_items AS item ON item.account_id = $1 AND item.total_quantity > 0
       AND ",
    key!("item.graded_card->>'certificationNumber'"),
    " = ",
    key!("wanted.number"),
    "
     WHERE item.graded_card->>'gradingCompany' IS NOT NULL"
);
/// When an item came into stock.
const SINCE: &str =
    "SELECT recorded_at FROM event_store_events WHERE stream_id = $1 AND stream_version = 1";
/// `getStorageLocation`, of which this needs no more.
const PLACE: &str = "SELECT is_archived, name, ship_from_code, ship_from_address \
    FROM inventory_storage_locations WHERE storage_location_id = $1 AND account_id = $2";
/// `enqueueInventoryDraftListingMessage`
pub const OFFER: &str = "INSERT INTO inventory_import_draft_listing_outbox
       (message_id, tenant_id, account_id, performed_by_user_id, import_batch_id, import_row_id, message)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
     ON CONFLICT (message_id) DO NOTHING";

pub const NO_NUMBER: &str = "A certification number is required.";

/// A graded card in stock.
pub struct Slab {
    pub company: String,
    /// As it was asked for.
    pub number: String,
}

/// One graded card a seller has on eBay, and what they confirmed about it (`ListedSlab`).
pub struct Listed<'a> {
    /// Names the listing it was read from, so that the same one always comes to the same item.
    pub source: &'a str,
    pub card: &'a str,
    pub options: &'a [Value],
    pub number: &'a str,
    pub place: &'a str,
    pub dollars: &'a str,
    /// When the seller confirmed it, in whole milliseconds of UTC. An item made since then is this
    /// confirmation's own.
    pub confirmed_at: &'a str,
}

/// `ListedSlabResult`
#[derive(Debug, PartialEq, Eq)]
pub enum Added {
    Added {
        item: String,
        listing: String,
    },
    /// The listing became this item before, and none is in stock now.
    SoldOut {
        item: String,
    },
    /// What stands in the way: the `certificate`, the `location`, the `card`, or the `grade` where the
    /// card has no product for its grading company and grade yet.
    Refused(&'static str),
}

/// The graded cards of sellers.
pub struct Slabs {
    db: Pool,
    marketplace: Pool,
}

impl Slabs {
    /// The databases of other contexts a mount with these needs.
    pub const READS: [&'static str; 2] = [NAME, routes::MARKETPLACE];

    /// # Panics
    /// When the host has no database of Inventory or Marketplace, as [`Hosted::database`] says.
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            marketplace: hosted.database(routes::MARKETPLACE),
        }
    }

    /// Which of these certification numbers the account has on an item in stock.
    pub async fn known(&self, account: &str, numbers: &[&str]) -> Result<Vec<Slab>, Failed> {
        let numbers: Vec<_> = numbers
            .iter()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        if numbers.is_empty() {
            return Ok(Vec::new());
        }
        let mut session = self.db.session().await?;
        let of = [text(&account), (&numbers as _, Type::TEXT_ARRAY)];
        let found = session.query(KNOWN, &of).await?;
        let slabs = found.iter().map(|row| {
            Ok(Slab {
                company: column(row, 0)?,
                number: column(row, 1)?,
            })
        });
        slabs.collect()
    }

    /// Adds one item and asks Marketplace for its draft listing, together or not at all. A repeat
    /// answers with the same item. Its events are among those of the request.
    pub async fn add(
        &self,
        caller: &Caller,
        trace: Option<Trace>,
        commits: &Commits,
        slab: &Listed<'_>,
    ) -> Result<Added, Failed> {
        if !certificates::names_one_card(slab.number) {
            return Err(Failed(NO_NUMBER.into()));
        }
        let dbs = [&self.db, &self.marketplace];
        let mut making = Making::new(dbs, caller, trace, None, commits, 0);
        loop {
            let done = async {
                let mut work = making.begin().await?;
                let done = add(&mut work, slab).await;
                making.finish(work, done).await
            };
            match done.await {
                Ok(Some(added)) => return Ok(added),
                Ok(None) => {}
                Err(Stop::Refused(why)) if certificates::is_in_use(&why, slab.number) => {
                    return Ok(Added::Refused("certificate"));
                }
                Err(Stop::Failed(failed)) => return Err(failed),
                Err(stop) => return Err(Failed(format!("a card was not added: {stop:?}"))),
            }
        }
    }
}

/// The places sellers keep stock in, as their own events tell of them (`createStorageLocationAuthority`).
pub struct Places(Pool);

/// A place that is in use.
#[derive(Debug, PartialEq, Eq)]
pub struct Place {
    /// How many events it has. Another number means that it has changed.
    pub revision: i64,
    /// Where it ships from, without the street or whom to call.
    pub from: Option<ShipsFrom>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct ShipsFrom {
    pub name: String,
    pub postal_code: String,
    pub country: String,
}

impl Places {
    /// # Panics
    /// When the host has no database of Inventory, as [`Hosted::database`] says.
    pub fn new(hosted: &Hosted) -> Self {
        Self(hosted.database(NAME))
    }

    /// The account's own place of that id, or none for one that is somebody else's or was put away.
    pub async fn of(&self, account: &str, id: &str) -> Result<Option<Place>, Failed> {
        let mut session = self.0.session().await?;
        let history = read_stream(&mut session, &place_stream(id), usize::MAX).await;
        let history = history.map_err(|why| Failed(format!("a place cannot be read: {why:?}")))?;
        standing(&history, account, id)
    }
}

/// `evolveStorageLocation`
fn standing(history: &[Stored], account: &str, id: &str) -> Result<Option<Place>, Failed> {
    let (mut is_theirs, mut is_away, mut told) = (false, false, None);
    for event in history {
        let says = |name: &str| event.payload[name].as_str();
        match event.kind.as_str() {
            CREATED => {
                is_theirs =
                    says("storageLocationId") == Some(id) && says("accountId") == Some(account);
                (is_away, told) = (false, Some(&event.payload));
            }
            UPDATED => told = Some(&event.payload),
            ARCHIVED => is_away = true,
            _ => return Err(Failed("a stored event is not one of a place".into())),
        }
    }
    let (Some(told), Some(last)) = (told.filter(|_| is_theirs && !is_away), history.last()) else {
        return Ok(None);
    };
    let address = &told["shipFromAddress"];
    let text = |value: &Value| value.as_str().map(str::to_owned).ok_or_else(rows::unread);
    let from = match address {
        Value::Null => None,
        _ => Some(ShipsFrom {
            name: text(&told["name"])?,
            postal_code: text(&address["postalCode"])?,
            country: text(&address["country"])?,
        }),
    };
    Ok(Some(Place {
        revision: last.version,
        from,
    }))
}

/// What is not refused, or None where the caller is told that it cannot be.
fn possible<T>(done: Result<T, Stop>) -> Result<Option<T>, Stop> {
    match done {
        Ok(done) => Ok(Some(done)),
        Err(Stop::Refused(_)) => Ok(None),
        Err(stop) => Err(stop),
    }
}

async fn add(work: &mut Work<'_>, slab: &Listed<'_>) -> Result<Added, Stop> {
    let whose = work.context().clone();
    let account = whose.for_account_id.as_str();
    // One slab of the account at a time, so that the same listing asked for twice at once is one item.
    work.lock(&format!("listed-slabs:{account}")).await?;
    let id = id(account, slab.source);
    let (row, item) = (format!("imr_slab_{id}"), item(account, slab.source));
    let added = Added::Added {
        item: item.clone(),
        listing: format!("lst_slab_{id}"),
    };
    let stream = stock::stream(&item);
    let history = read_stream(work.session(), &stream, usize::MAX).await?;
    if !history.is_empty() {
        let since = work.session().query(SINCE, &[text(&stream)]).await?;
        let since = since.first().ok_or_else(rows::unread)?;
        let since = node_row(since).map_err(|_| rows::unread())?;
        let since = since["recorded_at"].as_str().ok_or_else(rows::unread)?;
        // Its answer may have been lost and the card sold since. An item from before is another matter.
        if since >= slab.confirmed_at {
            return Ok(added);
        }
        let on_hand = certificates::on_hand(&history).ok_or_else(rows::unread)?;
        return Ok(if on_hand > 0 {
            added
        } else {
            Added::SoldOut { item }
        });
    }

    let of = [text(&slab.place), text(&account)];
    let place = work.session().query(PLACE, &of).await?;
    let Some(place) = place.first() else {
        return Ok(Added::Refused("location"));
    };
    if column(place, 0)? {
        return Ok(Added::Refused("location"));
    }
    let (name, code): (Option<String>, Option<String>) = (column(place, 1)?, column(place, 2)?);
    let address: Option<Value> = column(place, 3)?;

    let schema = new_items::schema(work, slab.card, new_items::NOT_ACTIVE).await;
    let Some(schema) = possible(schema)? else {
        return Ok(Added::Refused("card"));
    };
    let schema = schema.as_ref();
    let product = new_items::product_of(slab.card, schema, slab.options);
    let Some((product, kind)) = possible(product)? else {
        let is_grade = selection::leaves_out_grade(schema, slab.options);
        let is_grade = is_grade.map_err(|_| rows::unread())?;
        return Ok(Added::Refused(if is_grade { "grade" } else { "card" }));
    };
    let graded = possible(new_items::graded(kind, Some(Some(slab.number))))?;
    let Some(graded) = graded.filter(|graded| !graded.is_null()) else {
        return Ok(Added::Refused("card"));
    };
    let company = graded["gradingCompany"].as_str().ok_or_else(rows::unread)?;
    let numbers = vec![slab.number];
    let of = [text(&account), (&numbers as _, Type::TEXT_ARRAY)];
    for known in work.session().query(KNOWN, &of).await? {
        let known: String = column(&known, 0)?;
        if known.to_uppercase() == company.to_uppercase() {
            return Ok(Added::Refused("certificate"));
        }
    }

    let authority = Authority {
        tenant_id: whose.tenant_id.clone(),
        account_id: account.to_owned(),
        performed_by_user_id: whose.performed_by_user_id.clone(),
    };
    let snapshot = json!({
        "importBatchId": format!("imb_slab_{id}"),
        "importRowId": row,
        "committedAt": time::iso(acquired::clock()?),
        "inventoryItemId": item,
        "catalogItemId": slab.card,
        "productId": product.id,
        "selectedOptions": product.selection,
        "storageLocationId": slab.place,
        "storageLocationName": name,
        "shipFromCode": code,
        "shipFromAddress": address,
        "totalQuantity": 1,
        "acquisitionCostAmount": null,
        "priceAmount": slab.dollars,
        "priceCurrencyCode": "USD",
        "quantityCap": 1,
    });
    let message = json!({
        "schemaVersion": VERSION,
        "messageId": row,
        "authority": {
            "tenantId": whose.tenant_id,
            "accountId": account,
            "performedByUserId": whose.performed_by_user_id,
        },
        "snapshot": snapshot,
    });
    let Some(message) = Message::read(&message, &authority) else {
        // A listing from a place without a full address would be refused later.
        if !has_place(&snapshot) {
            return Ok(Added::Refused("location"));
        }
        return Err(Failed("a draft listing could not be asked for".into()).into());
    };
    let acquired = Acquired::read(None)?;
    let of = [slab.card, slab.place];
    let made = Item::untold(of, &product, &graded, 1, &acquired);
    new_items::store(work, account, &item, &made).await?;
    let batch = &message.snapshot.import_batch_id;
    let asked = [
        text(&row),
        text(&whose.tenant_id),
        text(&account),
        text(&whose.performed_by_user_id),
        text(batch),
        text(&row),
        (message.json() as _, Type::JSONB),
    ];
    work.session().execute(OFFER, &asked).await?;
    Ok(added)
}

/// The item one listing of an account becomes, known before it is added (`listedSlabItemId`).
pub fn item(account: &str, source: &str) -> String {
    format!("inv_slab_{}", id(account, source))
}

/// What the item, its draft and its message are named after.
fn id(account: &str, source: &str) -> String {
    let mut id = digest(&js::stringify(&json!([account, source])));
    id.truncate(32);
    id
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_listing_always_comes_to_the_same_item() {
        // printf '["acc_1","ebay:sandbox:110"]' | sha256sum
        let one = id("acc_1", "ebay:sandbox:110");
        assert_eq!(one, "f0b5a0badde4e0f45120366239b6c190");
        assert_ne!(one, id("acc_2", "ebay:sandbox:110"));
        assert_eq!(item("acc_1", "ebay:sandbox:110"), format!("inv_slab_{one}"));
    }

    #[test]
    fn a_place_is_what_its_events_left_of_it() {
        let address = |code: &str| json!({ "line1": "1 A", "postalCode": code, "country": "US" });
        let event = |kind: &str, payload: Value| Stored {
            id: String::new(),
            version: 0,
            position: 0,
            kind: kind.into(),
            payload,
            metadata: Value::Null,
            performed_by_user_id: String::new(),
            for_account_id: String::new(),
        };
        let made = json!({ "storageLocationId": "loc_1", "accountId": "acc_1", "name": "Shelf", "shipFromAddress": null });
        let moved = json!({ "name": "Shop", "shipFromAddress": address("62701") });
        let all = [
            event(CREATED, made.clone()),
            event(UPDATED, moved),
            event(ARCHIVED, json!({})),
        ];
        let of = |many: usize, account: &str, id: &str| {
            let mut history = all[..many].to_vec();
            for (event, version) in history.iter_mut().zip(1..) {
                event.version = version;
            }
            standing(&history, account, id).unwrap()
        };
        let bare = Place {
            revision: 1,
            from: None,
        };
        assert_eq!(of(1, "acc_1", "loc_1"), Some(bare));
        let from = ShipsFrom {
            name: "Shop".into(),
            postal_code: "62701".into(),
            country: "US".into(),
        };
        let moved = Place {
            revision: 2,
            from: Some(from),
        };
        assert_eq!(of(2, "acc_1", "loc_1"), Some(moved));
        for (many, account, id) in [
            (0, "acc_1", "loc_1"),
            (3, "acc_1", "loc_1"),
            (2, "acc_2", "loc_1"),
            (2, "acc_1", "loc_2"),
        ] {
            assert_eq!(of(many, account, id), None);
        }
        assert!(standing(&[event("inventory.other", made)], "acc_1", "loc_1").is_err());
    }

    #[test]
    fn only_a_refusal_is_told() {
        assert_eq!(possible(Ok(1)), Ok(Some(1)));
        assert_eq!(possible::<()>(Err(Stop::refused("no"))), Ok(None));
        let failed = || Stop::Failed(Failed("broken".into()));
        assert_eq!(possible::<()>(Err(failed())), Err(failed()));
    }
}
