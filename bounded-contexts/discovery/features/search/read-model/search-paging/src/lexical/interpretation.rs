//! Rules for turning typed buyer phrases into explicit Discovery filters.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::{Binding, DimensionFilter};

use super::{Statement, text::option_alias};

const MAX_PHRASE_TOKENS: usize = 3;
const LANGUAGES: [(&str, &str, &str); 2] =
    [("english", "en", "English"), ("japanese", "ja", "Japanese")];
// Stable Catalog seed IDs, compared with the incumbent's actual SQL bindings.
// Never infer unapproved dimensions.
const CONDITION: &str = "dim_seed_condition";
const GRADING_COMPANY: &str = "dim_seed_grading_company";
const GRADE: &str = "dim_seed_grade";

pub fn catalog_options_statement() -> Statement {
    Statement {
        kind: Some(super::StatementKind::CatalogOptions),
        sql: "SELECT dimension_id, option_id, code, label, numeric_value::text AS numeric_value
             FROM discovery_search_catalog_dimension_options
             WHERE dimension_id = ANY($1::text[]) AND status = 'active'
             ORDER BY dimension_id, display_order, option_id"
            .into(),
        bindings: vec![Binding::TextArray(
            [CONDITION, GRADING_COMPANY, GRADE]
                .into_iter()
                .map(str::to_owned)
                .collect(),
        )],
    }
}

#[derive(Debug, Deserialize)]
pub struct CatalogOptionRow {
    pub dimension_id: String,
    pub option_id: String,
    pub code: String,
    pub label: String,
    pub numeric_value: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedWord {
    pub raw: String,
    /// The same folded and lowercased key used for option aliases.
    pub key: String,
    /// True for a protected token with no Unicode Number in its raw spelling.
    pub identifier: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogOption {
    pub dimension_id: String,
    pub option_id: String,
    pub label: String,
    pub numeric_value: Option<f64>,
    /// Normalized token sequences for its active label and code, in that order.
    pub aliases: Vec<Vec<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vocabulary {
    pub grading_company_dimension_id: String,
    pub grade_dimension_id: String,
    pub options: Vec<CatalogOption>,
}

impl Vocabulary {
    pub fn from_catalog_rows(rows: Vec<CatalogOptionRow>) -> Self {
        Self {
            grading_company_dimension_id: GRADING_COMPANY.into(),
            grade_dimension_id: GRADE.into(),
            options: rows
                .into_iter()
                .map(|row| CatalogOption {
                    aliases: vec![option_alias(&row.label), option_alias(&row.code)],
                    dimension_id: row.dimension_id,
                    option_id: row.option_id,
                    label: row.label,
                    // The SQL text comes from a NUMERIC column. Preserve null;
                    // NaN does not match any numeric grade, as in JavaScript.
                    numeric_value: row
                        .numeric_value
                        .map(|text| text.parse().unwrap_or(f64::NAN)),
                })
                .collect(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum AppliedFilter {
    Dimension {
        param: String,
        option_id: String,
        label: String,
    },
    Language {
        param: &'static str,
        language: &'static str,
        label: &'static str,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Interpretation {
    pub remaining_query: String,
    pub applied: Vec<AppliedFilter>,
    pub dimension_filters: Vec<DimensionFilter>,
    pub language: Option<&'static str>,
}

#[derive(Clone, Copy)]
enum Target<'a> {
    Dimension(&'a CatalogOption),
    Language(&'static str, &'static str),
}

impl Target<'_> {
    fn same_group(self, other: Self) -> bool {
        match (self, other) {
            (Self::Dimension(left), Self::Dimension(right)) => {
                left.dimension_id == right.dimension_id
            }
            (Self::Language(..), Self::Language(..)) => true,
            _ => false,
        }
    }

    fn same_target(self, other: Self) -> bool {
        self.same_group(other)
            && match (self, other) {
                (Self::Dimension(left), Self::Dimension(right)) => {
                    left.option_id == right.option_id
                }
                (Self::Language(left, _), Self::Language(right, _)) => left == right,
                _ => false,
            }
    }
}

#[derive(PartialEq, Eq)]
enum Decision {
    Apply,
    Consume,
    Literal,
}

struct Selection<'a> {
    vocabulary: &'a Vocabulary,
    explicit_language: Option<&'a str>,
    explicit: HashMap<&'a str, HashSet<&'a str>>,
    output: Interpretation,
}

impl Selection<'_> {
    fn decide_dimension<'a>(
        &self,
        dimension: &str,
        mut options: impl Iterator<Item = &'a str>,
    ) -> Decision {
        match self.explicit.get(dimension) {
            None => Decision::Apply,
            Some(selected) if options.all(|value| selected.contains(value)) => Decision::Consume,
            Some(_) => Decision::Literal,
        }
    }

    fn decide_language(&self, language: &str) -> Decision {
        match self.explicit_language.or(self.output.language) {
            None => Decision::Apply,
            Some(selected) if selected == language => Decision::Consume,
            Some(_) => Decision::Literal,
        }
    }

    fn apply(&mut self, target: Target<'_>) {
        match target {
            Target::Language(language, label) => {
                self.output.language = Some(language);
                self.output.applied.push(AppliedFilter::Language {
                    param: "language",
                    language,
                    label,
                });
            }
            Target::Dimension(option) => {
                if self.output.dimension_filters.iter().any(|filter| {
                    filter.dimension_id == option.dimension_id
                        && filter.option_id == option.option_id
                }) {
                    return;
                }
                self.output.dimension_filters.push(DimensionFilter {
                    dimension_id: option.dimension_id.clone(),
                    option_id: option.option_id.clone(),
                });
                self.output.applied.push(AppliedFilter::Dimension {
                    param: format!("dimension.{}", option.dimension_id),
                    option_id: option.option_id.clone(),
                    label: option.label.clone(),
                });
            }
        }
    }

    fn consume_grade(&mut self, word: Option<&PreparedWord>) -> bool {
        let Some(value) = word
            .filter(|word| bare_number(&word.key))
            .and_then(|word| word.key.parse::<f64>().ok())
        else {
            return false;
        };
        let vocabulary = self.vocabulary;
        let grades = vocabulary.options.iter().filter(|option| {
            option.dimension_id == vocabulary.grade_dimension_id
                && option.numeric_value == Some(value)
        });
        if grades.clone().next().is_none() {
            return false;
        }
        match self.decide_dimension(
            &vocabulary.grade_dimension_id,
            grades.clone().map(|grade| grade.option_id.as_str()),
        ) {
            Decision::Literal => false,
            Decision::Consume => true,
            Decision::Apply => {
                for option in grades {
                    self.apply(Target::Dimension(option));
                }
                true
            }
        }
    }
}

fn bare_number(value: &str) -> bool {
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    match value.split_once('.') {
        Some((whole, fraction)) => digits(whole) && digits(fraction),
        None => digits(value),
    }
}

fn phrases(vocabulary: &Vocabulary) -> HashMap<String, Vec<Target<'_>>> {
    let mut index: HashMap<String, Vec<Target<'_>>> = HashMap::new();
    for option in &vocabulary.options {
        let target = Target::Dimension(option);
        for alias in &option.aliases {
            if alias.is_empty()
                || alias.len() > MAX_PHRASE_TOKENS
                || alias.iter().all(|key| bare_number(key))
            {
                continue;
            }
            let targets = index.entry(alias.join(" ")).or_default();
            if !targets.iter().any(|existing| existing.same_target(target)) {
                targets.push(target);
            }
        }
    }
    for (key, language, label) in LANGUAGES {
        index
            .entry(key.into())
            .or_default()
            .push(Target::Language(language, label));
    }
    index
}

/// Interpret already prepared words and active Catalog aliases. Matching runs
/// left to right with the longest complete phrase first. Explicit selections
/// win; matching explicit values are consumed without emitting duplicate filters.
pub fn interpret(
    words: &[PreparedWord],
    vocabulary: &Vocabulary,
    explicit_language: Option<&str>,
    explicit_dimensions: &[DimensionFilter],
) -> Option<Interpretation> {
    let index = phrases(vocabulary);
    let mut selected = Selection {
        vocabulary,
        explicit_language: explicit_language.filter(|language| !language.is_empty()),
        explicit: HashMap::new(),
        output: Interpretation {
            remaining_query: String::new(),
            applied: Vec::new(),
            dimension_filters: Vec::new(),
            language: None,
        },
    };
    for filter in explicit_dimensions {
        selected
            .explicit
            .entry(&filter.dimension_id)
            .or_default()
            .insert(&filter.option_id);
    }
    let mut position = 0;
    let mut remaining = Vec::new();
    while position < words.len() {
        let word = &words[position];
        let phrase = (1..=MAX_PHRASE_TOKENS.min(words.len() - position))
            .rev()
            .find_map(|length| {
                let span = &words[position..position + length];
                if span.iter().any(|word| word.identifier) {
                    return None;
                }
                let key = span
                    .iter()
                    .map(|word| word.key.as_str())
                    .collect::<Vec<_>>()
                    .join(" ");
                index.get(&key).map(|targets| (span, targets))
            });
        if let Some((span, targets)) = phrase {
            let first = targets[0];
            position += span.len();
            let decision = if targets.iter().any(|target| !first.same_group(*target)) {
                Decision::Literal
            } else {
                match first {
                    Target::Language(code, _) => selected.decide_language(code),
                    Target::Dimension(option) => selected.decide_dimension(
                        &option.dimension_id,
                        targets.iter().filter_map(|target| match target {
                            Target::Dimension(option) => Some(option.option_id.as_str()),
                            Target::Language(..) => None,
                        }),
                    ),
                }
            };
            if decision == Decision::Literal {
                remaining.extend(span.iter().map(|word| word.raw.as_str()));
                continue;
            }
            if decision == Decision::Apply {
                for &target in targets {
                    selected.apply(target);
                }
            }
            if matches!(first, Target::Dimension(option) if option.dimension_id == vocabulary.grading_company_dimension_id)
                && selected.consume_grade(words.get(position))
            {
                position += 1;
            }
        } else if !word.identifier
            && word.key == "grade"
            && selected.consume_grade(words.get(position + 1))
        {
            position += 2;
        } else {
            remaining.push(word.raw.as_str());
            position += 1;
        }
    }
    if remaining.len() == words.len() {
        return None;
    }
    selected.output.remaining_query = remaining.join(" ");
    Some(selected.output)
}
