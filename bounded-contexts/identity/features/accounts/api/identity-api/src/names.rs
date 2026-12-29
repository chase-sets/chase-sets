//! What a name everybody sees may not hold: `accounts/domain/display-name-safeguard.ts`.

use chase_sets_projection_runner::js;
use icu_normalizer::ComposingNormalizerBorrowed;
use icu_properties::{CodePointMapData, props::GeneralCategory};
use std::collections::HashSet;
use url::Url;

const RUNS_SOMETHING: [&str; 5] = ["javascript", "vbscript", "data", "file", "blob"];
const AFTER_A_LINK: [char; 12] = [')', ']', '}', '>', '.', ',', ';', ':', '!', '?', '\'', '"'];

/// Why a name is refused, or nothing: `findDisplayNameRejection`. Links are looked at as a browser would
/// read them. The name itself is stored as it is.
pub fn refusal(name: &str) -> Option<&'static str> {
    let is_control = |c: char| c.is_control() && !['\t', '\n', '\r'].contains(&c);
    if name.contains(is_control) {
        return Some("text_control_character");
    }
    if name.contains(|c| matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')) {
        return Some("text_direction_override");
    }
    let read = ComposingNormalizerBorrowed::new_nfkc().normalize(name);
    let is_format = |c: &char| category(*c) == GeneralCategory::Format;
    let read: String = read.chars().filter(|c| !is_format(c)).collect();
    let (mut seen, mut is_twice) = (HashSet::new(), false);
    for token in read.split(js::is_whitespace) {
        let schemes = schemes(token);
        let mut links = schemes.iter().filter(|scheme| scheme.is_link).skip(1);
        let mut is_in_link = false;
        for scheme in &schemes {
            let name = scheme.name.to_ascii_lowercase();
            if !scheme.is_link {
                // What follows a part of a link goes on with that link.
                let before = token[..scheme.start].chars().next_back();
                let goes_on = before.is_some_and(|c| "/?=&#:@".contains(c));
                if !(is_in_link && goes_on) && RUNS_SOMETHING.contains(&name.as_str()) {
                    return Some("text_unsafe_link");
                }
                continue;
            }
            if name != "https" {
                return Some("text_unsafe_link");
            }
            is_in_link = true;
            let end = links.next().map_or(token.len(), |next| next.start);
            is_twice |= !seen.insert(link(&token[scheme.start..end]));
        }
    }
    is_twice.then_some("text_duplicate_link")
}

fn category(c: char) -> GeneralCategory {
    CodePointMapData::<GeneralCategory>::new().get(c)
}

/// What may be a scheme: letters before a colon that something follows.
struct Scheme<'a> {
    start: usize,
    name: &'a str,
    /// Whether two slashes follow.
    is_link: bool,
}

/// Every one of a text without spaces: `URI_SCHEME`.
fn schemes(token: &str) -> Vec<Scheme<'_>> {
    let is_mark = |c: char| ['+', '.', '-'].contains(&c);
    let ends_a_word = |c: char| {
        use GeneralCategory as Is;
        !is_mark(c)
            && !matches!(
                category(c),
                Is::UppercaseLetter
                    | Is::LowercaseLetter
                    | Is::TitlecaseLetter
                    | Is::ModifierLetter
                    | Is::OtherLetter
                    | Is::DecimalNumber
                    | Is::LetterNumber
                    | Is::OtherNumber
            )
    };
    let colons = token.match_indices(':').map(|(at, _)| at);
    let colons = colons.filter(|at| at + 1 < token.len());
    let found = colons.filter_map(|at| {
        let before = &token[..at];
        let start = before.char_indices().rev().find(|(_, c)| ends_a_word(*c));
        let start = start.map_or(0, |(at, c)| at + c.len_utf8());
        let name = &before[start..];
        let is_one = name.starts_with(|c: char| c.is_ascii_alphabetic())
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || is_mark(c));
        is_one.then(|| Scheme {
            start,
            name,
            is_link: token[at + 1..].starts_with("//"),
        })
    });
    found.collect()
}

/// What two links have in common that lead to the same page: `linkIdentity`.
fn link(text: &str) -> String {
    let link = text.trim_end_matches(AFTER_A_LINK);
    let Ok(url) = Url::parse(link) else {
        return link.to_lowercase();
    };
    let port = url.port().map(|port| format!(":{port}"));
    let search = url.query().filter(|query| !query.is_empty());
    format!(
        "{}{}{}{}",
        url.host_str().unwrap_or_default(),
        port.unwrap_or_default(),
        url.path().trim_end_matches('/'),
        search
            .map(|search| format!("?{search}"))
            .unwrap_or_default(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What `findDisplayNameRejection` answers for each.
    #[test]
    fn a_name_is_refused_for_what_it_does_to_a_page() {
        for (name, why) in [
            ("Paper Cards", None),
            ("tab\tand line\r\n", None),
            ("\u{200f}\u{5d0}\u{5d1}", None),
            ("a\u{0}", Some("text_control_character")),
            ("a\u{85}", Some("text_control_character")),
            ("a\u{202e}b", Some("text_direction_override")),
            ("a\u{2069}b", Some("text_direction_override")),
            ("Note: fast, data: delivered", None),
            ("data:x", Some("text_unsafe_link")),
            ("JavaScript:x", Some("text_unsafe_link")),
            ("java\u{ad}scr\u{200b}ipt:x", Some("text_unsafe_link")),
            ("\u{ff44}ata\u{ff1a}x", Some("text_unsafe_link")),
            ("metadata:x", None),
            ("1data:x", None),
            ("\u{e9}data:x", None),
            ("(data:x)", Some("text_unsafe_link")),
            ("ends with data:", None),
            ("http://a.test", Some("text_unsafe_link")),
            ("x+https://a.test", Some("text_unsafe_link")),
            ("https://a.test/data:x", None),
            ("https://a.test/?u=data:x", None),
            ("https://a.test,data:x", Some("text_unsafe_link")),
            ("https://a.test https://b.test", None),
            (
                "https://a.test HTTPS://A.test/.",
                Some("text_duplicate_link"),
            ),
            ("https://a.test/xhttps://a.test/x", Some("text_unsafe_link")),
            ("https://a.test/x|https://a.test/x", None),
            (
                "https://a.test/,https://a.test",
                Some("text_duplicate_link"),
            ),
            (
                "https://a.test:443/?b https://a.test?b",
                Some("text_duplicate_link"),
            ),
            ("https://a.test:444 https://a.test", None),
            (
                "https://a.test/x? https://a.test/x",
                Some("text_duplicate_link"),
            ),
            ("https://[ HTTPS://[", Some("text_duplicate_link")),
        ] {
            assert_eq!(refusal(name), why, "{name:?}");
        }
    }
}
