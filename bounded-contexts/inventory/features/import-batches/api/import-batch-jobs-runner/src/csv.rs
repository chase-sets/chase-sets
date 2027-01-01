//! A seller's file read into rows, whole or not at all (domain/csv.ts). Its rows are read again
//! wherever they are gone through, so that a large file is never held twice.
use chase_sets_projection_runner::js;
use std::{borrow::Cow, collections::HashSet, iter::Peekable, str::Chars};

/// A row with more columns or bytes than this is none of a list of cards. It would need many times its
/// size in memory.
pub const MOST_COLUMNS: usize = 2_000;
pub const MOST_BYTES: usize = 256 * 1024;

/// Why a file is not read, and the row of the seller's spreadsheet it stopped at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unread {
    Encoding,
    Headers(usize),
    Columns(usize),
    Quotes(usize, Quote),
    /// A row is larger than is read here.
    Large,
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
            if at == 0 {
                sheet.names = record.iter().map(|name| js::trim(name).into()).collect();
                let known: HashSet<_> = sheet.names.iter().map(|name| plain(name)).collect();
                if sheet.names.iter().any(String::is_empty) || known.len() < sheet.names.len() {
                    wrong = Some(Unread::Headers(place));
                }
            } else {
                sheet.count += 1;
                if record.len() != sheet.names.len() {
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
            let names = self.names.iter().map(String::as_str);
            let values = record.ok()?.into_iter();
            let values = values.map(|value| js::trim(&value).to_owned().into());
            Some(Row {
                number,
                place,
                columns: names.zip(values).collect(),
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
fn said(text: &str) -> impl Iterator<Item = (usize, Result<Vec<String>, Unread>)> {
    let records = (1..).zip(Records {
        rest: text.chars().peekable(),
        at: 0,
        is_over: false,
    });
    records.filter(|(_, record)| match record {
        Ok(record) => record.iter().any(|value| !js::trim(value).is_empty()),
        Err(_) => true,
    })
}

/// `parseRecords`, one record after the other.
struct Records<'a> {
    rest: Peekable<Chars<'a>>,
    at: usize,
    is_over: bool,
}

impl Iterator for Records<'_> {
    type Item = Result<Vec<String>, Unread>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.is_over {
            return None;
        }
        self.at += 1;
        let (mut record, mut value) = (Vec::new(), String::new());
        let (mut is_quoted, mut was_quoted) = (false, false);
        let mut left = MOST_BYTES;
        while let Some(next) = self.rest.next() {
            left = left.saturating_sub(next.len_utf8());
            if left == 0 {
                return self.stop(Unread::Large);
            }
            match next {
                '"' if is_quoted && self.rest.next_if_eq(&'"').is_some() => value.push('"'),
                '"' if !is_quoted && (was_quoted || !value.is_empty()) => {
                    return self.stop(Unread::Quotes(self.at, Quote::Within));
                }
                '"' => {
                    was_quoted = is_quoted;
                    is_quoted = !is_quoted;
                }
                ',' if !is_quoted => {
                    record.push(std::mem::take(&mut value));
                    was_quoted = false;
                    if record.len() == MOST_COLUMNS {
                        return self.stop(Unread::Large);
                    }
                }
                '\n' | '\r' if !is_quoted => {
                    if next == '\r' {
                        self.rest.next_if_eq(&'\n');
                    }
                    record.push(value);
                    return Some(Ok(record));
                }
                _ if was_quoted => return self.stop(Unread::Quotes(self.at, Quote::Before)),
                next => value.push(next),
            }
        }
        if is_quoted {
            return self.stop(Unread::Quotes(self.at, Quote::Open));
        }
        self.is_over = true;
        record.push(value);
        Some(Ok(record))
    }
}

impl Records<'_> {
    fn stop(&mut self, why: Unread) -> Option<Result<Vec<String>, Unread>> {
        self.is_over = true;
        Some(Err(why))
    }
}
