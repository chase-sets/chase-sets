use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
};

use serde::{Deserialize, Serialize};

use super::{
    FacetKind, FacetValue, FacetValueRead, FacetValueRow, LexicalRequest, PlanError, SearchTerms,
    compile_facet_values, filters::grouped,
};
use crate::js_whitespace;

const FACET_GROUP_LIMIT: usize = 10;

#[derive(Debug, Deserialize)]
pub struct FacetSummary {
    pub kind: FacetKind,
    pub id: String,
    pub label: String,
    pub coverage: i32,
    pub distinct_count: i32,
}

#[derive(Debug, Serialize)]
pub struct FacetGroup {
    pub kind: FacetKind,
    pub id: String,
    pub label: String,
    pub values: Vec<FacetValue>,
}

#[derive(Debug)]
pub struct FacetGroupRead<'a> {
    pub summary: &'a FacetSummary,
    pub query: FacetValueRead,
    response_position: usize,
}

#[derive(Debug)]
pub struct FacetValueBatch<'a> {
    reads: Vec<FacetGroupRead<'a>>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct FacetBatchLengthError {
    pub expected: usize,
    pub received: usize,
}

impl std::fmt::Display for FacetBatchLengthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "expected {} facet read results, received {}",
            self.expected, self.received
        )
    }
}

impl std::error::Error for FacetBatchLengthError {}

impl<'a> FacetValueBatch<'a> {
    pub fn reads(&self) -> &[FacetGroupRead<'a>] {
        &self.reads
    }

    /// Supply row batches in read order. Empty results disappear without
    /// backfilling a lower-ranked facet.
    pub fn finish(
        self,
        rows: Vec<Vec<FacetValueRow>>,
    ) -> Result<Vec<FacetGroup>, FacetBatchLengthError> {
        if self.reads.len() != rows.len() {
            return Err(FacetBatchLengthError {
                expected: self.reads.len(),
                received: rows.len(),
            });
        }
        let mut groups: Vec<_> = self
            .reads
            .into_iter()
            .zip(rows)
            .filter_map(|(read, rows)| {
                if rows.is_empty() {
                    return None;
                }
                let FacetSummary {
                    kind, id, label, ..
                } = read.summary;
                Some((
                    read.response_position,
                    FacetGroup {
                        kind: *kind,
                        id: id.clone(),
                        label: label.clone(),
                        values: read.query.values(rows),
                    },
                ))
            })
            .collect();
        groups.sort_unstable_by_key(|(position, _)| *position);
        Ok(groups.into_iter().map(|(_, group)| group).collect())
    }
}

#[derive(Clone, Copy)]
struct Ranked<'a> {
    summary: &'a FacetSummary,
    priority: u8,
}

impl<'a> Ranked<'a> {
    fn key(self) -> (FacetKind, &'a str) {
        (self.summary.kind, &self.summary.id)
    }

    fn compare(self, other: Self, collate: &impl Fn(&str, &str) -> Ordering) -> Ordering {
        other
            .priority
            .cmp(&self.priority)
            .then_with(|| other.summary.coverage.cmp(&self.summary.coverage))
            .then_with(|| {
                other
                    .summary
                    .distinct_count
                    .cmp(&self.summary.distinct_count)
            })
            .then_with(|| collate(&self.summary.label, &other.summary.label))
            .then_with(|| collate(&self.summary.id, &other.summary.id))
    }
}

/// Compile the value reads after the summary. The caller must supply a stable
/// collation matching the incumbent's locale, options and data. In particular,
/// Unicode-equivalent spellings can compare equal; byte order is not a fallback.
pub fn compile_facet_group_reads<'a>(
    request: &LexicalRequest,
    terms: Option<&SearchTerms>,
    summary_rows: &'a [FacetSummary],
    collate: impl Fn(&str, &str) -> Ordering,
) -> Result<FacetValueBatch<'a>, PlanError> {
    let selected: HashMap<_, HashSet<_>> =
        [FacetKind::Field, FacetKind::Reference, FacetKind::Dimension]
            .into_iter()
            .map(|kind| {
                (
                    kind,
                    grouped(request, kind)
                        .into_iter()
                        .map(|(id, _)| id)
                        .collect(),
                )
            })
            .collect();
    let mut top: Vec<_> = summary_rows
        .iter()
        .filter(|row| row.coverage > 0 && row.distinct_count > 0)
        .map(|row| Ranked {
            summary: row,
            priority: priority(row),
        })
        .collect();
    top.sort_by(|left, right| left.compare(*right, &collate));

    let mut chosen = Vec::new();
    let mut slots = HashMap::new();
    let mut insert = |chosen: &mut Vec<Ranked<'a>>, ranked: Ranked<'a>| {
        let position = slots.entry(ranked.key()).or_insert(chosen.len());
        if *position == chosen.len() {
            chosen.push(ranked);
        } else {
            chosen[*position] = ranked;
        }
    };
    for row in &top {
        let summary = row.summary;
        if selected[&summary.kind].contains(&summary.id) {
            insert(&mut chosen, *row);
        }
    }
    for row in top {
        if chosen.len() >= FACET_GROUP_LIMIT {
            break;
        }
        insert(&mut chosen, row);
    }

    let mut final_order: Vec<_> = (0..chosen.len()).collect();
    final_order.sort_by(|&left, &right| chosen[left].compare(chosen[right], &collate));
    let mut positions = vec![0; chosen.len()];
    for (position, index) in final_order.into_iter().enumerate() {
        positions[index] = position;
    }
    let reads = chosen
        .into_iter()
        .zip(positions)
        .map(|(ranked, response_position)| {
            let summary = ranked.summary;
            let query = compile_facet_values(request, terms, summary.kind, &summary.id)?;
            Ok(FacetGroupRead {
                summary,
                query,
                response_position,
            })
        })
        .collect::<Result<Vec<_>, PlanError>>()?;
    Ok(FacetValueBatch { reads })
}

fn priority(row: &FacetSummary) -> u8 {
    let text = format!("{} {}", row.id, row.label).to_lowercase();
    let words: Vec<_> = text
        .split(|c| js_whitespace(c) || matches!(c, '-' | '_' | ':'))
        .filter(|word| !word.is_empty())
        .collect();
    let has = |terms: &[&str]| words.windows(terms.len()).any(|part| part == terms);
    if ["expansion", "series", "manufacturer", "brand"]
        .iter()
        .any(|term| has(&[*term]))
        || has(&["product", "line"])
    {
        100
    } else if has(&["condition"]) || has(&["grade"]) {
        90
    } else if has(&["rarity"])
        || has(&["variant"])
        || has(&["card", "number"])
        || has(&["release", "year"])
    {
        80
    } else {
        match row.kind {
            FacetKind::Reference => 60,
            FacetKind::Dimension => 40,
            FacetKind::Field => 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_value_batch_is_not_treated_as_empty() {
        let request = serde_json::from_str("{}").unwrap();
        let summaries = [FacetSummary {
            kind: FacetKind::Reference,
            id: "set".into(),
            label: "Set".into(),
            coverage: 2,
            distinct_count: 2,
        }];
        let batch = compile_facet_group_reads(&request, None, &summaries, |a, b| a.cmp(b)).unwrap();
        assert!(matches!(
            batch.finish(vec![]),
            Err(FacetBatchLengthError {
                expected: 1,
                received: 0
            })
        ));
    }
}
