//! How long a seller's money is away between a sale and the next listing it pays for:
//! `turnaround/domain` and `turnaround/read-model/queries.ts`. The same facts in any order give the
//! same answer.

use crate::{Row, text};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use serde_json::{Value, json};
use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

const DAY: f64 = 86_400_000.0;

/// Times come as whole milliseconds, which is all a `Date` keeps of them.
macro_rules! millis {
    ($column:literal, $name:literal) => {
        concat!(
            "floor(extract(epoch FROM ",
            $column,
            ") * 1000)::bigint AS ",
            $name
        )
    };
}

const SALES: &str = concat!(
    "SELECT event_id, currency_code, gross_cents::text AS gross_cents, refused_quantity, \
        fee_cents::text AS fee_cents, ",
    millis!("sold_at", "sold_at"),
    " FROM inventory_turnaround_sales WHERE account_id = $1 ORDER BY event_id"
);
const RECEIPTS: &str = concat!(
    "SELECT entry.entry_id, entry.receipt_id, entry.corrects_entry_id, entry.item_id, entry.quantity, \
        entry.cost_status, entry.currency_code, entry.total_cents::text AS total_cents, entry.occurrence_source, ",
    millis!("entry.occurred_at", "occurred_at"),
    ", ",
    millis!("entry.recorded_at", "recorded_at"),
    " FROM inventory_turnaround_receipt_entries AS entry \
    JOIN inventory_turnaround_items AS item ON item.item_id = entry.item_id \
    WHERE item.account_id = $1 ORDER BY entry.entry_id"
);
const STATES: &str = concat!(
    "SELECT state.listing_id, state.stream_version, state.state, listing.item_id, ",
    millis!("state.at", "at"),
    " FROM inventory_turnaround_listing_states AS state \
    JOIN inventory_turnaround_listings AS listing ON listing.listing_id = state.listing_id \
    JOIN inventory_turnaround_items AS item \
        ON item.item_id = listing.item_id AND item.account_id = listing.account_id \
    WHERE listing.account_id = $1 ORDER BY state.listing_id, state.stream_version"
);

/// `String.prototype.localeCompare` of the API's Node release.
pub fn compared(left: &str, right: &str) -> Ordering {
    static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
        Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
            .expect("the collation is compiled in")
    });
    COLLATOR.compare(left, right)
}

/// Whole cents. No column holds more digits than fit.
type Cents = i128;

fn added(left: Cents, right: Cents) -> Result<Cents, Failed> {
    left.checked_add(right).ok_or_else(rows::unread)
}

fn number<T: std::str::FromStr>(row: &Row, column: &str) -> Result<Option<T>, Failed> {
    match &row[column] {
        Value::Null => Ok(None),
        Value::String(text) => text.parse().map(Some).map_err(|_| rows::unread()),
        _ => Err(rows::unread()),
    }
}

fn required<T: std::str::FromStr>(row: &Row, column: &str) -> Result<T, Failed> {
    number(row, column)?.ok_or_else(rows::unread)
}

fn known(row: &Row, column: &str) -> Option<String> {
    row[column].as_str().map(str::to_owned)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Fee {
    Netted,
    NotReported,
    NotAllocated,
}

/// A sale line with a price.
#[derive(Clone, Debug)]
struct Sale {
    id: String,
    currency: String,
    proceeds: Cents,
    fee: Fee,
    refused: i64,
    at: Option<i64>,
}

/// One entry of what a receipt cost. A correction names the entry it replaces.
#[derive(Clone, Debug)]
struct Entry {
    id: String,
    receipt: String,
    corrects: Option<String>,
    item: String,
    quantity: i64,
    is_actual: bool,
    currency: Option<String>,
    cents: Option<Cents>,
    at: Option<i64>,
    source: Option<String>,
    recorded_at: i64,
}

/// When a listing of an item began to be on sale, or stopped.
#[derive(Clone, Debug)]
struct State {
    listing: String,
    version: i64,
    is_active: bool,
    at: i64,
}

/// A receipt at what it is now known to have cost.
#[derive(Clone, Debug)]
struct Lot {
    id: String,
    currency: Option<String>,
    /// What was paid, where that is known and not estimated.
    paid: Option<Cents>,
    at: Option<i64>,
    source: Option<String>,
    published_at: Option<i64>,
}

/// `GET /turnaround`
pub async fn report(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let of = [Bind::Text(account)];
    let (mut sales, mut without_price) = (Vec::new(), 0);
    for row in rows::all(db, SALES, &of).await? {
        match sale(&row)? {
            Some(sale) => sales.push(sale),
            None => without_price += 1,
        }
    }
    let entries = rows::all(db, RECEIPTS, &of).await?;
    let entries = entries.iter().map(entry).collect::<Result<Vec<_>, _>>()?;
    let mut states: HashMap<String, Vec<State>> = HashMap::new();
    for row in rows::all(db, STATES, &of).await? {
        let of = states.entry(text(&row, "item_id")?.to_owned()).or_default();
        of.push(State {
            listing: text(&row, "listing_id")?.to_owned(),
            version: required(&row, "stream_version")?,
            is_active: row["state"] == "active",
            at: required(&row, "at")?,
        });
    }
    composed(account, &sales, without_price, &entries, states).map(Answer::ok)
}

/// None where the channel told no price.
fn sale(row: &Row) -> Result<Option<Sale>, Failed> {
    let gross: Option<Cents> = number(row, "gross_cents")?;
    let (Some(currency), Some(gross)) = (known(row, "currency_code"), gross) else {
        return Ok(None);
    };
    let refused = row["refused_quantity"].as_i64().ok_or_else(rows::unread)?;
    let fee: Option<Cents> = number(row, "fee_cents")?;
    // One fee is told for the whole line, so it cannot be split where some of it was refused.
    let (kind, fee) = match fee {
        None => (Fee::NotReported, 0),
        Some(fee) if refused == 0 => (Fee::Netted, fee),
        Some(_) => (Fee::NotAllocated, 0),
    };
    Ok(Some(Sale {
        id: text(row, "event_id")?.to_owned(),
        currency,
        proceeds: gross.checked_sub(fee).ok_or_else(rows::unread)?.max(0),
        fee: kind,
        refused,
        at: number(row, "sold_at")?,
    }))
}

fn entry(row: &Row) -> Result<Entry, Failed> {
    Ok(Entry {
        id: text(row, "entry_id")?.to_owned(),
        receipt: text(row, "receipt_id")?.to_owned(),
        corrects: known(row, "corrects_entry_id"),
        item: text(row, "item_id")?.to_owned(),
        quantity: row["quantity"].as_i64().ok_or_else(rows::unread)?,
        is_actual: row["cost_status"] == "actual",
        currency: known(row, "currency_code"),
        cents: number(row, "total_cents")?,
        at: number(row, "occurred_at")?,
        source: known(row, "occurrence_source"),
        recorded_at: required(row, "recorded_at")?,
    })
}

/// `composeTurnaround`
fn composed(
    account: &str,
    sales: &[Sale],
    without_price: i64,
    entries: &[Entry],
    states: HashMap<String, Vec<State>>,
) -> Result<Value, Failed> {
    let bought = current(entries)?.into_iter().map(|bought| {
        let (original, current) = (bought.original, &bought.current);
        let published = |from| {
            let states = bought.items.iter().filter_map(|item| states.get(*item));
            published_from(states.flatten().collect(), from)
        };
        Lot {
            id: original.receipt.clone(),
            currency: current.currency.clone(),
            paid: current
                .cents
                .filter(|_| current.is_actual)
                .map(|cents| cents.max(0)),
            // Stock is there from when it was acquired, whenever that was recorded.
            at: original.at,
            source: original.source.clone(),
            published_at: original.at.and_then(published),
        }
    });
    let lots: Vec<Lot> = bought.collect();
    let used = sales.iter().map(|sale| &sale.currency);
    let used = used.chain(lots.iter().filter_map(|lot| lot.currency.as_ref()));
    let mut currencies: Vec<String> = used.cloned().collect::<HashSet<_>>().into_iter().collect();
    js::sort(&mut currencies);
    let reports = currencies
        .iter()
        .map(|one| attributed(account, one, sales, &lots));
    let reports = reports.collect::<Result<Vec<_>, _>>()?;
    let is_usable = |lot: &&Lot| lot.paid.is_some() && lot.currency.is_some() && lot.at.is_some();
    Ok(json!({
        "accountId": account,
        "currencies": reports,
        "salesWithoutPrice": without_price,
        "lotsNotAttributable": lots.len() - lots.iter().filter(is_usable).count(),
    }))
}

/// The corrections of each entry, by its id.
type Corrections<'a> = HashMap<&'a str, Vec<&'a Entry>>;

/// Stock that was bought once.
struct Purchase<'a> {
    original: &'a Entry,
    /// What it is now known to have cost.
    current: Entry,
    /// All items it has been: a card that is corrected becomes another one.
    items: HashSet<&'a str>,
}

fn later(a: &Entry, b: &Entry) -> Ordering {
    a.recorded_at
        .cmp(&b.recorded_at)
        .then_with(|| compared(&a.id, &b.id))
}

/// `currentReceiptEntries`: each receipt's own entry, with what follows from its corrections.
fn current(entries: &[Entry]) -> Result<Vec<Purchase<'_>>, Failed> {
    let mut corrections = Corrections::new();
    for entry in entries {
        if let Some(corrected) = &entry.corrects {
            corrections.entry(corrected).or_default().push(entry);
        }
    }
    let originals = entries
        .iter()
        .filter(|entry| entry.corrects.is_none() && entry.id == entry.receipt);
    let mut originals: Vec<&Entry> = originals.collect();
    originals.sort_by(|a, b| compared(&a.id, &b.id));
    let bought = originals
        .into_iter()
        .map(|original| purchase(original, &corrections));
    bought.collect()
}

fn purchase<'a>(
    original: &'a Entry,
    corrections: &Corrections<'a>,
) -> Result<Purchase<'a>, Failed> {
    let of = |entry: &Entry| {
        let of = corrections.get(entry.id.as_str()).map(Vec::as_slice);
        of.unwrap_or_default().iter().copied()
    };
    // Each entry that follows from the original, and whether an item's entries begin with it.
    let (mut reached, mut at) = (vec![(original, true)], 0);
    let mut ids = HashSet::from([original.id.as_str()]);
    while let Some(&(entry, _)) = reached.get(at) {
        let next = of(entry)
            .filter(|next| ids.contains(next.receipt.as_str()) && !ids.contains(next.id.as_str()));
        let next: Vec<&Entry> = next.collect();
        ids.extend(next.iter().map(|next| next.id.as_str()));
        reached.extend(next.into_iter().map(|next| (next, next.item != entry.item)));
        at += 1;
    }
    let of = |entry: &Entry| of(entry).filter(|next| ids.contains(next.id.as_str()));

    // The last ones first, so that what became of a card is known where it left its item.
    let mut settled: HashMap<&str, Entry> = HashMap::new();
    for &(first, _) in reached.iter().rev().filter(|(_, begins)| *begins) {
        let (mut own, mut left, mut at) = (vec![first], Vec::new(), 0);
        while let Some(&entry) = own.get(at) {
            let (same, other): (Vec<_>, Vec<_>) =
                of(entry).partition(|next| next.item == first.item);
            own.extend(same);
            left.extend(other);
            at += 1;
        }
        let mut current = first;
        while let Some(next) = of(current)
            .filter(|next| next.item == first.item)
            .max_by(|a, b| later(a, b))
        {
            current = next;
        }
        left.sort_by(|a, b| later(a, b));
        let now = left
            .iter()
            .filter_map(|card| settled.remove(card.id.as_str()));
        let now: Vec<Entry> = now.collect();
        settled.insert(&first.id, with_corrected(current, &left, &now)?);
    }
    Ok(Purchase {
        original,
        current: settled
            .remove(original.id.as_str())
            .ok_or_else(rows::unread)?,
        items: reached
            .iter()
            .map(|(entry, _)| entry.item.as_str())
            .collect(),
    })
}

/// `withCorrected`: what each card that `left` costs `now` as its new item, and what the others keep of
/// the receipt. Known only where all of it was paid, in one currency.
fn with_corrected(receipt: &Entry, left: &[&Entry], now: &[Entry]) -> Result<Entry, Failed> {
    let Some(last) = now.last() else {
        return Ok(receipt.clone());
    };
    let others = receipt.quantity - left.iter().map(|card| card.quantity).sum::<i64>();
    let quantity = now.iter().map(|card| card.quantity).sum::<i64>() + others.max(0);
    let paid = |part: &Entry| {
        part.cents
            .filter(|_| part.is_actual && part.currency == last.currency)
    };
    let sum = |parts: &mut dyn Iterator<Item = &Entry>| {
        let mut sum = Some(0);
        for part in parts {
            sum = match (sum, paid(part)) {
                (Some(sum), Some(cents)) => Some(added(sum, cents)?),
                _ => None,
            };
        }
        Ok::<_, Failed>(sum)
    };
    let mut cents = sum(&mut now.iter())?;
    if others > 0 {
        let kept = (paid(receipt), sum(&mut left.iter().copied())?);
        cents = match (cents, kept) {
            (Some(cents), (Some(whole), Some(gone))) => {
                let kept = whole.checked_sub(gone).ok_or_else(rows::unread)?;
                Some(added(cents, kept.max(0))?)
            }
            _ => None,
        };
    }
    Ok(Entry {
        quantity,
        is_actual: cents.is_some(),
        cents,
        ..last.clone()
    })
}

/// `firstPublicationAtOrAfter`: when stock that is there `from` a time first was on sale.
fn published_from(mut states: Vec<&State>, from: i64) -> Option<i64> {
    states.sort_by(|a, b| {
        let at =
            a.at.cmp(&b.at)
                .then_with(|| compared(&a.listing, &b.listing));
        at.then(a.version.cmp(&b.version))
    });
    let mut active = HashSet::new();
    for state in states {
        if state.at > from {
            if !active.is_empty() {
                return Some(from);
            }
            if state.is_active {
                return Some(state.at);
            }
        } else if state.is_active {
            active.insert(&state.listing);
        } else {
            active.remove(&state.listing);
        }
    }
    (!active.is_empty()).then_some(from)
}

/// How long some of the money took from one step to the next.
struct Took {
    days: f64,
    cents: Cents,
}

fn took(from: i64, to: i64, cents: Cents) -> Option<Took> {
    let days = (to as f64 - from as f64) / DAY;
    (days >= 0.0).then_some(Took { days, cents })
}

/// `weightedMedian`: the fewest days in which half of the cents arrived.
fn median(mut all: Vec<Took>) -> Result<Value, Failed> {
    all.retain(|took| took.cents > 0);
    all.sort_by(|a, b| a.days.total_cmp(&b.days));
    let total = all.iter().try_fold(0, |sum, took| added(sum, took.cents))?;
    let (mut running, mut median) = (0, None);
    for took in &all {
        running += took.cents;
        median = Some(took.days);
        // At least half, said without a product that might not fit.
        if running >= total - running {
            break;
        }
    }
    Ok(json!({ "medianDays": median, "observations": all.len() }))
}

/// `attributeTurnaround`: the oldest proceeds pay for the next purchase, never for an earlier one.
fn attributed(
    account: &str,
    currency: &str,
    sales: &[Sale],
    lots: &[Lot],
) -> Result<Value, Failed> {
    let sales: Vec<&Sale> = sales
        .iter()
        .filter(|sale| sale.currency == currency)
        .collect();
    let lots = lots
        .iter()
        .filter(|lot| lot.currency.as_deref() == Some(currency));
    let lots: Vec<&Lot> = lots.collect();
    let mut untimed = sales.iter().filter(|sale| sale.at.is_none());
    let untimed = untimed.try_fold(0, |sum, sale| added(sum, sale.proceeds))?;
    let timed = sales
        .iter()
        .filter_map(|sale| Some((sale.at?, sale.id.as_str(), sale.proceeds)));
    let mut queue: Vec<(i64, &str, Cents)> = timed.collect();
    queue.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| compared(a.1, b.1)));
    let usable = lots
        .iter()
        .filter_map(|lot| Some((lot.at?, lot.paid?, *lot)));
    let mut usable: Vec<(i64, Cents, &Lot)> = usable.collect();
    usable.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| compared(&a.2.id, &b.2.id)));

    let (mut unpublished, mut published) = (0, 0);
    let (mut funded_lots, mut published_lots) = (0, 0);
    let [mut to_receipt, mut to_publication, mut end_to_end] = [const { Vec::new() }; 3];
    for (at, paid, lot) in &usable {
        let mut needed = *paid;
        for (sold_at, _, left) in &mut queue {
            if needed == 0 || *sold_at > *at {
                break;
            }
            let used = needed.min(*left);
            if used == 0 {
                continue;
            }
            *left -= used;
            needed -= used;
            to_receipt.extend(took(*sold_at, *at, used));
            let published_at = lot.published_at;
            end_to_end.extend(published_at.and_then(|published| took(*sold_at, published, used)));
        }
        let funded = paid - needed;
        if funded == 0 {
            continue;
        }
        funded_lots += 1;
        match lot.published_at {
            Some(published_at) => {
                published_lots += 1;
                published = added(published, funded)?;
                to_publication.extend(took(*at, published_at, funded));
            }
            None => unpublished = added(unpublished, funded)?,
        }
    }
    let waiting = queue
        .iter()
        .try_fold(0, |sum, (_, _, left)| added(sum, *left))?;
    let fees = |fee| sales.iter().filter(|sale| sale.fee == fee).count();
    let from = |source| {
        lots.iter()
            .filter(|lot| lot.source.as_deref() == Some(source))
            .count()
    };
    Ok(json!({
        "sellerAccountId": account,
        "currencyCode": currency,
        "waitingCents": waiting.to_string(),
        "inLotsUnpublishedCents": unpublished.to_string(),
        "publishedCents": published.to_string(),
        "untimedCents": untimed.to_string(),
        "sales": {
            "total": sales.len(),
            "withAmount": sales.len(),
            "timed": queue.len(),
            "feesKnown": fees(Fee::Netted),
            "feesNotReported": fees(Fee::NotReported),
            "feesNotAllocated": fees(Fee::NotAllocated),
            "refusedUnits": sales.iter().map(|sale| sale.refused).sum::<i64>(),
        },
        "lots": {
            "total": lots.len(),
            "usable": usable.len(),
            "sellerSupplied": from("seller-supplied"),
            "importSupplied": from("import-supplied"),
        },
        "publication": { "fundedLots": funded_lots, "publishedLots": published_lots },
        "hops": {
            "saleToReceipt": median(to_receipt)?,
            "receiptToPublication": median(to_publication)?,
            "saleToPublication": median(end_to_end)?,
        },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const A_DAY: i64 = 86_400_000;

    fn sold(id: &str, day: Option<i64>, proceeds: Cents) -> Sale {
        Sale {
            id: id.into(),
            currency: "USD".into(),
            proceeds,
            fee: Fee::Netted,
            refused: 0,
            at: day.map(|day| day * A_DAY),
        }
    }

    fn bought(id: &str, day: Option<i64>, cents: Cents) -> Entry {
        Entry {
            id: id.into(),
            receipt: id.into(),
            corrects: None,
            item: "inv_1".into(),
            quantity: 1,
            is_actual: true,
            currency: Some("USD".into()),
            cents: Some(cents),
            at: day.map(|day| day * A_DAY),
            source: Some("seller-supplied".into()),
            recorded_at: 0,
        }
    }

    fn state(listing: &str, day: i64, is_active: bool) -> State {
        State {
            listing: listing.into(),
            version: day + 1,
            is_active,
            at: day * A_DAY,
        }
    }

    #[test]
    fn stock_is_on_sale_from_when_it_is_there_or_its_first_listing_after() {
        let states = [
            state("a", 1, true),
            state("a", 3, false),
            state("b", 5, false),
            state("b", 7, true),
        ];
        for (from, published) in [
            (0, Some(1)),
            (1, Some(1)),
            (2, Some(2)),
            (3, Some(7)),
            (8, Some(8)),
        ] {
            let found = published_from(states.iter().collect(), from * A_DAY);
            assert_eq!(found, published.map(|day: i64| day * A_DAY), "{from}");
        }
        assert_eq!(
            published_from(states[..3].iter().collect(), 4 * A_DAY),
            None
        );
    }

    #[test]
    fn the_last_correction_that_follows_from_a_receipt_is_what_it_cost() {
        let corrected = |id: &str, of: &str, at: i64, cents| Entry {
            receipt: "r1".into(),
            corrects: Some(of.into()),
            recorded_at: at,
            ..bought(id, None, cents)
        };
        let entries = [
            corrected("c1", "r1", 5, 10),
            corrected("c2", "r1", 6, 20),
            corrected("c3", "c1", 9, 30),
            corrected("c4", "c2", 7, 40),
            Entry {
                receipt: "r2".into(),
                ..corrected("c5", "r1", 9, 60)
            },
            bought("r1", Some(1), 1),
            Entry {
                receipt: "other".into(),
                ..bought("r3", Some(1), 1)
            },
        ];
        assert_eq!(costs(&entries), [("r1", 1, Some(40))]);
    }

    /// What each purchase is now: its receipt, how many there are, and what was paid.
    fn costs(entries: &[Entry]) -> Vec<(&str, i64, Option<Cents>)> {
        let bought = current(entries).unwrap().into_iter().map(|bought| {
            let now = bought.current;
            assert_eq!(now.is_actual, now.cents.is_some());
            (bought.original.id.as_str(), now.quantity, now.cents)
        });
        bought.collect()
    }

    /// An entry of an item that goes on from another one: its receipt, and what it corrects.
    fn on(id: &str, of: (&str, &str), item: &str, at: i64, cents: Cents) -> Entry {
        Entry {
            receipt: of.0.into(),
            corrects: Some(of.1.into()),
            item: item.into(),
            recorded_at: at,
            ..bought(id, None, cents)
        }
    }

    fn many(quantity: i64, entry: Entry) -> Entry {
        Entry { quantity, ..entry }
    }

    #[test]
    fn a_card_that_became_another_item_costs_what_is_known_of_it_there() {
        let lot = [
            many(2, bought("r1", Some(1), 1_000)),
            on("r2", ("r1", "r1"), "inv_2", 5, 500),
            on("c2", ("r2", "r2"), "inv_2", 6, 600),
            on("r3", ("r2", "c2"), "inv_3", 7, 600),
            on("c3", ("r3", "r3"), "inv_3", 8, 700),
            on("x", ("other", "c3"), "inv_3", 9, 1),
        ];
        let reversed: Vec<Entry> = lot.iter().rev().cloned().collect();
        for entries in [&lot[..], &reversed] {
            assert_eq!(costs(entries), [("r1", 2, Some(1_200))]);
            let items = &current(entries).unwrap()[0].items;
            assert_eq!(items, &HashSet::from(["inv_1", "inv_2", "inv_3"]));
        }
        // One part that is not known, or is of another currency, leaves the whole unknown.
        for (at, change) in [(0, "cents"), (1, "cents"), (4, "cents"), (4, "currency")] {
            let mut entries = lot.to_vec();
            match change {
                "cents" => (entries[at].cents, entries[at].is_actual) = (None, false),
                _ => entries[at].currency = Some("EUR".into()),
            }
            let found = current(&entries).unwrap().remove(0).current;
            assert_eq!((found.quantity, found.cents), (2, None), "{at} {change}");
            assert_eq!(found.currency, entries[4].currency);
        }
        // What it cost before its last change says nothing.
        let mut entries = lot.to_vec();
        (entries[2].cents, entries[2].is_actual) = (None, false);
        assert_eq!(costs(&entries), [("r1", 2, Some(1_200))]);
    }

    #[test]
    fn a_later_change_of_the_receipt_is_for_the_cards_that_stayed() {
        for (quantity, paid, cost) in [(1, 1_000, 1_500), (2, 2_000, 1_700), (3, 2_000, 1_700)] {
            let entries = [
                many(quantity, bought("r1", Some(1), paid)),
                on("r2", ("r1", "r1"), "inv_2", 5, 1_000),
                many(quantity, on("c1", ("r1", "r1"), "inv_1", 6, 1_200)),
                on("c2", ("r2", "r2"), "inv_2", 7, 1_500),
            ];
            assert_eq!(costs(&entries), [("r1", quantity, Some(cost))]);
        }
        // The others keep nothing where the cards that left were worth more.
        let entries = [
            many(3, bought("r1", Some(1), 1_000)),
            on("r2", ("r1", "r1"), "inv_2", 5, 700),
            on("r3", ("r1", "r1"), "inv_3", 6, 400),
        ];
        assert_eq!(costs(&entries), [("r1", 3, Some(1_100))]);
        // All of them left, so nobody asks what the receipt says.
        let mut all = entries;
        all[0].quantity = 2;
        (all[0].cents, all[0].is_actual) = (None, false);
        assert_eq!(costs(&all), [("r1", 2, Some(1_100))]);
    }

    #[test]
    fn a_card_is_on_sale_from_the_first_listing_of_any_item_it_was() {
        let entries = [
            bought("r1", Some(2), 100),
            on("r2", ("r1", "r1"), "inv_2", 5, 100),
        ];
        let sales = [sold("s1", Some(1), 100)];
        let days = |first: Vec<State>, second: Vec<State>| -> Option<f64> {
            let states = [("inv_1".to_owned(), first), ("inv_2".to_owned(), second)];
            let told = composed("acc_1", &sales, 0, &entries, states.into()).unwrap();
            told["currencies"][0]["hops"]["receiptToPublication"]["medianDays"].as_f64()
        };
        assert_eq!(days(vec![], vec![state("b", 7, true)]), Some(5.0));
        assert_eq!(
            days(vec![state("a", 4, true)], vec![state("b", 7, true)]),
            Some(2.0)
        );
        let ended = vec![state("a", 1, true), state("a", 2, false)];
        assert_eq!(days(ended, vec![state("b", 7, true)]), Some(5.0));
        assert_eq!(days(vec![], vec![]), None);
    }

    #[test]
    fn the_oldest_proceeds_pay_for_the_next_purchase() {
        let sales = [
            sold("s2", Some(2), 300),
            sold("s1", Some(1), 100),
            sold("s3", Some(9), 50),
            sold("s4", None, 7),
        ];
        let entries = [
            bought("r1", Some(3), 250),
            bought("r0", Some(0), 90),
            bought("r2", Some(5), 500),
        ];
        let states = HashMap::from([(
            "inv_1".to_owned(),
            vec![state("a", 4, true), state("a", 5, false)],
        )]);
        let told = composed("acc_1", &sales, 1, &entries, states).unwrap();
        assert_eq!(
            (&told["salesWithoutPrice"], &told["lotsNotAttributable"]),
            (&json!(1), &json!(0))
        );
        let told = &told["currencies"][0];
        assert_eq!(
            js::stringify(told),
            concat!(
                r#"{"sellerAccountId":"acc_1","currencyCode":"USD","waitingCents":"50","inLotsUnpublishedCents":"150","#,
                r#""publishedCents":"250","untimedCents":"7","#,
                r#""sales":{"total":4,"withAmount":4,"timed":3,"feesKnown":4,"feesNotReported":0,"feesNotAllocated":0,"refusedUnits":0},"#,
                r#""lots":{"total":3,"usable":3,"sellerSupplied":3,"importSupplied":0},"publication":{"fundedLots":2,"publishedLots":1},"#,
                r#""hops":{"saleToReceipt":{"medianDays":2,"observations":3},"receiptToPublication":{"medianDays":1,"observations":1},"#,
                r#""saleToPublication":{"medianDays":2,"observations":2}}}"#
            )
        );
    }

    #[test]
    fn what_was_not_paid_or_not_dated_takes_no_proceeds() {
        let sales = [sold("s1", Some(1), 100)];
        let entries = [
            Entry {
                is_actual: false,
                ..bought("r1", Some(2), 10)
            },
            Entry {
                currency: None,
                ..bought("r2", Some(2), 10)
            },
            bought("r3", None, 10),
            Entry {
                cents: None,
                ..bought("r4", Some(2), 10)
            },
        ];
        let told = composed("acc_1", &sales, 0, &entries, HashMap::new()).unwrap();
        assert_eq!(told["lotsNotAttributable"], 4);
        assert_eq!(told["currencies"][0]["waitingCents"], "100");
        assert_eq!(told["currencies"][0]["lots"]["total"], 3);
        assert_eq!(
            told["currencies"][0]["hops"]["saleToReceipt"]["medianDays"],
            Value::Null
        );
    }

    #[test]
    fn a_fee_is_taken_off_only_where_it_is_for_all_that_sold() {
        let told = |fee: Value, refused: i64| {
            let row = json!({ "event_id": "e", "currency_code": "USD", "gross_cents": "100", "refused_quantity": refused, "fee_cents": fee, "sold_at": "5" });
            let sale = sale(row.as_object().unwrap()).unwrap().unwrap();
            (sale.fee, sale.proceeds)
        };
        assert_eq!(told(json!("30"), 0), (Fee::Netted, 70));
        assert_eq!(told(json!("130"), 0), (Fee::Netted, 0));
        assert_eq!(told(json!("30"), 1), (Fee::NotAllocated, 100));
        assert_eq!(told(Value::Null, 1), (Fee::NotReported, 100));
    }
}
