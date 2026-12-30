use crate::batch::{Budget, has_another, safe, status};
use crate::spend::Import;
use serde_json::json;
use std::collections::HashMap;

mod text;

fn states(of: &[&str]) -> Vec<String> {
    of.iter().map(|state| (*state).to_owned()).collect()
}

#[test]
fn a_batch_ends_with_its_last_scope() {
    for (of, says) in [
        (&[][..], ("completed", true)),
        (&["completed", "running", "queued"], ("running", false)),
        (&["completed", "queued", "failed"], ("queued", false)),
        (&["completed", "completed"], ("completed", true)),
        (&["cancelled", "cancelled"], ("cancelled", true)),
        (&["completed", "failed"], ("partial", true)),
        (&["completed", "cancelled"], ("partial", true)),
        (&["failed", "cancelled"], ("failed", true)),
        (&["failed"], ("failed", true)),
    ] {
        assert_eq!(status(&states(of)), says, "{of:?}");
    }
}

#[test]
fn a_scope_waits_for_room_at_each_of_its_providers() {
    let of = json!({"maxScopesPerTurn": 2, "defaultProviderConcurrency": 1,
        "providerConcurrency": {"tcgdex": 3}, "providerFailureThreshold": 3});
    let budget = Budget::read(&of).unwrap();
    let active = HashMap::from([("tcgdex".to_owned(), 2), ("scryfall".to_owned(), 1)]);
    assert!(budget.has_room(&states(&["tcgdex"]), &active));
    assert!(budget.has_room(&states(&["tcgdex", "mtgjson"]), &active));
    assert!(!budget.has_room(&states(&["tcgdex", "scryfall"]), &active));
    assert!(budget.has_room(&[], &active));
    assert!(!budget.is_spent(2) && budget.is_spent(3));
    assert!(has_another(&of, 1) && !has_another(&of, 2));
    assert!(!has_another(&json!({}), 1));
    assert!(Budget::read(&json!({"maxScopesPerTurn": 2})).is_none());
}

#[test]
fn a_refusal_is_told_without_what_may_be_secret() {
    for (words, shown) in [
        ("It is not ready.", "It is not ready."),
        ("See HTTPS://x.test/a?b=1 now", "See [redacted-url] now"),
        ("sent Bearer abc.def then", "sent [redacted] then"),
        ("api-key = 5, Token:6", "[redacted] [redacted]"),
    ] {
        assert_eq!(safe(words), shown);
    }
    assert_eq!(safe(&"\u{1f0a1}".repeat(300)).chars().count(), 250);
}

/// An import of 5 requests, of a batch that may make 20 and has made 10, with 5 left this month.
const IMPORT: Import = Import {
    needs: Some(5),
    limit: 20,
    asked: Some(10),
    left: Some(5),
};

#[test]
fn a_batch_asks_a_paid_provider_no_more_than_its_operator_allowed() {
    assert_eq!(IMPORT.refusal(), None);
    let asked = |asked| Import { asked, ..IMPORT }.refusal();
    assert_eq!(asked(Some(15)), None);
    let words = "This import takes 5 Scrydex requests. The batch may make 20 and has used 16.";
    assert_eq!(asked(Some(16)).as_deref(), Some(words));
    assert!(asked(Some(u64::MAX)).is_some());
    let words = "How many Scrydex requests this batch has made is not known.";
    assert_eq!(asked(None).as_deref(), Some(words));
    // Without a limit it may ask for nothing.
    let none = Import {
        limit: 0,
        asked: Some(0),
        ..IMPORT
    };
    assert!(none.refusal().is_some());
}

#[test]
fn the_month_allows_no_more_than_it_has_left() {
    let left = |left| Import { left, ..IMPORT }.refusal();
    assert_eq!(left(Some(5)), None);
    let words = "This import takes 5 Scrydex requests, and 4 are left this month.";
    assert_eq!(left(Some(4)).as_deref(), Some(words));
    let words = "This import takes 5 Scrydex requests, and 0 are left this month.";
    assert_eq!(left(Some(-40)).as_deref(), Some(words));
    assert!(left(None).is_some_and(|words| words.contains("is not known")));
}

#[test]
fn an_import_of_unknown_cost_is_refused() {
    let import = Import {
        needs: None,
        ..IMPORT
    };
    assert!(
        import
            .refusal()
            .is_some_and(|words| words.contains("is not known"))
    );
}
