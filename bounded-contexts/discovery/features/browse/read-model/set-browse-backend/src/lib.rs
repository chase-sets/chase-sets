mod editions;
mod search_grid;
mod sections;

pub use editions::{PrintingCount, SetEdition, SetPrintings};
pub use search_grid::{SetGridError, read_set_grid};
pub use sections::{SectionRow, SetRelease, SetSection, SetSections};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;

const LOOKUP_SET: &str = "SELECT
       record.reference_record_id,
       record.type_key,
       record.key,
       record.slug,
       record.name,
       record.attributes,
       artwork.logo,
       artwork.symbol,
       record.status,
       record.updated_at::text AS updated_at
     FROM discovery_search_catalog_reference_records AS record
     LEFT JOIN discovery_reference_artwork AS artwork ON artwork.reference_record_id = record.reference_record_id
     LEFT JOIN discovery_slug_redirects AS redirect
       ON redirect.entity_kind = 'reference-record'
      AND redirect.slug = $1
     WHERE record.type_key = ANY($2::text[])
       AND (
         record.slug = $1
         OR record.reference_record_id = $1
         OR record.reference_record_id = redirect.entity_id
         OR record.slug = redirect.target_slug
       )
     ORDER BY (record.slug = $1) DESC
     LIMIT 1";
const READ_REFERENCE_BATCH: &str =
    "SELECT reference_record_id, type_key, key, name, attributes, relationships, status
     FROM discovery_search_catalog_reference_records
     WHERE reference_record_id = ANY($1)";
const MAX_REFERENCE_EXPANSION_DEPTH: usize = 4;
/// The types of reference that are a set.
pub const SET_TYPES: [&str; 2] = ["set", "expansion"];
const GRID_LIMIT: usize = 60;

#[derive(Debug)]
pub struct SetLookup<'a> {
    pub slug: &'a str,
}

impl SetLookup<'_> {
    pub const fn statement(&self) -> &'static str {
        LOOKUP_SET
    }

    pub const fn type_keys(&self) -> &'static [&'static str] {
        &SET_TYPES
    }
}

#[derive(Debug)]
pub struct ReferenceBatch<'a> {
    pub ids: &'a [String],
}

impl ReferenceBatch<'_> {
    pub const fn statement(&self) -> &'static str {
        READ_REFERENCE_BATCH
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct SetGrid<'a> {
    pub reference_id: &'a str,
    pub type_key: &'a str,
    /// Of a page of one edition alone.
    pub edition: Option<&'a SetEdition>,
    pub status: &'static str,
    pub limit: usize,
    pub include_total: bool,
    pub load_facets: bool,
    pub load_market_summaries: bool,
}

/// A picture of a set or a game: `DiscoveryReferencePicture`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct Picture {
    pub url: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Deserialize)]
pub struct SetRecord {
    pub reference_record_id: String,
    pub type_key: String,
    pub key: String,
    pub slug: String,
    pub name: String,
    pub attributes: Value,
    pub logo: Option<Picture>,
    pub symbol: Option<Picture>,
    pub status: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize)]
pub struct ReferenceRecord {
    pub reference_record_id: String,
    pub type_key: String,
    pub name: String,
    pub attributes: Value,
    pub relationships: Value,
}

/// A relationship that is null, which no reference may have.
#[derive(Debug, PartialEq, Eq)]
pub struct NullRelationship;

/// References, and what they lead to in up to four steps. Whoever reads it asks for what is `missing` and
/// adds what there is of that, until nothing is.
#[derive(Debug, Default)]
pub struct ReferenceGraph {
    records: HashMap<String, ReferenceRecord>,
    frontier: Vec<String>,
    steps: usize,
}

impl ReferenceGraph {
    /// Each root is named once.
    pub fn from_roots(roots: Vec<String>) -> Self {
        Self {
            frontier: roots,
            ..Self::default()
        }
    }

    pub fn missing(&self) -> Option<ReferenceBatch<'_>> {
        let ids = &self.frontier;
        (self.steps <= MAX_REFERENCE_EXPANSION_DEPTH && !ids.is_empty())
            .then_some(ReferenceBatch { ids })
    }

    pub fn add(&mut self, rows: Vec<ReferenceRecord>) -> Result<(), NullRelationship> {
        if rows.iter().any(|row| {
            row.relationships
                .as_array()
                .is_some_and(|edges| edges.iter().any(Value::is_null))
        }) {
            return Err(NullRelationship);
        }
        let mut seen = HashSet::new();
        self.frontier = rows
            .iter()
            .flat_map(related_ids)
            .filter(|id| seen.insert(*id))
            .map(str::to_owned)
            .collect();
        self.records.extend(
            rows.into_iter()
                .map(|row| (row.reference_record_id.clone(), row)),
        );
        self.frontier.retain(|id| !self.records.contains_key(id));
        self.steps += 1;
        Ok(())
    }

    pub fn get(&self, id: &str) -> Option<&ReferenceRecord> {
        self.records.get(id)
    }

    /// The nearest of a type that a reference leads to, which is never the reference itself.
    pub fn nearest(&self, root: &str, type_key: &str) -> Option<&ReferenceRecord> {
        let record = self.get(root)?;
        let mut queue = VecDeque::from([(record, 0)]);
        let mut visited = HashSet::from([record.reference_record_id.as_str()]);
        while let Some((node, depth)) = queue.pop_front() {
            if depth == MAX_REFERENCE_EXPANSION_DEPTH {
                continue;
            }
            for child in related_ids(node).filter_map(|id| self.get(id)) {
                if visited.insert(child.reference_record_id.as_str()) {
                    if child.type_key == type_key {
                        return Some(child);
                    }
                    queue.push_back((child, depth + 1));
                }
            }
        }
        None
    }
}

pub struct GridResult<Item> {
    pub total: Option<usize>,
    pub items: Vec<Item>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum SetBrowseError<E> {
    Read(E),
    NullRelationship,
}

/// The grid is the shared Discovery search for one reference, with no free text
/// or query vocabulary. No database connection or API authority lives here.
pub trait SetBrowseReads {
    type Item;
    type Error;

    fn lookup_set(
        &mut self,
        read: SetLookup<'_>,
    ) -> impl Future<Output = Result<Option<SetRecord>, Self::Error>> + Send;

    fn reference_batch(
        &mut self,
        read: ReferenceBatch<'_>,
    ) -> impl Future<Output = Result<Vec<ReferenceRecord>, Self::Error>> + Send;

    fn set_printings(
        &mut self,
        read: SetPrintings<'_>,
    ) -> impl Future<Output = Result<Vec<PrintingCount>, Self::Error>> + Send;

    fn set_sections(
        &mut self,
        read: SetSections<'_>,
    ) -> impl Future<Output = Result<Vec<SectionRow>, Self::Error>> + Send;

    fn search_grid(
        &mut self,
        read: SetGrid<'_>,
    ) -> impl Future<Output = Result<GridResult<Self::Item>, Self::Error>> + Send;
}

#[derive(Debug, Serialize)]
pub struct SetPage<Item> {
    pub reference_record_id: String,
    pub type_key: String,
    pub key: String,
    pub slug: String,
    pub name: String,
    pub code: Option<String>,
    pub game: Option<String>,
    pub logo: Option<Picture>,
    pub symbol: Option<Picture>,
    pub release_date: Option<String>,
    pub reference_card_count: Option<u64>,
    pub status: String,
    pub item_count: usize,
    /// The editions of the release, each a set of its own; none when it has one edition only.
    pub editions: Vec<SetEdition>,
    /// The edition this page is of, or None when it is of the whole release.
    pub edition: Option<SetEdition>,
    /// The release this set is a section of, as a gallery is, or None when it is none.
    pub release: Option<SetRelease>,
    /// The sections of the release, whose items its own page has too.
    pub sections: Vec<SetSection>,
    pub items: Vec<Item>,
    pub updated_at: String,
}

/// Accepts the decoded route slug. HTTP routing, localization and freshness
/// checks remain outside this read model.
pub async fn browse_set<S: SetBrowseReads>(
    reads: &mut S,
    slug: &str,
    edition: Option<&str>,
) -> Result<Option<SetPage<S::Item>>, SetBrowseError<S::Error>> {
    let Some(set) = reads
        .lookup_set(SetLookup { slug })
        .await
        .map_err(SetBrowseError::Read)?
    else {
        return Ok(None);
    };
    if set.status != "active" {
        return Ok(None);
    }

    let printings = reads
        .set_printings(SetPrintings {
            type_key: &set.type_key,
            reference_id: &set.reference_record_id,
        })
        .await
        .map_err(SetBrowseError::Read)?;
    let editions = editions::of(&printings);
    let own = edition.and_then(|key| editions.iter().find(|of| of.key == key).cloned());
    if edition.is_some() && own.is_none() {
        return Ok(None);
    }

    let mut graph = ReferenceGraph::from_roots(vec![set.reference_record_id.clone()]);
    while let Some(missing) = graph.missing() {
        let rows = reads.reference_batch(missing).await;
        let rows = rows.map_err(SetBrowseError::Read)?;
        graph
            .add(rows)
            .map_err(|NullRelationship| SetBrowseError::NullRelationship)?;
    }
    let id = &set.reference_record_id;
    let release_id = sections::release_of(id, graph.get(id));
    let rows = reads.set_sections(SetSections { release_id }).await;
    let (release, sections) = sections::of(id, release_id, &rows.map_err(SetBrowseError::Read)?);
    let game = graph.nearest(&set.reference_record_id, "product-line");
    let game = game.map(|game| game.name.clone());
    let GridResult { total, items } = reads
        .search_grid(SetGrid {
            reference_id: &set.reference_record_id,
            type_key: &set.type_key,
            edition: own.as_ref(),
            status: "active",
            limit: GRID_LIMIT,
            include_total: true,
            load_facets: false,
            load_market_summaries: true,
        })
        .await
        .map_err(SetBrowseError::Read)?;

    Ok(Some(SetPage {
        reference_record_id: set.reference_record_id,
        type_key: set.type_key,
        key: set.key,
        slug: set.slug,
        name: set.name,
        code: set_code(&set.attributes).map(str::to_owned),
        game,
        logo: set.logo,
        symbol: set.symbol,
        release_date: release_date(&set.attributes).map(str::to_owned),
        reference_card_count: card_count(set.attributes.get("card-count")),
        status: set.status,
        item_count: total.unwrap_or(items.len()),
        editions,
        edition: own,
        release,
        sections,
        items,
        updated_at: set.updated_at,
    }))
}

fn related_ids(record: &ReferenceRecord) -> impl Iterator<Item = &str> {
    record
        .relationships
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|edge| edge.get("referenceId").and_then(Value::as_str))
}

/// The code printed for a set, by whichever of its attributes holds one first.
pub fn set_code(attributes: &Value) -> Option<&str> {
    // PostgreSQL's JSON object field order reaches Object.entries on the
    // incumbent. serde_json's preserve_order keeps competing code keys in order.
    attributes.as_object()?.iter().find_map(|(key, value)| {
        (key == "abbreviation" || key == "code" || key.ends_with("-set-code"))
            .then(|| nonblank_string(Some(value)))
            .flatten()
    })
}

/// `releaseDateFromAttributes`
pub fn release_date(attributes: &Value) -> Option<&str> {
    nonblank_string(attributes.get("release-date"))
}

fn nonblank_string(value: Option<&Value>) -> Option<&str> {
    value?
        .as_str()
        .filter(|value| !value.trim_matches(js_whitespace).is_empty())
}

fn js_whitespace(c: char) -> bool {
    (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}'
}

fn card_count(value: Option<&Value>) -> Option<u64> {
    let number = match value? {
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => {
            let text = text.trim_matches(js_whitespace);
            if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            text.parse::<f64>().ok()?
        }
        _ => return None,
    };
    // Match Number.isSafeInteger and the incumbent's positive-only check.
    (number > 0.0 && number <= 9_007_199_254_740_991.0 && number.fract() == 0.0)
        .then_some(number as u64)
}
