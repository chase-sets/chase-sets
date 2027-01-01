//! What a seller saves as a file: an example of an import, one of a record, and their own stock as an
//! import reads it. `import-batches/domain/csv.ts`, `listNativeInventoryExportItems` of
//! `inventory-items/read-model/queries.ts`, and the template of `ledger-route.ts`.

use crate::{Row, counted, distinct, text, uncached};
use chase_sets_api_mounts::{
    Answer, Bytes, Failed, File,
    csv::{self, Lines, Quotes, Style},
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, room::Most};
use chase_sets_projection_runner::js;
use serde_json::Value;

const TEMPLATE_NAME: &str = "chase-sets-native-inventory-template.csv";
const EXPORT_NAME: &str = "chase-sets-native-inventory-export.csv";
const LEDGER_NAME: &str = "inventory-ledger.csv";
pub const LEDGER: &str = "format,source,asOf,part,parts,records,kind,recordId,revision,sellerSku,location,game,form,language,currency,quantity,price,costStatus,totalCost,occurredAt\r\n\
    ledger-v1,example,2026-10-01T00:00:00Z,1,1,1,stock,stock-1,1,CARD-1,Main,Magic,Raw,English,USD,4,2.50,,,\r\n";

/// `csvCell` of `domain/csv.ts`
const STYLE: Style = Style {
    quotes: Quotes::Needed,
    guarded: &[],
};

pub const TEMPLATE: [&str; 13] = [
    "catalogItemId",
    "storageLocationId",
    "totalQuantity",
    "acquisitionOccurredAt",
    "option:form",
    "option:condition",
    "acquisitionCostAmount",
    "acquisitionCostCurrencyCode",
    "sellerSku",
    "listingPriceAmount",
    "listingPriceCurrencyCode",
    "listingQuantityCap",
    "rowNote",
];
/// How many columns come before those of the options, and how many after the cost.
const BEFORE: usize = 4;
const UNTOLD: usize = 5;

/// What the export says in place of an option that cannot be read.
pub const UNREADABLE: &str = "unreadable";
/// How many of the items with such options one log entry names.
pub const LOGGED: usize = 50;

/// How many items one statement reads, and one chunk of the file holds.
const PAGE: usize = 500;

/// How many bytes of ids one export may hold until its end: those of about 33,000 items. More of them at
/// once would keep the memory of all answers from others for as long as their callers take to read. The
/// different selections of options, which are read for their columns first, may be as many.
const HELD: Most = Most {
    usual: 1024 * 1024,
    ever: usize::MAX,
};

const PLACES: &str = "SELECT storage_location_id, name FROM inventory_storage_locations \
    WHERE account_id = $1 AND is_archived = false ORDER BY is_archived ASC, name ASC";

/// The items in the order of the file, one id to a line, and each selection of options where it first
/// comes. The pages keep to this order whatever changes meanwhile. Neither is put together, or sent, where
/// one of them has more than [`HELD`] bytes.
const STOCK: &str = "WITH item AS MATERIALIZED (\
        SELECT item_id, selected_options, ROW_NUMBER() OVER (ORDER BY updated_at DESC, item_id ASC) AS place \
        FROM inventory_items WHERE account_id = $1), \
    chosen AS MATERIALIZED (\
        SELECT selected_options, MIN(place) AS place FROM item GROUP BY selected_options), \
    size AS MATERIALIZED (SELECT \
        (SELECT COALESCE(SUM(octet_length(item_id) + 1), 0) FROM item) <= $2 \
        AND (SELECT COALESCE(SUM(octet_length(selected_options::text)), 0) FROM chosen) <= $2 AS fits) \
    SELECT fits, \
        CASE WHEN fits THEN (SELECT string_agg(item_id, E'\\n' ORDER BY place) FROM item) END AS ids, \
        CASE WHEN fits THEN (SELECT jsonb_agg(selected_options ORDER BY place) FROM chosen) END AS options \
    FROM size";

const ITEMS: &str = "SELECT item.item_id, item.catalog_catalog_item_id AS catalog_item_id, \
        item.storage_location_id, item.total_quantity, item.selected_options, \
        item.acquisition_cost_amount::text AS acquisition_cost_amount, item.acquisition_cost_currency_code \
    FROM unnest($2::text[]) WITH ORDINALITY AS asked (item_id, place) \
    INNER JOIN inventory_items AS item ON item.item_id = asked.item_id AND item.account_id = $1 \
    ORDER BY asked.place";

/// `GET /switching-tools/template.csv`
pub fn ledger() -> Answer {
    let file = File::whole(csv::MEDIA, LEDGER_NAME, LEDGER);
    uncached(Answer::file(file), "no-store")
}

/// `GET /import-batches/templates/native-csv`
pub async fn template(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let places = rows::all(db, PLACES, &[Bind::Text(account)]).await?;
    let mut lines = Lines::new(STYLE);
    lines.add(TEMPLATE);
    for place in &places {
        let note = format!("Example for {}", text(place, "name")?);
        let mut cells = [""; TEMPLATE.len()];
        cells[..6].copy_from_slice(&[
            "cat_example",
            text(place, "storage_location_id")?,
            "1",
            "",
            "Raw",
            "Near Mint",
        ]);
        cells[TEMPLATE.len() - 1] = &note;
        lines.add(cells);
    }
    let file = File::whole(csv::MEDIA, TEMPLATE_NAME, lines.into_bytes());
    Ok(Answer::file(file))
}

/// `GET /import-batches/exports/native-csv`
pub async fn export(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let held = i64::try_from(HELD.here()).unwrap_or(i64::MAX);
    let of = [Bind::Text(account), Bind::Whole(held)];
    let mut stock = rows::all(db, STOCK, &of).await?;
    let mut stock = stock.pop().ok_or_else(rows::unread)?;
    if stock["fits"] != true {
        return Ok(Answer::relayed());
    }
    let options = stock["options"].take();
    let from = Reading {
        db: db.clone(),
        account: account.to_owned(),
        columns: columns(options.as_array().into_iter().flatten()),
        ids: match stock["ids"].take() {
            Value::String(ids) => ids,
            _ => String::new(),
        },
        at: 0,
        unreadable: Unreadable::default(),
    };
    let holds = from.ids.len();
    let file = File::in_chunks(csv::MEDIA, EXPORT_NAME, from, Reading::page).await?;
    Ok(Answer::file(file.holding(holds)))
}

/// Where a page of the export begins.
struct Reading {
    db: Pool,
    account: String,
    /// The choices that have a column.
    columns: Vec<String>,
    ids: String,
    /// Where in `ids` the next page begins.
    at: usize,
    unreadable: Unreadable,
}

impl Reading {
    async fn page(mut self) -> Result<(Bytes, Option<Self>), Failed> {
        let mut lines = if self.at == 0 {
            let mut lines = Lines::new(STYLE);
            lines.add(headers(&self.columns));
            lines
        } else {
            Lines::more(STYLE)
        };
        let left = &self.ids[self.at..];
        let page: Vec<&str> = left.split_terminator('\n').take(PAGE).collect();
        if !page.is_empty() {
            let of = [Bind::Text(&self.account), Bind::Texts(&page)];
            let items = rows::all(&self.db, ITEMS, &of).await?;
            // The file would not say that it lacks one.
            if items.len() != page.len() {
                return Err(Failed("an item was removed during its export".into()));
            }
            for row in items {
                let unread = tell(&mut lines, &self.columns, &row)?;
                self.unreadable.add(text(&row, "item_id")?, unread);
            }
        }
        let read: usize = page.iter().map(|id| id.len() + 1).sum();
        self.at += read;
        if self.at < self.ids.len() {
            return Ok((lines.into_bytes(), Some(self)));
        }
        self.unreadable.log();
        Ok((lines.into_bytes(), None))
    }
}

/// The items with options that cannot be read.
#[derive(Default)]
struct Unreadable {
    items: usize,
    named: Vec<String>,
}

impl Unreadable {
    fn add(&mut self, item: &str, options: usize) {
        if options == 0 {
            return;
        }
        self.items += 1;
        if self.named.len() < LOGGED {
            self.named.push(format!("{item}: {options}"));
        }
    }

    fn log(&self) {
        if self.items > 0 {
            let (item_count, items) = (self.items, self.named.join(", "));
            tracing::warn!(item_count, items, "inventory.export.options-unreadable");
        }
    }
}

/// An option of an item: its choice and what was chosen.
type Chosen = (String, String);

/// `exportedOptions`: the options of an item, with those that cannot be read marked, under their choice
/// where it is known, and how many those are.
fn exported(stored: &Value) -> (Vec<Chosen>, usize) {
    let entries = match stored {
        Value::Array(entries) => entries.as_slice(),
        other => std::slice::from_ref(other),
    };
    let of = |entry: &Value, name| entry.get(name).and_then(Value::as_str).map(str::to_owned);
    let (mut options, mut unread) = (Vec::new(), Vec::new());
    for entry in entries {
        let is_told = |id: &String| !js::trim(id).is_empty();
        let choice = of(entry, "dimensionId");
        match (choice.clone().filter(is_told), of(entry, "optionId")) {
            (Some(choice), Some(option)) if is_told(&option) => options.push((choice, option)),
            _ => unread.push(choice),
        }
    }
    let count = unread.len();
    let told = options.len();
    for choice in unread {
        let is_new = |choice: &String| options[..told].iter().all(|(told, _)| told != choice);
        let known = choice.filter(|choice| is_column(choice) && is_new(choice));
        let choice = known.unwrap_or_else(|| UNREADABLE.to_owned());
        options.push((choice, UNREADABLE.to_owned()));
    }
    (options, count)
}

/// A choice the import can read back as a column of its own.
fn is_column(choice: &str) -> bool {
    let is_kept = |byte: u8| byte.is_ascii_alphanumeric() || b"_-".contains(&byte);
    !choice.is_empty() && choice.bytes().all(is_kept)
}

/// `nativeInventoryExportOptionColumns`
fn columns<'a>(selections: impl Iterator<Item = &'a Value>) -> Vec<String> {
    let chosen: Vec<Chosen> = selections.flat_map(|stored| exported(stored).0).collect();
    let choices = distinct(chosen.iter().map(|(choice, _)| js::trim(choice)));
    choices.into_iter().map(str::to_owned).collect()
}

fn headers(columns: &[String]) -> Vec<String> {
    let owned = |names: &[&str]| -> Vec<String> { names.iter().map(|&name| name.into()).collect() };
    let mut headers = owned(&TEMPLATE[..BEFORE]);
    headers.extend(columns.iter().map(|choice| format!("option:{choice}")));
    headers.extend(owned(&TEMPLATE[BEFORE + 2..]));
    headers
}

/// An item's line, and how many of its options cannot be read.
fn tell(lines: &mut Lines, columns: &[String], row: &Row) -> Result<usize, Failed> {
    let quantity = counted(Some(row), "total_quantity")?.to_string();
    let (options, unread) = exported(&row["selected_options"]);
    let has_column = |(choice, _): &Chosen| columns.iter().any(|it| it == js::trim(choice));
    if !options.iter().all(has_column) {
        return Err(Failed(
            "the options of an item changed during its export".into(),
        ));
    }
    let money = |column: &str| row[column].as_str().unwrap_or_default();
    let chosen = columns.iter().map(|column| {
        let mut options = options.iter().rev();
        let option = options.find(|(choice, _)| choice == column);
        option.map_or("", |(_, option)| option.as_str())
    });
    let mut cells = vec![
        text(row, "catalog_item_id")?,
        text(row, "storage_location_id")?,
        &quantity,
        "",
    ];
    cells.extend(chosen);
    cells.push(money("acquisition_cost_amount"));
    cells.push(money("acquisition_cost_currency_code"));
    cells.extend([""; UNTOLD]);
    lines.add(cells);
    Ok(unread)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn told(choice: &str, option: &str) -> Chosen {
        (choice.into(), option.into())
    }

    #[test]
    fn an_option_that_cannot_be_read_is_marked() {
        let option =
            |choice: &str, option: &str| json!({ "dimensionId": choice, "optionId": option });
        for (stored, options, unread) in [
            (json!([]), vec![], 0),
            (
                json!([option(" form ", "raw")]),
                vec![told(" form ", "raw")],
                0,
            ),
            (json!(null), vec![told(UNREADABLE, UNREADABLE)], 1),
            (json!("raw"), vec![told(UNREADABLE, UNREADABLE)], 1),
            (option("form", "raw"), vec![told("form", "raw")], 0),
            (
                json!([option("form", " "), option("condition", "nm"), { "dimensionId": "a b" }]),
                vec![
                    told("condition", "nm"),
                    told("form", UNREADABLE),
                    told(UNREADABLE, UNREADABLE),
                ],
                2,
            ),
            // A choice that is told already keeps what it has.
            (
                json!([{ "dimensionId": "form" }, option("form", "raw")]),
                vec![told("form", "raw"), told(UNREADABLE, UNREADABLE)],
                1,
            ),
        ] {
            assert_eq!(exported(&stored), (options, unread), "{stored}");
        }
    }

    #[test]
    fn a_choice_has_one_column_and_an_item_fills_those_it_has() {
        let selections = [
            json!([{ "dimensionId": "form", "optionId": "raw" }]),
            json!([{ "dimensionId": " condition ", "optionId": "nm" }, { "dimensionId": "form", "optionId": "x" }]),
        ];
        let columns = columns(selections.iter());
        assert_eq!(columns, ["form", "condition"]);
        let mut lines = Lines::new(STYLE);
        lines.add(headers(&columns));
        let row = |options: Value| {
            let row = json!({
                "item_id": "itm_1", "catalog_item_id": "cat_1", "storage_location_id": "loc_1",
                "total_quantity": 3, "selected_options": options,
                "acquisition_cost_amount": "1.50", "acquisition_cost_currency_code": "USD",
            });
            row.as_object().unwrap().clone()
        };
        for options in [
            selections[1].clone(),
            json!([{ "dimensionId": "form", "optionId": "a" }, { "dimensionId": "form", "optionId": "b,c" }]),
        ] {
            assert_eq!(tell(&mut lines, &columns, &row(options)), Ok(0));
        }
        let other = json!([{ "dimensionId": "other", "optionId": "a" }]);
        assert!(tell(&mut lines, &columns, &row(other)).is_err());
        // A name with spaces around it has a column that none of its options is found for.
        assert_eq!(
            String::from_utf8(lines.into_bytes().to_vec()).unwrap(),
            "catalogItemId,storageLocationId,totalQuantity,acquisitionOccurredAt,option:form,option:condition,\
            acquisitionCostAmount,acquisitionCostCurrencyCode,sellerSku,listingPriceAmount,\
            listingPriceCurrencyCode,listingQuantityCap,rowNote\n\
            cat_1,loc_1,3,,x,,1.50,USD,,,,,\n\
            cat_1,loc_1,3,,\"b,c\",,1.50,USD,,,,,"
        );
    }
}
