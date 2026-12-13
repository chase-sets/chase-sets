//! The account offer matches in the seller overlay. Selection belongs to the
//! fixed Discovery read model; ranking operates on those rows without writes.

use std::cmp::Ordering;

use serde_json::{Map, Value};

use crate::{SellerOverlayRead, projection::BoundSelect, seller_supply::normalize_options};

pub fn read_offer_matches<'a>(read: &SellerOverlayRead<'a>) -> BoundSelect<'a, 2> {
    BoundSelect::new(
        include_str!("sql/account_offer_matches.sql"),
        [read.account_id, read.catalog_item_id],
    )
}

pub struct AccountOfferMatchRow {
    pub fields: Map<String, Value>,
    /// A finite epoch key at the incumbent's millisecond precision.
    pub created_at_millis: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum InvalidOfferMatch {
    Field(&'static str),
}

struct RankKey<'a> {
    fulfillable: bool,
    currency: &'a str,
    cents: Option<u64>,
    quantity: i64,
    created_at_millis: i64,
    offer: &'a str,
}

impl<'a> RankKey<'a> {
    fn from_row(row: &'a AccountOfferMatchRow) -> Result<Self, InvalidOfferMatch> {
        let string = |name| {
            row.fields
                .get(name)
                .and_then(Value::as_str)
                .ok_or(InvalidOfferMatch::Field(name))
        };
        Ok(Self {
            fulfillable: row
                .fields
                .get("can_fulfill")
                .and_then(Value::as_bool)
                .ok_or(InvalidOfferMatch::Field("can_fulfill"))?,
            currency: string("price_currency_code")?,
            cents: money_cents(string("price_amount")?),
            quantity: row
                .fields
                .get("quantity_requested")
                .and_then(Value::as_i64)
                .ok_or(InvalidOfferMatch::Field("quantity_requested"))?,
            created_at_millis: row.created_at_millis,
            offer: string("offer_id")?,
        })
    }
}

/// Rank fulfillable rows first, then currency, valid price descending,
/// quantity descending, age ascending, and finally offer identity.
/// compare_text must implement the incumbent's runtime collation, not byte
/// order. Sorting is stable for rows with equal keys.
pub fn map_offer_matches(
    rows: Vec<AccountOfferMatchRow>,
    compare_text: impl Fn(&str, &str) -> Ordering,
) -> Result<Vec<Value>, InvalidOfferMatch> {
    let mut order = rows
        .iter()
        .enumerate()
        .map(|(index, row)| Ok((index, RankKey::from_row(row)?)))
        .collect::<Result<Vec<_>, _>>()?;
    order.sort_by(|(_, a), (_, b)| {
        b.fulfillable
            .cmp(&a.fulfillable)
            .then_with(|| compare_text(a.currency, b.currency))
            // Descending Option puts a missing/invalid price after a valid one.
            .then_with(|| b.cents.cmp(&a.cents))
            .then_with(|| b.quantity.cmp(&a.quantity))
            .then_with(|| a.created_at_millis.cmp(&b.created_at_millis))
            .then_with(|| compare_text(a.offer, b.offer))
    });
    let indices: Vec<_> = order.into_iter().map(|(index, _)| index).collect();
    let mut source: Vec<_> = rows.into_iter().map(|row| Some(row.fields)).collect();
    Ok(indices
        .into_iter()
        .map(|index| {
            let mut fields = normalize_options(source[index].take().expect("unique source index"));
            // The Discovery projection does not quote acceptance terms.
            fields.insert("acceptance_terms".into(), Value::Null);
            Value::Object(fields)
        })
        .collect())
}

fn money_cents(amount: &str) -> Option<u64> {
    const MAX_CENTS: u64 = 999_999_999_999;
    let text = amount.trim_matches(|c| {
        matches!(c,
            '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' |
            '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' |
            '\u{205f}' | '\u{3000}' | '\u{feff}'
        )
    });
    let (whole, fraction) = match text.split_once('.') {
        Some((whole, fraction)) if (1..=2).contains(&fraction.len()) => (whole, fraction),
        Some(_) => return None,
        None => (text, ""),
    };
    if whole.is_empty()
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let whole = whole.parse::<u64>().ok()?;
    let fraction = match fraction.len() {
        0 => 0,
        1 => fraction.parse::<u64>().ok()? * 10,
        _ => fraction.parse::<u64>().ok()?,
    };
    let cents = whole.checked_mul(100)?.checked_add(fraction)?;
    (cents <= MAX_CENTS).then_some(cents)
}
