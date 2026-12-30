//! A place among a seller's open orders, and the units of its listing, for an offer that is about to be accepted:
//! `offer-order-admission.ts`, with what it uses of `listing-quantity-claims.ts` and `order-capacity.ts`.

#[cfg(test)]
mod incumbent_tests;

use chase_sets_event_store::{DbError, Param, Pool, Session, Type, column};
use chase_sets_ordering_offer_acceptance_runner::address::normalize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet};

/// `OFFER_ORDER_ADMISSION_MINUTES`: how long a place is kept for an acceptance that is not stored.
const PLACE_MINUTES: i32 = 15;
/// `LISTING_QUANTITY_CLAIM_MINUTES`
const UNITS_MINUTES: i32 = 15;

/// Every claim on a listing takes this lock, in this order.
const LOCK_QUANTITIES: &str = "\
SELECT listing_id, quantity, follows_stock
FROM ordering_listing_quantities
WHERE listing_id = ANY($1)
ORDER BY listing_id
FOR UPDATE";
/// What others claimed of these listings, each claim once however many attempts made it. No row until all
/// listings are read in, and one without a listing where nobody claimed any.
const COUNT_UNITS: &str = "\
SELECT claim.listing_id, claim.units
FROM ordering_listing_quantity_start AS start
LEFT JOIN (
  SELECT once.listing_id, sum(once.units)::integer AS units
  FROM (
    SELECT listing_id, claim_id, max(units) AS units
    FROM ordering_listing_quantity_claims
    WHERE listing_id = ANY($1)
      AND expires_at > now()
      AND claim_id <> ALL($2)
    GROUP BY listing_id, claim_id
  ) AS once
  GROUP BY once.listing_id
) AS claim ON true
WHERE start.ready_at IS NOT NULL";
const STORE_UNITS: &str = "\
INSERT INTO ordering_listing_quantity_claims
  (attempt_id, claim_id, listing_id, source_id, seller_account_id, units, expires_at)
SELECT claim.attempt_id, claim.claim_id, claim.listing_id, claim.source_id, claim.seller_account_id, claim.units,
       now() + make_interval(mins => $2)
FROM jsonb_to_recordset($1::text::jsonb) AS claim(
  attempt_id text, claim_id text, listing_id text, source_id text, seller_account_id text, units integer
)
ON CONFLICT (attempt_id, claim_id, listing_id) DO UPDATE
SET units = EXCLUDED.units,
    expires_at = EXCLUDED.expires_at";
/// `releaseOfferListingQuantities`
const DELETE_UNITS: &str = "DELETE FROM ordering_listing_quantity_claims WHERE attempt_id = $1";
/// The batches that claimed units before, also where those claims are over.
const BEGUN: &str = "\
SELECT DISTINCT source_id
FROM ordering_listing_quantity_claims
WHERE seller_account_id = $1
  AND source_id = ANY($2)";

const SHIP_FROM: &str = "\
SELECT listing_id, ship_from_address
FROM ordering_market_listing_inputs
WHERE listing_id = ANY($1)";

/// `loadSellerOrderCapacityCap`
const LIMIT: &str = "\
SELECT max_open_orders
FROM ordering_seller_order_capacity_inputs
WHERE seller_account_id = $1";
/// `seedAndLockCapacityRow`: the row whose lock orders all that changes a seller's open orders.
const SEED_LIMIT: &str = "\
INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id, max_open_orders, updated_at)
VALUES ($1, NULL, now())
ON CONFLICT (seller_account_id) DO NOTHING";
const LOCK_LIMIT: &str = "\
SELECT max_open_orders
FROM ordering_seller_order_capacity_inputs
WHERE seller_account_id = $1
FOR UPDATE";
/// `countOpenClaims`
const COUNT_OPEN: &str = "\
SELECT count(*)::integer AS open_count
FROM ordering_seller_open_order_claims
WHERE seller_account_id = $1
  AND status = 'claimed'";
/// `countReservedOfferOrders`
const COUNT_RESERVED: &str = "\
SELECT count(DISTINCT (source_id, order_key))::integer AS reserved_count
FROM ordering_offer_order_admissions
WHERE seller_account_id = $1
  AND status = 'reserved'
  AND expires_at > now()";

/// The places these sources have. A used one is an order that is counted as open already.
const PLACES: &str = "\
SELECT DISTINCT source_id, order_key, (status = 'used' OR expires_at > now()) AS counted
FROM ordering_offer_order_admissions
WHERE seller_account_id = $1
  AND source_id = ANY($2)";
const RESERVE: &str = "\
INSERT INTO ordering_offer_order_admissions
  (attempt_id, source_id, order_key, seller_account_id, status, expires_at)
SELECT $1, future.source_id, future.order_key, $2, 'reserved', now() + make_interval(mins => $5)
FROM unnest($3, $4) AS future(source_id, order_key)
WHERE NOT EXISTS (
  SELECT 1
  FROM ordering_offer_order_admissions AS used
  WHERE used.seller_account_id = $2
    AND used.source_id = future.source_id
    AND used.order_key = future.order_key
    AND used.status = 'used'
)
ON CONFLICT (attempt_id, source_id, order_key) DO UPDATE SET expires_at = EXCLUDED.expires_at";
const DELETE_PLACES: &str =
    "DELETE FROM ordering_offer_order_admissions WHERE attempt_id = $1 AND status = 'reserved'";

/// An offer that is about to be accepted.
#[derive(Clone, Debug)]
pub struct Offer {
    pub id: String,
    /// What its order will name as its source: the batch it is accepted in, or the offer without one.
    pub source: String,
    pub is_batch: bool,
    pub buyer: String,
    pub listing: String,
    /// How many units it takes from the listing.
    pub quantity: i64,
    pub destination: Value,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Admission {
    Admitted,
    /// The seller would have more open orders than their limit.
    Full {
        limit: i64,
        /// Open orders, and the places other acceptances have.
        open: i64,
        /// How many orders these offers would add.
        needed: i64,
        fits: i64,
    },
    /// The listing offers fewer units than these offers take, beside what others took.
    Short {
        listing: String,
        needed: i64,
        left: i64,
    },
}

/// Why nothing can be said. It names no value that is stored.
#[derive(Debug)]
pub enum Error {
    Database(DbError),
    /// An offer has a destination no order can be sent to.
    Destination,
    /// What Ordering stored is not what it stores.
    Unread,
}

impl From<DbError> for Error {
    fn from(error: DbError) -> Self {
        Self::Database(error)
    }
}

/// Takes the places and the units of these offers of `seller`. `attempt` is new for every call to accept, and
/// asking again under it keeps the same ones for longer.
pub async fn admit(
    db: &Pool,
    attempt: &str,
    seller: &str,
    offers: &[Offer],
) -> Result<Admission, Error> {
    let mut session = db.session().await?;
    let limit = session.query(LIMIT, &[(&seller, Type::TEXT)]).await?;
    let limit = limit.first().map(|row| column::<Option<i32>>(row, 0));
    let is_limited = limit.transpose()?.flatten().is_some();
    let orders = match is_limited {
        true => future(&mut session, offers).await?,
        false => Vec::new(),
    };
    let units = units(attempt, seller, offers).to_string();
    let units = [(&units as _, Type::TEXT), (&UNITS_MINUTES as _, Type::INT4)];
    together(&mut session, async |session| {
        if let Some(short) = shortage(session, offers).await?
            && !have_begun(session, seller, offers).await?
        {
            return Ok(short);
        }
        let limit = match is_limited {
            true => lock_limit(session, seller).await?,
            false => None,
        };
        // Lifted meanwhile, it needs no place either.
        let Some(limit) = limit else {
            session.execute(STORE_UNITS, &units).await?;
            return Ok(Admission::Admitted);
        };
        let sources: Vec<&str> = orders.iter().map(|order| order.source).collect();
        let places = [
            (&seller as _, Type::TEXT),
            (&sources as _, Type::TEXT_ARRAY),
        ];
        let places = session.query(PLACES, &places).await?;
        let places: Vec<(&str, &str, bool)> = places
            .iter()
            .map(|row| Ok((column(row, 0)?, column(row, 1)?, column(row, 2)?)))
            .collect::<Result<_, DbError>>()?;
        let open = i64::from(counted(session, COUNT_OPEN, seller).await?)
            + i64::from(counted(session, COUNT_RESERVED, seller).await?);
        if let Some(full) = full(&orders, &places, limit, open) {
            return Ok(full);
        }
        session.execute(STORE_UNITS, &units).await?;
        let keys: Vec<&str> = orders.iter().map(|order| &*order.key).collect();
        let reserved = [
            (&attempt as _, Type::TEXT),
            (&seller as _, Type::TEXT),
            (&sources as _, Type::TEXT_ARRAY),
            (&keys as _, Type::TEXT_ARRAY),
            (&PLACE_MINUTES as _, Type::INT4),
        ];
        session.execute(RESERVE, &reserved).await?;
        Ok(Admission::Admitted)
    })
    .await
}

/// Gives back what `attempt` took. Call it only where nothing of the attempt was stored.
pub async fn cancel(db: &Pool, attempt: &str) -> Result<(), Error> {
    let mut session = db.session().await?;
    together(&mut session, async |session| {
        for sql in [DELETE_UNITS, DELETE_PLACES] {
            session.execute(sql, &[(&attempt, Type::TEXT)]).await?;
        }
        Ok(())
    })
    .await
}

/// Runs these statements as one transaction.
async fn together<T>(
    session: &mut Session,
    work: impl AsyncFnOnce(&mut Session) -> Result<T, Error>,
) -> Result<T, Error> {
    session.begin().await?;
    match work(session).await {
        Ok(done) => {
            session.commit().await?;
            Ok(done)
        }
        Err(error) => {
            // A connection that cannot roll back is closed, which does.
            let _ = session.rollback().await;
            Err(error)
        }
    }
}

async fn counted(session: &mut Session, sql: &str, seller: &str) -> Result<i32, Error> {
    let count = session.query(sql, &[(&seller, Type::TEXT)]).await?;
    Ok(column(count.first().ok_or(Error::Unread)?, 0)?)
}

async fn lock_limit(session: &mut Session, seller: &str) -> Result<Option<i64>, Error> {
    let of = [(&seller as _, Type::TEXT)];
    session.execute(SEED_LIMIT, &of).await?;
    let limit = session.query(LOCK_LIMIT, &of).await?;
    let limit: Option<i32> = column(limit.first().ok_or(Error::Unread)?, 0)?;
    Ok(limit.map(i64::from))
}

/// The rows of the units each offer takes. An offer that is named twice takes both.
fn units(attempt: &str, seller: &str, offers: &[Offer]) -> Value {
    let mut rows: Vec<Value> = Vec::new();
    for offer in offers {
        let same =
            |row: &&mut Value| row["claim_id"] == offer.id && row["listing_id"] == offer.listing;
        if let Some(row) = rows.iter_mut().find(same) {
            row["units"] = (row["units"].as_i64().unwrap_or_default() + offer.quantity).into();
            row["source_id"] = offer.source.as_str().into();
            continue;
        }
        rows.push(json!({
            "attempt_id": attempt,
            "claim_id": offer.id,
            "listing_id": offer.listing,
            "source_id": offer.source,
            "seller_account_id": seller,
            "units": offer.quantity,
        }));
    }
    rows.into()
}

/// `findListingQuantityShortage`: the first listing that offers fewer units than these offers take. One that
/// follows its stock is Inventory's to guard, and one that is not read in yet is not looked at.
async fn shortage(session: &mut Session, offers: &[Offer]) -> Result<Option<Admission>, Error> {
    let mut needed: HashMap<&str, i64> = HashMap::new();
    for offer in offers {
        *needed.entry(&offer.listing).or_default() += offer.quantity;
    }
    let listings: Vec<&str> = needed.keys().copied().collect();
    let locked: [Param<'_>; 1] = [(&listings, Type::TEXT_ARRAY)];
    let locked = session.query(LOCK_QUANTITIES, &locked).await?;
    let mut offered: Vec<(&str, i32)> = Vec::new();
    for row in &locked {
        if !column::<bool>(row, 2)? {
            offered.push((column(row, 0)?, column(row, 1)?));
        }
    }
    if offered.is_empty() {
        return Ok(None);
    }
    let listings: Vec<&str> = offered.iter().map(|(listing, _)| *listing).collect();
    let own: Vec<&str> = offers.iter().map(|offer| &*offer.id).collect();
    let of = [
        (&listings as _, Type::TEXT_ARRAY),
        (&own as _, Type::TEXT_ARRAY),
    ];
    // Read after the locks, so it has every claim made before them.
    let claimed = session.query(COUNT_UNITS, &of).await?;
    if claimed.is_empty() {
        return Ok(None);
    }
    let mut taken: HashMap<&str, i32> = HashMap::new();
    for row in &claimed {
        if let Some(listing) = column::<Option<&str>>(row, 0)? {
            taken.insert(listing, column(row, 1)?);
        }
    }
    Ok(short(&needed, &offered, &taken))
}

fn short(
    needed: &HashMap<&str, i64>,
    offered: &[(&str, i32)],
    taken: &HashMap<&str, i32>,
) -> Option<Admission> {
    offered.iter().find_map(|(listing, quantity)| {
        let taken = taken.get(listing).copied().unwrap_or_default();
        let left = (i64::from(*quantity) - i64::from(taken)).max(0);
        let needed = needed[listing];
        (needed > left).then(|| Admission::Short {
            listing: (*listing).to_owned(),
            needed,
            left,
        })
    })
}

/// `haveAllBegun`: whether each offer is of a batch that claimed units before.
async fn have_begun(session: &mut Session, seller: &str, offers: &[Offer]) -> Result<bool, Error> {
    if offers.iter().any(|offer| !offer.is_batch) {
        return Ok(false);
    }
    let batches: BTreeSet<&str> = offers.iter().map(|offer| &*offer.source).collect();
    let batches: Vec<&str> = batches.into_iter().collect();
    let of = [
        (&seller as _, Type::TEXT),
        (&batches as _, Type::TEXT_ARRAY),
    ];
    Ok(session.query(BEGUN, &of).await?.len() == batches.len())
}

/// An order that offers will become.
#[derive(Debug, PartialEq)]
struct Order<'a> {
    source: &'a str,
    is_batch: bool,
    /// A hash, so that no address is stored.
    key: String,
}

/// `futureOrders`
async fn future<'a>(session: &mut Session, offers: &'a [Offer]) -> Result<Vec<Order<'a>>, Error> {
    let listings: Vec<&str> = offers.iter().map(|offer| &*offer.listing).collect();
    let listings = [(&listings as _, Type::TEXT_ARRAY)];
    let mut origins: HashMap<String, Value> = HashMap::new();
    for row in &session.query(SHIP_FROM, &listings).await? {
        // One without an address that can be used becomes an order of its own.
        if let Some(origin) = place(&column(row, 1)?) {
            origins.insert(column(row, 0)?, origin);
        }
    }
    merged(offers, &origins)
}

/// The offers that become one order take one place.
fn merged<'a>(
    offers: &'a [Offer],
    origins: &HashMap<String, Value>,
) -> Result<Vec<Order<'a>>, Error> {
    let mut seen = HashSet::new();
    let mut orders: Vec<Order<'a>> = Vec::new();
    for offer in offers {
        let destination = place(&offer.destination).ok_or(Error::Destination)?;
        let origin = origins.get(&offer.listing);
        let origin = origin.map_or_else(|| offer.listing.clone(), Value::to_string);
        let parts = json!([offer.buyer, destination.to_string(), origin]);
        let key = Sha256::digest(parts.to_string());
        let key: String = key.iter().map(|byte| format!("{byte:02x}")).collect();
        if seen.insert((&*offer.source, key.clone())) {
            orders.push(Order {
                source: &offer.source,
                is_batch: offer.is_batch,
                key,
            });
            continue;
        }
        // The last one says what the source is, as it does where the orders are put together.
        let same = |order: &&mut Order<'a>| order.source == offer.source && order.key == key;
        if let Some(order) = orders.iter_mut().find(same) {
            order.is_batch = offer.is_batch;
        }
    }
    Ok(orders)
}

/// `orderAddressKey`: an address with its members in the order they are written in there, where an order can
/// have it.
fn place(address: &Value) -> Option<Value> {
    const LINES: [&str; 10] = [
        "name",
        "company",
        "line1",
        "line2",
        "city",
        "state",
        "postalCode",
        "country",
        "phone",
        "email",
    ];
    let normal = normalize(address).ok()?;
    let in_order = |of: &Value, names: &[&str]| -> Map<String, Value> {
        let held = names
            .iter()
            .filter_map(|name| Some((*name, of.get(*name)?)));
        held.map(|(name, value)| (name.to_owned(), value.clone()))
            .collect()
    };
    let mut place = in_order(&normal, &LINES);
    let mut checked = normal["verification"].clone();
    if checked.is_object() {
        let mut told = in_order(
            &checked,
            &[
                "status",
                "source",
                "checkedAt",
                "buyerDecision",
                "suggestedAddress",
                "messages",
            ],
        );
        if let Some(suggested) = told.get_mut("suggestedAddress") {
            *suggested = in_order(suggested, &LINES).into();
        }
        checked = told.into();
    }
    place.insert("verification".into(), checked);
    Some(place.into())
}

/// Whether these orders are too many for the seller, who has `open` of them. One that has a place needs none,
/// and a batch that has one is begun.
fn full(
    orders: &[Order<'_>],
    places: &[(&str, &str, bool)],
    limit: i64,
    open: i64,
) -> Option<Admission> {
    let missing = orders.iter().filter(|order| {
        let has = |(source, key, is_counted): &(&str, &str, bool)| {
            *is_counted && *source == order.source && *key == order.key
        };
        !places.iter().any(has)
    });
    let missing: Vec<_> = missing.collect();
    let is_refusable = missing.iter().any(|order| {
        !order.is_batch || !places.iter().any(|(source, _, _)| *source == order.source)
    });
    let needed = missing.len() as i64;
    (is_refusable && open + needed > limit).then(|| Admission::Full {
        limit,
        open,
        needed,
        fits: (limit - open).max(0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offer(id: &str, source: &str, listing: &str) -> Offer {
        Offer {
            id: id.into(),
            source: source.into(),
            is_batch: source.starts_with("batch"),
            buyer: "acc_buyer".into(),
            listing: listing.into(),
            quantity: 2,
            destination: address("1 Main St"),
        }
    }

    fn address(line: &str) -> Value {
        json!({
            "email": null, "name": " Ada ", "line1": line, "city": "Troy", "state": "NY",
            "postalCode": "12180", "country": "us",
        })
    }

    fn order(source: &str, key: &str) -> Order<'static> {
        let source: &'static str = source.to_owned().leak();
        Order {
            source,
            is_batch: source.starts_with("batch"),
            key: key.into(),
        }
    }

    #[test]
    fn an_address_is_written_as_the_orders_are_put_together_by_it() {
        let mut full = address("1 Main St");
        full["verification"] = json!({
            "messages": [" moved "], "suggestedAddress": address("2 Main St"), "checkedAt": "2026-12-01",
            "buyerDecision": "kept-original", "source": "easypost", "status": "corrected",
        });
        let lines = |line: &str| {
            format!(
                r#""name":"Ada","company":null,"line1":"{line}","line2":null,"city":"Troy","state":"NY","postalCode":"12180","country":"US","phone":null,"email":null"#
            )
        };
        assert_eq!(
            place(&full).unwrap().to_string(),
            format!(
                r#"{{{},"verification":{{"status":"corrected","source":"easypost","checkedAt":"2026-12-01","buyerDecision":"kept-original","suggestedAddress":{{{}}},"messages":["moved"]}}}}"#,
                lines("1 Main St"),
                lines("2 Main St")
            )
        );
        assert_eq!(place(&json!({})), None);
        assert_eq!(place(&Value::Null), None);
    }

    /// The hashes are `createHash("sha256")` of the TypeScript over the same buyer, destination and origin.
    #[test]
    fn an_order_is_known_by_the_hash_of_the_typescript() {
        let origins = HashMap::from([("lst_1".to_owned(), place(&address("9 Side St")).unwrap())]);
        let offers = [
            offer("off_1", "off_1", "lst_1"),
            offer("off_2", "off_2", "lst_2"),
        ];
        let orders = merged(&offers, &origins).unwrap();
        let keys: Vec<&str> = orders.iter().map(|order| &*order.key).collect();
        assert_eq!(
            keys,
            [
                "9906866934710ebe8da3f8e46b5feb668a5564b2ad9184057303b8ec7873ef1b",
                "9b4acba03bbb2a4ebdd4f6b3e3e5cc5f830d19eb6c352fde22989ed51be03ee7"
            ]
        );
    }

    #[test]
    fn offers_of_one_batch_that_go_the_same_way_are_one_order() {
        let origin = |line| place(&address(line)).unwrap();
        let origins = HashMap::from([
            ("lst_1".to_owned(), origin("9 Side St")),
            ("lst_2".to_owned(), origin(" 9 Side St ")),
            ("lst_3".to_owned(), origin("8 Side St")),
        ]);
        let mut other = offer("off_5", "batch_1", "lst_1");
        other.destination = address("2 Main St");
        let offers = [
            offer("off_1", "batch_1", "lst_1"),
            offer("off_2", "batch_1", "lst_2"),
            offer("off_3", "batch_1", "lst_3"),
            offer("off_4", "batch_2", "lst_1"),
            other.clone(),
            // Nothing is known of where these come from.
            offer("off_6", "batch_1", "lst_4"),
            offer("off_7", "batch_1", "lst_4"),
        ];
        let sources = |offers: &[Offer]| {
            let orders = merged(offers, &origins).unwrap();
            orders
                .iter()
                .map(|order| order.source.to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            sources(&offers),
            ["batch_1", "batch_1", "batch_2", "batch_1", "batch_1"]
        );
        other.destination = json!({ "name": "Ada" });
        assert!(matches!(
            merged(&[other], &origins),
            Err(Error::Destination)
        ));
    }

    #[test]
    fn units_are_taken_once_for_each_offer_and_listing() {
        let offers = [
            offer("off_1", "off_1", "lst_1"),
            offer("off_1", "off_1", "lst_1"),
            offer("off_1", "off_1", "lst_2"),
        ];
        let rows = units("att_1", "acc_seller", &offers);
        assert_eq!(rows.as_array().unwrap().len(), 2);
        assert_eq!(
            rows[0],
            json!({
                "attempt_id": "att_1", "claim_id": "off_1", "listing_id": "lst_1", "source_id": "off_1",
                "seller_account_id": "acc_seller", "units": 4,
            })
        );
    }

    #[test]
    fn a_listing_is_short_beside_what_others_took() {
        let needed = HashMap::from([("lst_1", 2), ("lst_2", 2)]);
        let offered = [("lst_1", 5), ("lst_2", 3)];
        let short = |taken| short(&needed, &offered, &HashMap::from(taken));
        assert_eq!(short([("lst_1", 3), ("lst_2", 1)]), None);
        let left = |listing: &str, left| {
            Some(Admission::Short {
                listing: listing.into(),
                needed: 2,
                left,
            })
        };
        assert_eq!(short([("lst_1", 3), ("lst_2", 2)]), left("lst_2", 1));
        assert_eq!(short([("lst_1", 9), ("lst_2", 9)]), left("lst_1", 0));
    }

    #[test]
    fn a_place_that_is_held_is_not_taken_twice() {
        let of = [order("off_1", "a"), order("off_2", "b")];
        let refused = |open, needed, fits| {
            Some(Admission::Full {
                limit: 3,
                open,
                needed,
                fits,
            })
        };
        assert_eq!(full(&of, &[], 3, 1), None);
        assert_eq!(full(&of, &[], 3, 2), refused(2, 2, 1));
        assert_eq!(full(&of, &[], 3, 7), refused(7, 2, 0));
        assert_eq!(full(&of, &[("off_1", "a", true)], 3, 2), None);
        // One that is over is asked for anew, and one of another order is no place for this one.
        for place in [
            ("off_1", "a", false),
            ("off_1", "b", true),
            ("off_9", "a", true),
        ] {
            assert_eq!(full(&of, &[place], 3, 2), refused(2, 2, 1));
        }
        assert_eq!(
            full(&of, &[("off_1", "a", true), ("off_2", "b", true)], 3, 9),
            None
        );
    }

    #[test]
    fn a_batch_that_has_begun_is_not_refused() {
        let begun = [("batch_1", "z", false)];
        assert_eq!(full(&[order("batch_1", "a")], &begun, 1, 5), None);
        let refused = |orders: &[Order<'_>]| full(orders, &begun, 1, 5).is_some();
        assert!(refused(&[order("batch_2", "a")]));
        assert!(refused(&[order("batch_1", "a"), order("off_1", "b")]));
    }
}
