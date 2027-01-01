//! What a checkout can be bought from: `supply-queries.ts`, with what the listings' purchase limits
//! leave this buyer.

use super::{asked::Asked, holds::Hold};
use crate::changes::{Fields, Stop};
use chase_sets_api_mounts::{coerce, rows};
use chase_sets_event_store::{DbError, Param, Pool, Session, Type, column, now};
use chase_sets_ordering_offer_acceptance_runner::{
    address, money::Cents, plan::optional, postgres::USAGE_SQL,
};
use chase_sets_projection_runner::{
    package_plan::{Measure, Unplanned},
    postgres::row::node_row,
};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;

/// The select of `listOrderingSupplyCandidates` and `getOrderingSupplyCandidateByListingId`, whose
/// conditions differ in this one alone.
macro_rules! candidates {
    ($of:literal) => {
        concat!(
            "\
SELECT
  listing.listing_id,
  listing.seller_account_id,
  seller.display_name AS seller_display_name,
  listing.inventory_item_id,
  listing.catalog_catalog_item_id,
  listing.product_id,
  listing.item_title,
  listing.item_subtitle,
  listing.selected_options,
  listing.product_summary,
  listing.product_measure_snapshot,
  listing.graded_card,
  listing.ship_from_address,
  listing.price_amount::text AS price_amount,
  listing.marketplace_sales_fee_unit_amount::text AS marketplace_sales_fee_unit_amount,
  listing.shipping_allowance_percentage_bps,
  listing.terms_schedule_id,
  listing.terms_agreement_id,
  listing.terms_resolved_at::text AS terms_resolved_at,
  listing.fee_locks,
  listing.max_units_per_order,
  listing.max_units_per_day,
  listing.max_units_per_customer_account,
  LEAST(
    listing.quantity_cap,
    GREATEST(
      item.total_quantity - COALESCE(active_holds.held_quantity, 0) + COALESCE(active_holds.own_quantity, 0),
      0
    )
  ) AS available_quantity,
  GREATEST(item.total_quantity - COALESCE(active_holds.held_quantity, 0), 0) AS unheld_quantity,
  to_jsonb(active_holds.own_hold_quantities) AS own_hold_quantities
FROM ordering_market_listing_inputs AS listing
INNER JOIN ordering_inventory_item_inputs AS item
  ON item.item_id = listing.inventory_item_id
LEFT JOIN ordering_account_pages AS seller
  ON seller.account_id = listing.seller_account_id
LEFT JOIN LATERAL (
  SELECT SUM(hold.quantity)::integer AS held_quantity,
         SUM(hold.quantity) FILTER (WHERE hold.hold_id = ANY($2))::integer AS own_quantity,
         array_agg(hold.quantity) FILTER (WHERE hold.hold_id = ANY($2)) AS own_hold_quantities
  FROM ordering_inventory_hold_inputs AS hold
  WHERE hold.item_id = item.item_id
    AND hold.status = 'active'
) AS active_holds
  ON true
LEFT JOIN ordering_seller_order_capacity_inputs AS capacity
  ON capacity.seller_account_id = listing.seller_account_id
LEFT JOIN LATERAL (
  SELECT count(*)::integer AS open_count
  FROM ordering_seller_open_order_claims AS claim
  WHERE claim.seller_account_id = listing.seller_account_id
    AND claim.status = 'claimed'
) AS open_claims
  ON true
WHERE listing.status = 'active'
  AND seller.status = 'active'
  AND listing.seller_listing_availability_status = 'available'
  AND listing.terms_resolved_at IS NOT NULL
  AND listing.price_currency_code = 'USD'
  AND listing.listing_stream_version > 0
  AND (capacity.max_open_orders IS NULL OR COALESCE(open_claims.open_count, 0) < capacity.max_open_orders)
  AND ",
            $of,
            " = $1
ORDER BY
  listing.price_amount ASC,
  listing.updated_at ASC,
  listing.listing_id ASC"
        )
    };
}

const OF_PRODUCT: &str = candidates!("listing.product_id");
const OF_LISTING: &str = candidates!("listing.listing_id");

#[derive(Deserialize)]
struct Row {
    listing_id: String,
    seller_account_id: String,
    seller_display_name: Option<String>,
    inventory_item_id: String,
    catalog_catalog_item_id: String,
    product_id: String,
    item_title: Option<String>,
    item_subtitle: Option<String>,
    selected_options: Value,
    product_summary: Option<String>,
    product_measure_snapshot: Value,
    graded_card: Value,
    ship_from_address: Value,
    price_amount: String,
    marketplace_sales_fee_unit_amount: Option<String>,
    shipping_allowance_percentage_bps: i64,
    terms_schedule_id: Option<String>,
    terms_agreement_id: Option<String>,
    terms_resolved_at: String,
    fee_locks: Value,
    max_units_per_order: Option<i64>,
    max_units_per_day: Option<i64>,
    max_units_per_customer_account: Option<i64>,
    available_quantity: i64,
    unheld_quantity: i64,
    own_hold_quantities: Option<Vec<i64>>,
}

/// A listing with stock: `MarketplaceSupplyCandidate`.
#[derive(Debug)]
pub struct Listing {
    pub id: String,
    pub seller: String,
    pub seller_name: Option<String>,
    pub item: String,
    pub catalog: String,
    pub product: String,
    /// The line says it where the listing does not, as the next three.
    pub title: Option<String>,
    pub subtitle: Option<String>,
    pub summary: Option<String>,
    pub options: Value,
    pub graded: Value,
    pub measure: Result<Option<Measure>, Unplanned>,
    /// Which of [`Supply::places`] it is sent from.
    pub place: usize,
    pub price: Cents,
    pub locks: Vec<Lock>,
    /// Units its stock and its cap leave, with what this checkout holds of them.
    pub available: i64,
    /// Those of them this buyer may have.
    pub allowed: i64,
    /// Units of its item that nobody holds.
    pub unheld: i64,
    /// What this checkout holds of its item, hold by hold.
    pub own: Vec<i64>,
    /// Whether it limits what an account buys in a day or in all.
    pub is_limited_by_account: bool,
}

/// Units of a listing whose fee is settled: `MarketplaceSupplyFeeLock`.
#[derive(Clone, Debug, PartialEq)]
pub struct Lock {
    pub units: i64,
    /// None where a stored one is no such thing, which fails only what is sold under it.
    pub terms: Option<Terms>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Terms {
    pub fee_bps: i64,
    pub fee_fixed: Cents,
    pub fee_cap: Option<Cents>,
    /// As it is stored, because a fee has to come out as the very same text.
    pub fee_unit: String,
    pub allowance_bps: i64,
    pub schedule: Option<String>,
    pub agreement: Option<String>,
    pub resolved_at: String,
}

/// Where a seller sends from. An order is of one place.
#[derive(Clone, Debug, PartialEq)]
pub struct Place {
    pub seller: String,
    pub origin: Value,
}

/// What was found for an id, or why it could not be read. That stops only what needs it.
type Found<T> = Result<T, Stop>;

/// All that a checkout's lines can be bought from, as one moment had it.
#[derive(Debug, Default)]
pub struct Supply {
    pub listings: Vec<Listing>,
    pub places: Vec<Place>,
    of_listing: HashMap<String, Found<Option<usize>>>,
    of_product: HashMap<String, Found<Vec<usize>>>,
}

impl Supply {
    pub async fn load(
        db: &Pool,
        mut session: Session,
        asked: &Asked,
        buyer: &str,
        own: &[Hold],
    ) -> Result<Self, Stop> {
        let own: Vec<&str> = own.iter().map(|hold| hold.id.as_str()).collect();
        let mut supply = Self::default();
        let mut spare = Some(db);
        for line in &asked.lines {
            let read = Read {
                asked,
                buyer,
                own: &own,
            };
            match line.locked.as_deref() {
                Some("") => {}
                Some(id) if !supply.of_listing.contains_key(id) => {
                    let found;
                    (session, found) = supply
                        .find(&mut spare, session, &read, OF_LISTING, id)
                        .await?;
                    let found = found.map(|listings| listings.first().copied());
                    supply.of_listing.insert(id.to_owned(), found);
                }
                Some(_) => {}
                None => {
                    let product = chase_sets_projection_runner::js::trim(&line.product);
                    if !supply.of_product.contains_key(product) {
                        let found;
                        (session, found) = supply
                            .find(&mut spare, session, &read, OF_PRODUCT, product)
                            .await?;
                        supply.of_product.insert(product.to_owned(), found);
                    }
                }
            }
        }
        Ok(supply)
    }

    /// Reads once more over another connection when the first is lost, so that the lines after it are read
    /// too. Without another, or when that one is lost as well, now or at a later id, there is no supply: it
    /// is no fault of the id, and a request that may hold no more rows ends like that.
    async fn find(
        &mut self,
        spare: &mut Option<&Pool>,
        mut session: Session,
        read: &Read<'_>,
        sql: &str,
        id: &str,
    ) -> Result<(Session, Found<Vec<usize>>), Stop> {
        let lost = Err(DbError::Lost.into());
        let mut found = self.read(&mut session, read, sql, id).await;
        if found == lost
            && let Some(db) = spare.take()
        {
            // Its place comes free first. There may be no other.
            drop(session);
            session = db.session().await?;
            found = self.read(&mut session, read, sql, id).await;
        }
        if found == lost {
            return Err(DbError::Lost.into());
        }
        Ok((session, found))
    }

    async fn read(
        &mut self,
        session: &mut Session,
        read: &Read<'_>,
        sql: &str,
        id: &str,
    ) -> Found<Vec<usize>> {
        let rows = sold(session, sql, id, read.own).await?;
        let mut found = Vec::with_capacity(rows.len());
        for row in rows {
            let known = self
                .listings
                .iter()
                .position(|known| known.id == row.listing_id);
            if let Some(known) = known {
                found.push(known);
                continue;
            }
            // `hasShippingOrigin`: what is sent from nowhere is as good as not there, so that another
            // listing serves the line.
            let Ok(origin) = address::normalize(&row.ship_from_address) else {
                continue;
            };
            let used = read.used(session, &row).await?;
            found.push(self.add(row, used, origin)?);
        }
        Ok(found)
    }

    fn add(&mut self, row: Row, used: Used, origin: Value) -> Result<usize, Stop> {
        let place = Place {
            seller: row.seller_account_id.clone(),
            origin,
        };
        let known = self.places.iter().position(|known| *known == place);
        let place = known.unwrap_or_else(|| {
            self.places.push(place);
            self.places.len() - 1
        });
        let measure = Some(&row.product_measure_snapshot);
        let measure = measure.filter(|measure| measure.is_object() || measure.is_array());
        self.listings.push(Listing {
            allowed: used.leaves(&row),
            locks: locks(&row),
            measure: measure.map(Measure::stored).transpose(),
            place,
            price: Cents::read(&row.price_amount).map_err(|_| rows::unread())?,
            seller_name: optional(row.seller_display_name.as_deref()).map(str::to_owned),
            is_limited_by_account: row.max_units_per_day.is_some()
                || row.max_units_per_customer_account.is_some(),
            id: row.listing_id,
            seller: row.seller_account_id,
            item: row.inventory_item_id,
            catalog: row.catalog_catalog_item_id,
            product: row.product_id,
            title: row.item_title,
            subtitle: row.item_subtitle,
            summary: row.product_summary,
            options: row.selected_options,
            graded: row.graded_card,
            available: row.available_quantity,
            unheld: row.unheld_quantity,
            own: row.own_hold_quantities.unwrap_or_default(),
        });
        Ok(self.listings.len() - 1)
    }

    /// The listing with this id, while it can be bought.
    pub fn listing(&self, id: &str) -> Result<Option<usize>, Stop> {
        self.of_listing.get(id).cloned().unwrap_or(Ok(None))
    }

    /// The listings of a product that can be bought, the cheapest first.
    pub fn product(&self, id: &str) -> Result<&[usize], Stop> {
        match self.of_product.get(id) {
            Some(Ok(listings)) => Ok(listings),
            Some(Err(stop)) => Err(stop.clone()),
            None => Ok(&[]),
        }
    }
}

/// The rows with stock.
async fn sold(session: &mut Session, sql: &str, id: &str, own: &[&str]) -> Result<Vec<Row>, Stop> {
    let of: [Param<'_>; 2] = [(&id, Type::TEXT), (&own, Type::TEXT_ARRAY)];
    let mut sold = Vec::new();
    for row in &session.query(sql, &of).await? {
        let row = node_row(row).map_err(|_| rows::unread())?;
        let row: Row = rows::read(Value::Object(row))?;
        if row.available_quantity > 0 {
            sold.push(row);
        }
    }
    Ok(sold)
}

/// How much of a listing one buyer may have.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Limits {
    pub order: Option<i64>,
    pub day: Option<i64>,
    pub customer: Option<i64>,
}

/// The limits of a listing now, unless it has none or can no longer be bought.
pub async fn limits(
    session: &mut Session,
    listing: &str,
    own: &[&str],
) -> Result<Option<Limits>, Stop> {
    let rows = sold(session, OF_LISTING, listing, own).await?;
    Ok(rows.first().and_then(Row::limits))
}

impl Row {
    fn limits(&self) -> Option<Limits> {
        let limits = Limits {
            order: self.max_units_per_order,
            day: self.max_units_per_day,
            customer: self.max_units_per_customer_account,
        };
        let given = limits.order.or(limits.day).or(limits.customer);
        given.map(|_| limits)
    }
}

struct Read<'a> {
    asked: &'a Asked,
    buyer: &'a str,
    own: &'a [&'a str],
}

/// Units of a listing the buyer has already, today and in all.
#[derive(Clone, Copy, Default)]
struct Used {
    day: i64,
    customer: i64,
}

impl Read<'_> {
    async fn used(&self, session: &mut Session, row: &Row) -> Result<Used, Stop> {
        if row.limits().is_none() {
            return Ok(Used::default());
        }
        let Asked {
            source, checkout, ..
        } = self.asked;
        let of = [self.buyer, &row.listing_id, source, checkout];
        let (day, customer) = usage(session, of).await?;
        let (day, customer) = (day.into(), customer.into());
        Ok(Used { day, customer })
    }
}

impl Used {
    /// `allowedCandidateQuantity`
    fn leaves(self, row: &Row) -> i64 {
        let left = |limit: Option<i64>, used| limit.map_or(i64::MAX, |limit| limit - used);
        row.available_quantity
            .min(left(row.max_units_per_order, 0))
            .min(left(row.max_units_per_day, self.day))
            .min(left(row.max_units_per_customer_account, self.customer))
            .max(0)
    }
}

/// `loadPurchaseLimitUsage`: the units a buyer has of a listing, today and in all, without what a
/// checkout, with its type and its id, has claimed.
pub async fn usage(
    session: &mut Session,
    [buyer, listing, source, checkout]: [&str; 4],
) -> Result<(i32, i32), Stop> {
    let midnight = format!("{}T00:00:00.000Z", today());
    let of: [Param<'_>; 5] = [
        (&buyer, Type::TEXT),
        (&listing, Type::TEXT),
        (&midnight, Type::TEXT),
        (&source, Type::TEXT),
        (&checkout, Type::TEXT),
    ];
    let used = session.query(USAGE_SQL, &of).await?;
    let used = used.first().ok_or_else(rows::unread)?;
    Ok((column(used, 0)?, column(used, 1)?))
}

/// The day a limit counts by, in UTC.
pub fn today() -> String {
    now().chars().take(10).collect()
}

/// `availableFeeLocks`: the last recorded units are sold first.
fn locks(row: &Row) -> Vec<Lock> {
    let recorded = row.fee_locks.as_array().into_iter().flatten();
    let mut locks: Vec<Lock> = recorded
        .filter_map(|lock| recorded_lock(lock, row))
        .collect();
    if locks.is_empty() {
        let fee_unit = row.marketplace_sales_fee_unit_amount.clone();
        let terms = fee_unit.and_then(|fee_unit| {
            Some(Terms {
                fee_bps: 0,
                fee_fixed: Cents::read(&fee_unit).ok()?,
                fee_cap: None,
                fee_unit,
                allowance_bps: share(row.shipping_allowance_percentage_bps as f64)?,
                schedule: row.terms_schedule_id.clone(),
                agreement: row.terms_agreement_id.clone(),
                resolved_at: row.terms_resolved_at.clone(),
            })
        });
        locks.push(Lock {
            units: row.available_quantity,
            terms,
        });
    }
    let mut left = row.available_quantity;
    for lock in &mut locks {
        lock.units = lock.units.min(left);
        left -= lock.units;
    }
    locks.retain(|lock| lock.units > 0);
    locks.reverse();
    locks
}

fn recorded_lock(lock: &Value, row: &Row) -> Option<Lock> {
    let units = lock.get("unitCount").and_then(coerce::number)?;
    let units = rows::whole(units).filter(|units| *units > 0)?;
    let terms = lock.get("terms").unwrap_or(&Value::Null);
    let said = |name: &str| terms.get(name).filter(|value| !value.is_null());
    let text = |name: &str| said(name).and_then(Value::as_str);
    let terms = || {
        let fee_unit = lock
            .get("marketplaceSalesFeeUnitAmount")
            .and_then(coerce::string)?;
        let bps = said("marketplaceSalesFeePercentageBps").and_then(Value::as_f64);
        let allowance = Fields(terms).number("shippingAllowancePercentageBps", 500.0);
        let resolved = Fields(terms).text("termsResolvedAt", &row.terms_resolved_at);
        Some(Terms {
            fee_bps: share(bps.unwrap_or(0.0))?,
            fee_fixed: Cents::read(text("marketplaceSalesFeeFixedAmount").unwrap_or(&fee_unit))
                .ok()?,
            fee_cap: match text("marketplaceSalesFeeCapAmount") {
                Some(cap) => Some(Cents::read(cap).ok()?),
                None => None,
            },
            fee_unit,
            allowance_bps: share(allowance.ok()?)?,
            schedule: text("termsScheduleId").map(str::to_owned),
            agreement: text("termsAgreementId").map(str::to_owned),
            resolved_at: resolved.ok()?,
        })
    };
    Some(Lock {
        units,
        terms: terms(),
    })
}

/// `assertBasisPoints`
fn share(bps: f64) -> Option<i64> {
    rows::whole(bps).filter(|bps| *bps <= 10_000)
}

#[cfg(test)]
pub mod tests {
    use serde_json::json;

    use super::*;

    /// A supply of these listings, each a row with what differs from the usual one. As in `read`, one that is
    /// sent from nowhere is not among them.
    pub fn supply(listings: &[Value]) -> Supply {
        let mut supply = Supply::default();
        for (at, differs) in listings.iter().enumerate() {
            let row = row(at, differs);
            let (id, product) = (row.listing_id.clone(), row.product_id.clone());
            let Ok(origin) = address::normalize(&row.ship_from_address) else {
                continue;
            };
            let at = supply.add(row, Used::default(), origin).unwrap();
            supply.of_listing.insert(id, Ok(Some(at)));
            let listed = supply
                .of_product
                .entry(product)
                .or_insert_with(|| Ok(Vec::new()));
            listed.as_mut().unwrap().push(at);
        }
        supply
    }

    /// The same where one listing, or one product, could not be read.
    pub fn unread(mut supply: Supply, listing: &str, product: &str) -> Supply {
        let refused = || Stop::from(DbError::Refused("57014".into()));
        supply.of_listing.insert(listing.into(), Err(refused()));
        supply.of_product.insert(product.into(), Err(refused()));
        supply
    }

    fn row(at: usize, differs: &Value) -> Row {
        let mut row = json!({
            "listing_id": format!("lst_{at}"),
            "seller_account_id": format!("acc_{at}"),
            "seller_display_name": " Shop ",
            "inventory_item_id": format!("itm_{at}"),
            "catalog_catalog_item_id": "ci_1",
            "product_id": "p",
            "item_title": "Card",
            "item_subtitle": null,
            "selected_options": [{ "dimensionId": "dim_1", "optionId": "opt_1" }],
            "product_summary": null,
            "product_measure_snapshot": {
                "unitLengthInches": 3.5, "unitWidthInches": 2.5, "unitHeightInches": 0.02,
                "unitWeightOunces": 0.1, "physicalFlags": ["bendable"], "stackBehavior": "stackable",
                "measureVersion": "m1",
            },
            "graded_card": null,
            "ship_from_address": {
                "name": "Shop", "line1": "1 Main", "city": "Troy", "state": "NY",
                "postalCode": "12180", "country": "US",
            },
            "price_amount": "10.00",
            "marketplace_sales_fee_unit_amount": "0.50",
            "shipping_allowance_percentage_bps": 500,
            "terms_schedule_id": null,
            "terms_agreement_id": null,
            "terms_resolved_at": "2026-01-01 00:00:00+00",
            "fee_locks": [],
            "max_units_per_order": null,
            "max_units_per_day": null,
            "max_units_per_customer_account": null,
            "available_quantity": 4,
            "unheld_quantity": 4,
            "own_hold_quantities": null,
        });
        for (name, value) in differs.as_object().unwrap() {
            assert!(row.get(name).is_some(), "{name}");
            row[name] = value.clone();
        }
        serde_json::from_value(row).unwrap()
    }

    #[test]
    fn a_limit_leaves_a_buyer_what_they_do_not_have_yet() {
        let leaves = |limits: [Option<i64>; 3], day, customer| {
            let row = row(
                0,
                &json!({
                    "max_units_per_order": limits[0],
                    "max_units_per_day": limits[1],
                    "max_units_per_customer_account": limits[2],
                }),
            );
            Used { day, customer }.leaves(&row)
        };
        assert_eq!(leaves([None; 3], 9, 9), 4);
        assert_eq!(leaves([Some(3), None, None], 9, 9), 3);
        assert_eq!(leaves([None, Some(3), None], 1, 9), 2);
        assert_eq!(leaves([None, Some(9), Some(6)], 1, 5), 1);
        assert_eq!(leaves([None, Some(3), None], 5, 0), 0);
    }

    #[test]
    fn the_units_recorded_last_are_sold_first() {
        let lock = |units: Value, fixed: &str| {
            json!({
                "unitCount": units, "marketplaceSalesFeeUnitAmount": "0.50",
                "terms": { "marketplaceSalesFeeFixedAmount": fixed, "termsScheduleId": "sch_1" },
            })
        };
        let recorded = json!([
            null,
            lock(json!(2), "0.10"),
            lock(json!(1.5), "0.20"),
            lock(json!("3"), "0.30"),
            lock(json!(9), "0.40"),
        ]);
        let locks = |recorded: Value| locks(&row(0, &json!({ "fee_locks": recorded })));
        let told = locks(recorded);
        let told: Vec<_> = told
            .iter()
            .map(|lock| (lock.units, lock.terms.clone().unwrap()))
            .collect();
        assert_eq!(told.len(), 2);
        assert_eq!(
            (told[0].0, told[0].1.fee_fixed.to_string()),
            (2, "0.30".into())
        );
        assert_eq!(
            (told[1].0, told[1].1.fee_fixed.to_string()),
            (2, "0.10".into())
        );
        let terms = &told[0].1;
        assert_eq!(
            (terms.fee_bps, terms.fee_cap, terms.allowance_bps),
            (0, None, 500)
        );
        assert_eq!(terms.schedule.as_deref(), Some("sch_1"));
        assert_eq!(terms.resolved_at, "2026-01-01 00:00:00+00");
        // Without any, the listing's own fee is one.
        let usual = locks(json!([lock(json!(0), "0.10")]));
        assert_eq!((usual.len(), usual[0].units), (1, 4));
        assert_eq!(
            usual[0].terms.as_ref().unwrap().fee_fixed.to_string(),
            "0.50"
        );
        // One that is not a fee is known only by its units.
        let odd = locks(json!([{ "unitCount": 1, "marketplaceSalesFeeUnitAmount": "free" }]));
        assert_eq!(
            odd,
            [Lock {
                units: 1,
                terms: None
            }]
        );
    }

    #[test]
    fn listings_from_one_address_of_a_seller_are_in_one_place() {
        let same = json!({ "seller_account_id": "acc_0" });
        let nowhere = json!({ "ship_from_address": {} });
        let supply = supply(&[json!({}), same, json!({}), nowhere]);
        let places: Vec<_> = supply
            .listings
            .iter()
            .map(|listing| listing.place)
            .collect();
        assert_eq!(places, [0, 0, 1]);
        assert_eq!(supply.listing("lst_1"), Ok(Some(1)));
        // Neither is one that nobody has nor one that is sent from nowhere.
        assert_eq!(supply.listing("lst_9"), Ok(None));
        assert_eq!(supply.listing("lst_3"), Ok(None));
        assert_eq!(supply.product("p"), Ok(&[0, 1, 2][..]));
    }
}
