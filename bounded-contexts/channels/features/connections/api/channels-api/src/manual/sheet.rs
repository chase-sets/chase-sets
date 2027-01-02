//! A file of TCGplayer's: `inspectTcgplayerExportBytes` of `manual-sync/domain/ingest.ts`, `tcgplayer-csv/domain/csv.ts`
//! and `normalizeTcgplayerExportRow` of `contracts/tcgplayer-market-observations/live-export.ts`.
//!
//! A file is read record by record from the text it came as, so what is held besides it does not grow with it.

use super::{INVALID, RECORDS, Stop};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{borrow::Cow, collections::HashSet, fmt::Write};
use url::{Position, Url};

/// `manualSyncIngestContract.maxRecords`
const MOST_RECORDS: usize = 100_000;
/// No file of TCGplayer's has nearly as many columns, and none names them again for so much of it. What
/// is beyond one of these is left to the TypeScript API.
const MOST_COLUMNS: usize = 1_000;
const MOST_NAMES: usize = 64 << 20;
/// Nor is a row of TCGplayer's, or its line of headings, nearly as long. A statement takes whole rows, so
/// this bounds one.
const MOST_OF_A_ROW: usize = 64 << 10;

const ID: &str = "TCGplayer Id";
const TOTAL: &str = "Total Quantity";
const DELTA: &str = "Add to Quantity";
const PRICE: &str = "TCG Marketplace Price";
const CONDITION: &str = "Condition";
const PHOTO: &str = "Photo URL";

/// `tcgplayerLiveExportHeader`
pub const LIVE: [&str; 16] = [
    ID,
    "Product Line",
    "Set Name",
    "Product Name",
    "Title",
    "Number",
    "Rarity",
    CONDITION,
    "TCG Market Price",
    "TCG Direct Low",
    "TCG Low Price With Shipping",
    "TCG Low Price",
    TOTAL,
    DELTA,
    PRICE,
    PHOTO,
];

/// The columns a staged file has besides others.
pub const STAGED: [&str; 4] = [ID, TOTAL, DELTA, PRICE];

/// Which of the seller's two lists a file is of.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Surface {
    Live,
    Staged,
}

impl Surface {
    pub fn of(name: Option<&str>) -> Option<Self> {
        match name? {
            "live" => Some(Self::Live),
            "staged" => Some(Self::Staged),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Live => "live",
            Self::Staged => "staged",
        }
    }
}

/// `inspectTcgplayerExportBytes`: how many rows a text has, and its first line.
pub fn inspected(text: &str) -> Result<(usize, &str), Stop> {
    let bytes = text.as_bytes();
    let (mut is_quoted, mut is_begun) = (false, false);
    let (mut head, mut records, mut at) = (None, 0, 0);
    while let Some(byte) = bytes.get(at) {
        let is_twin = bytes.get(at + 1) == Some(&b'"');
        match byte {
            b'"' if is_quoted && is_twin => (at, is_begun) = (at + 1, true),
            b'"' => (is_quoted, is_begun) = (!is_quoted, true),
            b'\r' | b'\n' if !is_quoted => {
                head = head.or(Some(at));
                at += usize::from(*byte == b'\r' && bytes.get(at + 1) == Some(&b'\n'));
                records += 1;
                is_begun = false;
            }
            _ => is_begun = true,
        }
        if records > MOST_RECORDS + 1 {
            return Err(RECORDS);
        }
        at += 1;
    }
    if is_quoted {
        return Err(INVALID);
    }
    let rows = (records + usize::from(is_begun)).saturating_sub(1);
    if rows > MOST_RECORDS {
        return Err(RECORDS);
    }
    Ok((rows, &text[..head.unwrap_or(text.len())]))
}

/// Why a file is not taken.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Why {
    /// `TcgplayerRowRefusalReason`
    Refused(&'static str),
    /// It is no file this host reads.
    Unusual,
}

const MALFORMED: Why = Why::Refused("invalid-input");
const EMPTY: Why = Why::Refused("empty-export");
const MISMATCH: Why = Why::Refused("header-mismatch");
const TWICE: Why = Why::Refused("duplicate-row-identity");

/// `tokenizeLogicalRecords`, one record after the other.
struct Records<'a> {
    text: &'a str,
    at: usize,
    count: usize,
}

impl<'a> Records<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            text,
            at: 0,
            count: 0,
        }
    }

    /// Where the next of these bytes is, or the end.
    fn until(&self, is_one: impl Fn(u8) -> bool) -> usize {
        let mut rest = self.text.as_bytes()[self.at..].iter();
        let length = rest.position(|byte| is_one(*byte));
        length.map_or(self.text.len(), |length| self.at + length)
    }

    /// How many fields the next record has, of which it keeps the first. None is the end of the file.
    fn next(&mut self, fields: &mut Vec<Cow<'a, str>>, most: usize) -> Result<Option<usize>, Why> {
        fields.clear();
        let bytes = self.text.as_bytes();
        if self.at == bytes.len() {
            return Ok(None);
        }
        let mut count = 0;
        loop {
            let field = self.field()?;
            count += 1;
            if count <= most {
                fields.push(field);
            }
            let ended = bytes.get(self.at);
            self.at += usize::from(ended.is_some());
            if ended != Some(&b',') {
                let is_line = ended == Some(&b'\r') && bytes.get(self.at) == Some(&b'\n');
                self.at += usize::from(is_line);
                break;
            }
        }
        self.count += 1;
        if self.count - 1 > MOST_RECORDS {
            return Err(Why::Refused("record-limit-exceeded"));
        }
        Ok(Some(count))
    }

    /// One field, up to the comma or the line that ends it.
    fn field(&mut self) -> Result<Cow<'a, str>, Why> {
        let bytes = self.text.as_bytes();
        let is_end = |byte: Option<&u8>| matches!(byte, None | Some(b',' | b'\r' | b'\n'));
        if bytes.get(self.at) != Some(&b'"') {
            let from = self.at;
            self.at = self.until(|byte| matches!(byte, b',' | b'\r' | b'\n' | b'"'));
            let field = &self.text[from..self.at];
            // One that has begun has no quote.
            return is_end(bytes.get(self.at))
                .then_some(field.into())
                .ok_or(MALFORMED);
        }
        self.at += 1;
        let (from, mut has_twins) = (self.at, false);
        let to = loop {
            let quote = self.until(|byte| byte == b'"');
            if quote == bytes.len() {
                return Err(Why::Refused("unterminated-quoted-field"));
            }
            self.at = quote + 1;
            if bytes.get(self.at) != Some(&b'"') {
                break quote;
            }
            self.at += 1;
            has_twins = true;
        };
        if !is_end(bytes.get(self.at)) {
            return Err(MALFORMED);
        }
        let field = &self.text[from..to];
        Ok(if has_twins {
            field.replace("\"\"", "\"").into()
        } else {
            field.into()
        })
    }
}

/// What the seller's staged files have to look like, from the first of them on: `ChannelExportSchemaPin`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Pin {
    pub header: Vec<String>,
    pub has_condition: bool,
}

/// A file that is taken, but for its rows.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Sheet {
    pub header: Vec<String>,
    /// How many rows are listings of products.
    pub count: usize,
    /// How long [`Sheet::customs`] is, at most. A staged file has none.
    pub customs: usize,
}

impl Sheet {
    /// `parseTcgplayerFullExport`
    pub fn read(text: &str, surface: Surface, pin: Option<&Pin>) -> Result<Self, Why> {
        let mut fields = Vec::new();
        // What is wrong with the text comes before what is wrong with a row of it.
        let (mut records, mut width) = (Records::new(text), 0);
        let mut from = 0;
        while let Some(count) = records.next(&mut fields, 0)? {
            if records.count == 1 {
                width = count;
            }
            if records.at - from > MOST_OF_A_ROW {
                return Err(Why::Unusual);
            }
            from = records.at;
        }
        let count = records.count.saturating_sub(1);
        if count == 0 {
            return Err(EMPTY);
        }
        if width > MOST_COLUMNS {
            return Err(Why::Unusual);
        }
        let mut records = Records::new(text);
        records.next(&mut fields, width)?;
        if records.at.saturating_mul(count) > MOST_NAMES {
            return Err(Why::Unusual);
        }
        let mut names = HashSet::new();
        if !fields.iter().all(|name| names.insert(&**name)) {
            return Err(Why::Refused("header-duplicate-column"));
        }
        let needed = match surface {
            Surface::Live => &LIVE[..],
            Surface::Staged => &STAGED[..],
        };
        if !needed.iter().all(|name| names.contains(name)) {
            return Err(Why::Refused("header-missing-required-column"));
        }
        let is_known = match surface {
            Surface::Live => fields == LIVE,
            Surface::Staged => pin.is_none_or(|pin| {
                fields == pin.header && names.contains(CONDITION) == pin.has_condition
            }),
        };
        if !is_known {
            return Err(MISMATCH);
        }
        let header: Vec<String> = fields.drain(..).map(Cow::into_owned).collect();
        let mut sheet = Self {
            header,
            count: 0,
            customs: if surface == Surface::Live { 2 } else { 0 },
        };
        let places = Places::of(&sheet.header).ok_or(MALFORMED)?;
        let mut known = HashSet::with_capacity(count);
        while let Some(width) = records.next(&mut fields, sheet.header.len())? {
            if width != sheet.header.len() {
                return Err(Why::Refused("row-width-mismatch"));
            }
            let row = places.row(&fields)?;
            if !known.insert(row.identity()) {
                return Err(TWICE);
            }
            sheet.count += usize::from(row.stock.is_some());
            if row.stock.is_none() && surface == Surface::Live {
                sheet.customs += custom(&fields, records.count).to_string().len() + 1;
            }
        }
        if sheet.count == 0 {
            return Err(EMPTY);
        }
        Ok(sheet)
    }

    pub fn has_condition(&self) -> bool {
        self.header.iter().any(|name| name == CONDITION)
    }

    /// The seller's listings with photos in the live file this was read from, as a JSON list.
    pub fn customs(&self, text: &str) -> String {
        let mut list = String::with_capacity(self.customs);
        list.push('[');
        let (mut records, mut fields) = (Records::new(text), Vec::new());
        let _ = records.next(&mut fields, 0);
        while let Ok(Some(_)) = records.next(&mut fields, LIVE.len()) {
            if fields.first().is_some_and(|id| is_custom(id)) {
                if list.len() > 1 {
                    list.push(',');
                }
                let _ = write!(list, "{}", custom(&fields, records.count));
            }
        }
        list.push(']');
        list
    }

    /// The rows of the file this was read from.
    pub fn rows<'a>(&'a self, text: &'a str) -> Rows<'a> {
        let mut rows = Rows {
            header: &self.header,
            records: Records::new(text),
            fields: Vec::new(),
        };
        let _ = rows.records.next(&mut rows.fields, 0);
        rows
    }

    /// What reading and keeping a file of so many rows needs besides its text: what sets its rows apart, and one
    /// [`Rows::some`] on its way: its text, which has room to grow, and the driver's copy.
    pub fn needs(rows: usize) -> usize {
        rows * 40 + 6 * SOME
    }
}

/// About how much of a file one statement stores.
const SOME: usize = 1 << 20;

/// The listings of products of a file, as a statement takes them.
pub struct Rows<'a> {
    header: &'a [String],
    records: Records<'a>,
    fields: Vec<Cow<'a, str>>,
}

impl Rows<'_> {
    /// The next of them as a JSON list. None is the end, or a file that is not the one that was read.
    pub fn some(&mut self) -> Option<String> {
        let places = Places::of(self.header)?;
        let mut list = String::new();
        while list.len() < SOME {
            let next = self.records.next(&mut self.fields, self.header.len());
            let Ok(Some(_)) = next else {
                break;
            };
            let Some(row) = places.row(&self.fields).ok()?.json(self) else {
                continue;
            };
            list.push(if list.is_empty() { '[' } else { ',' });
            let _ = write!(list, "{row}");
        }
        if list.is_empty() {
            return None;
        }
        list.push(']');
        Some(list)
    }
}

fn is_number(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// Whether TCGplayer gives a row the number of a listing with photos, which names no product.
fn is_custom(id: &str) -> bool {
    id.strip_prefix("C-").is_some_and(is_number)
}

/// `readCustomListing`: the listing with photos in a row of a live file. What cannot be read of it is
/// kept as not known, because one odd listing must not refuse the file.
fn custom(fields: &[Cow<'_, str>], number: usize) -> Value {
    let cell = |name: &str| {
        let field = LIVE.iter().zip(fields).find(|(column, _)| **column == name);
        let text = field.map_or("", |(_, field)| &**field);
        // PostgreSQL stores no NUL in JSON.
        if text.contains('\0') { "" } else { text }
    };
    let (total, price) = (cell(TOTAL), cell(PRICE));
    let quantity = (!total.starts_with('-')).then(|| whole(total, 0)).flatten();
    let photo = Url::parse(cell(PHOTO)).ok();
    let photo = photo
        .filter(|photo| photo.scheme() == "https")
        .map(|photo| {
            let host = &photo[Position::BeforeHost..Position::AfterPort];
            format!("https://{host}{}", photo.path())
        });
    json!({
        "externalId": cell(ID),
        "productLine": cell("Product Line"),
        "setName": cell("Set Name"),
        "productName": cell("Product Name"),
        "title": cell("Title"),
        "number": cell("Number"),
        "conditionText": Some(cell(CONDITION)).filter(|condition| !condition.is_empty()),
        "quantity": quantity,
        "priceAmountText": price,
        "priceAmountMinor": cents(price),
        "photoUrl": photo,
        "rowNumber": number,
    })
}

/// Where a file has what is read of a row.
struct Places {
    id: usize,
    total: usize,
    delta: usize,
    price: usize,
    condition: Option<usize>,
}

/// A row, of which a listing the seller made without a product has no stock here.
struct Listed<'a> {
    id: &'a str,
    condition: &'a str,
    stock: Option<Stock<'a>>,
}

struct Stock<'a> {
    total: i64,
    delta: i64,
    price: &'a str,
}

impl Places {
    fn of(header: &[String]) -> Option<Self> {
        let place = |name: &str| header.iter().position(|column| column == name);
        Some(Self {
            id: place(ID)?,
            total: place(TOTAL)?,
            delta: place(DELTA)?,
            price: place(PRICE)?,
            condition: place(CONDITION),
        })
    }

    /// `normalizeTcgplayerExportRow`
    fn row<'a>(&self, fields: &'a [Cow<'a, str>]) -> Result<Listed<'a>, Why> {
        let field = |at: usize| fields.get(at).map_or("", |field| &**field);
        let id = field(self.id);
        if is_custom(id) {
            return Ok(Listed {
                id,
                condition: "",
                stock: None,
            });
        }
        if !is_number(id) || id.starts_with('0') {
            return Err(MALFORMED);
        }
        let stock = (whole(field(self.total), 0), whole(field(self.delta), -MOST));
        let (Some(total), Some(delta)) = stock else {
            return Err(Why::Refused("invalid-integer"));
        };
        Ok(Listed {
            id,
            condition: self.condition.map_or("", field),
            stock: Some(Stock {
                total,
                delta,
                price: field(self.price),
            }),
        })
    }
}

impl Listed<'_> {
    /// What no two rows of a file have in common, short enough to be kept of every row.
    fn identity(&self) -> [u8; 16] {
        let mut hash = Sha256::new();
        hash.update(self.id);
        hash.update([0]);
        hash.update(self.condition);
        let hash = hash.finalize();
        std::array::from_fn(|at| hash[at])
    }

    fn json(&self, rows: &Rows<'_>) -> Option<Value> {
        let stock = self.stock.as_ref()?;
        let columns = rows.header.iter().zip(&rows.fields);
        let columns = columns.filter(|(name, _)| ![DELTA, PRICE].contains(&name.as_str()));
        let columns: Map<String, Value> = columns
            .map(|(name, field)| (name.clone(), Value::from(&**field)))
            .collect();
        let condition = Some(self.condition).filter(|condition| !condition.is_empty());
        Some(json!({
            "external_key": format!("product:{}", self.id),
            "condition_text": condition,
            "total_quantity": stock.total,
            "pending_quantity_delta": stock.delta,
            "price_amount_text": stock.price,
            "price_amount_minor": cents(stock.price),
            "reference_columns": columns,
            "row_number": rows.records.count,
        }))
    }
}

const MOST: i64 = 1_000_000;

/// `parseInteger`
fn whole(text: &str, least: i64) -> Option<i64> {
    let digits = text.strip_prefix('-').unwrap_or(text);
    let is_plain = digits == "0"
        || (!digits.is_empty()
            && !digits.starts_with('0')
            && digits.bytes().all(|byte| byte.is_ascii_digit()));
    let number: i64 = is_plain.then(|| text.parse().ok())??;
    (least..=MOST).contains(&number).then_some(number)
}

/// `parseTcgplayerMoneyToMinorUnits`
fn cents(text: &str) -> Option<i64> {
    let (whole, part) = match text.split_once('.') {
        Some((_, "")) => return None,
        Some(split) => split,
        None => (text, ""),
    };
    let is_digits = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    let is_plain = whole == "0" || (!whole.is_empty() && !whole.starts_with('0'));
    if !is_plain || !is_digits(whole) || !is_digits(part) {
        return None;
    }
    let (most, rest) = part.split_at(part.len().min(2));
    if rest.bytes().any(|digit| digit != b'0') {
        return None;
    }
    let minor: i64 = format!("{whole}{most:0<2}").parse().ok()?;
    (minor as f64 <= crate::SAFE).then_some(minor)
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEAD: &str =
        "TCGplayer Id,Total Quantity,Add to Quantity,TCG Marketplace Price,Condition";

    fn read(text: &str) -> Result<Sheet, Why> {
        Sheet::read(text, Surface::Staged, None)
    }

    fn staged(rows: &str) -> Result<usize, Why> {
        read(&format!("{HEAD}\n{rows}")).map(|sheet| sheet.count)
    }

    #[test]
    fn a_text_has_as_many_rows_as_lines_end_outside_quotes() {
        for (text, right) in [
            ("", (0, "")),
            ("a,b", (0, "a,b")),
            ("a\r\nb\rc\n", (2, "a")),
            ("a\n\n", (1, "a")),
            ("\"a\nb\"\nc", (1, "\"a\nb\"")),
            ("a\"\"b\nc", (1, "a\"\"b")),
        ] {
            assert_eq!(inspected(text), Ok(right), "{text:?}");
        }
        assert_eq!(inspected("a\n\"b"), Err(INVALID));
        let lines = |count: usize| "a\n".repeat(count);
        assert_eq!(inspected(&lines(100_001)).unwrap().0, 100_000);
        assert_eq!(inspected(&format!("{}a", lines(100_001))), Err(RECORDS));
        // More than that is told before a quote that is not closed.
        assert_eq!(inspected(&format!("{}\"", lines(100_002))), Err(RECORDS));
    }

    #[test]
    fn a_text_is_cut_into_records_and_fields() {
        let cut = |text: &str| {
            let (mut records, mut fields, mut all) = (Records::new(text), Vec::new(), Vec::new());
            while let Some(count) = records.next(&mut fields, 9)? {
                assert_eq!(count, fields.len());
                all.push(fields.iter().map(|field| field.to_string()).collect());
            }
            Ok::<Vec<Vec<String>>, Why>(all)
        };
        for (text, right) in [
            ("", vec![]),
            (
                "a,b\r\nc,\rd",
                vec![vec!["a", "b"], vec!["c", ""], vec!["d"]],
            ),
            ("\n\n", vec![vec![""], vec![""]]),
            ("\"\"", vec![vec![""]]),
            ("a,", vec![vec!["a", ""]]),
            ("\"a\"\"b,\r\nc\",\"\"\"\"", vec![vec!["a\"b,\r\nc", "\""]]),
        ] {
            assert_eq!(cut(text).unwrap(), right, "{text:?}");
        }
        for text in ["a\"b\"", "\"a\"b", "\"a\" ,b", "a,b\"\"\n"] {
            assert_eq!(cut(text), Err(MALFORMED), "{text:?}");
        }
        for text in ["\"", "\"a\"\"", "a\n\"b,c"] {
            let right = Why::Refused("unterminated-quoted-field");
            assert_eq!(cut(text), Err(right), "{text:?}");
        }
    }

    #[test]
    fn what_is_wrong_with_a_file_is_told_in_the_order_of_the_typescript() {
        for (rows, right) in [
            ("1,0,0,,", Ok(1)),
            ("1,0,0,,NM\n1,1,0,,LP\nC-1,?,?,,\n", Ok(2)),
            ("1,0,0,,NM\n1,1,0,,NM", Err(TWICE)),
            ("1,0,0,,\nC-1,,,,\nC-1,,,,", Err(TWICE)),
            ("C-1,,,,", Err(EMPTY)),
            ("", Err(EMPTY)),
            ("1,0,0,", Err(Why::Refused("row-width-mismatch"))),
            ("1,0,0,,,", Err(Why::Refused("row-width-mismatch"))),
            ("1,0,0,,\n\n", Err(Why::Refused("row-width-mismatch"))),
            ("01,0,0,,", Err(MALFORMED)),
            ("C-,0,0,,", Err(MALFORMED)),
            ("c-1,0,0,,", Err(MALFORMED)),
            ("1,-1,0,,", Err(Why::Refused("invalid-integer"))),
            ("1,1000001,0,,", Err(Why::Refused("invalid-integer"))),
            ("1,00,0,,", Err(Why::Refused("invalid-integer"))),
            ("1,-0,-1000000,,", Ok(1)),
            // The text comes first, wherever it is wrong.
            (
                "?,0,0,,\n1,\"",
                Err(Why::Refused("unterminated-quoted-field")),
            ),
        ] {
            assert_eq!(staged(rows), right, "{rows:?}");
        }
        for (text, right) in [
            ("", EMPTY),
            (HEAD, EMPTY),
            ("a,a\n1", Why::Refused("header-duplicate-column")),
            ("a,b\n1", Why::Refused("header-missing-required-column")),
        ] {
            assert_eq!(read(text), Err(right), "{text:?}");
        }
        let wide = format!("{}\n1", ",".repeat(1_000));
        assert_eq!(read(&wide), Err(Why::Unusual));
        let long = format!("{}\n{}", "a".repeat(60 << 10), "1\n".repeat(1_100));
        assert_eq!(read(&long), Err(Why::Unusual));
    }

    #[test]
    fn a_row_and_the_headings_are_only_so_long() {
        let row = |length: usize| format!("1,0,0,,{}\n", "\u{1}".repeat(length - 8));
        assert_eq!(staged(&row(MOST_OF_A_ROW)), Ok(1));
        assert_eq!(staged(&row(MOST_OF_A_ROW + 1)), Err(Why::Unusual));
        let headed = |length: usize| {
            let more = "\u{1}".repeat(length - HEAD.len() - 2);
            format!("{HEAD},{more}\n")
        };
        let file = |head: &str| format!("{head}1,0,0,,,");
        assert!(read(&file(&headed(MOST_OF_A_ROW))).is_ok());
        assert_eq!(read(&file(&headed(MOST_OF_A_ROW + 1))), Err(Why::Unusual));

        // Stored, a byte of such a row can be twelve, and a statement ends behind the row that fills it.
        let rows: String = (1..5)
            .map(|id| row(MOST_OF_A_ROW).replacen('1', &id.to_string(), 1))
            .collect();
        let text = format!("{HEAD}\n{rows}");
        let sheet = read(&text).unwrap();
        let mut rows = sheet.rows(&text);
        let parts: Vec<String> = std::iter::from_fn(|| rows.some()).collect();
        assert!(parts.len() == 2 && parts.iter().all(|part| part.len() < 2 * SOME));
    }

    #[test]
    fn a_staged_file_looks_as_the_first_of_them_did() {
        let file = format!("{HEAD}\n1,0,0,,");
        let header: Vec<String> = HEAD.split(',').map(str::to_owned).collect();
        let mut pin = Pin {
            header,
            has_condition: true,
        };
        let told = |pin: &Pin| Sheet::read(&file, Surface::Staged, Some(pin)).map(|it| it.count);
        assert_eq!(told(&pin), Ok(1));
        pin.has_condition = false;
        assert_eq!(told(&pin), Err(MISMATCH));
        pin.has_condition = true;
        pin.header.swap(0, 1);
        assert_eq!(told(&pin), Err(MISMATCH));
    }

    #[test]
    fn a_live_file_has_the_columns_it_always_has() {
        let live = |header: &str| {
            let file = format!("{header}\n1{}", ",0".repeat(15));
            Sheet::read(&file, Surface::Live, None).map(|sheet| sheet.count)
        };
        assert_eq!(live(&LIVE.join(",")), Ok(1));
        let mut other = LIVE;
        other.swap(1, 2);
        assert_eq!(live(&other.join(",")), Err(MISMATCH));
        assert_eq!(live(&format!("{},More", LIVE.join(","))), Err(MISMATCH));
    }

    #[test]
    fn rows_are_stored_as_the_file_says_them() {
        let file = format!("{HEAD}\r\nC-1,,,,\r\n7,3,-1,1.5,\"Near \"\"Mint\"\"\"\r\n8,0,0,?,\r\n");
        let sheet = read(&file).unwrap();
        let mut rows = sheet.rows(&file);
        let told: Value = serde_json::from_str(&rows.some().unwrap()).unwrap();
        assert_eq!(
            told,
            json!([
                {
                    "external_key": "product:7",
                    "condition_text": "Near \"Mint\"",
                    "total_quantity": 3,
                    "pending_quantity_delta": -1,
                    "price_amount_text": "1.5",
                    "price_amount_minor": 150,
                    "reference_columns": {
                        "TCGplayer Id": "7",
                        "Total Quantity": "3",
                        "Condition": "Near \"Mint\"",
                    },
                    "row_number": 3,
                },
                {
                    "external_key": "product:8",
                    "condition_text": null,
                    "total_quantity": 0,
                    "pending_quantity_delta": 0,
                    "price_amount_text": "?",
                    "price_amount_minor": null,
                    "reference_columns": {
                        "TCGplayer Id": "8",
                        "Total Quantity": "0",
                        "Condition": "",
                    },
                    "row_number": 4,
                },
            ])
        );
        assert_eq!(rows.some(), None);
    }

    #[test]
    fn a_large_file_is_stored_in_parts() {
        let rows: String = (1..=20_000)
            .map(|id| format!("{id},1,0,1.00,NM\n"))
            .collect();
        let file = format!("{HEAD}\n{rows}");
        let sheet = read(&file).unwrap();
        let mut rows = sheet.rows(&file);
        let parts: Vec<String> = std::iter::from_fn(|| rows.some()).collect();
        assert!(parts.len() > 2 && parts.iter().all(|part| part.len() < SOME + 1_000));
        let stored = parts.iter().map(|part| {
            let part: Vec<Value> = serde_json::from_str(part).unwrap();
            part.len()
        });
        assert_eq!(stored.sum::<usize>(), 20_000);
    }

    #[test]
    fn a_price_is_whole_cents() {
        for (text, right) in [
            ("0", Some(0)),
            ("0.5", Some(50)),
            ("12.340", Some(1_234)),
            ("90071992547409.91", Some(9_007_199_254_740_991)),
            ("90071992547409.92", None),
            ("1.001", None),
            ("1.", None),
            (".5", None),
            ("01", None),
            ("1,000", None),
            ("-1", None),
            ("$1", None),
            ("", None),
        ] {
            assert_eq!(cents(text), right, "{text}");
        }
        assert_eq!(cents(&"9".repeat(40)), None);
    }

    fn live_row(over: &[(&str, &str)]) -> String {
        let field = |name: &&str| {
            let over = over.iter().find(|(column, _)| column == name);
            let text = over.map_or("0", |(_, text)| *text);
            format!("\"{}\"", text.replace('"', "\"\""))
        };
        LIVE.iter().map(field).collect::<Vec<_>>().join(",")
    }

    fn photographed(rows: &[String]) -> Value {
        let file = format!(
            "{}\n{}\n{}",
            LIVE.join(","),
            live_row(&[(ID, "1")]),
            rows.join("\n")
        );
        let sheet = Sheet::read(&file, Surface::Live, None).unwrap();
        let customs = sheet.customs(&file);
        assert!(sheet.count == 1 && customs.len() <= sheet.customs);
        serde_json::from_str(&customs).unwrap()
    }

    #[test]
    fn a_listing_with_photos_is_kept_beside_the_rows() {
        assert_eq!(photographed(&[]), json!([]));
        let first = live_row(&[
            (ID, "C-700"),
            ("Product Line", "Pokemon"),
            ("Title", "a \"b\""),
            (CONDITION, "Near Mint"),
            (TOTAL, "1"),
            (PRICE, "120.00"),
            (PHOTO, "https://pictures.example/700.jpg?token=x"),
        ]);
        let second = live_row(&[
            (ID, &format!("C-{}", "0".repeat(40))),
            ("Title", "a\0b"),
            (CONDITION, ""),
            (TOTAL, "many"),
            (PRICE, ""),
            (PHOTO, ""),
        ]);
        assert_eq!(
            photographed(&[first, second]),
            json!([
                {
                    "externalId": "C-700", "productLine": "Pokemon", "setName": "0", "productName": "0",
                    "title": "a \"b\"", "number": "0", "conditionText": "Near Mint", "quantity": 1,
                    "priceAmountText": "120.00", "priceAmountMinor": 12_000,
                    "photoUrl": "https://pictures.example/700.jpg", "rowNumber": 3,
                },
                {
                    "externalId": format!("C-{}", "0".repeat(40)), "productLine": "0", "setName": "0",
                    "productName": "0", "title": "", "number": "0", "conditionText": null, "quantity": null,
                    "priceAmountText": "", "priceAmountMinor": null, "photoUrl": null, "rowNumber": 4,
                },
            ])
        );
        let many = [
            "0", "1000000", "1000001", "-0", "-1", "01", "1.0", "", "9999999",
        ];
        let rows = many.iter().enumerate();
        let rows = rows.map(|(at, many)| live_row(&[(ID, &format!("C-{at}")), (TOTAL, many)]));
        let told = photographed(&rows.collect::<Vec<_>>());
        let told = told.as_array().unwrap().iter();
        let none = Value::Null;
        assert_eq!(
            told.map(|one| &one["quantity"]).collect::<Vec<_>>(),
            [
                &json!(0),
                &json!(1_000_000),
                &none,
                &none,
                &none,
                &none,
                &none,
                &none,
                &none
            ]
        );
        // A staged file says nothing of them that is kept.
        let sheet = read(&format!("{HEAD}\nC-1,1,0,,\n1,0,0,,")).unwrap();
        assert_eq!((sheet.count, sheet.customs), (1, 0));
    }

    /// What `URL.parse` of Node.js 24 makes of each address.
    #[test]
    fn the_address_of_a_photo_is_https_and_has_no_query() {
        for (said, right) in [
            (
                "https://pictures.example/listing/700.jpg?token=private",
                Some("https://pictures.example/listing/700.jpg"),
            ),
            (
                "HTTPS://Pictures.Example:443/a",
                Some("https://pictures.example/a"),
            ),
            (
                "https://p.example:8443/a b/\u{e9}.jpg#x",
                Some("https://p.example:8443/a%20b/%C3%A9.jpg"),
            ),
            (
                "https://user:secret@p.example/a",
                Some("https://p.example/a"),
            ),
            (
                "https://b\u{fc}cher.example/\u{df}",
                Some("https://xn--bcher-kva.example/%C3%9F"),
            ),
            ("https://p.example", Some("https://p.example/")),
            (
                "https://p.example/a/../b/./c",
                Some("https://p.example/b/c"),
            ),
            (
                "https://p.example/%2e%2E/x%zz",
                Some("https://p.example/x%zz"),
            ),
            (
                "  https://p.example/a\t/b\n ",
                Some("https://p.example/a/b"),
            ),
            ("https://p.example/a^b", Some("https://p.example/a%5Eb")),
            ("https://p.example/a|c", Some("https://p.example/a|c")),
            (
                "https://p.example/`{d}'\"<e>\\f",
                Some("https://p.example/%60%7Bd%7D'%22%3Ce%3E/f"),
            ),
            ("http://p.example/a", None),
            ("not an address", None),
            ("", None),
            ("//p.example/a", None),
            ("https://", None),
            ("https:p.example/a", Some("https://p.example/a")),
            ("https://1.2.3/a", Some("https://1.2.0.3/a")),
            ("https://[::1]:80/a", Some("https://[::1]:80/a")),
            (
                "https://p.example/\u{1f600}",
                Some("https://p.example/%F0%9F%98%80"),
            ),
            ("https://a b/c", None),
            ("https://p_x.example/a", Some("https://p_x.example/a")),
            ("https://\u{ff25}\u{ff38}.com/a", Some("https://ex.com/a")),
            (
                "https://p.example/a;b=1,2&3@4:5",
                Some("https://p.example/a;b=1,2&3@4:5"),
            ),
            ("blob:https://p.example/a", None),
            ("https://p.example./a", Some("https://p.example./a")),
            ("https://-a-.example/x", Some("https://-a-.example/x")),
            // Node.js keeps this one. The name is none that a host can have.
            ("https://xn--a/x", None),
            (
                "https://p.example/\u{85}\u{a0}x",
                Some("https://p.example/%C2%85%C2%A0x"),
            ),
            ("https://p.example:0/a", Some("https://p.example:0/a")),
            ("https://p.example:65536/a", None),
            ("https://ex%41mple.com/a", Some("https://example.com/a")),
            ("https://a%00b/c", None),
            ("https://p.example/\u{1}", Some("https://p.example/")),
            ("https://0x7f.1/a", Some("https://127.0.0.1/a")),
        ] {
            let fields: Vec<Cow<'_, str>> = LIVE
                .map(|name| {
                    if name == PHOTO {
                        said.into()
                    } else {
                        "".into()
                    }
                })
                .into();
            assert_eq!(custom(&fields, 2)["photoUrl"].as_str(), right, "{said:?}");
        }
    }
}
