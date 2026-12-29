//! What a product is offered for, which anyone may read: `getMarketSummaryForItem` and
//! `listItemListings` of `queries.ts`.
//!
//! Every member of an answer is named here, and what is stored as JSON is copied by name and by kind,
//! so nothing else of a listing reaches a reader who is no one in particular.

use crate::{HELD, Row, counted, photos, refused, text};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_marketplace_public_gallery::{Base, current};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

/// `MARKETPLACE_ITEM_LISTINGS_DEFAULT_PAGE_SIZE`
pub const PAGE: i64 = 50;

/// What a buyer could buy of a listing now.
const LEFT: &str = "LEAST(listing.quantity_cap, \
    GREATEST(item.total_quantity - COALESCE(active_holds.held_quantity, 0), 0))";

/// `buyableListingsSql`: the listings of a product a buyer can buy from, which its list, its count and its
/// lowest price all read. A seller who is away offers none, and neither does one whose account is not
/// active or not known.
fn buyable(of: &str) -> String {
    format!(
        "FROM marketplace_listing_pages AS listing \
         INNER JOIN marketplace_supply_items AS item ON item.item_id = listing.inventory_item_id {HELD} \
         INNER JOIN marketplace_account_pages AS account ON account.account_id = listing.account_id \
         LEFT JOIN marketplace_seller_listing_availability_pages AS availability \
         ON availability.account_id = listing.account_id \
         WHERE listing.product_id = $1 {of}AND listing.status = 'active' AND account.status = 'active' \
         AND listing.price_currency_code IS NOT NULL AND listing.listing_stream_version > 0 \
         AND COALESCE(availability.status, 'available') = 'available' AND {LEFT} > 0"
    )
}

/// `GET /products/{productId}/market-summary`. Prices in more than one currency have no lowest.
pub async fn summary(db: &Pool, product: &str) -> Result<Answer, Failed> {
    let lowest = |price: &str| {
        format!("CASE WHEN COUNT(DISTINCT price_currency_code) = 1 THEN {price} ELSE NULL END")
    };
    let sql = format!(
        "SELECT {} AS lowest_price_amount, {} AS lowest_price_currency_code, \
         COUNT(*)::text AS active_listing_count, \
         COALESCE(SUM({LEFT}), 0)::text AS total_visible_quantity \
         {}",
        lowest("MIN(price_amount)::text"),
        lowest("MIN(price_currency_code)"),
        buyable("")
    );
    let found = rows::all(db, &sql, &[Bind::Text(product)]).await?;
    let row = found.first();
    let lowest = |name: &str| row.and_then(|row| row.get(name)).cloned();
    Ok(Answer::ok(json!({
        "lowest_price_amount": lowest("lowest_price_amount"),
        "lowest_price_currency_code": lowest("lowest_price_currency_code"),
        "active_listing_count": counted(row, "active_listing_count")?,
        "total_visible_quantity": counted(row, "total_visible_quantity")?,
    })))
}

/// `GET /products/{productId}/listings`: the cheapest, or the one a caller names.
pub async fn listings(
    db: &Pool,
    base: Option<&Base>,
    product: &str,
    query: &Query,
) -> Result<Answer, Failed> {
    let mut named = query.all("listingId");
    let one = named.next();
    let is_name = |id: &str| !js::trim(id).is_empty() && !id.contains('\0');
    if named.next().is_some() || one.is_some_and(|id| !is_name(id)) {
        return Ok(refused(StatusCode::BAD_REQUEST, "invalid_input"));
    }
    let of = one.map_or("", |_| "AND listing.listing_id = $3 ");
    let sql = format!(
        "SELECT listing.listing_id, listing.catalog_catalog_item_id, listing.product_id, \
         listing.item_title, listing.item_subtitle, listing.selected_options, listing.product_summary, \
         listing.graded_card, listing.price_amount::text AS price_amount, listing.price_currency_code, \
         listing.listing_stream_version, listing.shipping_allowance_percentage_bps, \
         listing.max_units_per_order, listing.max_units_per_day, listing.max_units_per_customer_account, \
         listing.status, listing.evidence, account.display_name AS seller_display_name, \
         {LEFT} AS visible_quantity {} \
         ORDER BY listing.price_currency_code ASC, listing.price_amount ASC, listing.updated_at DESC, \
         listing.listing_id ASC LIMIT $2",
        buyable(of)
    );
    let mut binds = vec![Bind::Text(product), Bind::Whole(PAGE)];
    binds.extend(one.map(Bind::Text));
    let found = rows::all(db, &sql, &binds).await?;
    let items = found.iter().map(|row| told(row, base));
    let items = items.collect::<Result<Vec<_>, _>>()?;
    let mut total = items.len() as i64;
    // A full page may not be all there is.
    if one.is_none() && total >= PAGE {
        total = total.max(count(db, product).await?);
    }
    Ok(Answer::ok(crate::page(items, total)))
}

async fn count(db: &Pool, product: &str) -> Result<i64, Failed> {
    let sql = format!("SELECT COUNT(*) AS count {}", buyable(""));
    let found = rows::all(db, &sql, &[Bind::Text(product)]).await?;
    counted(found.first(), "count")
}

/// `toMarketplaceItemListingRow`
fn told(row: &Row, base: Option<&Base>) -> Result<Value, Failed> {
    let column = |name: &str| row.get(name).ok_or_else(rows::unread);
    Ok(json!({
        "listing_id": column("listing_id")?,
        "catalog_catalog_item_id": column("catalog_catalog_item_id")?,
        "product_id": column("product_id")?,
        "item_title": column("item_title")?,
        "item_subtitle": column("item_subtitle")?,
        "selected_options": entries(column("selected_options")?, option),
        "product_summary": column("product_summary")?,
        "graded_card": graded(column("graded_card")?),
        "price_amount": column("price_amount")?,
        "price_currency_code": column("price_currency_code")?,
        "listing_stream_version": column("listing_stream_version")?,
        "shipping_allowance_percentage_bps": column("shipping_allowance_percentage_bps")?,
        "max_units_per_order": column("max_units_per_order")?,
        "max_units_per_day": column("max_units_per_day")?,
        "max_units_per_customer_account": column("max_units_per_customer_account")?,
        "status": column("status")?,
        "seller_display_name": column("seller_display_name")?,
        "visible_quantity": column("visible_quantity")?,
        "public_gallery": gallery(row, base)?,
    }))
}

/// A listing's photos where they are served from now. Without a place for them there are none.
fn gallery(row: &Row, base: Option<&Base>) -> Result<Vec<Value>, Failed> {
    let evidence = row.get("evidence").ok_or_else(rows::unread)?;
    let Some(base) = base else {
        return Ok(Vec::new());
    };
    let listing = text(row, "listing_id")?;
    let mut photos = photos::stored(evidence);
    for photo in &mut photos {
        photos::delivered(base, listing, photo)?;
    }
    let shown = current(&photos, |_, variant| variant.get("publicUrl").cloned());
    let mut shown = shown.map_err(|_| rows::unread())?;
    shown.retain(|image| {
        image["assets"]
            .as_array()
            .is_some_and(|assets| !assets.is_empty())
    });
    Ok(entries(&shown.into(), image))
}

/// `publicEntries`: each entry of a stored list that `copy` takes. The others are left out.
fn entries(list: &Value, copy: fn(&Row) -> Option<Value>) -> Vec<Value> {
    let list = list.as_array().into_iter().flatten();
    list.filter_map(|entry| copy(entry.as_object()?)).collect()
}

/// `publicText`
fn words(of: &Row, name: &str) -> Option<Value> {
    of.get(name).filter(|value| value.is_string()).cloned()
}

/// `publicNumber`
fn number(of: &Row, name: &str) -> Option<Value> {
    of.get(name).filter(|value| value.is_number()).cloned()
}

fn option(option: &Row) -> Option<Value> {
    Some(json!({
        "dimensionId": words(option, "dimensionId")?,
        "optionId": words(option, "optionId")?,
    }))
}

/// `copyGradedCard`: none without the company that graded the card and the grade it gave.
fn graded(card: &Value) -> Option<Value> {
    let card = card.as_object()?;
    let population = card.get("population").and_then(Value::as_object);
    let population = population.map(|population| {
        json!({
            "populationAtGrade": number(population, "populationAtGrade"),
            "populationHigher": number(population, "populationHigher"),
            "source": words(population, "source"),
            "asOf": words(population, "asOf"),
        })
    });
    Some(json!({
        "gradingCompany": words(card, "gradingCompany")?,
        "grade": words(card, "grade")?,
        "certificationNumber": words(card, "certificationNumber"),
        "population": population,
        "conditionDescriptors": crate::texts(card.get("conditionDescriptors")),
    }))
}

/// `copyPublicImage`
fn image(image: &Row) -> Option<Value> {
    Some(json!({
        "photoId": words(image, "photoId")?,
        "slotId": words(image, "slotId"),
        "viewKind": words(image, "viewKind"),
        "altText": words(image, "altText"),
        "sortOrder": number(image, "sortOrder")?,
        "assets": entries(image.get("assets")?, asset),
    }))
}

/// `copyPublicAsset`
fn asset(asset: &Row) -> Option<Value> {
    let density = number(asset, "density");
    let is_known = |density: &Value| matches!(density.as_f64(), Some(1.0 | 2.0));
    Some(json!({
        "role": words(asset, "role")?,
        "publicUrl": words(asset, "publicUrl")?,
        "width": number(asset, "width")?,
        "height": number(asset, "height")?,
        "density": density.filter(is_known),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::photos::tests::photo;

    fn row() -> Row {
        let mut shown = photo("pho_1");
        shown["originalFilename"] = "me-and-my-house.jpg".into();
        shown["assetSet"]["variants"][0]["height"] = json!(280);
        shown["assetSet"]["variants"][0]["density"] = json!(3);
        // No picture of this one is served.
        let mut hidden = photo("pho_2");
        hidden["assetSet"]["variants"] = json!([]);
        let mut removed = photo("pho_3");
        removed["status"] = "removed".into();
        let row = json!({
            "listing_id": "lst_1",
            "catalog_catalog_item_id": "cat_1",
            "product_id": "prd_1",
            "item_title": "Card",
            "item_subtitle": null,
            "selected_options": [
                { "dimensionId": "dim_1", "optionId": "opt_1", "note": "a" },
                { "dimensionId": "dim_2" },
                "opt_3",
            ],
            "product_summary": null,
            "graded_card": {
                "gradingCompany": "Company", "grade": "9", "certificationNumber": 12,
                "population": { "populationAtGrade": 3, "populationHigher": "1", "note": "a" },
                "conditionDescriptors": ["Sharp", 1], "note": "a",
            },
            "price_amount": "12.00",
            "price_currency_code": "USD",
            "listing_stream_version": 3,
            "shipping_allowance_percentage_bps": 500,
            "max_units_per_order": null,
            "max_units_per_day": null,
            "max_units_per_customer_account": 2,
            "status": "active",
            "evidence": [shown, hidden, removed],
            "seller_display_name": "Cards",
            "visible_quantity": 1,
            "account_id": "acc_1",
        });
        let Value::Object(row) = row else {
            unreachable!()
        };
        row
    }

    #[test]
    fn a_reader_is_told_what_is_named_and_nothing_else() {
        let base = Base::of("https://photos.example", false).unwrap();
        let told = told(&row(), Some(&base)).unwrap();
        let said = json!({
            "listing_id": "lst_1",
            "catalog_catalog_item_id": "cat_1",
            "product_id": "prd_1",
            "item_title": "Card",
            "item_subtitle": null,
            "selected_options": [{ "dimensionId": "dim_1", "optionId": "opt_1" }],
            "product_summary": null,
            "graded_card": {
                "gradingCompany": "Company", "grade": "9", "certificationNumber": null,
                "population": { "populationAtGrade": 3, "populationHigher": null, "source": null, "asOf": null },
                "conditionDescriptors": ["Sharp"],
            },
            "price_amount": "12.00",
            "price_currency_code": "USD",
            "listing_stream_version": 3,
            "shipping_allowance_percentage_bps": 500,
            "max_units_per_order": null,
            "max_units_per_day": null,
            "max_units_per_customer_account": 2,
            "status": "active",
            "seller_display_name": "Cards",
            "visible_quantity": 1,
            "public_gallery": [{
                "photoId": "pho_1", "slotId": "front", "viewKind": null, "altText": null, "sortOrder": 0,
                "assets": [{
                    "role": "thumbnail",
                    "publicUrl": "https://photos.example/marketplace/listings/lst_1/pho_1/thumbnail-ab12.webp",
                    "width": 200, "height": 280, "density": null,
                }],
            }],
        });
        assert_eq!(js::stringify(&told), js::stringify(&said));
        let without = super::told(&row(), None).unwrap();
        assert_eq!(without["public_gallery"], json!([]));
    }

    #[test]
    fn a_stored_picture_that_is_none_costs_only_itself() {
        let base = Base::of("https://photos.example", false).unwrap();
        let mut row = row();
        let whole = told(&row, Some(&base)).unwrap();
        for damaged in [json!(null), json!("x"), json!(1), json!([]), json!({})] {
            let mut evidence = json!([photo("pho_1"), photo("pho_4")]);
            let good = evidence[0]["assetSet"]["variants"][0].clone();
            evidence[0]["assetSet"]["variants"] = json!([damaged, good, damaged]);
            evidence[1]["assetSet"]["variants"] = json!([damaged]);
            evidence[0]["assetSet"]["variants"][1]["height"] = json!(280);
            row.insert("evidence".into(), evidence);
            assert_eq!(told(&row, Some(&base)).unwrap(), whole, "{damaged}");
        }
    }

    #[test]
    fn what_is_not_of_its_kind_is_left_out() {
        for card in [
            json!(null),
            json!([]),
            json!({ "gradingCompany": "Company", "grade": 9 }),
        ] {
            assert_eq!(graded(&card), None);
        }
        let card = graded(&json!({ "gradingCompany": "Company", "grade": "9", "population": [] }));
        assert_eq!(card.unwrap()["population"], Value::Null);
        assert_eq!(entries(&json!({}), option), [json!(null); 0]);
        let shown = json!({ "role": "thumbnail", "publicUrl": "https://a.example", "width": 1, "height": 1, "density": 2 });
        assert_eq!(asset(shown.as_object().unwrap()), Some(shown.clone()));
        for missing in ["role", "publicUrl", "width", "height"] {
            let mut shown = shown.clone();
            shown.as_object_mut().unwrap().remove(missing);
            assert_eq!(asset(shown.as_object().unwrap()), None, "{missing}");
        }
    }
}
