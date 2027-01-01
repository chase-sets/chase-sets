//! What a seller may do next with a shipment: `shipment-action.ts`.

use crate::changes::{DISPUTED, LOST, Stop};
use chase_sets_api_mounts::Failed;
use serde_json::{Value, json};

/// The statuses each action may be taken from, and the one a shipment has after it.
const RULES: [(&str, &str, &[&str]); 9] = [
    ("start-packing", "packing", &["awaiting-package", "packing"]),
    (
        "complete-packing",
        "awaiting-label",
        &["awaiting-package", "packing"],
    ),
    ("buy-label", "label-attached", &["awaiting-label"]),
    ("void-label", "awaiting-label", &["label-attached"]),
    (
        "cancel-shipment",
        "cancelled",
        &["packing", "awaiting-label"],
    ),
    ("dispatch", "dispatched", &["label-attached"]),
    ("record-delivery", "delivered", &["dispatched", "exception"]),
    ("return", "returned", &["dispatched", "exception"]),
    (
        "raise-exception",
        "exception",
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

/// `HELD_ACTIONS`: what a seller can't do while the payment is disputed.
pub(crate) const HELD: [&str; 5] = [
    "start-packing",
    "complete-packing",
    "buy-label",
    "dispatch",
    "record-delivery",
];

/// Whether a conflict says that the order behind the shipment was cancelled.
pub fn is_order_cancelled(conflict: &Value) -> bool {
    conflict["conflict_kind"] == "cancellation" && conflict["origin"] == "order-cancelled"
}

/// An action by the name a choice of it is stored under.
pub fn named(name: &str) -> Option<&'static str> {
    let mut names = RULES.iter().map(|(action, ..)| *action);
    names.find(|action| *action == name)
}

/// The status of a shipment once an action was taken.
pub fn result(action: &str) -> &'static str {
    let mut rules = RULES.iter();
    let rule = rules.find(|(name, ..)| *name == action);
    rule.map_or("", |(_, status, _)| status)
}

/// What decides which actions a shipment allows.
#[derive(Clone, Copy, Debug)]
pub struct State<'a> {
    pub status: &'a str,
    pub label: &'a str,
    /// Whether its order was cancelled.
    pub is_cancelled: bool,
    /// How a dispute of its payment holds it, if one does.
    pub hold: Option<&'a str>,
}

impl State<'_> {
    /// `isShipmentActionAllowed`
    fn may(&self, action: &str) -> bool {
        let mut rules = RULES.iter();
        rules.any(|(name, _, from)| *name == action && from.contains(&self.status))
            && (self.hold.is_none() || !HELD.contains(&action))
            && (action != "cancel-shipment" || self.is_cancelled)
            && (action != "void-label" || self.label == "purchased")
    }

    /// The one next action, if there is one that is allowed.
    pub fn next(&self) -> Option<&'static str> {
        let next = match (self.is_cancelled, self.status) {
            (true, "label-attached") => Some("void-label"),
            (true, _) => Some("cancel-shipment"),
            (false, "awaiting-package") => Some("start-packing"),
            (false, "packing") => Some("complete-packing"),
            (false, "awaiting-label") => Some("buy-label"),
            (false, "label-attached") => Some("dispatch"),
            (false, _) => None,
        };
        next.filter(|action| self.may(action))
    }

    /// `PaymentDisputedError` of the dispute that holds it, if one does.
    pub(crate) fn held(&self) -> Option<Stop> {
        self.hold
            .map(|hold| Stop::Disputed(if hold == "open" { DISPUTED } else { LOST }))
    }

    /// `assertShipmentActionAllowed`
    pub(crate) fn allows(&self, action: &str) -> Result<(), Stop> {
        if self.may(action) {
            return Ok(());
        }
        let free = Self {
            hold: None,
            ..*self
        };
        if let Some(held) = self.held().filter(|_| free.may(action)) {
            return Err(held);
        }
        let what = match action {
            "start-packing" => "You can't start packing this shipment",
            "complete-packing" => "This shipment can't be marked packed",
            "buy-label" => "You can't buy a label for this shipment",
            "void-label" => "You can't void this shipment's label",
            "cancel-shipment" => "This shipment can't be cancelled",
            "dispatch" => "This shipment can't be marked shipped",
            "record-delivery" => "This shipment can't be marked delivered",
            "return" => "This shipment can't be marked returned",
            _ => "You can't report a problem with this shipment",
        };
        let why = self.refusal(action)?;
        Err(Stop::Told(format!("{what} because {why}.").into()))
    }

    /// `refusalReason`
    fn refusal(&self, action: &str) -> Result<&'static str, Failed> {
        Ok(match (self.status, action) {
            ("cancelled", "cancel-shipment") => "it's already cancelled",
            ("cancelled", _) => "it's cancelled",
            ("delivered", _) => "it was already delivered",
            ("returned", _) => "it was already returned",
            ("dispatched", _) => "it already shipped",
            ("exception", _) => "a problem with it was reported",
            (status, "record-delivery" | "return") if is_here(status) => "it hasn't shipped yet",
            ("label-attached", "void-label") => match self.label {
                "not-purchased" => "its label wasn't bought on Chase Sets",
                "purchased" => "its label can't be voided now",
                "void-requested" => "its refund was already requested",
                "voided" => "it was already voided",
                "void-rejected" => "the carrier refused the refund",
                "purchase-error" => "its purchase failed",
                _ => return Err(unheard_of()),
            },
            ("label-attached", "buy-label") => "it already has one",
            ("label-attached", _) => "it already has a label",
            (status, _) if !is_here(status) => return Err(unheard_of()),
            (_, "void-label") => "it has no label",
            (_, "cancel-shipment") if !self.is_cancelled => "its order hasn't been cancelled",
            ("awaiting-label", "dispatch") => "it has no label yet",
            ("awaiting-label", _) => "it's already packed",
            ("awaiting-package", action) if action != "buy-label" => "packing hasn't started",
            _ => "it isn't packed yet",
        })
    }
}

/// Whether a parcel is still with its seller.
fn is_here(status: &str) -> bool {
    let here = [
        "awaiting-package",
        "packing",
        "awaiting-label",
        "label-attached",
    ];
    here.contains(&status)
}

fn unheard_of() -> Failed {
    Failed("a shipment whose status is not known here".into())
}

/// `resolveShipmentActionPlan`, of a shipment whose payment is disputed or not (`payment_hold`).
pub fn plan(status: &str, label: &str, conflicts: &[Value], hold: &Value) -> Value {
    let state = State {
        status,
        label,
        is_cancelled: conflicts.iter().any(is_order_cancelled),
        // Whatever is there holds it.
        hold: (!hold.is_null()).then(|| hold.as_str().unwrap_or_default()),
    };
    let next = state.next();
    let disclosed = DISCLOSED
        .into_iter()
        .filter(|action| Some(*action) != next && state.may(action));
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
    use crate::recovery::hex;

    /// The hash is that of the same lines written with `shipment-action.ts`.
    #[test]
    fn every_action_of_every_shipment_is_allowed_or_refused_in_the_same_words() {
        let statuses = [
            "awaiting-package",
            "packing",
            "awaiting-label",
            "label-attached",
            "dispatched",
            "delivered",
            "exception",
            "returned",
            "cancelled",
        ];
        let labels = [
            "not-purchased",
            "purchased",
            "void-requested",
            "voided",
            "void-rejected",
            "purchase-error",
        ];
        let mut lines = String::new();
        for (status, label) in statuses
            .iter()
            .flat_map(|s| labels.map(|label| (*s, label)))
        {
            for is_cancelled in [false, true] {
                for hold in [None, Some("open"), Some("lost")] {
                    let state = State {
                        status,
                        label,
                        is_cancelled,
                        hold,
                    };
                    for (action, result, _) in RULES {
                        let said = match state.allows(action) {
                            Ok(()) => "yes".into(),
                            Err(Stop::Told(words)) => words.into_owned(),
                            Err(Stop::Disputed(words)) => words.to_owned(),
                            Err(Stop::Failed(why)) => panic!("{}", why.0),
                        };
                        let (hold, next) = (hold.unwrap_or("none"), state.next());
                        let next = next.unwrap_or("none");
                        lines += &format!(
                            "{status}|{label}|{is_cancelled}|{hold}|{action}|{next}|{result}|{said}\n"
                        );
                    }
                }
            }
        }
        assert_eq!(lines.lines().count(), 2916);
        assert_eq!(
            hex(lines),
            "7297f4752221d2691d763935c343bbc4558106c0e59485c0406009535a0e1a50"
        );
    }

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
                plan(status, label, conflicts, &Value::Null).to_string(),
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

    #[test]
    fn a_disputed_payment_leaves_what_does_not_take_the_parcel_further() {
        let cancelled = [json!({ "conflict_kind": "cancellation", "origin": "order-cancelled" })];
        for (status, conflicts, next, disclosed) in [
            ("awaiting-package", &[][..], None, &["raise-exception"][..]),
            (
                "packing",
                &cancelled,
                Some("cancel-shipment"),
                &["raise-exception"],
            ),
            ("awaiting-label", &[], None, &["raise-exception"]),
            (
                "label-attached",
                &[],
                None,
                &["void-label", "raise-exception"],
            ),
            ("dispatched", &[], None, &["return", "raise-exception"]),
        ] {
            for hold in ["open", "lost"] {
                let label = if status == "label-attached" {
                    "purchased"
                } else {
                    "not-purchased"
                };
                let told = plan(status, label, conflicts, &hold.into());
                assert_eq!(told["primary"], json!(next), "{status}");
                assert_eq!(told["disclosed"], json!(disclosed), "{status}");
            }
        }
    }
}
