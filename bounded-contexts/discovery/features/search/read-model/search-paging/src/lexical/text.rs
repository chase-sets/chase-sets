//! Prepare the original query and recovery remainder using Discovery's
//! full-search grammar. The caller supplies the served set-code lookup and
//! reviewed vocabulary; this module performs no reads.

use std::{
    collections::{BTreeMap, HashSet},
    future::Future,
};

use serde::Serialize;
use unicode_normalization::UnicodeNormalization;

use crate::{Binding, js_whitespace};

use super::{
    SearchTerms, Statement, bounded_search_text,
    correction::{PreparedToken, without_decimal_padding},
    interpretation::PreparedWord,
    recovery::{PreparedRemainder, RecoveryText},
    text_unicode17::{CASE_IGNORABLE, CASED, CLASSES, LATIN, LETTER, LOWERCASE, MARK, NUMBER},
};

struct Token<'a> {
    raw: &'a str,
    digit_bearing: bool,
}

pub struct TextDraft<'a> {
    value: &'a str,
    tokens: Vec<Token<'a>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedQuery {
    pub terms: SearchTerms,
    pub tokens: Vec<PreparedToken>,
    pub words: Vec<PreparedWord>,
}

pub trait ServedSetCodes: Sync {
    type Error;

    fn served_set_codes(
        &self,
        statement: &Statement,
    ) -> impl Future<Output = Result<Vec<String>, Self::Error>> + Send;
}

fn served_set_codes_statement(candidates: Vec<String>) -> Statement {
    Statement {
        kind: Some(super::StatementKind::ServedSetCodes),
        sql: "SELECT candidate.set_code FROM unnest($1::text[]) AS candidate(set_code)
             WHERE EXISTS (SELECT 1 FROM discovery_search_items AS item WHERE item.set_code = candidate.set_code)"
            .into(),
        bindings: vec![Binding::TextArray(candidates)],
    }
}

#[test]
fn set_code_lookup_is_a_complete_search_read() {
    assert_eq!(
        served_set_codes_statement(vec!["sv4".into()]).kind(),
        Some(super::StatementKind::ServedSetCodes)
    );
}

pub struct TextPreparer<'a, P> {
    pub port: &'a P,
    pub expansions: &'a BTreeMap<String, String>,
}

impl<P: ServedSetCodes> TextPreparer<'_, P> {
    pub async fn prepare(&self, value: &str) -> Result<PreparedQuery, P::Error> {
        let draft = TextDraft::new(value);
        let candidates = draft.set_code_candidates();
        let served = if candidates.is_empty() {
            HashSet::new()
        } else {
            self.port
                .served_set_codes(&served_set_codes_statement(candidates))
                .await?
                .into_iter()
                .collect()
        };
        Ok(draft.prepare(&served, self.expansions))
    }
}

impl<P: ServedSetCodes> RecoveryText<P::Error> for TextPreparer<'_, P> {
    async fn prepare_remainder(&self, value: &str) -> Result<PreparedRemainder, P::Error> {
        let PreparedQuery { terms, tokens, .. } = self.prepare(value).await?;
        Ok(PreparedRemainder { terms, tokens })
    }

    fn correction_expression(&self, value: &str, simple: bool) -> String {
        correction_expression(value, simple)
    }
}

impl<'a> TextDraft<'a> {
    pub fn new(value: &'a str) -> Self {
        let value = bounded_search_text(value);
        Self {
            value,
            tokens: tokenize(value),
        }
    }

    /// Ask only for code candidates, in first-appearance order.
    pub fn set_code_candidates(&self) -> Vec<String> {
        let mut seen = HashSet::new();
        self.tokens
            .iter()
            .enumerate()
            .filter(|(index, _)| self.is_code_candidate(*index))
            .map(|(_, token)| lowercase(token.raw))
            .filter(|code| seen.insert(code.clone()))
            .collect()
    }

    pub fn prepare(
        &self,
        served: &HashSet<String>,
        expansions: &BTreeMap<String, String>,
    ) -> PreparedQuery {
        let tokens: Vec<_> = self
            .tokens
            .iter()
            .enumerate()
            .map(|(index, token)| {
                let key = lowercase(&normalize_simple(token.raw));
                let latin_word =
                    key.chars().count() >= 3 && key.chars().all(|ch| has_class(ch, LATIN));
                let protected = token.digit_bearing
                    || (self.is_code_candidate(index) && served.contains(&lowercase(token.raw)));
                PreparedToken {
                    key,
                    protected,
                    latin_word,
                }
            })
            .collect();
        let words = self
            .tokens
            .iter()
            .zip(&tokens)
            .map(|(token, prepared)| PreparedWord {
                raw: token.raw.into(),
                key: lowercase(&fold_latin_marks(token.raw)),
                identifier: prepared.protected && !token.raw.chars().any(is_number),
            })
            .collect();
        let terms = self.terms(&tokens, expansions);
        PreparedQuery {
            terms,
            tokens,
            words,
        }
    }

    fn is_code_candidate(&self, index: usize) -> bool {
        let token = &self.tokens[index];
        !token.digit_bearing
            && code_word(token.raw)
            && self
                .tokens
                .get(index + 1)
                .is_some_and(|next| collector_number(next.raw))
    }

    fn terms(
        &self,
        classified: &[PreparedToken],
        expansions: &BTreeMap<String, String>,
    ) -> SearchTerms {
        let plain = normalize_simple(self.value);
        let has_identity_text = !plain.is_empty();
        let alternatives: Vec<_> = classified
            .iter()
            .map(|token| {
                (!token.protected)
                    .then(|| expansions.get(&token.key))
                    .flatten()
                    .filter(|value| !value.is_empty())
                    .map(String::as_str)
            })
            .collect();
        let expanded = alternatives.iter().any(Option::is_some)
            || self.tokens.iter().any(|token| {
                (token.raw.chars().any(is_number) && token.raw.contains(['.', '/', '-']))
                    || without_decimal_padding(token.raw) != token.raw
            });
        if !expanded {
            // The incumbent's protected reader prepares from the trimmed
            // query. Ordinary lexical retrieval uses the original text.
            let english = if classified.iter().any(|token| token.protected) {
                self.value.trim_matches(js_whitespace)
            } else {
                self.value
            };
            return SearchTerms {
                english: fold_latin_marks(english),
                simple: cjk_query(&plain),
                expanded,
                has_identity_text,
            };
        }
        let build = |simple| {
            self.tokens
                .iter()
                .zip(classified)
                .zip(&alternatives)
                .map(|((token, prepared), alternative)| {
                    let raw = token.raw;
                    let protected = prepared.protected;
                    let expression = |text: &str, phrase| query_expression(text, simple, phrase);
                    let original = if !simple && protected {
                        fold_latin_marks(raw)
                    } else {
                        expression(raw, protected)
                    };
                    let unpadded = without_decimal_padding(raw);
                    let literal = if protected && unpadded != raw {
                        let fallback = if simple {
                            expression(&unpadded, true)
                        } else {
                            fold_latin_marks(&unpadded)
                        };
                        format!("({original} | ({fallback}))")
                    } else if protected && original.contains(" <-> ") {
                        format!("({original})")
                    } else {
                        original
                    };
                    match alternative {
                        Some(alternative) => {
                            format!("({literal} | ({}))", expression(alternative, true))
                        }
                        None => literal,
                    }
                })
                .collect::<Vec<_>>()
                .join(" & ")
        };
        SearchTerms {
            english: build(false),
            simple: build(true),
            expanded,
            has_identity_text,
        }
    }
}

fn has_class(ch: char, mask: u8) -> bool {
    let point = ch as u32;
    let index = CLASSES.partition_point(|&(_, end, _)| end < point);
    CLASSES
        .get(index)
        .is_some_and(|&(start, _, flags)| start <= point && flags & mask != 0)
}

fn is_number(ch: char) -> bool {
    has_class(ch, NUMBER)
}

fn starts_token(ch: char) -> bool {
    has_class(ch, LETTER | NUMBER)
}

fn continues_token(ch: char) -> bool {
    has_class(ch, LETTER | MARK | NUMBER)
}

fn tokenize(value: &str) -> Vec<Token<'_>> {
    let mut tokens = Vec::new();
    for chunk in value.split(js_whitespace) {
        let digit_bearing = chunk.chars().any(is_number);
        let mut input = chunk.char_indices().peekable();
        while let Some((start, ch)) = input.next() {
            if !starts_token(ch) {
                continue;
            }
            let mut end = start + ch.len_utf8();
            loop {
                while input.peek().is_some_and(|&(_, ch)| continues_token(ch)) {
                    let (at, ch) = input.next().expect("peeked token character");
                    end = at + ch.len_utf8();
                }
                if !digit_bearing
                    || !input
                        .peek()
                        .is_some_and(|&(_, ch)| matches!(ch, '.' | '/' | '-'))
                {
                    break;
                }
                input.next();
                if !input.peek().is_some_and(|&(_, ch)| starts_token(ch)) {
                    break;
                }
            }
            tokens.push(Token {
                raw: &chunk[start..end],
                digit_bearing,
            });
        }
    }
    tokens
}

fn code_word(value: &str) -> bool {
    let mut chars = value.chars();
    chars.next().is_some_and(|ch| has_class(ch, LETTER))
        && chars.all(|ch| has_class(ch, LETTER | MARK))
}

fn collector_number(value: &str) -> bool {
    let mut chars = value.chars().peekable();
    if !chars.next().is_some_and(is_number) {
        return false;
    }
    while chars.next_if(|&ch| is_number(ch)).is_some() {}
    chars.next_if(|&ch| has_class(ch, LETTER));
    match chars.next() {
        None => true,
        Some('/') => chars.next().is_some_and(is_number) && chars.all(is_number),
        _ => false,
    }
}

fn fold_latin_marks(value: &str) -> String {
    let mut follows_latin = false;
    value
        .nfd()
        .filter(|&ch| {
            if follows_latin && has_class(ch, MARK) {
                return false;
            }
            follows_latin = has_class(ch, LATIN);
            true
        })
        .nfc()
        .collect()
}

fn lowercase(value: &str) -> String {
    let mut preceded_by_cased = false;
    let mut chars = value.chars();
    let mut result = String::with_capacity(value.len());
    while let Some(ch) = chars.next() {
        if ch == '\u{03a3}'
            && preceded_by_cased
            && !chars
                .clone()
                .find(|&next| !has_class(next, CASE_IGNORABLE))
                .is_some_and(|next| has_class(next, CASED))
        {
            result.push('\u{03c2}');
        } else if let Ok(index) = LOWERCASE.binary_search_by_key(&(ch as u32), |&(point, _)| point)
        {
            result.push_str(LOWERCASE[index].1);
        } else {
            result.push(ch);
        }
        if !has_class(ch, CASE_IGNORABLE) {
            preceded_by_cased = has_class(ch, CASED);
        }
    }
    result
}

/// Case and spacing normalization for the public search identity.
pub fn normalize_identity_text(value: &str) -> String {
    lowercase(&normalize_simple(value))
}

fn normalize_simple(value: &str) -> String {
    let mut normalized = String::with_capacity(value.len());
    let mut gap = false;
    for ch in fold_latin_marks(value).chars() {
        if starts_token(ch) {
            if gap && !normalized.is_empty() {
                normalized.push(' ');
            }
            normalized.push(ch);
            gap = false;
        } else {
            gap = true;
        }
    }
    normalized
}

fn cjk(ch: char) -> bool {
    matches!(ch as u32, 0x3000..=0x303f | 0x3040..=0x309f | 0x30a0..=0x30ff |
        0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xf900..=0xfaff |
        0xff00..=0xffef | 0xac00..=0xd7af)
}

fn cjk_query(normalized: &str) -> String {
    let mut chars = normalized.chars().peekable();
    let mut result = String::with_capacity(normalized.len());
    while let Some(mut ch) = chars.next() {
        result.push(ch);
        if cjk(ch) {
            if let Some(next) = chars.next_if(|&next| cjk(next)) {
                result.push(next);
                ch = next;
                while let Some(next) = chars.next_if(|&next| cjk(next)) {
                    result.push(' ');
                    result.push(ch);
                    result.push(next);
                    ch = next;
                }
            }
        }
    }
    result
}

fn query_expression(value: &str, simple: bool, phrase: bool) -> String {
    let mut text = normalize_simple(value);
    if simple {
        text = cjk_query(&text);
    }
    text.replace(' ', if phrase { " <-> " } else { " & " })
}

pub fn correction_expression(value: &str, simple: bool) -> String {
    let mut text = normalize_simple(value);
    if simple {
        text = cjk_query(&text);
    }
    lowercase(&text).replace(' ', " <-> ")
}

pub fn option_alias(value: &str) -> Vec<String> {
    tokenize(value)
        .into_iter()
        .map(|token| lowercase(&fold_latin_marks(token.raw)))
        .collect()
}
