//! What a seller has in stock and not on sale, and what it could be listed at: `route.ts` and
//! `runtime.ts` of the unlisted stock.

use crate::{HELD, Row, counted, text};
use chase_sets_api_mounts::{
    Answer, Failed, Page, Query, coerce,
    rows::{self, Bind, whole},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::{Map, Value, json};

/// `unlistedStockViews`: what can have become of an item.
pub const VIEWS: [&str; 6] = [
    "ready",
    "needs-price",
    "left-out",
    "cannot-list",
    "listed",
    "not-listed",
];

/// The largest number JavaScript counts to one by one.
const SAFE: f64 = 9_007_199_254_740_991.0;

/// `viewSql`
const VIEW: &str = "CASE \
    WHEN item.outcome IS NOT NULL THEN item.outcome \
    WHEN item.blocked THEN 'cannot-list' \
    WHEN item.price_amount IS NOT NULL THEN 'ready' \
    WHEN item.price_basis = 'seller' THEN 'left-out' \
    ELSE 'needs-price' END";

/// `countUnlistedStock`
fn unlisted() -> String {
    format!(
        "SELECT COUNT(*)::integer AS items, \
         COALESCE(SUM(item.total_quantity - active_holds.held_quantity), 0)::integer AS units \
         FROM marketplace_supply_items AS item \
         INNER JOIN marketplace_supply_locations AS location \
         ON location.storage_location_id = item.storage_location_id {HELD} \
         WHERE item.account_id = $1 AND item.total_quantity - active_holds.held_quantity > 0 \
         AND NOT EXISTS ( \
         SELECT 1 FROM marketplace_listing_pages AS listing \
         WHERE listing.inventory_item_id = item.item_id AND listing.status <> 'withdrawn')"
    )
}

/// The review and what is in it, in one statement: the totals are those of the revision beside them.
fn review() -> String {
    format!(
        "SELECT review.status, review.revision, \
         to_char(review.priced_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS priced_at, \
         COALESCE(review.status = 'ready' AND review.priced_at <= now() - interval '24 hours', false) \
         AS prices_expired, \
         COALESCE(( \
         SELECT jsonb_agg(jsonb_build_object('view', tally.view, 'currencyCode', tally.currency_code, \
         'items', tally.items, 'units', tally.units, 'total', tally.total) \
         ORDER BY tally.view, tally.currency_code) \
         FROM ( \
         SELECT {VIEW} AS view, item.price_currency_code AS currency_code, COUNT(*)::integer AS items, \
         SUM(item.quantity)::integer AS units, \
         COALESCE(SUM(item.quantity * item.price_amount), 0)::text AS total \
         FROM marketplace_unlisted_stock_review_items AS item \
         WHERE item.account_id = review.account_id AND item.pricing_id = review.pricing_id \
         GROUP BY 1, 2 \
         ) AS tally), '[]'::jsonb) AS tallies \
         FROM marketplace_unlisted_stock_reviews AS review WHERE review.account_id = $1"
    )
}

fn items() -> String {
    format!(
        "SELECT item.inventory_item_id AS \"inventoryItemId\", item.item_title AS title, \
         item.item_subtitle AS subtitle, item.product_summary AS \"productSummary\", item.quantity, \
         item.price_amount::text AS \"priceAmount\", \
         item.price_currency_code AS \"priceCurrencyCode\", item.price_basis AS \"priceBasis\", \
         item.reason, item.listing_id AS \"listingId\" \
         FROM marketplace_unlisted_stock_review_items AS item \
         JOIN marketplace_unlisted_stock_reviews AS review \
         ON review.account_id = item.account_id AND review.pricing_id = item.pricing_id \
         WHERE item.account_id = $1 AND {VIEW} = $2 \
         ORDER BY item.item_title, item.product_summary, item.inventory_item_id LIMIT $3 OFFSET $4"
    )
}

/// `GET /account/unlisted-stock`
pub async fn summary(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let of = [Bind::Text(account)];
    let unlisted = rows::all(db, &unlisted(), &of).await?;
    let unlisted = unlisted.into_iter().next().ok_or_else(rows::unread)?;
    let review = rows::all(db, &review(), &of).await?;
    let review = review.first().map(told).transpose()?;
    Ok(Answer::ok(
        json!({ "unlisted": unlisted, "review": review }),
    ))
}

fn told(review: &Row) -> Result<Value, Failed> {
    let tallies = review.get("tallies").and_then(Value::as_array);
    let tallies = tallies
        .ok_or_else(rows::unread)?
        .iter()
        .map(Value::as_object);
    let tallies: Vec<&Row> = tallies.collect::<Option<_>>().ok_or_else(rows::unread)?;
    let mut views = Map::new();
    for view in VIEWS {
        let (mut items, mut units) = (0, 0);
        for tally in &tallies {
            if text(tally, "view")? == view {
                items += counted(Some(tally), "items")?;
                units += counted(Some(tally), "units")?;
            }
        }
        views.insert(view.to_owned(), json!({ "items": items, "units": units }));
    }
    let mut totals = Vec::new();
    for tally in &tallies {
        let currency = tally.get("currencyCode").and_then(Value::as_str);
        if let ("ready", Some(currency)) = (
            text(tally, "view")?,
            currency.filter(|code| !code.is_empty()),
        ) {
            totals.push(json!({ "amount": text(tally, "total")?, "currencyCode": currency }));
        }
    }
    Ok(json!({
        "status": review.get("status"),
        "revision": review.get("revision"),
        "pricedAt": review.get("priced_at"),
        "pricesExpired": review.get("prices_expired"),
        "views": views,
        "askingTotals": totals,
    }))
}

/// `GET /account/unlisted-stock/items`
pub async fn list(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    let Some((view, page)) = asked(query) else {
        // Its code is all it says.
        return Ok(Answer::error(
            StatusCode::BAD_REQUEST,
            "invalid-request",
            "invalid-request",
        ));
    };
    let binds = [
        Bind::Text(account),
        Bind::Text(view),
        Bind::Whole(page.limit),
        Bind::Whole(page.offset),
    ];
    let items = rows::all(db, &items(), &binds).await?;
    Ok(Answer::ok(json!({ "items": items })))
}

/// `unlistedStockPageSchema`, which takes the whole query and nothing it does not know.
fn asked(query: &Query) -> Option<(&'static str, Page)> {
    if query
        .names()
        .any(|name| !["view", "limit", "offset"].contains(&name))
    {
        return None;
    }
    let given = query.decoded("view").unwrap_or(VIEWS[0]);
    let view = VIEWS.into_iter().find(|view| *view == given)?;
    let number = |name, usual, most| {
        let number = query.decoded(name).map_or(usual, coerce::number_of);
        whole(number).filter(|_| number <= most)
    };
    let page = Page {
        limit: number("limit", 50.0, 200.0).filter(|limit| *limit > 0)?,
        offset: number("offset", 0.0, SAFE)?,
    };
    Some((view, page))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_projection_runner::js;

    #[test]
    fn a_page_is_asked_for_in_the_words_there_are() {
        let page = |view, limit, offset| Some((view, Page { limit, offset }));
        for (query, read) in [
            ("", page("ready", 50, 0)),
            ("view=listed&limit=200&offset=3", page("listed", 200, 3)),
            ("limit=0x10&offset=1e3", page("ready", 16, 1_000)),
            ("limit=%2050%20&offset=", page("ready", 50, 0)),
            ("offset=-0&limit=1&limit=0", page("ready", 1, 0)),
            (
                "offset=9007199254740991",
                page("ready", 50, 9_007_199_254_740_991),
            ),
            ("offset=9007199254740992", None),
            ("offset=-1", None),
            ("offset=Infinity", None),
            ("limit=", None),
            ("limit=0", None),
            ("limit=201", None),
            ("limit=1.5", None),
            ("limit=ten", None),
            ("view=", None),
            ("view=Ready", None),
            ("sort=price", None),
            ("limit=1&Limit=1", None),
        ] {
            assert_eq!(asked(&Query::parse(Some(query))), read, "{query}");
        }
    }

    #[test]
    fn what_is_in_a_review_is_counted_by_view_and_asked_for_by_currency() {
        let tally = |view: &str, currency: Value, items: i64, total: &str| json!({ "view": view, "currencyCode": currency, "items": items, "units": items * 2, "total": total });
        let review = json!({
            "status": "ready",
            "revision": 3,
            "priced_at": null,
            "prices_expired": false,
            "tallies": [
                tally("listed", json!("USD"), 7, "7.00"),
                tally("needs-price", Value::Null, 1, "0"),
                tally("ready", json!("EUR"), 2, "2.50"),
                tally("ready", json!("USD"), 3, "3.75"),
            ],
        });
        let told = told(review.as_object().unwrap()).unwrap();
        let none = json!({ "items": 0, "units": 0 });
        assert_eq!(
            js::stringify(&told),
            js::stringify(&json!({
                "status": "ready",
                "revision": 3,
                "pricedAt": null,
                "pricesExpired": false,
                "views": {
                    "ready": { "items": 5, "units": 10 },
                    "needs-price": { "items": 1, "units": 2 },
                    "left-out": none,
                    "cannot-list": none,
                    "listed": { "items": 7, "units": 14 },
                    "not-listed": none,
                },
                "askingTotals": [
                    { "amount": "2.50", "currencyCode": "EUR" },
                    { "amount": "3.75", "currencyCode": "USD" },
                ],
            }))
        );
    }
}
