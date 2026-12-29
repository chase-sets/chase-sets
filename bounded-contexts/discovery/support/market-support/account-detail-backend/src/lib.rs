use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const ACCOUNT: &str = r#"SELECT
       account.account_id,
       account.seller_slug AS account_slug,
       account.seller_display_name AS account_display_name,
       account.status,
       account.created_at::text AS created_at,
       account.average_rating_as_seller::text AS average_rating_as_seller,
       COALESCE(account.review_count_as_seller, 0)::integer AS review_count_as_seller,
       COALESCE(account.rating_count_as_seller, 0)::integer AS rating_count_as_seller,
       COALESCE(account.rating_1_count_as_seller, 0)::integer AS rating_1_count_as_seller,
       COALESCE(account.rating_2_count_as_seller, 0)::integer AS rating_2_count_as_seller,
       COALESCE(account.rating_3_count_as_seller, 0)::integer AS rating_3_count_as_seller,
       COALESCE(account.rating_4_count_as_seller, 0)::integer AS rating_4_count_as_seller,
       COALESCE(account.rating_5_count_as_seller, 0)::integer AS rating_5_count_as_seller,
       account.average_rating_as_buyer::text AS average_rating_as_buyer,
       COALESCE(account.review_count_as_buyer, 0)::integer AS review_count_as_buyer,
       COALESCE(account.rating_count_as_buyer, 0)::integer AS rating_count_as_buyer,
       COALESCE(account.rating_1_count_as_buyer, 0)::integer AS rating_1_count_as_buyer,
       COALESCE(account.rating_2_count_as_buyer, 0)::integer AS rating_2_count_as_buyer,
       COALESCE(account.rating_3_count_as_buyer, 0)::integer AS rating_3_count_as_buyer,
       COALESCE(account.rating_4_count_as_buyer, 0)::integer AS rating_4_count_as_buyer,
       COALESCE(account.rating_5_count_as_buyer, 0)::integer AS rating_5_count_as_buyer,
       COALESCE(account.badges, '[]'::jsonb) AS badges,
       account.founder_number,
       account.updated_at::text AS updated_at
     FROM discovery_market_accounts AS account
     LEFT JOIN discovery_slug_redirects AS redirect
       ON redirect.entity_kind = 'account'
      AND redirect.slug = $1
     WHERE account.seller_slug = $1
        OR account.account_id = $1
        OR account.account_id = redirect.entity_id
        OR account.seller_slug = redirect.target_slug
     ORDER BY
       (account.seller_slug = $1) DESC,
       (account.account_id = $1) DESC
     LIMIT 1"#;

const LISTINGS: &str = r#"SELECT
         listing.*,
         item.slug AS catalog_item_slug,
         account.seller_slug,
         account.seller_display_name,
         account.seller_listing_availability_status,
         account.seller_listing_availability_reason_category,
         account.seller_listing_available_again_on::text AS seller_listing_available_again_on,
         account.seller_available_again_at::text AS seller_available_again_at,
         COALESCE(account.seller_at_capacity, false) AS seller_at_capacity,
         account.average_rating_as_seller::text AS seller_average_rating,
         COALESCE(account.rating_count_as_seller, 0)::integer AS seller_review_count,
         COALESCE(account.badges, '[]'::jsonb) AS seller_badges,
         account.founder_number AS seller_founder_number,
         NULL::jsonb AS google_shopping_structured_data_payload,
         (SELECT CASE WHEN printed.blueprint_id IN ('bpr_seed_pokemon_card_single', 'bpr_seed_magic_card_print', 'bpr_seed_one_piece_card_print', 'bpr_seed_lorcana_card_print', 'bpr_seed_yugioh_card_print') THEN nullif(btrim(jsonb_path_query_first(printed.field_filter_values, '$[*] ? (@.fieldId == "fld_seed_card_variant").valueLabel') #>> '{}'), '') END FROM discovery_search_items AS printed WHERE printed.catalog_item_id = listing.catalog_catalog_item_id) AS card_variant,
         concat_ws('~', (extract(epoch FROM listing.updated_at) * 1000000)::bigint,
           listing.price_currency_code, listing.price_amount, listing.listing_id) AS listing_cursor
       FROM discovery_market_accounts AS account
       CROSS JOIN LATERAL (
         SELECT
           listing.*,
           LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ) AS visible_quantity
         FROM discovery_market_listings AS listing
         WHERE listing.account_id = $1
           AND listing.status = 'active'
           AND account.status = 'active'
           AND listing.price_currency_code IS NOT NULL
           AND listing.listing_stream_version > 0
           AND account.seller_listing_availability_status = 'available'
           AND listing.product_measure_snapshot IS NOT NULL
           AND LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ) > 0{after}
         ORDER BY listing.updated_at DESC, listing.price_currency_code ASC NULLS LAST,
         listing.price_amount::numeric ASC, listing.listing_id ASC
         LIMIT 25
       ) AS listing
       LEFT JOIN discovery_item_detail_pages AS item
         ON item.catalog_item_id = listing.catalog_catalog_item_id
       WHERE account.account_id = $1
       ORDER BY listing.updated_at DESC, listing.price_currency_code ASC NULLS LAST,
         listing.price_amount::numeric ASC, listing.listing_id ASC"#;

// The Listings after a cursor, in the page order.
const LISTINGS_AFTER: &str = r#"
           AND listing.updated_at <= 'epoch'::timestamptz + $2::bigint * interval '1 microsecond'
           AND (
             listing.updated_at < 'epoch'::timestamptz + $2::bigint * interval '1 microsecond'
             OR (listing.price_currency_code, listing.price_amount::numeric, listing.listing_id)
               > ($3::text, $4::numeric, $5::text)
           )"#;

const LISTING_COUNT: &str = r#"SELECT {count} AS count
       FROM discovery_market_accounts AS account
       CROSS JOIN LATERAL (
         SELECT 1
         FROM discovery_market_listings AS listing
         WHERE listing.account_id = $1
           AND listing.status = 'active'
           AND account.status = 'active'
           AND listing.price_currency_code IS NOT NULL
           AND listing.listing_stream_version > 0
           AND account.seller_listing_availability_status = 'available'
           AND listing.product_measure_snapshot IS NOT NULL
           AND LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ) > 0{limit}
       ) AS visible
       WHERE account.account_id = $1"#;

/// The Listings one page of an account shows; the statement reads one more.
const LISTING_PAGE_SIZE: usize = 24;

const COUNT: &str = r#"SELECT COUNT(*) AS count
       FROM discovery_market_account_reviews AS review
       WHERE review.subject_account_id = $1
         AND review.status = 'active'
         AND review.revealed_at IS NOT NULL
         AND review.held = false{role}"#;

const REVIEWS: &str = r#"SELECT
         review.review_id,
         review.author_account_id,
         author.seller_display_name AS author_display_name,
         review.author_role,
         review.rating,
         review.feedback,
         review.scoring_disposition,
         review.submitted_at::text AS submitted_at,
         review.updated_at::text AS updated_at,
         CASE WHEN review.reply_status = 'active' THEN review.reply_feedback ELSE NULL END AS reply_feedback,
         review.reply_status,
         review.reply_submitted_at::text AS reply_submitted_at
       FROM discovery_market_account_reviews AS review
       LEFT JOIN discovery_market_accounts AS author
         ON author.account_id = review.author_account_id
       WHERE review.subject_account_id = $1
         AND review.status = 'active'
         AND review.revealed_at IS NOT NULL
         AND review.held = false{role}
       ORDER BY review.updated_at DESC, review.review_id DESC
       LIMIT ${limit} OFFSET ${offset}"#;

#[derive(Deserialize, Serialize)]
pub struct Account {
    account_id: String,
    account_slug: String,
    account_display_name: Option<String>,
    status: String,
    created_at: Option<String>,
    updated_at: String,
    founder_number: Option<i32>,
    badges: Value,
    average_rating_as_seller: Option<String>,
    review_count_as_seller: i32,
    rating_count_as_seller: i32,
    rating_1_count_as_seller: i32,
    rating_2_count_as_seller: i32,
    rating_3_count_as_seller: i32,
    rating_4_count_as_seller: i32,
    rating_5_count_as_seller: i32,
    average_rating_as_buyer: Option<String>,
    review_count_as_buyer: i32,
    rating_count_as_buyer: i32,
    rating_1_count_as_buyer: i32,
    rating_2_count_as_buyer: i32,
    rating_3_count_as_buyer: i32,
    rating_4_count_as_buyer: i32,
    rating_5_count_as_buyer: i32,
}

#[derive(Deserialize, Serialize)]
pub struct PublicListing {
    listing_id: String,
    listing_slug: String,
    product_slug: String,
    account_id: String,
    seller_slug: Option<String>,
    seller_display_name: Option<String>,
    seller_listing_availability_status: String,
    seller_listing_availability_reason_category: Option<String>,
    seller_listing_available_again_on: Option<String>,
    seller_available_again_at: Option<String>,
    seller_at_capacity: bool,
    seller_average_rating: Option<String>,
    seller_review_count: i32,
    seller_badges: Value,
    seller_founder_number: Option<i32>,
    google_shopping_structured_data_payload: Value,
    catalog_catalog_item_id: String,
    catalog_item_slug: Option<String>,
    product_id: String,
    item_title: Option<String>,
    item_subtitle: Option<String>,
    card_variant: Option<String>,
    selected_options: Value,
    product_summary: Option<String>,
    graded_card: Value,
    ship_from_code: Option<String>,
    price_amount: String,
    price_currency_code: Option<String>,
    listing_stream_version: i32,
    shipping_allowance_percentage_bps: i32,
    max_units_per_order: Option<i32>,
    max_units_per_day: Option<i32>,
    max_units_per_customer_account: Option<i32>,
    status: String,
    visible_quantity: i32,
    created_at: String,
    updated_at: String,
}

#[derive(Deserialize)]
pub struct ListingRow {
    #[serde(flatten)]
    listing: PublicListing,
    listing_cursor: String,
}

#[derive(Deserialize, Serialize)]
pub struct Review {
    review_id: String,
    author_account_id: String,
    author_display_name: Option<String>,
    author_role: String,
    rating: i32,
    feedback: Option<String>,
    scoring_disposition: String,
    submitted_at: Option<String>,
    updated_at: String,
    reply_feedback: Option<String>,
    reply_status: Option<String>,
    reply_submitted_at: Option<String>,
}

#[derive(Deserialize)]
pub struct Request {
    // The host supplies the already decoded path parameter and first query values.
    pub reference: String,
    pub role: Option<String>,
    pub limit: Option<String>,
    pub offset: Option<String>,
    pub listings_after: Option<String>,
    pub listing_count: Option<String>,
}

/// A page cursor's update time in microseconds, currency, price and Listing id; anything else is
/// no cursor and reads the first page.
fn listing_cursor(raw: Option<&str>) -> Option<[&str; 4]> {
    let digits = |s: &str, most: usize| {
        (1..=most).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
    };
    let mut parts = raw?.split('~');
    let cursor = [parts.next()?, parts.next()?, parts.next()?, parts.next()?];
    let [micros, currency, price, id] = cursor;
    let (whole, fraction) = price
        .split_once('.')
        .map_or((price, None), |(whole, fraction)| (whole, Some(fraction)));
    let valid = parts.next().is_none()
        && digits(micros, 16)
        && currency.len() == 3
        && currency.bytes().all(|b| b.is_ascii_uppercase())
        && digits(whole, 12)
        && fraction.is_none_or(|f| digits(f, 8))
        && (1..=200).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_:.-".contains(&b));
    valid.then_some(cursor)
}

fn radix_number(s: &str, bits: u32) -> Option<f64> {
    if s.is_empty() {
        return None;
    }
    let mut n = 0_u64;
    let mut len = 0_i32;
    let mut round = false;
    let mut sticky = false;
    for c in s.chars() {
        let digit = c.to_digit(1 << bits)?;
        for i in (0..bits).rev() {
            let bit = (digit >> i) & 1;
            if len == 0 && bit == 0 {
                continue;
            }
            len = len.saturating_add(1);
            match len {
                1..=53 => n = n * 2 + u64::from(bit),
                54 => round = bit != 0,
                _ => sticky |= bit != 0,
            }
        }
    }
    n += u64::from(round && (sticky || n & 1 != 0));
    Some(n as f64 * 2.0_f64.powi((len - 53).max(0)))
}

fn query_number(raw: Option<&str>, default: f64) -> f64 {
    let Some(s) = raw else { return default };
    let s = s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    match s.as_bytes() {
        [] => 0.0,
        [b'0', b'x' | b'X', ..] => radix_number(&s[2..], 4).unwrap_or(f64::NAN),
        [b'0', b'o' | b'O', ..] => radix_number(&s[2..], 3).unwrap_or(f64::NAN),
        [b'0', b'b' | b'B', ..] => radix_number(&s[2..], 1).unwrap_or(f64::NAN),
        _ if s == "Infinity" || s == "+Infinity" => f64::INFINITY,
        _ if s == "-Infinity" => f64::NEG_INFINITY,
        _ if s
            .bytes()
            .all(|b| b.is_ascii_digit() || b".+-eE".contains(&b)) =>
        {
            s.parse().unwrap_or(f64::NAN)
        }
        _ => f64::NAN,
    }
}

fn binding(n: f64) -> Value {
    if n.is_nan() {
        json!("NaN")
    } else if n == f64::INFINITY {
        json!("Infinity")
    } else {
        json!(n)
    }
}

#[derive(Serialize)]
pub struct Statement {
    sql: String,
    params: Vec<Value>,
}

impl Statement {
    pub fn sql(&self) -> &str {
        &self.sql
    }

    /// Texts, and the whole numbers of a page.
    pub fn params(&self) -> &[Value] {
        &self.params
    }
}

fn statement(sql: &str, params: Vec<Value>) -> Statement {
    Statement {
        sql: sql.to_owned(),
        params,
    }
}

impl Request {
    pub fn lookup(&self) -> Statement {
        statement(ACCOUNT, vec![json!(self.reference)])
    }

    pub fn followups(&self, account: Option<&Account>) -> Vec<Statement> {
        let Some(a) = account.filter(|a| a.status == "active") else {
            return vec![];
        };
        let mut params = vec![json!(a.account_id)];
        let role = match self.role.as_deref() {
            Some("seller") => Some("buyer"),
            Some("buyer") => Some("seller"),
            _ => None,
        };
        let clause = if let Some(role) = role {
            params.push(json!(role));
            "\n         AND review.author_role = $2"
        } else {
            ""
        };
        let count = statement(&COUNT.replace("{role}", clause), params.clone());
        let sql = REVIEWS
            .replace("{role}", clause)
            .replace("{limit}", &(params.len() + 1).to_string())
            .replace("{offset}", &(params.len() + 2).to_string());
        let limit = query_number(self.limit.as_deref(), 10.0);
        let offset = query_number(self.offset.as_deref(), 0.0);
        params.push(binding(limit.clamp(1.0, 100.0)));
        params.push(binding(if offset < 0.0 { 0.0 } else { offset }));
        let cursor = listing_cursor(self.listings_after.as_deref());
        let after = if cursor.is_some() { LISTINGS_AFTER } else { "" };
        let mut listing_params = vec![json!(a.account_id)];
        listing_params.extend(cursor.into_iter().flatten().map(|part| json!(part)));
        let (counted, limit) = match self.listing_count.as_deref() {
            Some("bounded") => ("NULLIF(COUNT(*), 1001)", "\n         LIMIT 1001"),
            _ => ("COUNT(*)", ""),
        };
        let listing_count = LISTING_COUNT
            .replace("{count}", counted)
            .replace("{limit}", limit);
        vec![
            statement(&LISTINGS.replace("{after}", after), listing_params),
            count,
            statement(&sql, params),
            statement(&listing_count, vec![json!(a.account_id)]),
        ]
    }
}

fn badges(value: &mut Value) {
    if let Value::Array(items) = value {
        items.retain(Value::is_string);
    } else {
        *value = json!([]);
    }
}

#[derive(Deserialize)]
pub struct Count {
    count: String,
}

#[derive(Deserialize)]
pub struct ListingCount {
    /// Null when a bounded count found more than its bound.
    count: Option<String>,
}

#[derive(Deserialize)]
pub struct Details {
    listings: Vec<ListingRow>,
    count: [Count; 1],
    reviews: Vec<Review>,
    listing_count: [ListingCount; 1],
}

pub fn response(account: Option<Account>, details: Option<Details>) -> Result<Value, &'static str> {
    let (status, body) = match (account, details) {
        (None, None) => (
            404,
            json!({"error":{"code":"not_found","message":"Account not found."}}),
        ),
        (Some(mut a), details) if (a.status == "active") == details.is_some() => {
            badges(&mut a.badges);
            let (mut rows, total, reviews, listed) = if let Some(d) = details {
                let [listed] = d.listing_count;
                (
                    d.listings,
                    d.count[0]
                        .count
                        .parse::<u64>()
                        .map_err(|_| "invalid review count")?,
                    d.reviews,
                    listed
                        .count
                        .map(|count| count.parse::<u64>())
                        .transpose()
                        .map_err(|_| "invalid listing count")?,
                )
            } else {
                (vec![], 0, vec![], Some(0))
            };
            let more = rows.len() > LISTING_PAGE_SIZE;
            rows.truncate(LISTING_PAGE_SIZE);
            let next = rows
                .last()
                .filter(|_| more)
                .map(|row| row.listing_cursor.clone());
            let mut listings: Vec<_> = rows.into_iter().map(|row| row.listing).collect();
            for l in &mut listings {
                badges(&mut l.seller_badges);
                if !l.selected_options.is_array() {
                    l.selected_options = json!([]);
                }
                // This query selects a literal SQL NULL rather than the listing feed.
                l.google_shopping_structured_data_payload = Value::Null;
            }
            let mut body = json!(a);
            body["active_listing_count"] = json!(listed);
            body["listings"] = json!(listings);
            body["next_listing_cursor"] = json!(next);
            body["reviews"] = json!({"items":reviews,"total":total});
            (200, body)
        }
        _ => return Err("follow-up rows do not match account status"),
    };
    Ok(json!({"status":status,"body":body,"contentType":"application/json","cacheControl":null}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pagination_uses_number_not_integer_prefix_parsing() {
        assert_eq!(query_number(Some(" 0x10 "), 0.0), 16.0);
        assert_eq!(query_number(Some("1.25"), 0.0), 1.25);
        assert_eq!(binding(query_number(Some("1oops"), 0.0)), json!("NaN"));
    }

    #[test]
    fn only_a_whole_cursor_places_the_listings_page() {
        let cursor = "1777593600000000~USD~2.00~lst_1";
        assert_eq!(
            listing_cursor(Some(cursor)),
            Some(["1777593600000000", "USD", "2.00", "lst_1"])
        );
        for bad in [
            "",
            "1777593600000000~USD~2.00",
            "1777593600000000~USD~2.00~",
            "1777593600000000~USD~2.00~lst_1~more",
            "17775936000000001~USD~2.00~lst_1",
            "-1~USD~2.00~lst_1",
            "1~usd~2.00~lst_1",
            "1~USD~2.~lst_1",
            "1~USD~1e3~lst_1",
            "1~USD~2.00~lst 1",
            "1~USD~2.00~lst_1\n",
        ] {
            assert_eq!(listing_cursor(Some(bad)), None, "{bad}");
        }
        assert_eq!(listing_cursor(None), None);
    }

    #[test]
    fn missing_account_needs_no_other_rows() {
        assert_eq!(response(None, None).unwrap()["status"], 404);
    }
}
