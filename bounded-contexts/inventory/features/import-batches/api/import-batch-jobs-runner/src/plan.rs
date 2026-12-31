//! What a file's rows do to the stock a seller has of an item at one location:
//! which entry a row changes and by how much, and what the seller reads on a row
//! that cannot change any (domain/stock-plan.ts and domain/stock-refusals.ts, with
//! the part of `applyRowStock` in api/runtime.ts that needs no database).
use crate::{commit::made, snapshot::Mode};
use chase_sets_inventory_order_reservation_runner::stock::whole;
use chase_sets_projection_runner::Fact;
use std::{
    collections::{HashMap, HashSet},
    fmt::Display,
    sync::Arc,
};

/// The item, Product and location that a row stocks.
pub type Target = [String; 3];

/// These as a target, if all of them are named (`stockTargetKey`).
pub fn target(named: [Option<&str>; 3]) -> Option<Target> {
    let [item, product, location] =
        named.map(|id| id.filter(|id| !id.is_empty()).map(str::to_owned));
    Some([item?, product?, location?])
}

/// One of the seller's items of a Product at a location.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub item: String,
    pub total: i64,
    pub held: i64,
    /// Whether it was stocked with a certificate number, so that it is that card.
    pub card: bool,
}

/// A Replace row that is accepted or already imported.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Setting {
    pub id: String,
    pub number: i32,
    pub imported: bool,
    pub quantity: i64,
    /// Whether the file gave it a grader and certificate number, so that it is one
    /// card and no other row's.
    pub card: bool,
    /// Whether it still has that number, for the item it creates.
    pub certified: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Plan {
    /// `graded` takes over for graded cards of a file that has a place for their
    /// certificates.
    Refuse {
        message: String,
        graded: Option<String>,
    },
    /// The row's quantity becomes an entry of its own.
    Create,
    /// The stock already matches. A draft listing starts on this entry.
    Keep(Option<Entry>),
    /// Every one of these entries gets the row's quantity, and there are several only
    /// when it is 0. The first of `rows` to be imported does it for all of them.
    Set {
        entries: Arc<[Entry]>,
        rows: Arc<[String]>,
    },
}

/// `planReplaceStock`: what each row for one stock does to it, by the row's id. They
/// are compared with all of its entries together, as nothing kept from a file says
/// which of them a row means.
pub fn plan(file: &[Setting], stock: &[Entry]) -> HashMap<String, Plan> {
    let mut plans = HashMap::with_capacity(file.len());
    let mut rows: Vec<&Setting> = file.iter().collect();
    rows.sort_by_key(|row| row.number);
    let mut entries = stock.to_vec();
    // A card this file already gave an entry of its own, before the import stopped
    // and went on.
    rows.retain(|row| {
        let own = row.card.then(|| made(&row.id, "inv"));
        let own = own.and_then(|own| entries.iter().position(|entry| entry.item == own));
        let Some(own) = own else {
            return true;
        };
        let set = Plan::Set {
            entries: [entries.remove(own)].into(),
            rows: [row.id.clone()].into(),
        };
        plans.insert(row.id.clone(), set);
        false
    });
    if total(&entries) == wanted(&rows) {
        let kept = kept(&rows, &entries).into_iter().map(Plan::Keep);
        plans.extend(rows.iter().map(|row| row.id.clone()).zip(kept));
    } else {
        let all = together(&rows, file.len(), entries);
        plans.extend(rows.iter().map(|row| (row.id.clone(), all.clone())));
    }
    plans
}

fn wanted(rows: &[&Setting]) -> i128 {
    rows.iter().map(|row| i128::from(row.quantity)).sum()
}

fn total(entries: &[Entry]) -> i128 {
    entries.iter().map(|entry| i128::from(entry.total)).sum()
}

/// `keptEntries`: the entry each row's draft starts on, which is one that holds
/// exactly its quantity, or else the fullest.
fn kept(rows: &[&Setting], entries: &[Entry]) -> Vec<Option<Entry>> {
    let mut free: Vec<_> = entries.iter().collect();
    // The first of those that hold the most.
    let fullest = entries.iter().rev().max_by_key(|entry| entry.total);
    let kept = |row: &&Setting| {
        let same = free.iter().position(|entry| entry.total == row.quantity);
        same.map_or(fullest, |at| Some(free.remove(at))).cloned()
    };
    rows.iter().map(kept).collect()
}

/// What all of these rows do, where they do not add up to the stock. `file` is how
/// many rows the file has for it.
fn together(rows: &[&Setting], file: usize, mut entries: Vec<Entry>) -> Plan {
    let refuse = |message: String| Plan::Refuse {
        message,
        graded: None,
    };
    let set = |entries: Vec<Entry>| Plan::Set {
        entries: entries.into(),
        rows: rows.iter().map(|row| row.id.clone()).collect(),
    };
    let numbers: Vec<_> = rows.iter().map(|row| row.number).collect();
    let cards = rows.iter().filter(|row| row.card).count();
    let total = total(&entries);
    if wanted(rows) == 0 {
        // A row that names one card can't clear entries that hold more cards than
        // the file names.
        let fits = i128::try_from(rows.len()).is_ok_and(|rows| total <= rows);
        return if cards < rows.len() || fits {
            set(entries)
        } else if entries.len() > 1 {
            refuse(SEVERAL_ENTRIES.into())
        } else if rows.len() == 1 {
            refuse(ONE_CARD_OF_SEVERAL.into())
        } else {
            refuse(uncertain_cards(&numbers))
        };
    }
    if total == 0 {
        // A sold-out entry that kept no certificate can't take this card's, and its
        // listing shows another card.
        let own = entries.len() > 1 || file > 1 || rows.iter().take(1).any(|row| row.certified);
        if cards == rows.len() && own {
            return Plan::Create;
        }
        // Nothing is left to tell apart, so the newest entry takes the stock, unless
        // it is one named card's.
        let newest = entries.into_iter().rev().find(|entry| !entry.card);
        entries = newest.into_iter().collect();
    }
    if entries.len() > 1 {
        return refuse(SEVERAL_ENTRIES.into());
    }
    if rows.len() == 1 {
        return if entries.is_empty() {
            Plan::Create
        } else {
            set(entries)
        };
    }
    if cards > 0 {
        return refuse(if total > 0 {
            uncertain_cards(&numbers)
        } else {
            missing_certificate(&numbers)
        });
    }
    let imported = rows.iter().filter(|row| row.imported);
    let imported: Vec<_> = imported.map(|row| row.number).collect();
    if !imported.is_empty() {
        return refuse(already_set(&imported));
    }
    Plan::Refuse {
        message: repeated(&numbers),
        graded: Some(if total > 0 {
            uncertain_cards(&numbers)
        } else {
            graded_cards(&numbers)
        }),
    }
}

/// A row that its plan refuses, and the plan's words for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unclear {
    pub row: String,
    pub message: String,
    pub graded: Option<String>,
}

impl Unclear {
    /// The row and what its seller reads, given which rows are of graded cards.
    pub fn said(self, graded: &HashSet<String>) -> (String, String) {
        let own = self.graded.filter(|_| graded.contains(&self.row));
        (self.row, own.unwrap_or(self.message))
    }
}

/// The rows not imported yet that can't say how much stock to set, given a file's rows
/// by their numbers. The stocks are in the order the file first names them.
pub fn unclear(file: &[(Target, Setting)], stock: &HashMap<Target, Vec<Entry>>) -> Vec<Unclear> {
    let mut targets = Vec::new();
    let mut settings: HashMap<&Target, Vec<Setting>> = HashMap::new();
    for (target, setting) in file {
        let same = settings.entry(target).or_default();
        if same.is_empty() {
            targets.push(target);
        }
        same.push(setting.clone());
    }
    let mut unclear = Vec::new();
    for target in targets {
        let rows = &settings[target];
        let stock = stock.get(target).map(Vec::as_slice).unwrap_or_default();
        let mut plans = plan(rows, stock);
        for row in rows.iter().filter(|row| !row.imported) {
            if let Some(Plan::Refuse { message, graded }) = plans.remove(&row.id) {
                unclear.push(Unclear {
                    row: row.id.clone(),
                    message,
                    graded,
                });
            }
        }
    }
    unclear
}

/// The entry an Add row changes, or none for one that makes its own, or what the
/// seller reads where it can do neither.
pub fn add(entries: &[Entry], delta: i64, card: bool) -> Result<Option<&Entry>, String> {
    // A row that names one card never joins an entry, which could be another card's.
    if card && delta > 0 {
        return Ok(None);
    }
    let left = |entries: &[Entry]| {
        let available = |entry: &Entry| i128::from(entry.total) - i128::from(entry.held);
        entries.iter().map(available).sum::<i128>() + i128::from(delta)
    };
    let oldest = entries.get(..1).unwrap_or_default();
    if !oldest.is_empty() && left(oldest) < 0 && left(entries) >= 0 {
        return Err(SEVERAL_ENTRIES_TO_REDUCE.into());
    }
    match short(oldest, delta.into()) {
        Some(short) => Err(insufficient(Mode::Add, &short)),
        None => Ok(oldest.first()),
    }
}

/// Why entries can't change by as many as a row says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Short {
    BelowZero,
    /// How many are held.
    Held(i128),
    /// More than `MOST`.
    Above,
}

/// `MAX_STOCK_QUANTITY`: `inventory_items.total_quantity` holds no more.
pub const MOST: i64 = i32::MAX as i64;

impl Short {
    /// Why so many can't be left where so many are held. An item that already has more
    /// than the most can still be brought down.
    pub fn of(left: i128, held: i128, delta: i128) -> Option<Self> {
        match left {
            ..0 => Some(Self::BelowZero),
            _ if left < held => Some(Self::Held(held)),
            _ if delta > 0 && left > MOST.into() => Some(Self::Above),
            _ => None,
        }
    }
}

/// `requireStockForRow`: why these entries can't change by so many together, if they
/// can't.
pub fn short(entries: &[Entry], delta: i128) -> Option<Short> {
    let held: i128 = entries.iter().map(|entry| i128::from(entry.held)).sum();
    if delta == 0 {
        return None;
    }
    Short::of(total(entries) + delta, held, delta)
}

/// An item as its own events have it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Current {
    pub total: i64,
    /// Whether it has a certificate number, so that it is that card.
    pub card: bool,
}

/// `readCurrentStock`: what the seller's item is by its own events, or none for a
/// history that is not of one.
pub fn current(history: &[Fact], item: &str, account: &str) -> Option<Current> {
    let (mut own, mut card, mut total) = (false, false, 0_i64);
    for event in history {
        let data = &event.payload;
        match event.kind.as_str() {
            "inventory.item.created" => {
                own = data["itemId"] == item && data["accountId"] == account;
                card = !data["gradedCard"]["certificationNumber"].is_null();
                total = whole(&data["totalQuantity"])?;
            }
            "inventory.item.adjusted" => {
                total = total.checked_add(whole(&data["quantityDelta"])?)?;
            }
            "inventory.item.offline-sale-recorded" | "inventory.item.stock-authority-claimed" => {}
            _ => return None,
        }
    }
    own.then_some(Current { total, card })
}

const ONE_CARD_OF_SEVERAL: &str = "This row is one graded card, but your stock entry holds more than one. This row was not imported. Change the stock from the item's stock page.";
const SEVERAL_ENTRIES: &str = "You have more than one stock entry for this item at this location, and they don't add up to what this file says. This row was not imported. Change each entry from its stock page.";
const SEVERAL_ENTRIES_TO_REDUCE: &str = "You have more than one stock entry for this item at this location, and no single one has enough for this row to take away. This row was not imported. Change each entry from its stock page.";
pub const NOTHING_ADDED: &str = "This row was not imported, and nothing was added for it.";
pub const UNREADABLE: &str = "We can't read this item's stock history, so its stock can't change. This row was not imported. Contact support.";
const STOCK_CHANGED: &str =
    "Stock changed while this row was importing. It was not imported. Upload this row again.";
const TOO_MANY: &str = "This row takes away more than you have at this location. It was not imported. Check the quantity, then upload this row again.";

pub const ABOVE: &str = "This row would bring this item above 2,147,483,647, the most we can record. It was not imported. Check the quantity, then upload this row again.";

/// `insufficientStockMessage` and `stockLimitMessage`: what a row says when its item
/// can't change as the row says.
pub fn insufficient(mode: Mode, short: &Short) -> String {
    let (changed, change) = match mode {
        Mode::Replace => (STOCK_CHANGED, "Use a higher quantity"),
        Mode::Add => (TOO_MANY, "Take away fewer"),
    };
    let held = match short {
        Short::Held(held) => held,
        Short::BelowZero => return changed.into(),
        Short::Above => return ABOVE.into(),
    };
    let are = if *held == 1 { "is" } else { "are" };
    format!(
        "{held} of this item {are} held, for example for an order, so stock can't go below {held}. This row was not imported. {change}, or upload this row again when the hold ends."
    )
}

fn row_list(rows: &[i32]) -> String {
    const NAMED: usize = 5;
    let list = |rows: &[i32]| {
        let rows: Vec<_> = rows.iter().map(i32::to_string).collect();
        rows.join(", ")
    };
    let and = |named: &[i32], last: &dyn Display| format!("Rows {} and {last}", list(named));
    match rows {
        [row] => format!("Row {row}"),
        [named @ .., last] if rows.len() <= NAMED => and(named, last),
        _ => and(
            &rows[..NAMED.min(rows.len())],
            &format!("{} more", rows.len().saturating_sub(NAMED)),
        ),
    }
}

fn repeated(rows: &[i32]) -> String {
    let rows = row_list(rows);
    format!(
        "{rows} set the stock of the same item at the same location, so they can't be imported as they are. Put the total in one row, then upload that row again."
    )
}

fn already_set(rows: &[i32]) -> String {
    let rows = row_list(rows);
    format!(
        "{rows} already set the stock of this item at this location, so this row was not imported. If the stock is wrong, change it from the item's stock page."
    )
}

fn graded_cards(rows: &[i32]) -> String {
    let rows = row_list(rows);
    format!(
        "{rows} are for the same graded item at the same location, so they can't be imported as they are. Check that each row has a grader and a certificate number, then upload these rows again."
    )
}

fn missing_certificate(rows: &[i32]) -> String {
    let rows = row_list(rows);
    format!(
        "{rows} are for the same graded item at the same location, and not every row has a grader and a certificate number, so they can't be imported as they are. Give each card both, then upload these rows again."
    )
}

fn uncertain_cards(rows: &[i32]) -> String {
    let rows = row_list(rows);
    format!(
        "{rows} are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are. Change the stock from the item's stock page."
    )
}
