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

// Which grades a company awards, as the Catalog's first data has them. Six companies give each
// grade a name. The others have numbers, and a name for the higher of two 10s.
const COMPANY: &str = "chc_seed_grading_company_";
const AWARDED: &str = "chc_seed_grade_";
const NAMED: [&str; 13] = [
    "pristine_10",
    "gem_mint_10",
    "mint_95",
    "mint_9",
    "nm_mt_85",
    "nm_mt_8",
    "nm_7",
    "ex_6",
    "ex_5",
    "vg_4",
    "good_3",
    "good_2",
    "poor_1",
];
const WHOLE: [&str; 10] = ["10", "9", "8", "7", "6", "5", "4", "3", "2", "1"];
const HALVES: [&str; 9] = [
    "9_5", "8_5", "7_5", "6_5", "5_5", "4_5", "3_5", "2_5", "1_5",
];

/// The grades a company awards. None for a company that an operator added.
fn grades_of(company: &str) -> Option<[&'static [&'static str]; 3]> {
    Some(match company.strip_prefix(COMPANY)? {
        "psa" | "bgs" | "cgc" | "sgc" | "ace" | "tag" => [&NAMED, &[], &[]],
        "rcg" => [&["crown_jewel_10"], &WHOLE, &HALVES],
        "bccg" => [&[], &WHOLE, &[]],
        "ags" => [&["legendary_10"], &WHOLE, &HALVES],
        "fcg" => [&[], &WHOLE, &HALVES],
        _ => return None,
    })
}

/// Whether one of these companies can have awarded a grade. What an operator added, a company
/// or a grade, is not limited, and neither is a number beside no company.
fn is_awarded(companies: &[&str], grade: &str) -> bool {
    let named = grade.strip_prefix(AWARDED);
    let has = |lists: [&[&str]; 3]| {
        lists
            .iter()
            .any(|list| named.is_some_and(|g| list.contains(&g)))
    };
    let is_known =
        has([&NAMED, &WHOLE, &HALVES]) || has([&["crown_jewel_10", "legendary_10"], &[], &[]]);
    companies.is_empty()
        || !is_known
        || companies
            .iter()
            .any(|company| grades_of(company).is_none_or(has))
}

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

    /// A number that names a grade, after the word "grade" or the companies named just before.
    fn consume_grade(&mut self, companies: &[&str], word: Option<&PreparedWord>) -> bool {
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
                && is_awarded(companies, &option.option_id)
        });
        if grades.clone().next().is_none() {
            return false;
        }
        // Several grades can share a number. Filters that name only some of them already say
        // which one is meant.
        let mut ids = grades.clone().map(|grade| grade.option_id.as_str());
        let explicit = self.explicit.get(vocabulary.grade_dimension_id.as_str());
        let is_told = explicit.is_some_and(|selected| {
            let is_one = |id: &&str| ids.clone().any(|grade| grade == *id);
            selected.iter().all(is_one)
        });
        let decision = if is_told {
            Decision::Consume
        } else {
            self.decide_dimension(&vocabulary.grade_dimension_id, &mut ids)
        };
        match decision {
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
            {
                let named = targets.iter().filter_map(|target| match target {
                    Target::Dimension(option) => Some(option.option_id.as_str()),
                    Target::Language(..) => None,
                });
                if selected.consume_grade(&named.collect::<Vec<_>>(), words.get(position)) {
                    position += 1;
                }
            }
        } else if !word.identifier
            && word.key == "grade"
            && selected.consume_grade(&[], words.get(position + 1))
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

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, HashSet};

    use serde_json::Value;

    use super::{
        super::text::TextDraft, CatalogOptionRow, GRADE, GRADING_COMPANY, Interpretation,
        Vocabulary, interpret, is_awarded,
    };
    use crate::DimensionFilter;

    /// The Catalog's first data, which says of each grade which companies award it.
    const RECORDS: &str = include_str!(
        "../../../../../../../catalog/support/authoring-support/catalog-api/src/first/records.json"
    );

    /// The options of a dimension.
    fn options(dimension: &str) -> Vec<Value> {
        let records: Vec<Value> = serde_json::from_str(RECORDS).unwrap();
        let record = records.iter().find(|it| it["id"] == dimension).unwrap();
        let events = record["events"].as_array().unwrap().iter();
        events
            .filter(|event| event[0] == "catalog.dimension.option-added")
            .map(|event| event[1].clone())
            .collect()
    }

    fn vocabulary() -> Vocabulary {
        let rows = [GRADING_COMPANY, GRADE].into_iter().flat_map(|dimension| {
            options(dimension).into_iter().map(|option| {
                let text = |value: &Value| value.as_str().unwrap().to_owned();
                CatalogOptionRow {
                    dimension_id: dimension.into(),
                    option_id: text(&option["optionId"]),
                    code: text(&option["code"]),
                    label: text(&option["label"]["values"]["en"]),
                    numeric_value: option["numericValue"].as_f64().map(|it| it.to_string()),
                }
            })
        });
        Vocabulary::from_catalog_rows(rows.collect())
    }

    fn grades(named: &[&str]) -> Vec<DimensionFilter> {
        let filters = named.iter().map(|name| DimensionFilter {
            dimension_id: GRADE.into(),
            option_id: format!("chc_seed_grade_{name}"),
        });
        filters.collect()
    }

    fn read(text: &str, vocabulary: &Vocabulary, named: &[&str]) -> Option<Interpretation> {
        let words = TextDraft::new(text).prepare(&HashSet::new(), &BTreeMap::new());
        interpret(&words.words, vocabulary, None, &grades(named))
    }

    /// What is left to search for, and the ids of what was chosen, without what they begin with.
    fn told(found: Option<Interpretation>) -> Option<(String, Vec<String>)> {
        let found = found?;
        let chosen = found.dimension_filters.iter().map(|filter| {
            let id = filter.option_id.trim_start_matches("chc_seed_");
            id.trim_start_matches("grading_company_").to_owned()
        });
        Some((found.remaining_query, chosen.collect()))
    }

    #[test]
    fn a_company_awards_what_the_catalog_says() {
        let companies = options(GRADING_COMPANY);
        assert_eq!(companies.len(), 10);
        for grade in options(GRADE) {
            let id = grade["optionId"].as_str().unwrap();
            let awarding = grade["appliesWhen"][0]["optionIds"].as_array().unwrap();
            for company in &companies {
                let company = company["optionId"].as_str().unwrap();
                let expected = awarding.iter().any(|it| it == company);
                assert_eq!(is_awarded(&[company], id), expected, "{company} {id}");
            }
            // Beside no company, or one that an operator added, every grade counts.
            assert!(is_awarded(&[], id) && is_awarded(&["chc_new"], id));
        }
        let psa = "chc_seed_grading_company_psa";
        assert!(is_awarded(&[psa], "chc_new_grade"));
        assert!(!is_awarded(&[psa], "chc_seed_grade_10"));
        let either = ["chc_seed_grading_company_bccg", psa];
        assert!(is_awarded(&either, "chc_seed_grade_10"));
    }

    #[test]
    fn a_number_after_a_company_names_only_its_grades() {
        let vocabulary = vocabulary();
        for (text, chosen) in [
            ("charizard psa 10", ["psa", "grade_gem_mint_10"].as_slice()),
            ("charizard bccg 9", &["bccg", "grade_9"]),
            ("charizard fcg 9.5", &["fcg", "grade_9_5"]),
            ("charizard grade 9.5", &["grade_mint_95", "grade_9_5"]),
            ("charizard crown jewel 10", &["grade_crown_jewel_10"]),
        ] {
            let chosen = chosen.iter().map(|it| (*it).to_owned()).collect();
            let expected = Some(("charizard".to_owned(), chosen));
            assert_eq!(told(read(text, &vocabulary, &[])), expected, "{text}");
        }
        // BCCG has no halves, so the number stays a word.
        let half = told(read("charizard bccg 9.5", &vocabulary, &[]));
        assert_eq!(half, Some(("charizard 9.5".into(), vec!["bccg".into()])));
    }

    #[test]
    fn a_grade_chosen_already_says_which_of_two_with_one_number_is_meant() {
        let vocabulary = vocabulary();
        let read = |named: &[&str]| told(read("charizard grade 9.5", &vocabulary, named));
        let consumed = Some(("charizard".to_owned(), Vec::new()));
        assert_eq!(read(&["mint_95"]), consumed);
        assert_eq!(read(&["mint_95", "9_5"]), consumed);
        assert_eq!(read(&["mint_95", "gem_mint_10"]), None);
        assert_eq!(read(&["gem_mint_10"]), None);
    }
}
