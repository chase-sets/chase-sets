//! Offers as the read model has them: a buyer's own, one that anyone who may see offers reads, and those a
//! seller could fill. `queries.ts` and `response-shape.ts` of the offers.

use crate::{Row, counted, text};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_marketplace_offer_runner::matches::{
    MATCHES_SQL, OFFER_SQL, offer_match, submitted_offer,
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use std::{collections::HashSet, sync::LazyLock};

pub const OWN_MISSING: &str = "Submitted offer not found.";
pub const MISSING: &str = "Offer not found.";
pub const MATCH_MISSING: &str = "Offer match not found.";

/// `submittedOfferStatuses`, in the order their counts are told.
pub const STATUSES: [&str; 4] = ["submitted", "paused", "withdrawn", "accepted"];

const COUNTS: &str = "SELECT status, COUNT(*) AS count FROM marketplace_offer_pages \
    WHERE buyer_account_id = $1 GROUP BY status";

/// The columns of an offer that may be told, which are not where it is sent to.
static COLUMNS: LazyLock<&str> = LazyLock::new(|| {
    let (_, columns) = halves(OFFER_SQL, "SELECT ");
    halves(columns, ", COALESCE(availability").0
});

/// What the seller who accepted an offer is rated.
const RATING: &str = "seller.average_rating_as_seller::text AS accepted_seller_average_rating, \
    COALESCE(seller.rating_count_as_seller, 0)::integer AS accepted_seller_review_count \
    FROM marketplace_offer_pages AS offer \
    LEFT JOIN marketplace_account_pages AS seller ON seller.account_id = offer.accepted_seller_account_id";

/// An offer that is open, of a buyer who takes offers up now: `buyerVisibleOfferPredicateSql`.
static VISIBLE: LazyLock<&str> = LazyLock::new(|| {
    let (_, visible) = halves(
        MATCHES_SQL,
        "ON availability.account_id = seller_account.seller_account_id",
    );
    let (_, visible) = halves(visible, "WHERE ");
    halves(visible, "AND offer.buyer_account_id <>").0
});

/// Every offer the seller `$1` could fill. The runner looks for the sellers who could fill one offer, by
/// the same rule.
static MATCHES: LazyLock<String> = LazyLock::new(|| {
    let (_, columns) = halves(MATCHES_SQL, "seller_account.seller_account_id,");
    let (columns, rest) = halves(columns, "FROM seller_accounts AS seller_account");
    let (_, rest) = halves(rest, "ON offer.offer_id = $1");
    format!("SELECT {columns} FROM marketplace_offer_pages AS offer {rest}")
        .replace("seller_account.seller_account_id", "$1")
});

/// A statement of the runner's, before and after some of its words. A test sees that they are there.
fn halves<'a>(sql: &'a str, words: &str) -> (&'a str, &'a str) {
    let halves = sql.split_once(words);
    halves.unwrap_or_else(|| panic!("the runner's statement has no {words:?}"))
}

const FULFILLABLE: &str = "seller_offer.fill_source = 'listing' \
    AND seller_offer.seller_listing_availability_status = 'available' \
    AND seller_offer.managed_status IS NULL \
    AND seller_offer.seller_available_quantity >= seller_offer.quantity_requested";

/// `sellerMatchOrderSql`: what a listing could fill, best first, then what stock could.
const ORDER: &str = "(seller_offer.fill_source = 'inventory') ASC, \
    CASE WHEN seller_offer.fill_source = 'inventory' \
    THEN seller_offer.inventory_available_quantity >= seller_offer.quantity_requested END DESC NULLS LAST, \
    CASE WHEN seller_offer.fill_source = 'inventory' THEN seller_offer.price_amount::numeric END DESC NULLS LAST, \
    CASE WHEN seller_offer.fill_source = 'inventory' THEN seller_offer.created_at END ASC, \
    CASE WHEN seller_offer.fill_source = 'inventory' THEN seller_offer.offer_id END ASC, \
    (seller_offer.status = 'submitted' \
    AND seller_offer.seller_listing_availability_status = 'available' \
    AND seller_offer.managed_status IS NULL \
    AND seller_offer.seller_available_quantity >= seller_offer.quantity_requested) DESC, \
    seller_offer.offer_to_listing_price_bps DESC, \
    seller_offer.price_currency_code ASC, \
    seller_offer.price_amount::numeric DESC, \
    seller_offer.quantity_requested DESC, \
    seller_offer.created_at ASC, seller_offer.offer_id ASC";

/// The caller's own offers that `chosen` says.
fn own(chosen: &str) -> String {
    format!(
        "SELECT {}, COALESCE(availability.offers_status = 'unavailable', FALSE) AS offers_away, {RATING} \
         LEFT JOIN marketplace_seller_listing_availability_pages AS availability \
         ON availability.account_id = offer.buyer_account_id WHERE {chosen}",
        *COLUMNS
    )
}

/// `GET /account/offers/submitted`
pub async fn submitted(db: &Pool, buyer: &str, query: &Query) -> Result<Answer, Failed> {
    let page = match crate::asked(query, 50.0, 250.0) {
        Ok(page) => page,
        Err(refused) => return Ok(refused),
    };
    let asked = query.get("status");
    let status = asked.filter(|status| STATUSES.contains(status));
    let found = rows::all(db, COUNTS, &[Bind::Text(buyer)]).await?;
    let mut counts = STATUSES.map(|status| (status, 0));
    let mut total = 0;
    for row in &found {
        let count = counted(Some(row), "count")?;
        let own = text(row, "status")?;
        for (_, known) in counts.iter_mut().filter(|(status, _)| *status == own) {
            *known = count;
        }
        if status.is_none_or(|status| status == own) {
            total += count;
        }
    }
    let mut binds = vec![
        Bind::Text(buyer),
        Bind::Whole(page.limit),
        Bind::Whole(page.offset),
    ];
    let mut chosen = "offer.buyer_account_id = $1".to_owned();
    if let Some(status) = status {
        chosen += " AND offer.status = $4";
        binds.push(Bind::Text(status));
    }
    let sql = own(&format!(
        "{chosen} ORDER BY offer.updated_at DESC, offer.offer_id DESC LIMIT $2 OFFSET $3"
    ));
    let mut told = crate::page(
        all(rows::all(db, &sql, &binds).await?, submitted_offer)?,
        total,
    );
    let counts = counts.map(|(status, count)| (status.to_owned(), count.into()));
    told["statusCounts"] = Value::Object(counts.into_iter().collect());
    Ok(Answer::ok(told))
}

/// `GET /account/offers/submitted/{id}`
pub async fn submitted_one(db: &Pool, buyer: &str, id: &str) -> Result<Answer, Failed> {
    let sql = own("offer.offer_id = $1 AND offer.buyer_account_id = $2");
    one(db, &sql, id, Some(buyer), submitted_offer, OWN_MISSING).await
}

/// An offer of the account's own, or one it could fill where it may see its listings. Neither says whether its
/// buyer is away.
pub async fn of_party(
    db: &Pool,
    account: &str,
    id: &str,
    sees_listings: bool,
) -> Result<Option<Value>, Failed> {
    let sql = own("offer.offer_id = $1 AND offer.buyer_account_id = $2");
    let found = rows::all(db, &sql, &[Bind::Text(id), Bind::Text(account)]).await?;
    if let Some(mut offer) = all(found, submitted_offer)?.pop() {
        without_standing(&mut offer);
        return Ok(Some(offer));
    }
    if !sees_listings {
        return Ok(None);
    }
    let found = match_of(db, account, id).await?;
    Ok(found.map(told).transpose()?.map(Value::Object))
}

/// Whether its buyer is away is for the buyer's own pages.
pub fn without_standing(offer: &mut Value) {
    if let Some(offer) = offer.as_object_mut() {
        offer.shift_remove("offers_away");
    }
}

/// `GET /account/offers/public/{id}`: the offer of any buyer who takes offers up now, without whether the
/// buyer is away.
pub async fn public_one(db: &Pool, id: &str) -> Result<Answer, Failed> {
    let sql = format!(
        "SELECT {}, {RATING} \
         LEFT JOIN marketplace_account_pages AS buyer ON buyer.account_id = offer.buyer_account_id \
         WHERE offer.offer_id = $1 AND {}",
        *COLUMNS, *VISIBLE
    );
    one(db, &sql, id, None, submitted_offer, MISSING).await
}

/// `GET /account/offers/matches`
pub async fn matched(db: &Pool, seller: &str, query: &Query) -> Result<Answer, Failed> {
    let page = match crate::asked(query, 50.0, 250.0) {
        Ok(page) => page,
        Err(refused) => return Ok(refused),
    };
    let products = products(query.get("productIds").unwrap_or_default());
    let mut found = MATCHES.clone();
    let mut binds = vec![Bind::Text(seller)];
    if !products.is_empty() {
        found += " AND offer.product_id = ANY($2::text[])";
        binds.push(Bind::Texts(&products));
    }
    let chosen = match query.get("canFulfill") {
        Some("true") => FULFILLABLE,
        _ => "TRUE",
    };
    let from = format!("FROM ({found}) AS seller_offer WHERE {chosen}");
    let count = format!("SELECT COUNT(*) AS count {from}");
    let total = counted(rows::all(db, &count, &binds).await?.first(), "count")?;
    let sql = format!(
        "SELECT * {from} ORDER BY {ORDER} LIMIT ${} OFFSET ${}",
        binds.len() + 1,
        binds.len() + 2
    );
    binds.extend([Bind::Whole(page.limit), Bind::Whole(page.offset)]);
    let items = all(rows::all(db, &sql, &binds).await?, offer_match)?;
    Ok(Answer::ok(crate::page(items, total)))
}

/// `GET /account/offers/matches/{id}`
pub async fn matched_one(db: &Pool, seller: &str, id: &str) -> Result<Answer, Failed> {
    let id = match named(id, "offerId") {
        Ok(id) => id,
        Err(refused) => return Ok(refused),
    };
    let found = match_of(db, seller, id).await?;
    first(found.into_iter().collect(), offer_match, MATCH_MISSING)
}

/// What the seller could fill an offer with, as its row says: a listing before stock.
pub async fn match_of(db: &Pool, seller: &str, id: &str) -> Result<Option<Row>, Failed> {
    // The seller is `$1` there.
    let sql = format!("{} AND offer.offer_id = $2", *MATCHES);
    let found = rows::all(db, &sql, &[Bind::Text(seller), Bind::Text(id)]).await?;
    Ok(found.into_iter().next())
}

/// The same with one listing of the seller's, whoever made the offer: `getOfferMatchForListing`.
static MATCHED: LazyLock<[String; 2]> = LazyLock::new(|| {
    let (offers, listed) = halves(&MATCHES, "WHERE listing.account_id = $1");
    let (open, rest) = halves(listed, "AND NOT EXISTS (");
    let (away, rest) = halves(rest, "AND offer.buyer_account_id <> $1");
    let of = |away: &str| {
        format!(
            "{offers}WHERE listing.account_id = $1 AND listing.listing_id = $3{open}{away}{rest} \
             AND matched_listing.listing_id IS NOT NULL AND offer.offer_id = $2"
        )
    };
    [of(""), of(&format!("AND NOT EXISTS ({away}"))]
});

/// What one listing of the seller's could fill an offer with, as its row says. The offers of a buyer who is away
/// are left out where that is asked.
pub async fn match_for(
    db: &Pool,
    seller: &str,
    id: &str,
    listing: &str,
    is_present: bool,
) -> Result<Option<Row>, Failed> {
    let binds = [Bind::Text(seller), Bind::Text(id), Bind::Text(listing)];
    let found = rows::all(db, &MATCHED[usize::from(is_present)], &binds).await?;
    Ok(found.into_iter().next())
}

/// A match as its seller is told of it.
pub fn told(found: Row) -> Result<Row, Failed> {
    offer_match(found).map_err(|_| rows::unread())
}

/// The products a caller names, each once.
fn products(given: &str) -> Vec<&str> {
    let mut seen = HashSet::new();
    let named = given.split(',').map(js::trim);
    let named = named.filter(|product| !product.is_empty());
    named.filter(|product| seen.insert(*product)).collect()
}

/// An offer's identity as `parseTypedIdBoundary` takes it from the field called so.
pub fn named<'a>(id: &'a str, field: &str) -> Result<&'a str, Answer> {
    let id = js::trim(id);
    match id.starts_with("off_") {
        true => Ok(id),
        false => Err(Answer::error(
            StatusCode::BAD_REQUEST,
            "validation_failed",
            &format!("{field} must start with off_."),
        )),
    }
}

/// How the runner tells a row, or that it is none it knows.
type Told = fn(Row) -> Result<Row, chase_sets_marketplace_offer_runner::Stop>;

async fn one(
    db: &Pool,
    sql: &str,
    id: &str,
    buyer: Option<&str>,
    told: Told,
    missing: &str,
) -> Result<Answer, Failed> {
    let id = match named(id, "offerId") {
        Ok(id) => id,
        Err(refused) => return Ok(refused),
    };
    let mut binds = vec![Bind::Text(id)];
    binds.extend(buyer.map(Bind::Text));
    first(rows::all(db, sql, &binds).await?, told, missing)
}

fn first(found: Vec<Row>, told: Told, missing: &str) -> Result<Answer, Failed> {
    Ok(match all(found, told)?.into_iter().next() {
        Some(offer) => Answer::ok(offer),
        None => Answer::error(StatusCode::NOT_FOUND, "not_found", missing),
    })
}

fn all(found: Vec<Row>, told: Told) -> Result<Vec<Value>, Failed> {
    let told = found.into_iter().map(|row| match told(row) {
        Ok(offer) => Ok(json!(offer)),
        Err(_) => Err(rows::unread()),
    });
    told.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn where_an_offer_is_sent_to_is_not_read() {
        assert!(COLUMNS.starts_with("offer.offer_id, offer.buyer_account_id, "));
        assert!(COLUMNS.ends_with(", offer.created_at, offer.updated_at"));
        for sql in [own("TRUE"), MATCHES.clone()] {
            assert!(!sql.contains("offer.*"), "{sql}");
            assert!(!sql.contains("shipping_destination"), "{sql}");
        }
    }

    #[test]
    fn a_seller_is_matched_by_the_rule_of_the_runner() {
        let words = |sql: &str| sql.split_whitespace().collect::<Vec<_>>().join(" ");
        let sql = words(&MATCHES);
        assert!(sql.starts_with("SELECT offer.offer_id, "), "{sql}");
        assert_eq!(
            sql.matches("FROM marketplace_offer_pages AS offer").count(),
            1
        );
        assert!(!sql.contains("seller_accounts"), "{sql}");
        assert!(!sql.contains("$2"), "{sql}");
        for part in [
            "listing.account_id = $1",
            "inventory_item.account_id = $1",
            "seller_offer_decline.seller_account_id = $1",
            "availability.account_id = $1",
            "offer.buyer_account_id <> $1",
        ] {
            assert_eq!(sql.matches(part).count(), 1, "{part}");
        }
        // More may be asked of the offer after it.
        assert!(sql.ends_with("AND seller_offer_decline.offer_id IS NULL"));
        let (_, chosen) = sql
            .rsplit_once(" WHERE offer.status = 'submitted' AND ")
            .unwrap();
        let (mut depth, mut plain) = (0, String::new());
        for letter in chosen.chars() {
            match letter {
                '(' => depth += 1,
                ')' => depth -= 1,
                letter if depth == 0 => plain.push(letter),
                _ => {}
            }
        }
        assert!(!plain.contains(" OR "), "{plain}");
    }

    /// `sellerExactListingJoinSql`, with the seller and the listing put in.
    #[test]
    fn one_listing_is_matched_by_the_rule_of_the_incumbent() {
        let words = |sql: &str| sql.split_whitespace().collect::<Vec<_>>().join(" ");
        let queries = include_str!("../../../../offers/read-model/queries.ts");
        let (_, exact) = queries
            .split_once("function sellerExactListingJoinSql(")
            .unwrap();
        let (_, exact) = exact.split_once("INNER JOIN LATERAL (").unwrap();
        let (exact, _) = exact.split_once("LIMIT 1").unwrap();
        let exact = words(exact)
            .replace("${sellerAccountSql}", "$1")
            .replace("${listingIdSql}", "$3");
        assert!(!exact.contains("${"), "{exact}");
        let open = "offer.status = 'submitted' AND offer.price_currency_code IS NOT NULL \
                    AND offer.last_stream_version > 0 AND buyer.status = 'active'";
        let away = " AND NOT EXISTS ( SELECT 1 FROM marketplace_seller_listing_availability_pages \
                    AS buyer_availability WHERE buyer_availability.account_id = offer.buyer_account_id \
                    AND buyer_availability.offers_status = 'unavailable' )";
        for (sql, away) in MATCHED.iter().zip(["", away]) {
            let sql = words(sql);
            let (_, listed) = sql.split_once("LEFT JOIN LATERAL ( ").unwrap();
            let (listed, _) = listed.split_once(" ORDER BY").unwrap();
            assert_eq!(listed, exact);
            // Whose offer it is is the acceptance's to ask.
            let chosen = format!(
                " WHERE {open}{away} AND (matched_listing.listing_id IS NOT NULL \
                 OR matched_inventory.inventory_item_id IS NOT NULL) \
                 AND seller_offer_decline.offer_id IS NULL \
                 AND matched_listing.listing_id IS NOT NULL AND offer.offer_id = $2"
            );
            assert!(sql.ends_with(&chosen), "{sql}");
        }
    }

    #[test]
    fn an_offer_is_open_to_all_by_the_rule_of_the_runner() {
        let visible = VISIBLE.trim();
        assert!(
            visible.starts_with("offer.status = 'submitted'"),
            "{visible}"
        );
        assert!(visible.contains("AND buyer.status = 'active'"), "{visible}");
        assert!(visible.ends_with(')'), "{visible}");
        assert!(!visible.contains("seller_account"), "{visible}");
    }

    #[test]
    fn a_product_is_asked_for_once() {
        assert_eq!(products(""), [""; 0]);
        assert_eq!(products(" , ,"), [""; 0]);
        assert_eq!(products("b, a ,b,,a"), ["b", "a"]);
    }

    #[test]
    fn an_offer_is_named_by_its_kind() {
        assert_eq!(named(" off_1 ", "offerId"), Ok("off_1"));
        assert_eq!(named("off_", "offerId"), Ok("off_"));
        for id in ["", "lst_1", "OFF_1", "off-1"] {
            let refused = named(id, "offerIds[3]").unwrap_err();
            let words = "offerIds[3] must start with off_.";
            assert_eq!(refused.body["error"]["message"], words, "{id}");
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{id}");
            assert_eq!(refused.body["error"]["code"], "validation_failed", "{id}");
        }
    }
}
