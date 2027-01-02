use super::*;

const SLABS: &str = include_str!("../../../read-model/corrected-slabs.ts");
const SCHEMA: &str = include_str!("../../../../ebay-card-origins/read-model/schema.ts");
const REASON: &str = include_str!("../../../../ebay-orders/read-model/check-reason.ts");
const ADDED_CARDS: &str = include_str!("../../../../ebay-orders/read-model/added-cards.ts");
const STOCK: &str = include_str!("../../../domain/listing-stock.ts");
const CONDITION: &str = include_str!("../../../../ebay-connection/domain/condition.ts");

/// The TypeScript with every part it puts into its statements in place.
fn incumbent() -> String {
    let from = SLABS
        .split_once("const addedFromSql = `")
        .and_then(|(_, rest)| rest.split_once("`;"))
        .unwrap()
        .0;
    SLABS
        .replace("${addedFromSql}", from)
        .replace("${managedSql}", managed!())
        .replace("${ebayOrderCheckReasonSql(\"line\")}", reason!())
        .replace("${addedCardVariation}", VARIATION)
}

#[test]
fn every_statement_is_the_typescript_s() {
    let incumbent = incumbent();
    for statement in [
        BEHIND,
        CARD,
        READS,
        LINKS,
        FOLLOWS,
        ADDED_READS,
        MOVE,
        MOVE_LINK,
        FORGET,
    ] {
        let quoted = ['`', '"'].map(|mark| format!("{mark}{statement}{mark}"));
        assert!(
            quoted.iter().any(|it| incumbent.contains(it)),
            "{statement}"
        );
    }
    let managed = managed!().replace("'added'", "'${addedCardVariation}'");
    assert!(SCHEMA.contains(&format!("export const managedSql = `{managed}`;")));
    let reason = reason!().replace("line.", "${line}.");
    assert!(REASON.contains(&format!("(line: string) => `{reason}`;")));
    let variation = format!("export const addedCardVariation = \"{VARIATION}\";");
    assert!(ADDED_CARDS.contains(&variation));
    assert!(STOCK.contains(&format!("export const stockListSeconds = {RECENT};")));
}

/// What stands around the statements: when each is asked, and what comes of it.
#[test]
fn the_steps_between_them_are_the_typescript_s() {
    let (_, steps) = SLABS
        .split_once(
            "  const { ownListing, ebayConnectionId, knowsWithdrawn, ...found } = rows[0]!;",
        )
        .unwrap();
    let statement = |text: &str| {
        text.split('`')
            .step_by(2)
            .flat_map(str::split_whitespace)
            .collect::<Vec<_>>()
            .join(" ")
    };
    let steps = statement(steps);
    for kept in [
        "refusal: refusals.find((refusal) => found[refusal]) ?? (knowsWithdrawn ? null : \"unconfirmed\")",
        "await rememberAddedCards(db, accountId);",
        "if (refusal) return refusal;",
        "return readPast(db, { accountId, earlierItemIds });",
    ] {
        assert!(steps.contains(kept), "{kept}");
    }
    let listed = SLABS
        .split_once("const refusals = [")
        .and_then(|(_, rest)| rest.split_once("] as const;"))
        .unwrap()
        .0;
    let listed = listed.lines().map(str::trim);
    let listed = listed.filter_map(|line| line.strip_prefix('"')?.strip_suffix("\","));
    assert_eq!(listed.collect::<Vec<_>>(), REFUSALS);
}

#[test]
fn the_first_thing_that_stands_against_it_is_told() {
    let none = [false; REFUSALS.len()];
    assert_eq!(refusal(none, true), None);
    assert_eq!(refusal(none, false), Some("unconfirmed"));
    for (at, told) in REFUSALS.into_iter().enumerate() {
        let mut stands = none;
        stands[at..].fill(true);
        assert_eq!(refusal(stands, false), Some(told));
    }
}

#[test]
fn a_number_is_compared_without_what_says_nothing() {
    for rule in [
        r##"return value?.normalize("NFKC").toUpperCase().replace(/\s/gu, "").replace(/^#/u, "") || null;"##,
        r#"return certificate && /[1-9]/u.test(certificate) ? certificate : null;"#,
    ] {
        assert!(CONDITION.contains(rule), "{rule}");
    }
    for (number, compared) in [
        ("# 12 ab", "12AB"),
        ("##1", "#1"),
        ("\u{ff11}\u{ff12}", "12"),
        ("1\u{a0}2\u{feff}", "12"),
        ("", ""),
    ] {
        assert_eq!(comparable(number), compared);
    }
    let numbers = [
        None,
        Some("N/A"),
        Some("000"),
        Some(""),
        Some("#1 2"),
        Some("12"),
    ];
    assert_eq!(identifying(&numbers), ["12", "12"]);
}
