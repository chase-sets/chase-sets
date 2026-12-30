use crate::batch::{Budget, status};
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
    assert!(budget.has_another(1) && !budget.has_another(2));
    assert!(Budget::read(&json!({"maxScopesPerTurn": 2})).is_none());
}
