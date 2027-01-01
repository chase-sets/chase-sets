//! A seller's source made ready to be kept: every row read by its source's adapter, checked, and
//! hashed as `snapshot` checks it when an import job reads it again (`prepareInventoryImportSnapshot`
//! of api/safe-snapshot.ts).
use crate::{
    adapters::{self, Columns, normalize},
    conflicts::{self, Conflicts},
    csv::{self, Row, Sheet},
    selection::plain,
    slab::Slab,
    snapshot::{Header, Invalid, LONGEST_SAVED_LIST, Mode, SourceRow, is_told, leaf, pair, safe},
};
use chase_sets_projection_runner::js;
use serde_json::json;
use std::collections::HashSet;

/// The most rows that are read here. More of them take too long to store for one request.
pub const MOST_ROWS: usize = 100_000;
/// How many rows are stored at a time, and after how many bytes there are enough of them.
const PAGE: usize = 1_000;
const PAGE_BYTES: usize = 512 * 1024;

/// About what a page needs while it is made and stored: for each of its rows, and at most.
const ROW_COST: usize = 4 * 1024;
const PAGE_COST: usize = 4 * 1024 * 1024;
/// What is kept of each row of the whole file: two hashes, and of one of eBay what other rows are
/// compared with.
const HASHES: usize = 64;
const COMPARED: usize = 400;
/// More than anybody has.
const BEYOND: usize = 1024 * 1024 * 1024;

/// What a seller sends.
pub struct Sent {
    pub account: String,
    pub source: Option<String>,
    pub mode: Option<String>,
    /// Where a row's stock goes that names no storage location.
    pub location: Option<String>,
    pub file: File,
}

#[derive(Debug)]
pub enum File {
    Text(Result<Sheet, csv::Unread>),
    /// Rows that were read before.
    Rows(Vec<Given>),
}

#[derive(Debug)]
pub struct Given {
    pub number: i64,
    pub columns: Vec<(String, String)>,
}

impl Given {
    fn is_large(&self) -> bool {
        let columns = self.columns.iter();
        let bytes: usize = columns.map(|(name, text)| name.len() + text.len()).sum();
        self.columns.len() > csv::MOST_COLUMNS || bytes > csv::MOST_BYTES
    }
}

/// The rows of a file, which can be gone through more than once.
#[derive(Debug)]
enum Rows {
    Sheet(Sheet),
    Given(Vec<Given>),
}

impl Rows {
    fn each(&self) -> Box<dyn Iterator<Item = Row<'_>> + '_> {
        match self {
            Self::Sheet(sheet) => Box::new(sheet.rows()),
            Self::Given(rows) => Box::new(rows.iter().map(|row| {
                let columns = row.columns.iter();
                Row {
                    number: row.number,
                    place: usize::try_from(row.number).unwrap_or_default(),
                    columns: columns
                        .map(|(name, text)| (&**name, text.as_str().into()))
                        .collect(),
                }
            })),
        }
    }
}

impl File {
    fn count(&self) -> usize {
        match self {
            Self::Text(sheet) => sheet.as_ref().map_or(0, |sheet| sheet.count),
            Self::Rows(rows) => rows.len(),
        }
    }
}

impl Sent {
    fn source(&self) -> &str {
        let source = js::trim(self.source.as_deref().unwrap_or_default());
        if source.is_empty() {
            "native-csv"
        } else {
            source
        }
    }

    /// Whether it has a row that is larger than is read here.
    pub fn is_large(&self) -> bool {
        match &self.file {
            File::Text(sheet) => matches!(sheet, Err(csv::Unread::Large)),
            File::Rows(rows) => rows.iter().any(Given::is_large),
        }
    }

    /// About how much memory [`prepare`] and storing its rows take beyond what was sent. For a file
    /// that is too large to be read here it is more than there is.
    pub fn needs(&self) -> usize {
        let count = self.file.count();
        if self.is_large() || count > MOST_ROWS {
            return BEYOND;
        }
        let is_compared = self.source() == EBAY;
        let each = HASHES + if is_compared { COMPARED } else { 0 };
        count * each + PAGE_COST.min(count * ROW_COST)
    }
}

/// Why none of a source is taken.
#[derive(Debug, PartialEq, Eq)]
pub enum Refused {
    Unread(csv::Unread),
    /// No source is called that.
    Source,
    /// It has no row.
    Empty,
    Conflicts(Conflicts),
    /// A Live export is taken by itself, and only to replace what there is.
    Live,
    /// A row is none of its source, in these words.
    Row(String),
    Invalid,
}

impl From<Invalid> for Refused {
    fn from(_: Invalid) -> Self {
        Self::Invalid
    }
}

/// How the rows of a source are read.
#[derive(Debug)]
struct Reading {
    source: String,
    location: Option<String>,
}

impl Reading {
    fn read(&self, row: &Row<'_>) -> Result<SourceRow, Invalid> {
        self.told(row).map_err(|_| Invalid)
    }

    /// The same, or what its source says of a row that is none of it. Nothing is said of what is no row at all.
    fn told(&self, row: &Row<'_>) -> Result<SourceRow, Option<String>> {
        let columns = row.columns.iter();
        let columns: Vec<_> = columns.map(|(name, text)| (*name, &**text)).collect();
        if row.number < 1 || columns.iter().any(|(_, text)| text.contains(is_control)) {
            return Err(None);
        }
        let number = i32::try_from(row.number).map_err(|_| None)?;
        let read = normalize(&self.source, number, &columns, self.location.as_deref());
        read.map_err(|unread| match unread {
            adapters::Unread::Row(words) => Some(words),
            adapters::Unread::Source => None,
        })
    }

    /// Why rows are refused of which one could not be kept. What is no row at all counts before what its source says of
    /// another, wherever they are.
    fn refusal(&self, rows: &Rows) -> Refused {
        let mut said = None;
        for row in rows.each() {
            match self.told(&row) {
                Err(None) => return Refused::Invalid,
                Err(words) if said.is_none() => said = words,
                _ => {}
            }
        }
        said.map_or(Refused::Invalid, Refused::Row)
    }

    /// A row as it is kept, and whether it is one of a Live export. Of that only its stock is read, and
    /// what else it says is let go.
    fn keep(&self, sent: &Row<'_>) -> Result<(SourceRow, bool), Invalid> {
        let row = self.read(sent)?;
        if self.source == "tcgplayer-csv" && is_live(&row) {
            let values = row.values.clone();
            let columns = values.iter().map(|(name, text)| (&**name, &**text));
            return Ok((keep(&columns.collect::<Vec<_>>(), row)?, true));
        }
        let columns = sent.columns.iter();
        let columns: Vec<_> = columns.map(|(name, text)| (*name, &**text)).collect();
        Ok((keep(&columns, row)?, false))
    }
}

fn is_live(row: &SourceRow) -> bool {
    row.value("pendingQuantityDelta").is_some()
}

type Hash = [u8; 32];

/// A source as it is kept. Its rows are read again wherever they are gone through, so that a large file
/// is never held in rows.
#[derive(Debug)]
pub struct Snapshot {
    pub header: Header,
    rows: Rows,
    reading: Reading,
    /// The hashes of the rows, and above them the hashes of each two, up to one.
    levels: Vec<Vec<Hash>>,
}

/// The header has a hash of every row.
impl PartialEq for Snapshot {
    fn eq(&self, other: &Self) -> bool {
        self.header == other.header
    }
}

impl Snapshot {
    /// The rows as they are kept.
    pub fn rows(&self) -> impl Iterator<Item = SourceRow> {
        let rows = self.rows.each();
        rows.map_while(|row| Some(self.reading.keep(&row).ok()?.0))
    }

    pub fn numbers(&self) -> Box<dyn Iterator<Item = i64> + Send + '_> {
        match &self.rows {
            Rows::Sheet(_) => Box::new((2..).take(self.levels[0].len())),
            Rows::Given(rows) => Box::new(rows.iter().map(|row| row.number)),
        }
    }

    /// Hands over the rows as their table keeps them, a page at a time in JSON, as long as they are
    /// taken: each `row` with its `index` and the `proof` that the header's hash is of it.
    pub fn pages(&self, mut take: impl FnMut(String) -> bool) {
        let (mut page, mut count) = (String::new(), 0);
        for (index, row) in self.rows().enumerate() {
            page.push(if page.is_empty() { '[' } else { ',' });
            let (row, proof) = (js::stringify(&row.json()), self.proof(index));
            page += &format!(r#"{{"row":{row},"index":{index},"proof":[{proof}]}}"#);
            count += 1;
            if count == PAGE || page.len() >= PAGE_BYTES {
                page.push(']');
                if !take(std::mem::take(&mut page)) {
                    return;
                }
                count = 0;
            }
        }
        if !page.is_empty() {
            page.push(']');
            take(page);
        }
    }

    fn proof(&self, mut index: usize) -> String {
        let above = &self.levels[..self.levels.len() - 1];
        let steps = above.iter().map(|level| {
            let is_left = index.is_multiple_of(2);
            let beside = if is_left { index + 1 } else { index - 1 };
            let hash = hex(level.get(beside).unwrap_or(&level[index]));
            index /= 2;
            let side = if is_left { "right" } else { "left" };
            format!(r#"{{"side":"{side}","hash":"{hash}"}}"#)
        });
        steps.collect::<Vec<_>>().join(",")
    }
}

const EBAY: &str = "ebay-csv";

/// `prepareInventoryImportSnapshot`
pub fn prepare(sent: Sent) -> Result<Snapshot, Refused> {
    let mode = sent.mode.as_deref();
    let mode = mode.map(|mode| Mode::read(mode).ok_or(Invalid));
    let mode = mode.transpose()?;
    let source = sent.source().to_owned();
    if !Header::knows(&source) {
        return Err(Refused::Source);
    }
    let count = sent.file.count();
    let rows = match sent.file {
        File::Text(sheet) => Rows::Sheet(sheet.map_err(Refused::Unread)?),
        File::Rows(rows) => Rows::Given(rows),
    };
    if count == 0 {
        return Err(Refused::Empty);
    }
    let longest = if source == "saved-list" {
        LONGEST_SAVED_LIST
    } else {
        MOST_ROWS
    };
    if count > longest {
        return Err(Refused::Invalid);
    }
    // A file's rows are counted, and rows that are given have numbers of their own.
    if let Rows::Given(rows) = &rows {
        let mut seen = HashSet::with_capacity(count);
        if !rows.iter().all(|row| seen.insert(row.number)) {
            return Err(Refused::Invalid);
        }
    }
    let reading = Reading {
        source,
        location: sent.location,
    };
    if reading.source == EBAY {
        let read = |row: Row<'_>| Ok((row.place, reading.read(&row)?));
        let conflicts = conflicts::find(|| rows.each().map(read))?;
        if conflicts.total > 0 {
            return Err(Refused::Conflicts(conflicts));
        }
    }
    let mut leaves = Vec::with_capacity(count);
    let (mut from_live, mut all_live) = (false, true);
    for sent in rows.each() {
        let kept = reading.keep(&sent);
        let (row, of_live) = kept.map_err(|Invalid| reading.refusal(&rows))?;
        from_live |= of_live;
        all_live &= is_live(&row);
        leaves.push(bytes(&leaf(&row)));
    }
    let mode = mode.unwrap_or(if from_live { Mode::Replace } else { Mode::Add });
    if from_live && (mode != Mode::Replace || !all_live) {
        return Err(Refused::Live);
    }
    let said = |text: &str| safe(text).map(str::to_owned).ok_or(Invalid);
    let location = reading.location.as_deref().map(said).transpose()?;
    let mut header = Header {
        account: said(&sent.account)?,
        source: reading.source.clone(),
        adapter: Header::ADAPTER,
        mode,
        location: location.filter(|location| !location.is_empty()),
        rows: i64::try_from(count).map_err(|_| Invalid)?,
        hash: String::new(),
    };
    let levels = levels(leaves);
    header.hash = header.hash_over(&hex(&levels[levels.len() - 1][0]));
    Ok(Snapshot {
        header,
        rows,
        reading,
        levels,
    })
}

/// `safeRow`: the row with nothing but what an import reads of it.
fn keep(columns: &Columns<'_>, row: SourceRow) -> Result<SourceRow, Invalid> {
    let says = |key: &str| row.value(key);
    let is_theirs = |of: &[_]| {
        let first: Option<&crate::snapshot::Reference> = of.first();
        first.is_some_and(|reference| reference.provider == "tcgplayer")
    };
    let is_live = says("pendingQuantityDelta").is_some()
        && (is_theirs(&row.references) || says("importSkipReason").is_some());
    let is_own = |key: &str| ["namesOneCard", "ebayGrader", "ebayCertificate"].contains(&key);
    let mut values: Vec<(String, String)> = Vec::new();
    // Of what a column and the adapter say under one name, the adapter's counts.
    let unread = columns.iter().filter(|(key, _)| says(key).is_none());
    let told = row.values.iter().map(|(key, text)| (&**key, &**text));
    for (key, text) in unread.copied().chain(told) {
        if !is_own(key) && is_told(key, is_live) {
            values.push((key.into(), safe(text).ok_or(Invalid)?.to_owned()));
        }
    }
    let graded = json!({
        "ebayGrader": says("ebayGrader").unwrap_or_default(),
        "ebayCertificate": says("ebayCertificate").unwrap_or_default(),
    });
    // Kept only together, as the card they name.
    if let Some(slab) = Slab::of(&graded) {
        values.push(("namesOneCard".into(), "true".into()));
        let is_safe = |text: &String| safe(text) == Some(text);
        if is_safe(&slab.company) && is_safe(&slab.number) {
            values.push(("ebayGrader".into(), slab.company));
            values.push(("ebayCertificate".into(), slab.number));
        }
    }
    values.sort_by(|(a, _), (b, _)| (a.len(), a).cmp(&(b.len(), b)));
    let said = |text: &str| safe(text).map(str::to_owned).ok_or(Invalid);
    let mut references = row.references.clone();
    for reference in &mut references {
        reference.provider = said(&reference.provider)?;
        reference.key = said(&reference.key)?;
        reference.name = reference.name.as_deref().map(said).transpose()?;
    }
    let options = row.options.iter();
    let options = options.map(|(dimension, option)| Ok((said(dimension)?, said(option)?)));
    let mut options = options.collect::<Result<Vec<_>, Invalid>>()?;
    for (name, text) in columns {
        let name = plain(name);
        let is_known = |(dimension, _): &(String, String)| dimension.to_lowercase() == name;
        if ["condition", "form"].contains(&&*name)
            && !js::trim(text).is_empty()
            && !options.iter().any(is_known)
        {
            options.push((name, said(text)?));
        }
    }
    let mut kept = SourceRow {
        number: row.number,
        values,
        references,
        options,
        fingerprint: String::new(),
    };
    if !kept.is_bounded() {
        return Err(Invalid);
    }
    kept.fingerprint = kept.hash();
    Ok(kept)
}

/// `snapshotTree`
fn levels(leaves: Vec<Hash>) -> Vec<Vec<Hash>> {
    let mut levels = vec![leaves];
    while let Some(last) = levels.last().filter(|last| last.len() > 1) {
        let next = last.chunks(2);
        let next = next.map(|two| bytes(&pair(&hex(&two[0]), &hex(two.last().unwrap_or(&two[0])))));
        levels.push(next.collect());
    }
    levels
}

fn bytes(hex: &str) -> Hash {
    let digit = |at: usize| match hex.as_bytes()[at] {
        digit @ b'0'..=b'9' => digit - b'0',
        letter => letter - b'a' + 10,
    };
    std::array::from_fn(|at| digit(2 * at) << 4 | digit(2 * at + 1))
}

fn hex(hash: &Hash) -> String {
    let digits = hash.iter().flat_map(|byte| [byte >> 4, byte & 15]);
    digits
        .map(|digit| char::from(b"0123456789abcdef"[usize::from(digit)]))
        .collect()
}

fn is_control(c: char) -> bool {
    matches!(c, '\0'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{fffd}')
}
