//! A seller's own record as a file: `parseLedger` of `import-batches/domain/ledger.ts`, over the table
//! `parseImportCsvWithHeaders` of `csv.ts` reads and the rows of `live-export.ts`.
//!
//! A record is told apart from another by the digest of its JSON, so its fields are in the order the
//! TypeScript writes them.

use crate::{
    digest,
    receipt_cost::{Cost, unsigned},
};
use chase_sets_api_mounts::money;
use chase_sets_projection_runner::{js, time};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use unicode_normalization::char::is_combining_mark;

/// `ledgerHeader`
pub const COLUMNS: &str = "format,source,asOf,part,parts,records,kind,recordId,revision,sellerSku,location,game,form,language,currency,quantity,price,costStatus,totalCost,occurredAt";
/// `tcgplayerLiveExportHeader`
pub const EXPORTED: [&str; 16] = [
    "TCGplayer Id",
    "Product Line",
    "Set Name",
    "Product Name",
    "Title",
    "Number",
    "Rarity",
    "Condition",
    "TCG Market Price",
    "TCG Direct Low",
    "TCG Low Price With Shipping",
    "TCG Low Price",
    "Total Quantity",
    "Add to Quantity",
    "TCG Marketplace Price",
    "Photo URL",
];
/// What a seller with a store of their own has besides. Neither or both.
const OF_A_STORE: [&str; 2] = ["My Store Reserve Quantity", "My Store Price"];
/// `tcgplayerFilePrefix`
pub const FILE: &str = "tcgplayer/";

const KINDS: [&str; 4] = ["stock", "receipt", "pending", "order"];
/// How many bytes and rows a part of a record may have, and how many rows another marketplace's file.
const MOST_BYTES: usize = 1_048_576;
const MOST_ROWS: usize = 1000;
const MOST_EXPORTED: usize = 50_000;
const MOST_PARTS: i64 = 100;
const MOST: i64 = i32::MAX as i64;
/// How many characters a name may have, and what another marketplace says of a card in UTF-16.
const LONGEST: usize = 80;
const LONGEST_EXPORTED: usize = 256;
const LONGEST_ID: usize = 32;
/// `Number.MAX_SAFE_INTEGER`
const SAFE: i64 = 9_007_199_254_740_991;

/// Why a file is no record, and the row it is about: `LedgerInputError`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Refusal {
    pub row: usize,
    pub reason: &'static str,
}

const fn refusal(row: usize, reason: &'static str) -> Refusal {
    Refusal { row, reason }
}

/// A file that is no table, or an empty one.
const UNREAD: Refusal = refusal(1, "header");

/// Which part of which record a file is.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub source: String,
    /// None of another marketplace's file, which does not say.
    pub as_of: Option<String>,
    pub part: i64,
    pub parts: i64,
    pub records: i64,
}

/// A row of the seller's own record.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    kind: String,
    id: String,
    revision: i64,
    sku: String,
    location: String,
    game: String,
    form: String,
    language: String,
    currency: String,
    quantity: i64,
    price: Option<String>,
    cost: Option<Value>,
    occurred_at: Option<String>,
}

/// A row of another marketplace's file.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Exported {
    kind: &'static str,
    id: String,
    sku: String,
    revision: i64,
    quantity: i64,
    currency: &'static str,
    price: Option<String>,
    source_card: SourceCard,
    game: String,
    form: String,
    language: &'static str,
    location: &'static str,
    cost: Option<Value>,
    occurred_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
struct SourceCard {
    title: String,
    printing: String,
    condition: String,
    pending: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Record {
    Entry(Entry),
    Exported(Exported),
}

impl Record {
    pub fn kind(&self) -> &str {
        match self {
            Self::Entry(entry) => &entry.kind,
            Self::Exported(exported) => exported.kind,
        }
    }

    pub fn id(&self) -> &str {
        match self {
            Self::Entry(entry) => &entry.id,
            Self::Exported(exported) => &exported.id,
        }
    }
}

/// `LedgerChunk`
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Chunk {
    pub run: Run,
    pub records: Vec<Record>,
}

/// `JSON.stringify` of what has no number but whole ones.
pub fn written(value: &impl Serialize) -> String {
    serde_json::to_string(value).expect("a record has no key that is not text")
}

struct Line {
    /// Counted from the header, without the empty ones.
    row: usize,
    cells: Vec<String>,
}

struct Table {
    headers: Vec<String>,
    lines: Vec<Line>,
}

/// `parseRecords`: the cells of each line. None where the quotes do not close.
fn cells(text: &str) -> Option<Vec<Vec<String>>> {
    let (mut records, mut record, mut cell) = (Vec::new(), Vec::new(), String::new());
    let (mut is_quoted, mut is_closed) = (false, false);
    let mut chars = text.chars().peekable();
    while let Some(char) = chars.next() {
        match char {
            '"' if is_quoted && chars.next_if_eq(&'"').is_some() => cell.push('"'),
            '"' => {
                if !is_quoted && (!cell.is_empty() || is_closed) {
                    return None;
                }
                is_closed = is_quoted;
                is_quoted = !is_quoted;
            }
            ',' if !is_quoted => {
                record.push(std::mem::take(&mut cell));
                is_closed = false;
            }
            '\n' | '\r' if !is_quoted => {
                if char == '\r' {
                    chars.next_if_eq(&'\n');
                }
                record.push(std::mem::take(&mut cell));
                records.push(std::mem::take(&mut record));
                is_closed = false;
            }
            _ if is_closed => return None,
            char => cell.push(char),
        }
    }
    record.push(cell);
    records.push(record);
    (!is_quoted).then_some(records)
}

impl Table {
    /// `parseImportCsvWithHeaders`. None of what it refuses, whatever the reason.
    fn read(text: &str) -> Option<Self> {
        if text.contains(['\0', '\u{fffd}']) {
            return None;
        }
        let trimmed = |cells: Vec<String>| -> Vec<String> {
            let cells = cells.into_iter().map(|cell| js::trim(&cell).to_owned());
            cells.collect()
        };
        let mut lines = cells(text)?.into_iter().map(trimmed);
        let mut lines = lines
            .by_ref()
            .filter(|cells| cells.iter().any(|cell| !cell.is_empty()));
        let headers = lines.next().unwrap_or_default();
        let mut names = HashSet::new();
        let is_name = |header: &String| {
            let mut name = header.to_lowercase();
            name.retain(|char| char.is_ascii_alphanumeric() || char == ':');
            !header.is_empty() && names.insert(name)
        };
        if !headers.iter().all(is_name) {
            return None;
        }
        let is_whole = |(at, cells): (usize, Vec<String>)| {
            let row = at + 2;
            (cells.len() == headers.len()).then_some(Line { row, cells })
        };
        let lines = lines.enumerate().map(is_whole).collect::<Option<_>>()?;
        Some(Self { headers, lines })
    }
}

/// `number`: digits that begin with no other zero, at least `least` and at most `most`.
fn number(text: &str, least: i64, most: i64) -> Option<i64> {
    let is_plain = text.len() <= 10 && (text == "0" || !text.starts_with('0'));
    let is_digits = text.bytes().all(|byte| byte.is_ascii_digit());
    let number = text.parse().ok().filter(|_| is_plain && is_digits)?;
    (least..=most).contains(&number).then_some(number)
}

fn key(text: &str) -> Option<String> {
    let mut bytes = text.bytes();
    let is_first = bytes.next()?.is_ascii_alphanumeric();
    let is_rest = |byte: u8| byte.is_ascii_alphanumeric() || b".:_-".contains(&byte);
    (is_first && text.len() <= LONGEST && bytes.all(is_rest)).then(|| text.to_owned())
}

/// `\p{L}` or `\p{N}`. What is alphabetic is a letter, a number, a mark or one of these symbols.
fn is_letter_or_number(char: char) -> bool {
    let is_symbol = matches!(char, '\u{24b6}'..='\u{24e9}' | '\u{1f130}'..='\u{1f149}'
        | '\u{1f150}'..='\u{1f169}' | '\u{1f170}'..='\u{1f189}');
    char.is_numeric() || char.is_alphabetic() && !is_combining_mark(char) && !is_symbol
}

fn label(text: &str) -> Option<String> {
    let mut chars = text.chars();
    let is_first = is_letter_or_number(chars.next()?);
    let is_rest = |char: char| {
        is_letter_or_number(char) || is_combining_mark(char) || " .&'():_/-".contains(char)
    };
    (is_first && chars.clone().count() < LONGEST && chars.all(is_rest)).then(|| text.to_owned())
}

/// `timestamp`: a second of the calendar from the year 1000 on, in UTC.
fn timestamp(text: &str) -> Option<String> {
    let whole = format!("{}.000Z", text.strip_suffix('Z')?);
    let time::Parsed::Ms(ms) = time::parse(&whole) else {
        return None;
    };
    let is_same = time::iso(ms).is_some_and(|same| same == whole);
    (is_same && !text.starts_with('0')).then(|| text.to_owned())
}

/// Where each column of a record is in the file.
struct Columns([usize; 20]);

impl Columns {
    /// None where the file has not these columns alone.
    fn of(headers: &[String]) -> Option<Self> {
        let mut at = [0; 20];
        for (at, name) in at.iter_mut().zip(COLUMNS.split(',')) {
            *at = headers.iter().position(|header| header == name)?;
        }
        (headers.len() == at.len()).then_some(Self(at))
    }

    fn cells<'a>(&self, line: &'a Line) -> [&'a str; 20] {
        self.0.map(|at| line.cells[at].as_str())
    }
}

/// `envelope`
fn run(cells: &[&str; 20]) -> Option<Run> {
    let [format, source, as_of, part, parts, records, ..] = cells;
    let parts = number(parts, 1, MOST_PARTS).filter(|_| *format == "ledger-v1")?;
    Some(Run {
        source: key(source)?,
        as_of: Some(timestamp(as_of)?),
        part: number(part, 1, parts)?,
        parts,
        records: number(records, parts, parts * MOST_ROWS as i64)?,
    })
}

/// `normalize`
fn entry(cells: &[&str; 20], as_of: &str) -> Result<Entry, &'static str> {
    const UNKNOWN: &str = "identity";
    let [
        ..,
        kind,
        id,
        revision,
        sku,
        location,
        game,
        form,
        language,
        currency,
        quantity,
        price,
        status,
        total,
        occurred,
    ] = *cells;
    let is_currency = currency.len() == 3 && currency.bytes().all(|byte| byte.is_ascii_uppercase());
    if !KINDS.contains(&kind) || !is_currency {
        return Err(UNKNOWN);
    }
    let is_stock = kind == "stock";
    let quantity = number(quantity, i64::from(!is_stock), MOST).ok_or("quantity")?;
    let occurred_at = if is_stock {
        occurred.is_empty().then_some(None)
    } else {
        // Both are written alike, so the later one is the greater text.
        timestamp(occurred)
            .filter(|at| at.as_str() <= as_of)
            .map(Some)
    };
    let occurred_at = occurred_at.ok_or("date")?;
    let price = match price {
        "" => None,
        price if is_stock => Some(money::amount(unsigned(price).ok_or("price")?)),
        _ => return Err("price"),
    };
    let cost = if ["receipt", "pending"].contains(&kind) {
        let given = match (status, total) {
            ("unknown", "") => json!({ "kind": status }),
            _ => json!({ "kind": status, "totalAmount": total, "currencyCode": currency }),
        };
        Some(Cost::read(&given).ok_or("cost")?.intent())
    } else if status.is_empty() && total.is_empty() {
        None
    } else {
        return Err("cost");
    };
    let named = || {
        Some(Entry {
            kind: kind.to_owned(),
            id: key(id)?,
            revision: number(revision, 1, MOST)?,
            sku: label(sku)?,
            location: label(location)?,
            game: label(game)?,
            form: label(form)?,
            language: label(language)?,
            currency: currency.to_owned(),
            quantity,
            price,
            cost,
            occurred_at,
        })
    };
    named().ok_or(UNKNOWN)
}

/// `parseInteger` of a cell that another marketplace writes.
fn units(text: &str, least: i64) -> Option<i64> {
    let digits = text.strip_prefix('-').unwrap_or(text);
    let is_plain = digits == "0" || !digits.starts_with('0');
    let is_digits = !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit());
    let number = text.parse().ok().filter(|_| is_plain && is_digits)?;
    (least..=1_000_000).contains(&number).then_some(number)
}

fn is_number_of(text: &str) -> bool {
    !text.starts_with('0') && !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// `parseTcgplayerMoneyToMinorUnits`
fn minor(text: &str) -> Option<i64> {
    let (whole, part) = match text.split_once('.') {
        Some((_, "")) => return None,
        Some(parts) => parts,
        None => (text, ""),
    };
    let is_digits = part.bytes().all(|byte| byte.is_ascii_digit());
    if !(whole == "0" || is_number_of(whole)) || !is_digits {
        return None;
    }
    let (part, rest) = part.split_at(part.len().min(2));
    let is_cents = rest.bytes().all(|digit| digit == b'0');
    let cents: i64 = format!("{whole}{part:0<2}").parse().ok()?;
    (is_cents && cents <= SAFE).then_some(cents)
}

fn said(text: &str) -> Option<String> {
    let is_long = text.encode_utf16().count() > LONGEST_EXPORTED;
    let is_control = |char: char| char.is_ascii_control();
    (!is_long && !text.contains(is_control)).then(|| text.to_owned())
}

/// Where the columns that are read of another marketplace's file are, or why it is not one.
struct ExportedColumns([usize; 8]);

impl ExportedColumns {
    fn of(headers: &[String]) -> Option<Self> {
        let is_of_a_store = |header: &&String| OF_A_STORE.contains(&header.as_str());
        let others = headers.iter().filter(|header| !is_of_a_store(header));
        if headers.iter().filter(is_of_a_store).count() == 1 || !others.eq(EXPORTED) {
            return None;
        }
        let at = |name: &str| headers.iter().position(|header| header == name);
        Some(Self([
            at("TCGplayer Id")?,
            at("Total Quantity")?,
            at("Add to Quantity")?,
            at("TCG Marketplace Price")?,
            at("Condition")?,
            at("Product Name")?,
            at("Set Name")?,
            at("Product Line")?,
        ]))
    }

    /// A row of it, or None of a listing of the seller's own making, which has no SKU.
    fn record<'a>(
        &self,
        line: &'a Line,
        ids: &mut HashSet<&'a str>,
    ) -> Result<Option<Exported>, &'static str> {
        const UNREAD: &str = "portal-row";
        let cells = self.0.map(|at| line.cells[at].as_str());
        let [
            id,
            quantity,
            pending,
            price,
            condition,
            title,
            printing,
            game,
        ] = cells;
        let own = id.strip_prefix("C-").filter(|number| {
            !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
        });
        if own.is_some() {
            return if ids.insert(id) {
                Ok(None)
            } else {
                Err("duplicate")
            };
        }
        if !is_number_of(id) {
            return Err(UNREAD);
        }
        let quantity = units(quantity, 0).ok_or(UNREAD)?;
        let pending = units(pending, -1_000_000).ok_or(UNREAD)?;
        if id.len() > LONGEST_ID {
            return Err(UNREAD);
        }
        if !ids.insert(id) {
            return Err("duplicate");
        }
        let price = match price {
            "" => None,
            price => Some(minor(price).ok_or("price")?),
        };
        let record = || {
            let condition = said(condition)?;
            let price = match price {
                None => None,
                Some(cents) => Some(money::amount(money::within(cents)?)),
            };
            Some(Exported {
                kind: "stock",
                id: id.to_owned(),
                sku: id.to_owned(),
                revision: 1,
                quantity,
                currency: "USD",
                price,
                source_card: SourceCard {
                    title: said(title)?,
                    printing: said(printing)?,
                    condition: condition.clone(),
                    pending,
                },
                game: said(game)?,
                form: condition,
                language: "",
                location: "",
                cost: None,
                occurred_at: None,
            })
        };
        record().map(Some).ok_or(UNREAD)
    }
}

/// `snapshot`. The file does not say when it was made or where stock is, so what it says is its name.
fn snapshot(table: &Table) -> Result<Chunk, Refusal> {
    if table.lines.len() > MOST_EXPORTED {
        return Err(refusal(1, "file-limit"));
    }
    let columns = ExportedColumns::of(&table.headers).ok_or(refusal(1, "portal-header"))?;
    if table.lines.is_empty() {
        return Err(refusal(1, "portal-empty"));
    }
    let mut ids = HashSet::new();
    let mut records = Vec::with_capacity(table.lines.len());
    for line in &table.lines {
        let record = columns.record(line, &mut ids);
        let record = record.map_err(|reason| refusal(line.row, reason))?;
        records.extend(record.map(Record::Exported));
    }
    Ok(Chunk {
        run: Run {
            source: format!("{FILE}{}", digest(&written(&records))),
            as_of: None,
            part: 1,
            parts: 1,
            records: records.len() as i64,
        },
        records,
    })
}

/// `parseLedger`
pub fn read(text: &str) -> Result<Chunk, Refusal> {
    let table = Table::read(text).ok_or(UNREAD)?;
    if table
        .headers
        .iter()
        .any(|header| header.to_lowercase() == "tcgplayer id")
    {
        return snapshot(&table);
    }
    if text.len() > MOST_BYTES || table.lines.len() > MOST_ROWS {
        return Err(refusal(1, "ledger-limit"));
    }
    let first = table.lines.first().ok_or(UNREAD)?;
    let no_part = |row| refusal(row, "export");
    let columns = Columns::of(&table.headers).ok_or(no_part(first.row))?;
    let part = run(&columns.cells(first)).ok_or(no_part(first.row))?;
    // The template is of nobody.
    if table.lines.len() as i64 > part.records || part.source == "example" {
        return Err(no_part(2));
    }
    let as_of = part.as_of.clone().unwrap_or_default();
    let mut ids = HashSet::new();
    let mut records = Vec::with_capacity(table.lines.len());
    for line in &table.lines {
        let cells = columns.cells(line);
        if run(&cells).as_ref() != Some(&part) {
            return Err(no_part(line.row));
        }
        let entry = entry(&cells, &as_of).map_err(|reason| refusal(line.row, reason))?;
        if !ids.insert((entry.kind.clone(), entry.id.clone())) {
            return Err(refusal(line.row, "duplicate"));
        }
        records.push(Record::Entry(entry));
    }
    Ok(Chunk { run: part, records })
}

#[cfg(test)]
mod tests {
    use super::*;

    const RUN: &str = "ledger-v1,shop-1,2026-10-01T00:00:00Z,1,2,3";

    fn of(rows: &[&str]) -> Result<Chunk, Refusal> {
        read(&format!("{COLUMNS}\n{}\n", rows.join("\n")))
    }

    fn why(rows: &[&str]) -> (usize, &'static str) {
        let refusal = of(rows).unwrap_err();
        (refusal.row, refusal.reason)
    }

    fn stock(cells: &str) -> String {
        format!("{RUN},{cells}")
    }

    const CARD: &str = "stock,stock-1,1,CARD-1,Main,Magic,Raw,English,USD,4,2.5,,,";

    #[test]
    fn a_record_is_written_in_the_order_its_digest_is_made_of() {
        let read = of(&[
            &stock(CARD),
            &stock("receipt,r-1,2,CARD-1,\"Main, back\",Magic,Raw,English,USD,2,,actual,-1,2026-09-30T10:00:00Z")
                .replace("Main, back", "Main (back)"),
        ])
        .unwrap();
        assert_eq!(
            written(&read),
            concat!(
                r#"{"run":{"source":"shop-1","asOf":"2026-10-01T00:00:00Z","part":1,"parts":2,"records":3},"#,
                r#""records":[{"kind":"stock","id":"stock-1","revision":1,"sku":"CARD-1","location":"Main","#,
                r#""game":"Magic","form":"Raw","language":"English","currency":"USD","quantity":4,"price":"2.50","#,
                r#""cost":null,"occurredAt":null},{"kind":"receipt","id":"r-1","revision":2,"sku":"CARD-1","#,
                r#""location":"Main (back)","game":"Magic","form":"Raw","language":"English","currency":"USD","#,
                r#""quantity":2,"price":null,"cost":{"kind":"actual","currencyCode":"USD","totalAmount":"-1.00"},"#,
                r#""occurredAt":"2026-09-30T10:00:00Z"}]}"#,
            )
        );
    }

    #[test]
    fn a_table_is_read_as_a_spreadsheet_writes_it() {
        let table = Table::read("\n a ,\"b \"\"x\"\"\"\r\n,\r\"1\n2\",3\n , \n4,").unwrap();
        assert_eq!(table.headers, ["a", "b \"x\""]);
        let lines = table
            .lines
            .iter()
            .map(|line| (line.row, line.cells.join("|")));
        let lines: Vec<_> = lines.collect();
        assert_eq!(lines, [(2, "1\n2|3".to_owned()), (3, "4|".to_owned())]);
        for text in [
            "a,b\n1",
            "a,A\n1,2",
            "a,\n1,2",
            "\u{e9},\u{fc}\n1,2",
            "a\"b\n1",
            "\"a\"b\n1",
            "\"a\"\"\n1",
            "\"a\"\"b",
            "a\n\u{fffd}",
            "a\n\0",
        ] {
            assert!(Table::read(text).is_none(), "{text:?}");
        }
        assert!(Table::read(" \n,\n").unwrap().headers.is_empty());
    }

    #[test]
    fn a_row_that_is_no_record_is_named_with_its_reason() {
        assert_eq!(read("").unwrap_err(), UNREAD);
        assert_eq!(read(COLUMNS).unwrap_err(), UNREAD);
        assert_eq!(why(&[&RUN.replace("shop-1", "example")]), (1, "header"));
        for (row, reason) in [
            (stock(CARD).replace("ledger-v1", "ledger-v2"), "export"),
            (stock(CARD).replace("shop-1", "example"), "export"),
            (stock(CARD).replace("shop-1", "a/b"), "export"),
            (stock(CARD).replace("2026-10-01T", "2026-02-30T"), "export"),
            (stock(CARD).replace("2026-10-01T", "0999-10-01T"), "export"),
            (stock(CARD).replace("T00:00:00Z", "T24:00:00Z"), "export"),
            (stock(CARD).replace(",1,2,3,", ",3,2,3,"), "export"),
            (stock(CARD).replace(",1,2,3,", ",1,2,1,"), "export"),
            (stock(CARD).replace(",1,2,3,", ",1,2,2001,"), "export"),
            (stock(CARD).replace(",1,2,3,", ",1,101,300,"), "export"),
            (stock(CARD).replace("stock,", "gift,"), "identity"),
            (stock(CARD).replace("USD", "usd"), "identity"),
            (stock(CARD).replace(",4,", ",04,"), "quantity"),
            (stock(CARD).replace(",4,", ",2147483648,"), "quantity"),
            (stock(CARD).replace(",4,", ",-1,"), "quantity"),
            (stock(CARD).replace("stock,", "order,"), "date"),
            (format!("{}2026-09-30T00:00:00Z", stock(CARD)), "date"),
            (stock(CARD).replace("2.5", "2.505"), "price"),
            (stock(CARD).replace("2.5", "-2"), "price"),
            (stock(CARD).replace("2.5,,", "2.5,unknown,"), "cost"),
            (stock(CARD).replace("CARD-1", "-CARD"), "identity"),
            (stock(CARD).replace("CARD-1", "\u{24b6}"), "identity"),
            (stock(CARD).replace("CARD-1", "\u{301}A"), "identity"),
            (stock(CARD).replace("CARD-1", &"x".repeat(81)), "identity"),
            (stock(CARD).replace("stock-1", "stock 1"), "identity"),
            (stock(CARD).replace(",1,CARD", ",0,CARD"), "identity"),
        ] {
            assert_eq!(why(&[&row]), (2, reason), "{row}");
        }
        let receipt = |cells: &str| stock(&format!("receipt,r-1,1,A,B,C,D,E,USD,{cells}"));
        for (cells, reason) in [
            ("0,,unknown,,2026-09-30T00:00:00Z", "quantity"),
            ("1,,unknown,,2026-10-01T00:00:01Z", "date"),
            ("1,1,unknown,,2026-09-30T00:00:00Z", "price"),
            ("1,,,,2026-09-30T00:00:00Z", "cost"),
            ("1,,unknown,1,2026-09-30T00:00:00Z", "cost"),
            ("1,,actual,,2026-09-30T00:00:00Z", "cost"),
        ] {
            assert_eq!(why(&[&receipt(cells)]), (2, reason), "{cells}");
        }
        let other = stock(CARD).replace("shop-1", "shop-2");
        assert_eq!(why(&[&stock(CARD), &other]), (3, "export"));
        assert_eq!(why(&[&stock(CARD), &stock(CARD)]), (3, "duplicate"));
        let four = ["1", "2", "3", "4"].map(|n| stock(CARD).replace("stock-1", n));
        assert_eq!(why(&four.each_ref().map(String::as_str)), (2, "export"));
        let many = vec![RUN; 1001].join("\n");
        assert_eq!(read(&format!("{COLUMNS}\n{many}")).unwrap_err(), UNREAD);
    }

    #[test]
    fn a_name_is_of_letters_and_numbers_of_any_script() {
        for text in [
            "A",
            "\u{30d4}\u{30ab}",
            "9 \u{301}(a)",
            "\u{2167}",
            "a/b_c:d&e'f-g.",
        ] {
            assert_eq!(label(text).as_deref(), Some(text));
        }
        for text in [
            "",
            " a",
            "a\tb",
            "a\u{a0}b",
            "\u{1f0a1}",
            "a,b",
            "\u{1f130}",
        ] {
            assert_eq!(label(text), None, "{text:?}");
        }
        assert!(label(&"\u{20000}".repeat(80)).is_some());
    }

    fn exported(rows: &[&str]) -> Result<Chunk, Refusal> {
        read(&format!("{}\n{}", EXPORTED.join(","), rows.join("\n")))
    }

    fn card(id: &str, quantity: &str, pending: &str, price: &str) -> String {
        format!("{id},Magic,Alpha,Card,,1,R,Near Mint,,,,,{quantity},{pending},{price},")
    }

    #[test]
    fn a_marketplace_file_is_named_by_what_it_says() {
        let read = exported(&[
            &card("77", "4", "-0", "02.5".trim_start_matches('0')),
            "C-1,,,,,,,,,,,,,,,",
        ]);
        let read = read.unwrap();
        let records = concat!(
            r#"[{"kind":"stock","id":"77","sku":"77","revision":1,"quantity":4,"currency":"USD","price":"2.50","#,
            r#""sourceCard":{"title":"Card","printing":"Alpha","condition":"Near Mint","pending":0},"#,
            r#""game":"Magic","form":"Near Mint","language":"","location":"","cost":null,"occurredAt":null}]"#,
        );
        assert_eq!(written(&read.records), records);
        assert_eq!(read.run.source, format!("tcgplayer/{}", digest(records)));
        assert_eq!((read.run.records, read.run.as_of), (1, None));
    }

    #[test]
    fn a_marketplace_file_that_is_not_whole_is_refused() {
        let refused = |rows: &[&str]| {
            let refusal = exported(rows).unwrap_err();
            (refusal.row, refusal.reason)
        };
        assert_eq!(refused(&[]), (1, "portal-empty"));
        for (row, reason) in [
            (card("07", "1", "0", ""), "portal-row"),
            (card("C-", "1", "0", ""), "portal-row"),
            (card(&"7".repeat(33), "1", "0", ""), "portal-row"),
            (card("7", "-1", "0", ""), "portal-row"),
            (card("7", "1.0", "0", ""), "portal-row"),
            (card("7", "+1", "0", ""), "portal-row"),
            (card("7", "1000001", "0", ""), "portal-row"),
            (card("7", "1", "", ""), "portal-row"),
            (card("7", "1", "-1000001", ""), "portal-row"),
            (card("7", "1", "0", "1."), "price"),
            (card("7", "1", "0", "01"), "price"),
            (card("7", "1", "0", "1.001"), "price"),
            (card("7", "1", "0", "$1"), "price"),
            (card("7", "1", "0", "90071992547409.92"), "price"),
            (card("7", "1", "0", "90071992547409.91"), "portal-row"),
            (
                card("7", "1", "0", "").replace("Alpha", "a\u{7f}b"),
                "portal-row",
            ),
            (
                card("7", "1", "0", "").replace("Alpha", &"x".repeat(257)),
                "portal-row",
            ),
        ] {
            assert_eq!(refused(&[&row]), (2, reason), "{row}");
        }
        let one = card("7", "1", "0", "1.5000");
        assert_eq!(refused(&[&one, &one]), (3, "duplicate"));
        let own = "C-1,,,,,,,,,,,,,,,";
        assert_eq!(refused(&[own, own]), (3, "duplicate"));

        let header = EXPORTED.join(",");
        let store = OF_A_STORE.join(",");
        let with =
            |header: &str, row: &str| read(&format!("{header}\n{row}")).map_err(|it| it.reason);
        assert!(with(&format!("{header},{store}"), &format!("{one},,")).is_ok());
        let half = format!("{header},{}", OF_A_STORE[0]);
        assert_eq!(with(&half, &format!("{one},")), Err("portal-header"));
        let lower = header.replace("TCGplayer Id", "tcgplayer id");
        assert_eq!(with(&lower, &one), Err("portal-header"));
    }
}
