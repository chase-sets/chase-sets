use icu_properties::{
    CodePointMapData,
    props::{GeneralCategory, GeneralCategoryGroup as Group, Script},
};
use indexmap::IndexSet;
use unicode_normalization::UnicodeNormalization;

use crate::localized::trim_subtitle as trim;

fn latin(ch: char) -> bool {
    CodePointMapData::<Script>::new().get(ch) == Script::Latin
}

pub fn fold(text: &str) -> String {
    let mut after_latin = false;
    text.nfd()
        .filter(|&c| {
            if after_latin
                && Group::Mark.contains(CodePointMapData::<GeneralCategory>::new().get(c))
            {
                return false;
            }
            after_latin = latin(c);
            true
        })
        .nfc()
        .collect()
}

fn normalized(text: &str) -> String {
    fold(text)
        .split(|c| {
            let category = CodePointMapData::<GeneralCategory>::new().get(c);
            !Group::Letter.contains(category) && !Group::Number.contains(category)
        })
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

// The indexer uses explicit BMP blocks rather than Script=Han etc.
fn cjk(c: char) -> bool {
    matches!(c as u32, 0x3000..=0x30ff | 0x3400..=0x4dbf | 0x4e00..=0x9fff |
        0xf900..=0xfaff | 0xff00..=0xffef | 0xac00..=0xd7af)
}

pub fn simple(text: &str) -> String {
    let normalized = normalized(text);
    let mut result = normalized.clone();
    for run in normalized.split(|c| !cjk(c)).filter(|s| !s.is_empty()) {
        if run.chars().count() == 1 {
            result.push(' ');
            result.push_str(run);
        } else {
            for (first, second) in run.chars().zip(run.chars().skip(1)) {
                result.push(' ');
                result.push(first);
                result.push(second);
            }
        }
    }
    result
}

pub fn terms(text: &str) -> Vec<String> {
    let mut terms: Vec<_> = normalized(text)
        .to_lowercase()
        .split(' ')
        .filter(|term| term.chars().count() >= 3 && term.chars().all(latin))
        .map(String::from)
        .collect();
    terms.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    terms.dedup();
    terms
}

pub fn join<'a>(parts: impl IntoIterator<Item = &'a str>) -> String {
    parts
        .into_iter()
        .filter(|s| !trim(s).is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn unique<'a>(parts: impl IntoIterator<Item = &'a str>) -> String {
    join(parts.into_iter().collect::<IndexSet<_>>())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn index_not_query() {
        assert_eq!(
            simple("Café ガラム! 猫-한글"),
            "Cafe ガラム 猫 한글 ガラ ラム 猫 한글"
        );
        assert_eq!(terms("àbc ABC AB a1b 東京 ẞeta"), ["abc", "ßeta"]);
        assert_eq!(unique([" a ", "a", " a ", "\u{feff}"]), " a  a");
    }
}
