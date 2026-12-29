//! What a public text that an account writes may not hold: `authored-text-safeguard.ts`, and the words for it
//! of `authored-text-recovery.ts`. It never judges what a text means.

use chase_sets_projection_runner::js;
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;
use unicode_properties::{GeneralCategory, GeneralCategoryGroup, UnicodeGeneralCategory};
use url::Url;

/// `AuthoredTextRejectionCode`, in the order they are looked for.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Rejection {
    ControlCharacter,
    DirectionOverride,
    UnsafeLink,
    DuplicateLink,
}

impl Rejection {
    /// The code, and what the writer reads of it.
    pub const fn told(self) -> (&'static str, &'static str) {
        match self {
            Self::ControlCharacter => (
                "text_control_character",
                "Remove hidden control characters from your text, then try again.",
            ),
            Self::DirectionOverride => (
                "text_direction_override",
                "Remove hidden text-direction characters from your text, then try again.",
            ),
            Self::UnsafeLink => (
                "text_unsafe_link",
                "Links must start with https://. Remove other kinds of links, then try again.",
            ),
            Self::DuplicateLink => (
                "text_duplicate_link",
                "Include each link only once, then try again.",
            ),
        }
    }
}

const SCRIPTS_AND_DATA: [&str; 5] = ["javascript", "vbscript", "data", "file", "blob"];

/// `findAuthoredTextRejection`. Links are looked for in the text as a reader of links would see it, and the
/// text itself is kept as it is.
pub fn rejection(text: &str) -> Option<Rejection> {
    let is_control = |one: char| one.is_control() && !matches!(one, '\t' | '\n' | '\r');
    if text.contains(is_control) {
        return Some(Rejection::ControlCharacter);
    }
    if text.contains(['\u{202a}', '\u{202b}', '\u{202c}', '\u{202d}', '\u{202e}'])
        || text.contains(['\u{2066}', '\u{2067}', '\u{2068}', '\u{2069}'])
    {
        return Some(Rejection::DirectionOverride);
    }
    let seen: String = text
        .nfkc()
        .filter(|one| one.general_category() != GeneralCategory::Format)
        .collect();
    let mut links = HashSet::new();
    let mut is_repeated = false;
    for token in seen.split(js::is_whitespace) {
        let Some(found) = safe_links(token) else {
            return Some(Rejection::UnsafeLink);
        };
        for link in found {
            is_repeated |= !links.insert(identity(link));
        }
    }
    is_repeated.then_some(Rejection::DuplicateLink)
}

/// A scheme in a token: where it begins, and where what follows its colon does.
struct Scheme {
    start: usize,
    end: usize,
}

/// `URI_SCHEME`: letters that go on from no word, a colon, and something after it.
fn schemes(token: &str) -> Vec<Scheme> {
    let goes_on = |one: char| {
        let group = one.general_category_group();
        matches!(
            group,
            GeneralCategoryGroup::Letter | GeneralCategoryGroup::Number
        ) || matches!(one, '+' | '.' | '-')
    };
    let mut found = Vec::new();
    let mut before = None;
    let mut rest = token.char_indices().peekable();
    while let Some((start, one)) = rest.next() {
        let begins = one.is_ascii_alphabetic() && !before.is_some_and(goes_on);
        before = Some(one);
        if !begins {
            continue;
        }
        let named = |one: &char| one.is_ascii_alphanumeric() || matches!(one, '+' | '.' | '-');
        while let Some((_, one)) = rest.next_if(|(_, one)| named(one)) {
            before = Some(one);
        }
        if let Some((colon, one)) = rest.next_if(|(_, one)| *one == ':') {
            before = Some(one);
            if rest.peek().is_some() {
                found.push(Scheme {
                    start,
                    end: colon + 1,
                });
            }
        }
    }
    found
}

/// The links of a token, each up to where the next one begins. None where one of them does not begin with
/// `https://`, or something is named that runs or holds data.
fn safe_links(token: &str) -> Option<Vec<&str>> {
    let schemes = schemes(token);
    let is_link = |scheme: &&Scheme| token[scheme.end..].starts_with("//");
    let starts: Vec<usize> = schemes.iter().filter(is_link).map(|it| it.start).collect();
    let mut links = Vec::new();
    for scheme in &schemes {
        let Scheme { start, end } = *scheme;
        let name = token[start..end - 1].to_ascii_lowercase();
        if is_link(&scheme) {
            if name != "https" {
                return None;
            }
            let next = starts.get(links.len() + 1).copied();
            links.push(&token[start..next.unwrap_or(token.len())]);
            continue;
        }
        // Within a link a name after one of these is a part of the link.
        let is_part =
            !links.is_empty() && token[..start].ends_with(['/', '?', '=', '&', '#', ':', '@']);
        if !is_part && SCRIPTS_AND_DATA.contains(&name.as_str()) {
            return None;
        }
    }
    Some(links)
}

/// `linkIdentity`: where a link leads, without what follows it in a sentence.
fn identity(link: &str) -> String {
    let link = link.trim_end_matches([')', ']', '}', '>', '.', ',', ';', ':', '!', '?', '\'', '"']);
    let Ok(url) = Url::parse(link) else {
        return link.to_lowercase();
    };
    let port = url.port().map(|port| format!(":{port}"));
    let query = url.query().filter(|query| !query.is_empty());
    format!(
        "{}{}{}{}",
        url.host_str().unwrap_or_default(),
        port.unwrap_or_default(),
        url.path().trim_end_matches('/'),
        query.map(|query| format!("?{query}")).unwrap_or_default()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hidden_characters_are_refused_and_a_space_or_a_mark_is_not() {
        for (text, refused) in [
            ("Fast, and packed well.", None),
            ("two\nlines\tand\r\na tab", None),
            ("a\u{0}b", Some(Rejection::ControlCharacter)),
            ("a\u{b}b", Some(Rejection::ControlCharacter)),
            ("a\u{7f}b", Some(Rejection::ControlCharacter)),
            ("a\u{85}b", Some(Rejection::ControlCharacter)),
            ("a\u{202e}b", Some(Rejection::DirectionOverride)),
            ("a\u{2066}b", Some(Rejection::DirectionOverride)),
            ("a\u{200f}b\u{61c}c", None),
            ("a\u{202e}\u{1}", Some(Rejection::ControlCharacter)),
        ] {
            assert_eq!(rejection(text), refused, "{text:?}");
        }
    }

    #[test]
    fn a_link_begins_with_https_however_it_is_written() {
        for (text, refused) in [
            ("https://example.test/a", None),
            ("HTTPS://example.test/a", None),
            ("http://example.test/a", Some(Rejection::UnsafeLink)),
            ("see(ftp://example.test)", Some(Rejection::UnsafeLink)),
            ("javascript:alert(1)", Some(Rejection::UnsafeLink)),
            ("java\u{200b}script:alert(1)", Some(Rejection::UnsafeLink)),
            ("\u{ff4a}avascript\u{ff1a}x", Some(Rejection::UnsafeLink)),
            ("Data:text/html,x", Some(Rejection::UnsafeLink)),
            ("Note: fast. data: delivered", None),
            ("mailto:a@example.test", None),
            ("metadata:x", None),
            ("x-data:y", None),
            ("\u{e9}data:y", None),
            ("1data:y", None),
            ("https://example.test/?next=data:x", None),
            ("https://example.test/,data:x", Some(Rejection::UnsafeLink)),
            (
                "https://example.test/http://b.test",
                Some(Rejection::UnsafeLink),
            ),
            ("data:", None),
        ] {
            assert_eq!(rejection(text), refused, "{text:?}");
        }
    }

    #[test]
    fn one_link_is_given_once() {
        for (text, refused) in [
            ("https://a.test/x https://a.test/y", None),
            (
                "https://a.test/x https://A.test/x/).",
                Some(Rejection::DuplicateLink),
            ),
            (
                "https://a.test:443/x#1 https://a.test/x",
                Some(Rejection::DuplicateLink),
            ),
            ("https://a.test:8443/x https://a.test/x", None),
            ("https://a.test/x?b=1 https://a.test/x", None),
            (
                "https://a.test/https://a.test/",
                Some(Rejection::DuplicateLink),
            ),
            ("https://[ https://[", Some(Rejection::DuplicateLink)),
            // What is unsafe is said first, wherever it is.
            (
                "https://a.test https://a.test http://b.test",
                Some(Rejection::UnsafeLink),
            ),
        ] {
            assert_eq!(rejection(text), refused, "{text:?}");
        }
    }
}
