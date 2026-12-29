//! What a seller may do next with a shipment: `shipment-action.ts`.

use serde_json::{Value, json};

/// The statuses each action may be taken from.
const RULES: [(&str, &[&str]); 9] = [
    ("start-packing", &["awaiting-package", "packing"]),
    ("complete-packing", &["awaiting-package", "packing"]),
    ("buy-label", &["awaiting-label"]),
    ("void-label", &["label-attached"]),
    ("cancel-shipment", &["packing", "awaiting-label"]),
    ("dispatch", &["label-attached"]),
    ("record-delivery", &["dispatched", "exception"]),
    ("return", &["dispatched", "exception"]),
    (
        "raise-exception",
        &[
            "awaiting-package",
            "packing",
            "awaiting-label",
            "label-attached",
            "dispatched",
            "exception",
        ],
    ),
];

/// The actions told beside the next one, in the order they are told.
const DISCLOSED: [&str; 4] = ["void-label", "record-delivery", "return", "raise-exception"];

const OVER: [&str; 3] = ["delivered", "returned", "cancelled"];

/// Whether a conflict says that the order behind the shipment was cancelled.
pub fn is_order_cancelled(conflict: &Value) -> bool {
    conflict["conflict_kind"] == "cancellation" && conflict["origin"] == "order-cancelled"
}

/// `resolveShipmentActionPlan`
pub fn plan(status: &str, label: &str, conflicts: &[Value]) -> Value {
    let is_cancelled = conflicts.iter().any(is_order_cancelled);
    let may = |action: &str| {
        let mut rules = RULES.iter();
        rules.any(|(name, from)| *name == action && from.contains(&status))
            && (action != "cancel-shipment" || is_cancelled)
            && (action != "void-label" || label == "purchased")
    };
    let next = match (is_cancelled, status) {
        (true, "label-attached") => Some("void-label"),
        (true, _) => Some("cancel-shipment"),
        (false, "awaiting-package") => Some("start-packing"),
        (false, "packing") => Some("complete-packing"),
        (false, "awaiting-label") => Some("buy-label"),
        (false, "label-attached") => Some("dispatch"),
        (false, _) => None,
    };
    let next = next.filter(|action| may(action));
    let disclosed = DISCLOSED
        .into_iter()
        .filter(|action| Some(*action) != next && may(action));
    json!({
        "status": status,
        "primary": next,
        "disclosed": disclosed.collect::<Vec<_>>(),
        "terminal": OVER.contains(&status),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shipment_has_one_next_action_and_the_rest_beside_it() {
        let cancelled = [json!({ "conflict_kind": "cancellation", "origin": "order-cancelled" })];
        let moved =
            [json!({ "conflict_kind": "destination-correction", "origin": "order-cancelled" })];
        for (status, label, conflicts, next, disclosed) in [
            (
                "awaiting-package",
                "not-purchased",
                &[][..],
                Some("start-packing"),
                &["raise-exception"][..],
            ),
            (
                "packing",
                "not-purchased",
                &moved,
                Some("complete-packing"),
                &["raise-exception"],
            ),
            (
                "label-attached",
                "purchased",
                &[],
                Some("dispatch"),
                &["void-label", "raise-exception"],
            ),
            (
                "label-attached",
                "void-requested",
                &[],
                Some("dispatch"),
                &["raise-exception"],
            ),
            (
                "label-attached",
                "purchased",
                &cancelled,
                Some("void-label"),
                &["raise-exception"],
            ),
            // A label that cannot be given back leaves no next action.
            (
                "label-attached",
                "voided",
                &cancelled,
                None,
                &["raise-exception"],
            ),
            (
                "awaiting-label",
                "voided",
                &cancelled,
                Some("cancel-shipment"),
                &["raise-exception"],
            ),
            (
                "awaiting-package",
                "not-purchased",
                &cancelled,
                None,
                &["raise-exception"],
            ),
            (
                "dispatched",
                "purchased",
                &[],
                None,
                &["record-delivery", "return", "raise-exception"],
            ),
            ("delivered", "purchased", &cancelled, None, &[]),
            ("unheard-of", "purchased", &[], None, &[]),
        ] {
            assert_eq!(
                plan(status, label, conflicts).to_string(),
                json!({
                    "status": status,
                    "primary": next,
                    "disclosed": disclosed,
                    "terminal": status == "delivered",
                })
                .to_string(),
                "{status} {label}"
            );
        }
    }
}
