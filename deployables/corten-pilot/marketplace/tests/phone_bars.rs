//! Below 48rem the shell's bottom bar (`views/market_nav.css`, `.phone`) is fixed over the foot of
//! every page that has the shell, above anything of a page's own (`z-index: 20`). A page's own bar
//! that sticks or is fixed to the bottom of the screen would sit under it and lose its taps, so
//! every one sits above it, by the shell's `--shell-bottom-nav-height` (`static/style.css`), which
//! is 0 where the bar is not drawn.

use std::{fs, path::Path};

/// Bottom-anchored rules that are not under the bar, and why. An entry whose rule is gone or now
/// clears the bar fails the test, so it cannot hide a later regression.
const ALLOWED: &[(&str, &str, &str)] = &[
    ("market_nav.css", ".phone", "the bottom bar itself"),
    ("search_page.css", ".filters-foot", "the foot of the filters <dialog>, a modal over the bar"),
    // Each is fixed by an open pull request, which drops its entry here.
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

/// Where a rule that sticks or is fixed puts its bottom edge.
#[derive(Debug, PartialEq)]
enum Anchor {
    /// Not stuck or fixed to the bottom.
    None,
    /// `bottom` or `inset-block-end`, with this value.
    At(String),
    /// A form this reader does not resolve, so it is refused rather than passed.
    Unsupported(String),
}

fn bottom_anchor(body: &str) -> Anchor {
    let declarations: Vec<(&str, &str)> = body
        .split(';')
        .filter_map(|declaration| declaration.split_once(':'))
        .map(|(property, value)| (property.trim(), value.trim()))
        .collect();
    let Some((_, position)) = declarations.iter().rev().find(|(property, _)| *property == "position") else {
        return Anchor::None;
    };
    if !(position.starts_with("sticky") || position.starts_with("fixed")) {
        return Anchor::None;
    }
    if position.contains("!important") {
        return Anchor::Unsupported("position with !important".to_owned());
    }
    if let Some((shorthand, _)) = declarations.iter().find(|(property, _)| matches!(*property, "inset" | "inset-block")) {
        return Anchor::Unsupported(format!("the {shorthand} shorthand; write bottom or inset-block-end"));
    }
    declarations
        .iter()
        .rev()
        .find(|(property, _)| matches!(*property, "bottom" | "inset-block-end"))
        .map_or(Anchor::None, |(_, value)| Anchor::At((*value).to_owned()))
}

#[test]
fn every_bar_at_the_foot_of_a_phone_screen_sits_above_the_shells_bottom_bar() {
    let views = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/views");
    let mut checked = 0;
    let mut wrong = Vec::new();
    let mut needed = vec![false; ALLOWED.len()];
    let mut entries: Vec<_> = fs::read_dir(&views).unwrap().map(|entry| entry.unwrap().path()).collect();
    entries.sort();
    for path in entries.into_iter().filter(|path| path.extension().is_some_and(|ext| ext == "css")) {
        let file = path.file_name().unwrap().to_str().unwrap().to_owned();
        for (selector, body) in rules(&fs::read_to_string(&path).unwrap()) {
            // A modal dialog is drawn in the top layer, over the bottom bar.
            if selector.contains(":modal") {
                continue;
            }
            let anchor = match bottom_anchor(&body) {
                Anchor::None => continue,
                Anchor::Unsupported(form) => {
                    wrong.push(format!("{file} {selector}: {form}"));
                    continue;
                }
                Anchor::At(anchor) => anchor,
            };
            checked += 1;
            if anchor.contains("--shell-bottom-nav-height") {
                continue;
            }
            let allowed = ALLOWED.iter().position(|(f, s, _)| *f == file && selector.split(',').any(|part| part.trim() == *s));
            match allowed {
                Some(index) => needed[index] = true,
                None => wrong.push(format!("{file} {selector} {{ {anchor} }} sits under the phone's bottom bar")),
            }
        }
    }
    for ((file, selector, _), needed) in ALLOWED.iter().zip(needed) {
        if !needed {
            wrong.push(format!("remove {file} {selector} from the allowlist"));
        }
    }
    // The pages' own bars are found at all: checkout, item, offer matches, packing, picking and more.
    assert!(checked >= 10, "found only {checked} bottom-anchored rules in {}", views.display());
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn the_reader_finds_rules_inside_media_queries_and_ignores_comments() {
    let css = "/* a { position: fixed; bottom: 0 } */\n.a { color: red }\n@media (max-width: 40rem) {\n  .b,\n  .c {\n    position: sticky;\n    bottom: 0;\n  }\n}\n";
    let found = rules(css);
    assert_eq!(found.len(), 2, "{found:?}");
    assert_eq!(found[1].0, ".b,\n  .c");
    assert_eq!(bottom_anchor(&found[1].1), Anchor::At("0".to_owned()));
    assert_eq!(bottom_anchor(&found[0].1), Anchor::None);
    assert_eq!(bottom_anchor("position: relative; bottom: 0"), Anchor::None);
    assert_eq!(bottom_anchor("position: fixed; top: 0"), Anchor::None);
    assert_eq!(bottom_anchor("position: fixed; inset-block-end: 1rem;"), Anchor::At("1rem".to_owned()));
}

#[test]
fn the_reader_refuses_what_it_cannot_resolve() {
    for body in
        ["position: fixed; inset: auto 0 0", "position: sticky; inset-block: auto 0", "position: fixed !important; bottom: 0"]
    {
        assert!(matches!(bottom_anchor(body), Anchor::Unsupported(_)), "{body}");
    }
    // An inset shorthand on a rule that is not stuck or fixed is a different thing.
    assert_eq!(bottom_anchor("position: absolute; inset: 0"), Anchor::None);
}
