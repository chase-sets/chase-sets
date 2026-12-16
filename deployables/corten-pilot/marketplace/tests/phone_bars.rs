//! Below 48rem the shell's bottom bar (`views/market_nav.css`, `.phone`) is fixed over the foot of
//! every page that has the shell, above anything of a page's own (`z-index: 20`). A page's own bar
//! that sticks or is fixed to the bottom of the screen would sit under it and lose its taps, so
//! every one sits above it, by the shell's `--shell-bottom-nav-height` (`static/style.css`), which
//! is 0 where the bar is not drawn.

use std::{fs, path::Path};

/// Bottom-anchored rules that are not under the bar, and why.
const ALLOWED: &[(&str, &str, &str)] = &[
    ("market_nav.css", ".phone", "the bottom bar itself"),
    ("search_page.css", ".filters-foot", "the foot of the filters <dialog>, a modal over the bar"),
    // Each is fixed by an open pull request; drop the entry once it lands.
    ("postage_page.css", ".confirm", "Buy labels: chase-sets/chase-sets#12615"),
    ("seller_listings_page.css", ".bar", "seller listings: chase-sets/chase-sets#12683"),
];

/// The innermost rules of a stylesheet, as (selector, declarations), comments removed.
fn rules(css: &str) -> Vec<(String, String)> {
    let mut text = String::new();
    let mut rest = css;
    while let Some(start) = rest.find("/*") {
        text.push_str(&rest[..start]);
        rest = rest[start..].find("*/").map_or("", |end| &rest[start + end + 2..]);
    }
    text.push_str(rest);
    let mut found = Vec::new();
    let mut opened: Option<usize> = None;
    let mut boundary = 0;
    for (at, c) in text.char_indices() {
        match c {
            '{' => {
                opened = Some(at);
                // The selector runs from the last brace before it.
                let head = &text[boundary..at];
                found.push((head.trim().to_owned(), String::new()));
                boundary = at + 1;
            }
            '}' => {
                // A brace with none open since is the end of an at-rule's block, not of a rule.
                if let Some(open) = opened.take() {
                    found.last_mut().unwrap().1 = text[open + 1..at].to_owned();
                }
                boundary = at + 1;
            }
            _ => {}
        }
    }
    // Only blocks closed with no block inside them are rules.
    found.into_iter().filter(|(selector, body)| !body.is_empty() && !selector.starts_with('@')).collect()
}

/// The value a rule anchors its bottom edge at, when it sticks or is fixed: `bottom` or
/// `inset-block-end`.
fn bottom_anchor(body: &str) -> Option<String> {
    let declarations: Vec<(&str, &str)> = body
        .split(';')
        .filter_map(|declaration| declaration.split_once(':'))
        .map(|(property, value)| (property.trim(), value.trim()))
        .collect();
    if !declarations.iter().any(|(property, value)| *property == "position" && matches!(*value, "sticky" | "fixed")) {
        return None;
    }
    declarations
        .iter()
        .rev()
        .find(|(property, _)| matches!(*property, "bottom" | "inset-block-end"))
        .map(|(_, value)| (*value).to_owned())
}

#[test]
fn every_bar_at_the_foot_of_a_phone_screen_sits_above_the_shells_bottom_bar() {
    let views = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/views");
    let mut checked = 0;
    let mut under = Vec::new();
    let mut entries: Vec<_> = fs::read_dir(&views).unwrap().map(|entry| entry.unwrap().path()).collect();
    entries.sort();
    for path in entries.into_iter().filter(|path| path.extension().is_some_and(|ext| ext == "css")) {
        let file = path.file_name().unwrap().to_str().unwrap().to_owned();
        for (selector, body) in rules(&fs::read_to_string(&path).unwrap()) {
            let Some(anchor) = bottom_anchor(&body) else { continue };
            checked += 1;
            let allowed = ALLOWED.iter().any(|(f, s, _)| *f == file && selector.split(',').any(|part| part.trim() == *s));
            if !anchor.contains("--shell-bottom-nav-height") && !allowed {
                under.push(format!("{file} {selector} {{ {anchor} }}"));
            }
        }
    }
    // The pages' own bars are found at all: checkout, item, offer matches, packing, picking and more.
    assert!(checked >= 10, "found only {checked} bottom-anchored rules in {}", views.display());
    assert!(under.is_empty(), "these bars sit under the phone's bottom bar: {under:#?}");
}

#[test]
fn the_reader_finds_rules_inside_media_queries_and_ignores_comments() {
    let css = "/* a { position: fixed; bottom: 0 } */\n.a { color: red }\n@media (max-width: 40rem) {\n  .b,\n  .c {\n    position: sticky;\n    bottom: 0;\n  }\n}\n";
    let found = rules(css);
    assert_eq!(found.len(), 2, "{found:?}");
    assert_eq!(found[1].0, ".b,\n  .c");
    assert_eq!(bottom_anchor(&found[1].1).as_deref(), Some("0"));
    assert_eq!(bottom_anchor(&found[0].1), None);
    assert_eq!(bottom_anchor("position: relative; bottom: 0"), None);
    assert_eq!(bottom_anchor("position: fixed; inset-block-end: 1rem;"), Some("1rem".to_owned()));
}
