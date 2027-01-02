//! A seller's file read into rows, whole or not at all (domain/csv.ts). Its rows are read again
//! wherever they are gone through, so that a large file is never held twice.
use chase_sets_projection_runner::js;
use std::{
    borrow::Cow,
    collections::HashSet,
    iter::{self, Peekable},
    mem,
    str::Chars,
};

/// A row with more columns or bytes than this is none of a list of cards (`importRowLimits`). It would
/// need many times its size in memory.
pub const MOST_COLUMNS: usize = 2_000;
pub const MOST_BYTES: usize = 256 * 1024;

/// Why a file is not read, and the row of the seller's spreadsheet it stopped at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unread {
    Encoding,
    Headers(usize),
    Columns(usize),
    Quotes(usize, Quote),
    /// The row that names the columns is larger than any may be.
    Large(usize),
}

/// What is wrong with the quotes of a row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Quote {
    /// One is in a cell that has none around it.
    Within,
    /// More follows the one that ends a cell.
    Before,
    /// None ends a cell.
    Open,
}

/// A row as its file has it: what each column says, by the column's name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row<'a> {
    /// Counted among the rows that say anything. The first of them names the columns.
    pub number: i64,
    /// Where it is in the spreadsheet.
    pub place: usize,
    pub columns: Vec<(&'a str, Cow<'a, str>)>,
    /// Why it is not read, for its seller.
    pub refusal: Option<String>,
}

/// What is told of a row that is too long.
pub fn too_long(number: i64) -> String {
    format!(
        "Row {number} is larger than 256 KiB, the most one row may have. Shorten it, then import it again."
    )
}

/// What is told of a row that was read before, if it has too many columns or is too long
/// (`importRowWithinLimits`).
pub fn too_large(number: i64, columns: &[(String, String)]) -> Option<String> {
    if columns.len() > MOST_COLUMNS {
        return Some(format!(
            "Row {number} has more than 2,000 columns, the most one row may have. Leave out those you don't need, then import it again."
        ));
    }
    let bytes = columns.iter().map(|(name, text)| name.len() + text.len());
    (bytes.sum::<usize>() > MOST_BYTES).then(|| too_long(number))
}

/// A file whose every row can be read.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Sheet {
    text: String,
    names: Vec<String>,
    /// How many rows follow the names of its columns.
    pub count: usize,
}

impl Sheet {
    /// `parseImportCsvWithHeaders`
    pub fn read(text: String) -> Result<Self, Unread> {
        if text.contains(['\0', '\u{fffd}']) {
            return Err(Unread::Encoding);
        }
        let mut sheet = Self::default();
        // Quotes that do not match are told first, wherever they are.
        let mut wrong = None;
        for (at, (place, record)) in said(&text).enumerate() {
            let record = record?;
            if at == 0 && (record.is_long || record.count > MOST_COLUMNS) {
                wrong = Some(Unread::Large(place));
            } else if at == 0 {
                let names = record.cells.iter();
                sheet.names = names.map(|name| js::trim(name).into()).collect();
                let known: HashSet<_> = sheet.names.iter().map(|name| plain(name)).collect();
                if sheet.names.iter().any(String::is_empty) || known.len() < sheet.names.len() {
                    wrong = Some(Unread::Headers(place));
                }
            } else {
                sheet.count += 1;
                if record.count != sheet.names.len() {
                    wrong = wrong.or(Some(Unread::Columns(place)));
                }
            }
        }
        sheet.text = text;
        wrong.map_or(Ok(sheet), Err)
    }

    pub fn rows(&self) -> impl Iterator<Item = Row<'_>> {
        let rows = (2..).zip(said(&self.text).skip(1));
        rows.map_while(|(number, (place, record))| {
            let record = record.ok()?;
            let names = self.names.iter().map(String::as_str);
            let values = record.cells.iter();
            let values = values.map(|value| js::trim(value).to_owned().into());
            let none = iter::repeat_n(Cow::Borrowed(""), record.count - record.cells.len());
            Some(Row {
                number,
                place,
                columns: names.zip(values.chain(none)).collect(),
                refusal: record.is_long.then(|| too_long(number)),
            })
        })
    }
}

/// What two names of columns have in common that are one name.
fn plain(name: &str) -> String {
    let kept = |c: &char| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == ':';
    name.to_lowercase().chars().filter(kept).collect()
}

/// The records that say anything, each with its place in the spreadsheet.
fn said(text: &str) -> impl Iterator<Item = (usize, Result<Record, Unread>)> {
    let records = (1..).zip(Records {
        rest: text.chars().peekable(),
        at: 0,
        is_over: false,
    });
    records.filter(|(_, record)| match record {
        Ok(record) => record.says,
        Err(_) => true,
    })
}

/// A row of a file, whatever it is for.
#[derive(Default)]
struct Record {
    /// None of one that is too long, and of one with more than any row may have only so many.
    cells: Vec<String>,
    /// How many cells it has.
    count: usize,
    /// Its size in the file, without the end of its line.
    bytes: usize,
    is_long: bool,
    /// Whether any cell says anything.
    says: bool,
}

impl Record {
    fn add(&mut self, cell: String) {
        self.count += 1;
        if !self.is_long && self.count <= MOST_COLUMNS {
            self.cells.push(cell);
        }
    }

    /// Of one that is too long nothing is held, but for how many cells it has.
    fn grow(&mut self, by: usize, cell: &mut String) {
        self.bytes += by;
        if self.bytes > MOST_BYTES {
            self.is_long = true;
            self.cells.clear();
            cell.clear();
        }
    }
}

/// `parseRecords`, one record after the other.
struct Records<'a> {
    rest: Peekable<Chars<'a>>,
    at: usize,
    is_over: bool,
}

impl Iterator for Records<'_> {
    type Item = Result<Record, Unread>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.is_over {
            return None;
        }
        self.at += 1;
        let (mut record, mut value) = (Record::default(), String::new());
        let (mut is_quoted, mut was_quoted, mut has_begun) = (false, false, false);
        while let Some(next) = self.rest.next() {
            if matches!(next, '\n' | '\r') && !is_quoted {
                if next == '\r' {
                    self.rest.next_if_eq(&'\n');
                }
                record.add(value);
                return Some(Ok(record));
            }
            record.grow(next.len_utf8(), &mut value);
            let told = match next {
                '"' if is_quoted && self.rest.next_if_eq(&'"').is_some() => {
                    record.grow(1, &mut value);
                    '"'
                }
                '"' if !is_quoted && (was_quoted || has_begun) => {
                    return self.stop(Unread::Quotes(self.at, Quote::Within));
                }
                '"' => {
                    was_quoted = is_quoted;
                    is_quoted = !is_quoted;
                    continue;
                }
                ',' if !is_quoted => {
                    record.add(mem::take(&mut value));
                    (was_quoted, has_begun) = (false, false);
                    continue;
                }
                _ if was_quoted => return self.stop(Unread::Quotes(self.at, Quote::Before)),
                next => next,
            };
            has_begun = true;
            record.says |= !js::trim(told.encode_utf8(&mut [0; 4])).is_empty();
            if !record.is_long {
                value.push(told);
            }
        }
        if is_quoted {
            return self.stop(Unread::Quotes(self.at, Quote::Open));
        }
        self.is_over = true;
        record.add(value);
        Some(Ok(record))
    }
}

impl Records<'_> {
    fn stop(&mut self, why: Unread) -> Option<Result<Record, Unread>> {
        self.is_over = true;
        Some(Err(why))
    }
}
