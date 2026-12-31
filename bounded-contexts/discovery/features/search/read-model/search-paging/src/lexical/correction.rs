//! Discovery's bounded spelling correction after token classification.
//! The caller owns Unicode normalization and the read execution capability.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    future::Future,
};

use serde::{Deserialize, Serialize};

use crate::{Binding, clamp};

use super::{
    LexicalQueryPort, LexicalReadError, LexicalReadOptions, LexicalRequest, SearchPage,
    SearchTerms, Statement, read_lexical_page,
};

const MAX_LOOKUPS: usize = 3;
const MAX_REWRITES: usize = 2;
const MAX_TIES: usize = 3;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedToken {
    /// The already normalized and lowercased Discovery token key.
    pub key: String,
    pub protected: bool,
    /// The same Unicode Script=Latin test used by the token preparer.
    pub latin_word: bool,
}

#[derive(Debug, Default, Deserialize)]
pub struct Terms {
    pub literal: bool,
    pub prefix: bool,
    pub candidates: Vec<String>,
}

#[derive(Default)]
pub struct Budget {
    lookups: usize,
    terms: HashMap<String, Terms>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CorrectedQueries {
    pub english: String,
    pub simple: String,
    pub expanded: bool,
}

pub fn lookup_statement(token: &str) -> Statement {
    Statement {
        kind: Some(super::StatementKind::CorrectionTerms),
        sql: "SELECT EXISTS (SELECT 1 FROM discovery_search_item_identity_terms WHERE term = $1) AS literal,
       EXISTS (SELECT 1 FROM discovery_search_item_identity_terms WHERE term LIKE $2) AS prefix,
       ARRAY(SELECT term FROM (SELECT DISTINCT term FROM discovery_search_item_identity_terms WHERE term % $1) AS distinct_terms
         ORDER BY similarity(term, $1) DESC, term ASC LIMIT 20) AS candidates"
            .into(),
        bindings: vec![Binding::Text(token.into()), Binding::Text(format!("{token}%"))],
    }
}

/// The caller's restricted read port maps an absent row to `Terms::default()`.
pub trait CorrectionQueryPort: LexicalQueryPort {
    fn correction_terms(
        &self,
        statement: &Statement,
    ) -> impl Future<Output = Result<Terms, Self::Error>> + Send;
}

/// Run one correction attempt after the caller has established eligibility.
/// Corrected results are a single page with a visible-row total, not a second
/// result set the buyer can advance. Share the budget with any earlier attempt.
pub async fn read_corrected_page<P: CorrectionQueryPort>(
    port: &P,
    request: &LexicalRequest,
    tokens: &[PreparedToken],
    expansions: &BTreeMap<String, String>,
    budget: &mut Budget,
    expression: impl FnMut(&str, bool) -> String,
) -> Result<Option<SearchPage>, LexicalReadError<P::Error>> {
    let Some(queries) = build_queries(
        tokens,
        expansions,
        budget,
        |token| {
            let statement = lookup_statement(&token);
            async move { port.correction_terms(&statement).await }
        },
        expression,
    )
    .await
    .map_err(LexicalReadError::Port)?
    else {
        return Ok(None);
    };
    let mut request = request.clone();
    request.paging.limit = Some(clamp(request.paging.limit, 50, 1, 50) as f64);
    request.paging.include_total = false;
    let terms = SearchTerms {
        english: queries.english,
        simple: queries.simple,
        expanded: queries.expanded,
        // A rewrite requires a nonempty normalized token.
        has_identity_text: true,
    };
    let protected = protected_query(tokens);
    let mut page = read_lexical_page(
        port,
        &request,
        Some(&terms),
        LexicalReadOptions {
            protected_query: (!protected.is_empty()).then_some(protected.as_str()),
            load_facets: false,
            ..LexicalReadOptions::default()
        },
        |_, _| unreachable!("corrected pages never collate facets"),
    )
    .await?;
    page.lexical.total = Some(page.lexical.items.len() as f64);
    page.lexical.next_cursor = None;
    Ok(Some(page))
}

/// Share one budget across the interpreted and original-text attempts.
/// expression() renders one alternative as a phrase for the chosen text-search
/// configuration; the correction rule controls group membership and order.
pub async fn build_queries<E, F>(
    tokens: &[PreparedToken],
    expansions: &BTreeMap<String, String>,
    budget: &mut Budget,
    mut lookup: impl FnMut(String) -> F,
    mut expression: impl FnMut(&str, bool) -> String,
) -> Result<Option<CorrectedQueries>, E>
where
    F: Future<Output = Result<Terms, E>>,
{
    let has_protected = tokens.iter().any(|token| token.protected);
    let mut rewrites = 0;
    let mut english = Vec::new();
    let mut simple = Vec::new();

    for (index, token) in tokens.iter().enumerate() {
        let key = &token.key;
        if token.protected {
            let group = protected_group(key);
            english.push(group.clone());
            simple.push(group);
            continue;
        }

        let synonym = expansions.get(key).filter(|value| !value.is_empty());
        let length = key.chars().count();
        let mut alternatives = Vec::new();
        let mut prefix = false;
        if synonym.is_none() && token.latin_word && length >= 3 {
            if !budget.terms.contains_key(key) && budget.lookups < MAX_LOOKUPS {
                budget.lookups += 1;
                let terms = lookup(key.clone()).await?;
                budget.terms.insert(key.clone(), terms);
            }
            if let Some(terms) = budget.terms.get(key).filter(|terms| !terms.literal) {
                prefix = !has_protected && index + 1 == tokens.len() && terms.prefix;
                if !prefix && length >= 5 {
                    alternatives = closest(key, &terms.candidates, if length >= 8 { 2 } else { 1 });
                }
            }
        }
        rewrites += usize::from(prefix || !alternatives.is_empty());
        if rewrites > MAX_REWRITES {
            return Ok(None);
        }

        for (use_simple, groups) in [(false, &mut english), (true, &mut simple)] {
            let mut choices = vec![expression(key, use_simple)];
            if let Some(synonym) = synonym {
                choices.push(format!("({})", expression(synonym, use_simple)));
            }
            choices.extend(alternatives.iter().map(|term| expression(term, use_simple)));
            if prefix {
                choices.push(format!("{key}:*"));
            }
            groups.push(format!("({})", choices.join(" | ")));
        }
    }

    Ok((rewrites > 0).then(|| CorrectedQueries {
        english: english.join(" & "),
        simple: simple.join(" & "),
        expanded: true,
    }))
}

pub fn protected_query(tokens: &[PreparedToken]) -> String {
    tokens
        .iter()
        .filter(|token| token.protected)
        .map(|token| protected_group(&token.key))
        .collect::<Vec<_>>()
        .join(" & ")
}

fn protected_group(key: &str) -> String {
    let padded = phrase(key);
    let unpadded = without_decimal_padding(key);
    if key == unpadded {
        format!("({padded})")
    } else {
        format!("(({padded}) | ({}))", phrase(&unpadded))
    }
}

fn phrase(value: &str) -> String {
    value.split(' ').collect::<Vec<_>>().join(" <-> ")
}

/// The incumbent word-boundary test uses ASCII word characters, even with
/// Unicode input. Only ASCII decimal padding is removed; retain one zero if
/// the entire digit run is zeros.
pub(super) fn without_decimal_padding(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'0'
            && (at == 0 || !(bytes[at - 1].is_ascii_alphanumeric() || bytes[at - 1] == b'_'))
        {
            let mut end = at + 1;
            while bytes.get(end) == Some(&b'0') {
                end += 1;
            }
            if !bytes.get(end).is_some_and(u8::is_ascii_digit) {
                end -= 1;
            }
            at = end;
        }
        out.push(bytes[at]);
        at += 1;
    }
    String::from_utf8(out).expect("only ASCII zeros were removed")
}

fn closest<'a>(key: &str, candidates: &'a [String], ceiling: usize) -> Vec<&'a str> {
    let mut seen = HashSet::new();
    let mut best = Vec::new();
    let mut distance = ceiling;
    for term in candidates.iter().map(String::as_str) {
        if !seen.insert(term) {
            continue;
        }
        let actual = optimal_string_alignment(key, term);
        if actual < distance {
            best.clear();
            distance = actual;
        }
        if actual == distance {
            best.push(term);
        }
    }
    if best.len() > MAX_TIES {
        return Vec::new();
    }
    best.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
    best
}

fn optimal_string_alignment(left: &str, right: &str) -> usize {
    let left = left.chars().collect::<Vec<_>>();
    let right = right.chars().collect::<Vec<_>>();
    let mut prior = vec![0; right.len() + 1];
    let mut previous = (0..=right.len()).collect::<Vec<_>>();
    let mut row = vec![0; right.len() + 1];
    for (i, &character) in left.iter().enumerate() {
        row[0] = i + 1;
        for (j, &other) in right.iter().enumerate() {
            let edit = (previous[j + 1] + 1)
                .min(row[j] + 1)
                .min(previous[j] + usize::from(character != other));
            row[j + 1] = if i > 0 && j > 0 && character == right[j - 1] && left[i - 1] == other {
                edit.min(prior[j - 1] + 1)
            } else {
                edit
            };
        }
        std::mem::swap(&mut prior, &mut previous);
        std::mem::swap(&mut previous, &mut row);
    }
    previous[right.len()]
}

#[cfg(test)]
mod tests {
    use super::{optimal_string_alignment, protected_group};

    #[test]
    fn distance_uses_code_points_and_bounded_transpositions() {
        assert_eq!(optimal_string_alignment("chraizard", "charizard"), 1);
        assert_eq!(optimal_string_alignment("ca", "abc"), 3);
        assert_eq!(optimal_string_alignment("𐐀𐐁", "𐐁𐐀"), 1);
    }

    #[test]
    fn protected_phrases_keep_original_spelling_and_direction() {
        assert_eq!(protected_group("004 102"), "((004 <-> 102) | (4 <-> 102))");
        assert_eq!(
            protected_group("op01 000"),
            "((op01 <-> 000) | (op01 <-> 0))"
        );
        assert_eq!(protected_group("漢004"), "((漢004) | (漢4))");
        assert_eq!(protected_group("102 4"), "(102 <-> 4)");
    }
}
