//! A seller's listings as the read model has them: `listSellerListings`, `getSellerListing` and
//! `listSellerListingFeeLockReport` of `queries.ts`.

use crate::{
    HELD, Kinds, Row, asked, counted, echoed, evidence, listing, mended, or_empty, or_no_address,
    or_none, photos, text,
};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_marketplace_public_gallery::Base;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

/// The columns of a page in the order the table has them, money as text.
pub const COLUMNS: &str = "listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id, item_language_code, item_title, item_subtitle, selected_options, product_summary, product_measure_snapshot, graded_card, storage_location_name, ship_from_code, ship_from_address, price_amount::text AS price_amount, price_currency_code, listing_stream_version, marketplace_sales_fee_unit_amount::text AS marketplace_sales_fee_unit_amount, seller_net_unit_amount::text AS seller_net_unit_amount, shipping_allowance_percentage_bps, terms_schedule_id, terms_agreement_id, terms_resolved_at, fee_quote_fingerprint, fee_locks, quantity_cap, max_units_per_order, max_units_per_day, max_units_per_customer_account, evidence_requirements, evidence, status, pause_reason, inventory_capacity_recovery_block, created_at, updated_at, follows_stock";

const REPORT: &str = "SELECT listing_id, inventory_item_id, item_language_code, item_title, product_summary, \
    status, price_amount::text AS price_amount, price_currency_code, quantity_cap, max_units_per_order, \
    max_units_per_day, max_units_per_customer_account, \
    marketplace_sales_fee_unit_amount::text AS marketplace_sales_fee_unit_amount, \
    seller_net_unit_amount::text AS seller_net_unit_amount, shipping_allowance_percentage_bps, \
    terms_schedule_id, terms_agreement_id, terms_resolved_at, fee_quote_fingerprint, fee_locks, \
    created_at, updated_at \
    FROM marketplace_listing_pages WHERE account_id = $1 \
    ORDER BY updated_at DESC, listing_id DESC LIMIT $2 OFFSET $3";

const COUNT: &str = "SELECT COUNT(*) AS count FROM marketplace_listing_pages WHERE account_id = $1";

const STATUS_COUNTS: &str = "SELECT \
    COUNT(*) FILTER (WHERE status = 'active') AS active, \
    COUNT(*) FILTER (WHERE status = 'draft') AS draft, \
    COUNT(*) FILTER (WHERE status = 'paused') AS paused, \
    COUNT(*) FILTER (WHERE status = 'withdrawn') AS withdrawn \
    FROM marketplace_listing_pages WHERE account_id = $1";

/// `SELLER_LISTING_STATUSES`, in the order their counts are told.
pub const STATUSES: [&str; 4] = ["active", "draft", "paused", "withdrawn"];

/// The pages `chosen` says, with what is left to sell, what else keeps a sold-out one off sale by its
/// latest pause, and the catalog's picture of the item. They are chosen before the pictures are joined.
fn pages(chosen: &str) -> String {
    format!(
        "SELECT listing.*, picture.picture AS catalog_picture FROM ( \
         SELECT {COLUMNS}, COALESCE(( \
         SELECT CASE WHEN listing.pause_reason = 'quantity-sold' THEN 0 \
         ELSE LEAST(listing.quantity_cap, GREATEST(item.total_quantity - active_holds.held_quantity, 0)) END \
         FROM marketplace_supply_items AS item {HELD} \
         WHERE item.item_id = listing.inventory_item_id), 0) AS visible_quantity, \
         CASE WHEN listing.pause_reason = 'quantity-sold' THEN ( \
         SELECT paused.payload->>'reasonBeforeSold' FROM event_store_events AS paused \
         WHERE paused.stream_id = 'marketplace.listing-' || listing.listing_id \
         AND paused.event_type = 'marketplace.listing.paused' \
         ORDER BY paused.stream_version DESC LIMIT 1) END AS pause_reason_before_sold \
         FROM marketplace_listing_pages AS listing WHERE {chosen}) AS listing \
         LEFT JOIN marketplace_catalog_item_pictures AS picture \
         ON picture.catalog_item_id = listing.catalog_catalog_item_id"
    )
}

/// What a list is narrowed to besides its account.
#[derive(Debug, Default, PartialEq)]
struct Filter<'a> {
    status: Option<&'a str>,
    /// Part of a title, as `LIKE` reads it.
    title: Option<String>,
}

impl<'a> Filter<'a> {
    /// A status there is none of narrows nothing.
    fn of(query: &'a Query) -> Self {
        let given = |name| query.get(name).map(js::trim);
        let title = given("search").filter(|title| !title.is_empty());
        Self {
            status: given("status").filter(|status| STATUSES.contains(status)),
            title: title.map(|title| format!("%{}%", escaped(title))),
        }
    }

    /// The conditions, and what they are asked with after the account.
    fn asked(&self) -> (String, Vec<Bind<'_>>) {
        let mut sql = "account_id = $1".to_owned();
        let mut binds = Vec::new();
        if let Some(status) = self.status {
            binds.push(Bind::Text(status));
            sql += &format!(" AND status = ${}", binds.len() + 1);
        }
        if let Some(title) = &self.title {
            binds.push(Bind::Text(title));
            sql += &format!(" AND item_title ILIKE ${} ESCAPE '\\'", binds.len() + 1);
        }
        (sql, binds)
    }
}

/// `escapeLikePattern`
pub(crate) fn escaped(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for letter in text.chars() {
        if matches!(letter, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(letter);
    }
    out
}

/// `GET /account/listings`
pub async fn list(
    db: &Pool,
    base: Option<&Base>,
    account: &str,
    query: &Query,
) -> Result<Answer, Failed> {
    let page = match asked(query, 50.0, 250.0) {
        Ok(page) => page,
        Err(refused) => return Ok(refused),
    };
    let filter = Filter::of(query);
    let (chosen, narrowed) = filter.asked();
    let mut binds = vec![Bind::Text(account)];
    binds.extend(narrowed);
    let count = format!("SELECT COUNT(*) AS count FROM marketplace_listing_pages WHERE {chosen}");
    let total = counted(rows::all(db, &count, &binds).await?.first(), "count")?;
    let sql = pages(&format!(
        "{chosen} ORDER BY updated_at DESC, listing_id DESC LIMIT ${} OFFSET ${}",
        binds.len() + 1,
        binds.len() + 2
    ));
    let sql = format!("{sql} ORDER BY listing.updated_at DESC, listing.listing_id DESC");
    binds.extend([Bind::Whole(page.limit), Bind::Whole(page.offset)]);
    let found = rows::all(db, &sql, &binds).await?.into_iter();
    let items = found
        .map(|row| told(row, base))
        .collect::<Result<Vec<_>, _>>()?;
    let counts = rows::all(db, STATUS_COUNTS, &[Bind::Text(account)]).await?;
    let counts =
        STATUSES.map(|status| Ok((status.to_owned(), counted(counts.first(), status)?.into())));
    let counts: Row = counts.into_iter().collect::<Result<_, Failed>>()?;
    let count = items.len();
    Ok(Answer::ok(json!({
        "items": items,
        "total": total,
        "count": count,
        "limit": echoed(query.get("limit"), 50.0),
        "offset": echoed(query.get("offset"), 0.0),
        "statusCounts": counts,
    })))
}

/// `mapListingRow`, and with somewhere photos are served from, `withCurrentPhotoUrls`.
fn told(mut row: Row, base: Option<&Base>) -> Result<Value, Failed> {
    let mut photos = photos::stored(row.get("evidence").unwrap_or(&Value::Null));
    if let Some(base) = base {
        let listing = text(&row, "listing_id")?;
        for photo in &mut photos {
            photos::delivered(base, listing, photo)?;
        }
    }
    let kinds: &Kinds = &[
        ("ship_from_address", or_no_address),
        ("selected_options", or_empty),
        ("product_measure_snapshot", or_none),
        ("graded_card", or_none),
        ("evidence_requirements", or_none),
        ("fee_locks", or_empty),
    ];
    mended(&mut row, kinds)?;
    row.insert("evidence".into(), photos.into());
    Ok(Value::Object(row))
}

/// `getSellerListing`: a listing of the account's, with the addresses its photos were uploaded to.
pub async fn stored(db: &Pool, account: &str, id: &str) -> Result<Option<Value>, Failed> {
    let sql = pages("listing_id = $1 AND account_id = $2");
    let binds = [Bind::Text(id), Bind::Text(account)];
    let found = rows::all(db, &sql, &binds).await?.into_iter().next();
    found.map(|row| told(row, None)).transpose()
}

/// `GET /account/listings/{id}`, with where it is sold and whether its photos and its seller are what a
/// buyer is promised.
pub async fn single(db: &Pool, account: &str, id: &str) -> Result<Answer, Failed> {
    let Some(mut told) = stored(db, account, id).await? else {
        let missing = Answer::error(StatusCode::NOT_FOUND, "not_found", listing::NOT_FOUND);
        return Ok(missing);
    };
    let Some(owned) = listing::owned(db, id, account, None).await? else {
        return Ok(listing::not_found());
    };
    told["publication_scope"] = listing::scope(&owned.listing).into();
    told["evidence_readiness"] = evidence::readiness(db, &owned).await?;
    Ok(Answer::ok(told))
}

/// `GET /account/listings/fee-lock-report`
pub async fn fee_locks(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    let page = match asked(query, 100.0, 500.0) {
        Ok(page) => page,
        Err(refused) => return Ok(refused),
    };
    let total = rows::all(db, COUNT, &[Bind::Text(account)]).await?;
    let total = counted(total.first(), "count")?;
    let binds = [
        Bind::Text(account),
        Bind::Whole(page.limit),
        Bind::Whole(page.offset),
    ];
    let items = rows::all(db, REPORT, &binds).await?;
    Ok(Answer::ok(crate::page(items, total)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_list_is_narrowed_by_what_there_is_of() {
        for (query, sql, binds) in [
            ("", "account_id = $1", vec![]),
            ("status=all&search=%20", "account_id = $1", vec![]),
            ("status=sold", "account_id = $1", vec![]),
            (
                "status=+paused+",
                "account_id = $1 AND status = $2",
                vec!["paused"],
            ),
            (
                "search=100%25_a%5C",
                "account_id = $1 AND item_title ILIKE $2 ESCAPE '\\'",
                vec!["%100\\%\\_a\\\\%"],
            ),
            (
                "search=Ray&status=draft",
                "account_id = $1 AND status = $2 AND item_title ILIKE $3 ESCAPE '\\'",
                vec!["draft", "%Ray%"],
            ),
        ] {
            let given = Query::parse(Some(query));
            let filter = Filter::of(&given);
            let asked = filter.asked();
            let wanted = binds.into_iter().map(Bind::Text).collect::<Vec<_>>();
            assert_eq!(asked, (sql.to_owned(), wanted), "{query}");
        }
    }

    #[test]
    fn a_page_is_told_in_the_order_of_its_columns() {
        let row = json!({
            "listing_id": "lst_1",
            "ship_from_address": "nowhere",
            "selected_options": {},
            "product_measure_snapshot": 1,
            "graded_card": { "grade": "9" },
            "evidence_requirements": null,
            "fee_locks": null,
            "evidence": "none",
            "status": "draft",
        });
        let Value::Object(row) = row else {
            unreachable!()
        };
        let told = told(row, None).unwrap();
        let said = json!({
            "listing_id": "lst_1",
            "ship_from_address": { "name": "", "line1": "", "city": "", "state": "", "postalCode": "", "country": "US" },
            "selected_options": [],
            "product_measure_snapshot": null,
            "graded_card": { "grade": "9" },
            "evidence_requirements": null,
            "fee_locks": [],
            "evidence": [],
            "status": "draft",
        });
        assert_eq!(js::stringify(&told), js::stringify(&said));
    }
}
