//! A cart as its owner may read it: `queries.ts` and the authority half of `runtime.ts` of the cart.
//!
//! An account reads its own cart, those it has claimed and the one its browser had before it signed
//! in. Which of the last two it may still read is decided from each cart's own events. The table of
//! claims only says where to look.

use crate::{
    Row, listed_options,
    readiness::{self, Chosen, Decisions, Line, Listing, Snapshot, Union, is_currency, price},
    text, whole,
};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{Pool, Stored, read_stream};
use chase_sets_projection_runner::js;
use http::{HeaderValue, header};
use serde_json::{Map, Value, json};

/// `CART_SELLER_OPTIONS_PER_LINE_LIMIT`
pub(crate) const MOST_LISTINGS: i64 = 25;

pub(crate) const CLAIMED: &str = "\
SELECT claim.source_owner_key
FROM checkout_cart_claims AS claim
WHERE claim.account_id = $1
ORDER BY claim.source_owner_key COLLATE \"C\" ASC";

pub(crate) const LINES: &str = "\
WITH requested_owners AS (
  SELECT candidate_owner.owner_id, MIN(candidate_owner.owner_precedence) AS owner_precedence
  FROM (
    SELECT $1::text AS owner_id, 0::integer AS owner_precedence
    UNION ALL
    SELECT authorized_claimed_owner.owner_id, 1::integer AS owner_precedence
    FROM unnest($4::text[]) AS authorized_claimed_owner(owner_id)
    UNION ALL
    SELECT $2::text AS owner_id, 2::integer AS owner_precedence
    WHERE $2::text IS NOT NULL
  ) AS candidate_owner
  GROUP BY candidate_owner.owner_id
),
ranked_lines AS (
  SELECT
    cart_line.*,
    requested_owner.owner_precedence,
    ROW_NUMBER() OVER (
      PARTITION BY cart_line.line_id
      ORDER BY
        requested_owner.owner_precedence ASC,
        cart_line.updated_at DESC,
        requested_owner.owner_id COLLATE \"C\" ASC
    ) AS owner_line_rank
  FROM requested_owners AS requested_owner
  INNER JOIN checkout_cart_line_pages AS cart_line
    ON cart_line.buyer_account_id = requested_owner.owner_id
),
winning_lines AS (
  SELECT
    ranked_line.*,
    CASE WHEN ranked_line.owner_precedence <= 1 THEN 0 ELSE 1 END AS owner_output_group
  FROM ranked_lines AS ranked_line
  WHERE ranked_line.owner_line_rank = 1
)
SELECT
  line.buyer_account_id,
  line.line_id,
  line.catalog_catalog_item_id,
  line.product_id,
  line.item_language_code,
  line.item_title,
  line.item_subtitle,
  CASE WHEN picture.catalog_item_id IS NULL THEN line.item_image_url ELSE picture.image_url END
    AS item_image_url,
  CASE WHEN picture.catalog_item_id IS NULL THEN line.item_image_srcset ELSE picture.asset_srcset END
    AS item_image_srcset,
  CASE WHEN picture.catalog_item_id IS NULL THEN line.item_image_loading_url ELSE picture.fallback_url END
    AS item_image_loading_url,
  CASE WHEN picture.catalog_item_id IS NULL THEN line.item_image_loading_alt ELSE picture.fallback_alt END
    AS item_image_loading_alt,
  CASE WHEN picture.catalog_item_id IS NULL THEN line.item_image_loading_srcset ELSE picture.fallback_srcset END
    AS item_image_loading_srcset,
  line.selected_options,
  line.product_summary,
  line.quantity,
  line.fulfillment_mode,
  line.locked_listing_id,
  line.selected_listing_id,
  line.selected_listing_seller_account_id,
  line.selected_listing_seller_display_name,
  line.selected_listing_seller_slug,
  line.selected_listing_price_amount::text AS selected_listing_price_amount,
  line.selected_listing_price_currency_code,
  line.selected_listing_stream_version,
  line.selected_listing_snapshot_source,
  line.selected_listing_snapshot_captured_at::text AS selected_listing_snapshot_captured_at,
  line.seller_preference_id,
  line.availability_state,
  opt.seller_options,
  line.created_at,
  line.updated_at
FROM winning_lines AS line
LEFT JOIN checkout_catalog_item_pictures AS picture
  ON picture.catalog_item_id = line.catalog_catalog_item_id
LEFT JOIN LATERAL (
  SELECT COALESCE(
    json_agg(
      json_build_object(
        'listing_id', o.listing_id,
        'seller_account_id', o.seller_account_id,
        'seller_slug', COALESCE(seller.slug, o.seller_slug),
        'seller_display_name', COALESCE(seller.display_name, o.seller_display_name),
        'seller_average_rating', COALESCE(seller.average_rating, o.seller_average_rating)::text,
        'seller_review_count', COALESCE(seller.rating_count, o.seller_review_count, 0),
        'price_amount', o.price_amount::text,
        'price_currency_code', o.price_currency_code,
        'listing_stream_version', o.listing_stream_version,
        'available_quantity', LEAST(
          o.listing_quantity_cap,
          GREATEST(
            COALESCE(o.supply_total_quantity, o.listing_quantity_cap) - COALESCE(o.active_held_quantity, 0),
            0
          )
        ),
        'product_summary', o.product_summary,
        'product_measure_snapshot', o.product_measure_snapshot
      )
      ORDER BY o.price_amount ASC, o.listing_id ASC
    ),
    '[]'::json
  ) AS seller_options
  FROM (
    SELECT
      option.listing_id,
      option.seller_account_id,
      option.seller_slug,
      option.seller_display_name,
      option.seller_average_rating,
      option.seller_review_count,
      option.price_amount,
      option.price_currency_code,
      option.listing_stream_version,
      option.listing_quantity_cap,
      option.supply_total_quantity,
      option.active_held_quantity,
      option.product_summary,
      option.product_measure_snapshot
    FROM checkout_marketplace_seller_options option
    LEFT JOIN checkout_seller_accounts option_seller
      ON option_seller.account_id = option.seller_account_id
    WHERE option.product_id = line.product_id
      AND option.status = 'active'
      AND COALESCE(option_seller.status, 'active') = 'active'
      AND option.price_currency_code IS NOT NULL
      AND option.listing_stream_version > 0
      AND option.at_capacity = false
      AND LEAST(
        option.listing_quantity_cap,
        GREATEST(
          COALESCE(option.supply_total_quantity, option.listing_quantity_cap) -
            COALESCE(option.active_held_quantity, 0),
          0
        )
      ) > 0
    ORDER BY option.price_amount ASC, option.listing_id ASC
    LIMIT $3
  ) o
  LEFT JOIN checkout_seller_accounts seller
    ON seller.account_id = o.seller_account_id
) opt ON true
ORDER BY line.owner_output_group ASC, line.updated_at DESC, line.line_id ASC";

/// Only an account has claims.
pub(crate) const ACCOUNT: &str = "acc_";
pub(crate) const STREAM: &str = "checkout.cart-";

/// The lines of a cart, and the cart before signing in that is among them.
struct Cart {
    lines: Vec<Row>,
    owner: String,
    presented: Option<String>,
}

impl Cart {
    /// `readAuthorizedCartLines`
    async fn read(db: &Pool, owner: &str, presented: Option<String>) -> Result<Self, Failed> {
        let (claimed, presented, is_readable) = if owner.starts_with(ACCOUNT) {
            let (claimed, presented) = sources(db, owner, presented).await?;
            (claimed, presented, true)
        } else {
            let is_readable = standing(db, owner, owner).await != Standing::Closed;
            (Vec::new(), None, is_readable)
        };
        // A cart that was claimed takes as long to refuse as an empty one to read.
        let lines = lines(db, owner, presented.as_deref(), &claimed).await?;
        Ok(Self {
            lines: if is_readable { lines } else { Vec::new() },
            owner: owner.to_owned(),
            presented,
        })
    }

    fn union(&self) -> Option<Union<'_>> {
        let presented = self.presented.as_deref()?;
        Some(Union {
            account: &self.owner,
            presented,
        })
    }

    fn judged(&self) -> Result<Vec<Line<'_>>, Failed> {
        self.lines.iter().map(line).collect()
    }
}

/// `resolveAuthorizedCartSource`: which carts an account may read besides its own, and whether the
/// one it presents is among them.
async fn sources(
    db: &Pool,
    account: &str,
    presented: Option<String>,
) -> Result<(Vec<String>, Option<String>), Failed> {
    let mut claimed = Vec::new();
    let mut is_open = false;
    let rows = all(db, CLAIMED, &[Bind::Text(account)]).await?;
    let mut has_claimed = false;
    for row in &rows {
        let cart = text(row, "source_owner_key")?;
        let standing = standing(db, cart, account).await;
        if standing == Standing::Claimed {
            claimed.push(cart.to_owned());
        }
        if presented.as_deref() == Some(cart) {
            has_claimed = true;
            is_open = standing != Standing::Closed;
        }
    }
    if let Some(cart) = presented.as_deref().filter(|_| !has_claimed) {
        is_open = standing(db, cart, account).await != Standing::Closed;
    }
    Ok((claimed, presented.filter(|_| is_open)))
}

/// How a cart stands to somebody who asks for it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Standing {
    /// Nobody has claimed it, so whoever knows its key may read it.
    Unclaimed,
    /// The one who asks has.
    Claimed,
    /// Another has, or its events cannot be read now.
    Closed,
}

/// `resolveCartSourceAuthority`
async fn standing(db: &Pool, cart: &str, asking: &str) -> Standing {
    let history = async {
        let mut db = db.session().await.ok()?;
        let stream = format!("{STREAM}{cart}");
        read_stream(&mut db, &stream, usize::MAX).await.ok()
    };
    match history.await.as_deref().and_then(claimant) {
        None => Standing::Closed,
        Some(None) => Standing::Unclaimed,
        Some(Some(account)) if account == asking => Standing::Claimed,
        Some(Some(_)) => Standing::Closed,
    }
}

/// Who has claimed a cart, from its whole history: `evolveCheckoutCart`, as far as that. None for a
/// history that cannot be read.
fn claimant(history: &[Stored]) -> Option<Option<&str>> {
    let mut claimant = None;
    let mut lines: Vec<&str> = Vec::new();
    for event in history {
        let data = event.payload.as_object()?;
        let line = || data.get("lineId").and_then(Value::as_str);
        match event.kind.as_str() {
            "checkout.cart.line-added" => {
                for name in PICTURE.into_iter().chain(LOCK) {
                    optional(data, name)?;
                }
                chosen(data)?;
                lines.push(line().unwrap_or_default());
            }
            "checkout.cart.line-fulfillment-set" => {
                if lines.contains(&line().unwrap_or_default()) {
                    chosen(data)?;
                }
            }
            "checkout.cart.line-removed" => {
                let removed = line().unwrap_or_default();
                lines.retain(|line| *line != removed);
            }
            "checkout.cart.checked-out" => lines.clear(),
            "checkout.cart.line-quantity-set" => {}
            "checkout.cart.claimed-by-account" => {
                claimant = Some(data.get("accountId")?.as_str()?);
            }
            _ => return None,
        }
    }
    Some(claimant)
}

const PICTURE: [&str; 4] = [
    "itemImageSrcSet",
    "itemImageLoadingUrl",
    "itemImageLoadingAlt",
    "itemImageLoadingSrcSet",
];
const LOCK: [&str; 2] = ["lockedListingId", "sellerPreferenceId"];

/// `normalizeOptionalText`, which takes a text or nothing. None for anything else.
fn optional<'a>(data: &'a Map<String, Value>, name: &str) -> Option<Option<&'a str>> {
    match data.get(name) {
        None | Some(Value::Null) => Some(None),
        Some(value) => {
            let text = js::trim(value.as_str()?);
            Some((!text.is_empty()).then_some(text))
        }
    }
}

/// `normalizeSelectedListingSnapshot`: None where it refuses what an event says of the Listing that
/// was chosen.
fn chosen(data: &Map<String, Value>) -> Option<()> {
    let said = match data.get("selectedListingSnapshot") {
        None | Some(Value::Null) => return Some(()),
        Some(said) => said.as_object()?,
    };
    let listing = optional(said, "listingId")??;
    if optional(data, "lockedListingId")? != Some(listing) {
        return None;
    }
    let amount = match optional(said, "priceAmount")? {
        Some(amount) => Some(cents(amount).filter(|cents| *cents > 0)?),
        None => None,
    };
    let currency = optional(said, "priceCurrencyCode")?.map(str::to_uppercase);
    if amount.is_some() != currency.is_some() || currency.is_some_and(|code| !is_currency(&code)) {
        return None;
    }
    let version = said.get("listingStreamVersion").and_then(Value::as_f64);
    if amount.is_some() && !version.is_some_and(|version| version > 0.0 && version.fract() == 0.0) {
        return None;
    }
    for name in ["sellerAccountId", "sellerDisplayName", "sellerSlug"] {
        optional(said, name)?;
    }
    // One that is named and empty is refused, and one that is not named has a usual name.
    let is_named = said.get("source").is_some_and(|source| !source.is_null());
    (!is_named || optional(said, "source")?.is_some()).then_some(())
}

/// `tryMoneyToCents`
fn cents(amount: &str) -> Option<i64> {
    chase_sets_api_mounts::money::cents(amount).filter(|_| !amount.starts_with('-'))
}

/// `resolveCartLines`
async fn lines(
    db: &Pool,
    owner: &str,
    presented: Option<&str>,
    claimed: &[String],
) -> Result<Vec<Row>, Failed> {
    let claimed: Vec<&str> = claimed.iter().map(String::as_str).collect();
    let binds = [
        Bind::Text(owner),
        Bind::Maybe(presented),
        Bind::Whole(MOST_LISTINGS),
        Bind::Texts(&claimed),
    ];
    let mut lines = all(db, LINES, &binds).await?;
    for line in &mut lines {
        mapped(line)?;
    }
    Ok(lines)
}

/// The columns of a line that are a text or nothing.
const TEXTS: [&str; 8] = [
    "selected_listing_id",
    "selected_listing_seller_account_id",
    "selected_listing_seller_display_name",
    "selected_listing_seller_slug",
    "selected_listing_price_amount",
    "selected_listing_price_currency_code",
    "selected_listing_snapshot_source",
    "selected_listing_snapshot_captured_at",
];

/// `mapCartLineRow`, without the key of the cart it is from: `toPublicCheckoutCartLine`.
fn mapped(line: &mut Row) -> Result<(), Failed> {
    line.shift_remove("buyer_account_id").ok_or_else(unread)?;
    if text(line, "fulfillment_mode")? != "locked-listing" {
        line.insert("fulfillment_mode".into(), "optimize".into());
    }
    if !["unavailable", "changed", "waiting-for-supply"]
        .contains(&text(line, "availability_state")?)
    {
        line.insert("availability_state".into(), "available".into());
    }
    for column in TEXTS {
        trim(line, column);
    }
    listed_options(line);
    let listings = line.get_mut("seller_options").ok_or_else(unread)?;
    *listings = match listings.take() {
        Value::Array(listings) => listings.into_iter().filter_map(listing).collect(),
        _ => json!([]),
    };
    Ok(())
}

/// `mapNullableText`
fn trim(row: &mut Row, column: &str) {
    if let Some(value) = row.get_mut(column)
        && let Some(text) = value.as_str()
    {
        let text = js::trim(text);
        *value = (!text.is_empty()).then_some(text).into();
    }
}

/// `mapSellerOption`: nothing for a Listing that nobody could buy from.
fn listing(mut listing: Value) -> Option<Value> {
    let row = listing.as_object_mut()?;
    for column in [
        "listing_id",
        "seller_account_id",
        "seller_slug",
        "seller_display_name",
        "seller_average_rating",
        "price_amount",
        "price_currency_code",
        "product_summary",
    ] {
        trim(row, column);
    }
    let currency = row.get("price_currency_code")?.as_str()?.to_uppercase();
    let more_than_none = |column: &str| row.get(column)?.as_i64().filter(|count| *count > 0);
    let is_whole = row.get("listing_id")?.is_string()
        && row.get("price_amount")?.is_string()
        && is_currency(&currency)
        && more_than_none("listing_stream_version").is_some()
        && more_than_none("available_quantity").is_some();
    if !is_whole {
        return None;
    }
    row.insert("price_currency_code".into(), currency.into());
    let measure = row.get_mut("product_measure_snapshot")?;
    if !(measure.is_object() || measure.is_array()) {
        *measure = Value::Null;
    }
    Some(listing)
}

fn maybe<'a>(row: &'a Row, column: &str) -> Option<&'a str> {
    row.get(column).and_then(Value::as_str)
}

/// A line as the rules of readiness take it.
fn line(row: &Row) -> Result<Line<'_>, Failed> {
    let of = |column: &str| row.get(column).ok_or_else(unread);
    let list = |column: &str| of(column)?.as_array().ok_or_else(unread);
    let listings = list("seller_options")?.iter().map(|listing| {
        let row = listing.as_object().ok_or_else(unread)?;
        let amount = text(row, "price_amount")?;
        Ok(Listing {
            id: text(row, "listing_id")?,
            seller: maybe(row, "seller_account_id"),
            seller_name: maybe(row, "seller_display_name"),
            amount,
            price: price(amount),
            currency: text(row, "price_currency_code")?,
            version: whole(row, "listing_stream_version")?,
            available: whole(row, "available_quantity")?,
            measure: row.get("product_measure_snapshot").ok_or_else(unread)?,
        })
    });
    Ok(Line {
        id: text(row, "line_id")?,
        item: text(row, "catalog_catalog_item_id")?,
        product: text(row, "product_id")?,
        title: text(row, "item_title")?,
        subtitle: of("item_subtitle")?,
        options: list("selected_options")?,
        summary: of("product_summary")?,
        quantity: whole(row, "quantity")?,
        mode: text(row, "fulfillment_mode")?,
        locked: maybe(row, "locked_listing_id"),
        preference: of("seller_preference_id")?,
        availability: text(row, "availability_state")?,
        chosen: Chosen {
            id: maybe(row, "selected_listing_id"),
            amount: maybe(row, "selected_listing_price_amount"),
            currency: maybe(row, "selected_listing_price_currency_code"),
            version: of("selected_listing_stream_version")?.as_i64(),
        },
        listings: listings.collect::<Result<_, Failed>>()?,
    })
}

fn told(cart: Cart) -> Result<Answer, Failed> {
    let lines = cart.judged()?;
    let count: i64 = lines.iter().map(|line| line.quantity).sum();
    let readiness = readiness::read(&lines, cart.union())?;
    Ok(Answer::ok(json!({
        "items": cart.lines,
        "count": count,
        "readiness": readiness,
    })))
}

/// The cart of an account, with the one its browser had before.
pub async fn account(
    db: &Pool,
    account: &str,
    presented: Option<String>,
) -> Result<Answer, Failed> {
    let mut answer = told(Cart::read(db, account, presented).await?)?;
    let kept_from_others = HeaderValue::from_static("private, no-store");
    answer
        .headers
        .push((header::CACHE_CONTROL, kept_from_others));
    Ok(answer)
}

/// The cart of nobody's account. One that is not named has nothing in it, and so has one that an
/// account has claimed.
pub async fn guest(db: &Pool, owner: Option<String>) -> Result<Answer, Failed> {
    let cart = match owner {
        Some(owner) => Cart::read(db, &owner, None).await?,
        None => Cart {
            lines: Vec::new(),
            owner: String::new(),
            presented: None,
        },
    };
    told(cart)
}

/// `createReadinessSnapshot`: whether a cart can be checked out as its buyer has decided.
pub async fn readiness(
    db: &Pool,
    owner: &str,
    presented: Option<String>,
    decisions: &Decisions,
) -> Result<Snapshot, Failed> {
    let cart = Cart::read(db, owner, presented).await?;
    readiness::snapshot(&cart.judged()?, decisions, cart.union())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn events(told: &[(&str, Value)]) -> Vec<Stored> {
        let stored = |(at, (kind, data)): (usize, &(&str, Value))| Stored {
            id: format!("evt_{at}"),
            version: at as i64 + 1,
            position: at as i64 + 1,
            kind: format!("checkout.cart.{kind}"),
            payload: data.clone(),
            metadata: json!({}),
            performed_by_user_id: String::new(),
            for_account_id: String::new(),
        };
        told.iter().enumerate().map(stored).collect()
    }

    #[test]
    fn a_cart_stays_with_who_claimed_it() {
        let added = ("line-added", json!({ "lineId": "cli_1" }));
        let claimed = ("claimed-by-account", json!({ "accountId": "acc_1" }));
        let out = ("checked-out", json!({}));
        for (told, claimant_of) in [
            (vec![], Some(None)),
            (vec![added.clone(), out.clone()], Some(None)),
            (vec![added, claimed, out], Some(Some("acc_1"))),
            (vec![("merged", json!({}))], None),
            (vec![("claimed-by-account", json!({}))], None),
        ] {
            assert_eq!(claimant(&events(&told)), claimant_of);
        }
    }

    /// The TypeScript cannot fold such an event, so it cannot say whose the cart is either.
    #[test]
    fn a_history_that_is_refused_says_nothing() {
        let whole = json!({ "listingId": "lst_1", "priceAmount": "3.5", "priceCurrencyCode": "usd",
            "listingStreamVersion": 2, "source": "web" });
        let with = |name: &str, value: Value| {
            let mut said = whole.clone();
            said[name] = value;
            said
        };
        let added = |said: Value| json!({ "lineId": "cli_1", "lockedListingId": " lst_1 ", "selectedListingSnapshot": said });
        for (said, is_told) in [
            (Value::Null, true),
            (whole.clone(), true),
            (json!({ "listingId": "lst_1" }), true),
            (with("source", Value::Null), true),
            (with("source", json!(" ")), false),
            (with("listingId", json!("lst_2")), false),
            (with("priceCurrencyCode", Value::Null), false),
            (with("priceCurrencyCode", json!("us")), false),
            (with("priceAmount", json!("0.00")), false),
            (with("priceAmount", json!("-1")), false),
            (with("priceAmount", json!("1.005")), false),
            (with("listingStreamVersion", json!(0)), false),
            (with("listingStreamVersion", Value::Null), false),
            (with("sellerSlug", json!(1)), false),
        ] {
            let history = events(&[("line-added", added(said.clone()))]);
            assert_eq!(claimant(&history).is_some(), is_told, "{said}");
            // The same for a line that is changed, unless there is no such line.
            let changed = ("line-fulfillment-set", added(said.clone()));
            let there = ("line-added", json!({ "lineId": "cli_1" }));
            let history = events(&[there, changed.clone()]);
            assert_eq!(claimant(&history).is_some(), is_told, "{said}");
            assert_eq!(claimant(&events(&[changed])), Some(None), "{said}");
        }
    }

    #[test]
    fn a_listing_nobody_can_buy_from_is_not_told() {
        let whole = json!({ "listing_id": " lst_1 ", "seller_account_id": " ", "seller_slug": null,
            "seller_display_name": "a", "seller_average_rating": null, "seller_review_count": 0,
            "price_amount": "3.00", "price_currency_code": "usd", "listing_stream_version": 1,
            "available_quantity": 2, "product_summary": "", "product_measure_snapshot": "none" });
        let told = listing(whole.clone()).unwrap();
        for (column, value) in [
            ("listing_id", json!("lst_1")),
            ("seller_account_id", Value::Null),
            ("price_currency_code", json!("USD")),
            ("product_summary", Value::Null),
            ("product_measure_snapshot", Value::Null),
        ] {
            assert_eq!(told[column], value, "{column}");
        }
        for (column, value) in [
            ("listing_id", json!(" ")),
            ("price_amount", json!("")),
            ("price_currency_code", json!("euro")),
            ("listing_stream_version", json!(0)),
            ("available_quantity", json!(0)),
        ] {
            let mut other = whole.clone();
            other[column] = value;
            assert_eq!(listing(other), None, "{column}");
        }
    }
}
