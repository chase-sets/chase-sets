//! Evidence without files that a buyer, a seller or support adds to a request: `SubmitSupportEvidence` of
//! `support-requests/domain/domain.ts`. The files of others are in a store that only the TypeScript API has, so
//! evidence that names any is left to it, whoever sends it.

use crate::{
    flows,
    saying::{Stop, event},
    steps::{self, By, Decided, EVIDENCE, OPENED, check, worded},
};
use chase_sets_api_mounts::{Failed, instant};
use chase_sets_event_store::create_id;
use chase_sets_projection_runner::{js, time};
use chase_sets_support_request_page_runner::{
    deadlines::Case,
    value::{self, nullish, truthy},
};
use serde_json::{Value, json};

/// `normalizeEvidenceType`: every kind of evidence.
pub const KINDS: [&str; 18] = [
    "buyer-attestation",
    "seller-attestation",
    "seller-condition-attestation",
    "tracking-status",
    "tracking-number",
    "delivery-confirmation",
    DELIVERED_BACK,
    "photo",
    "unboxing-photo",
    "return-discrepancy-photo",
    "condition-notes",
    "missing-quantity",
    "authenticity-notes",
    "return-reason",
    "carrier-claim",
    "refund-reference",
    "payment-error",
    USUAL,
];
/// What evidence of support is that does not say what it is.
pub const USUAL: &str = "support-note";
const DELIVERED_BACK: &str = "return-delivery-confirmation";
const RETURN: &str = "return-request";
/// `returnFlowPolicy.sellerConditionAttestationHours`, in milliseconds.
pub const ATTESTATION: i64 = 72 * 60 * 60 * 1000;

pub const NO_KIND: &str = "Support evidence type is not supported.";
pub const NO_SUMMARY: &str = "Support evidence must include a summary.";
pub const NO_TIME: &str = "Support evidence occurrence time must be valid.";
pub const OVER: &str = "Closed support requests cannot accept evidence.";
pub const NO_FLOW: &str = "Support request flow is missing.";
pub const NOT_TAKEN: &str = "This evidence type is not accepted for the support flow.";
pub const NO_PHOTO: &str = "Return photo evidence requires at least one attachment.";
pub const NO_DISCREPANCY: &str =
    "Return discrepancy evidence requires at least one photo attachment.";

/// What is said, and of when.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proof {
    pub kind: &'static str,
    pub summary: String,
    pub occurred_at: Option<String>,
}

/// Whether evidence names files, or the upload they came with.
pub fn names_files(body: &Value) -> bool {
    let files = body.get("attachments").and_then(Value::as_array);
    let upload = body.get("attachmentOperationId");
    files.is_some_and(|files| !files.is_empty()) || upload.is_some_and(|id| !id.is_null())
}

/// A time as `toISOString` writes it, and nothing else.
pub fn is_written(at: &str) -> bool {
    millis(at).and_then(time::iso).as_deref() == Some(at)
}

fn millis(at: &str) -> Option<i64> {
    match time::parse(at) {
        time::Parsed::Ms(at) => Some(at),
        _ => None,
    }
}

pub fn kind(name: &str) -> Result<&'static str, Stop> {
    let name = js::trim(name);
    let known = KINDS.into_iter().find(|kind| *kind == name);
    known.ok_or(Stop::Refused(NO_KIND))
}

/// What only evidence changes of a request, as its last event says it. None is what no event ever said.
#[derive(Clone, Copy, Debug, Default)]
pub struct Standing<'a> {
    priority: Option<&'a Value>,
    seller_due: Option<&'a Value>,
    attestation_due: Option<&'a Value>,
    investigation: Option<&'a Value>,
    checklist: Option<&'a Value>,
}

impl<'a> Standing<'a> {
    pub fn follow(&mut self, kind: &str, payload: &'a Value) {
        let checklist = match kind {
            OPENED => {
                self.seller_due = payload.get("sellerResponseDueAt");
                "checklist"
            }
            EVIDENCE => "updatedChecklist",
            _ => return,
        };
        self.priority = payload.get("priority");
        self.attestation_due = payload.get("sellerConditionAttestationDueAt");
        self.investigation = payload.get("returnInvestigation");
        self.checklist = payload.get(checklist);
    }

    /// The checklist once there is evidence of this kind.
    fn checked(&self, kind: &str, is_back: bool, now: &str) -> Result<Vec<Value>, Failed> {
        let unread = || Failed("a request's checklist cannot be read".into());
        let list = self.checklist.and_then(Value::as_array);
        let mut list = list.cloned().ok_or_else(unread)?;
        let attested = "seller-return-condition-attestation";
        if is_back && !list.iter().any(|item| item["key"] == attested) {
            list.push(json!({
                "key": attested,
                "label": "Seller confirms the returned item condition after receipt.",
                "ownerRole": "seller",
                "evidenceTypes": ["seller-condition-attestation"],
                "required": true,
                "satisfiedAt": null,
            }));
        }
        for item in &mut list {
            if !is_open(item) {
                continue;
            }
            let kinds = item.get("evidenceTypes").and_then(Value::as_array);
            if kinds.ok_or_else(unread)?.iter().any(|one| one == kind) {
                item["satisfiedAt"] = json!(now);
            }
        }
        Ok(list)
    }
}

/// Whether nothing was sent for this item of a checklist.
fn is_open(item: &Value) -> bool {
    item.get("satisfiedAt") == Some(&Value::Null)
}

/// `SubmitSupportEvidence` without files.
pub fn submit(
    case: &Case<'_>,
    standing: &Standing<'_>,
    proof: &Proof,
    by: By<'_>,
    now: &str,
) -> Decided {
    steps::opened(case)?;
    let summary = worded(&proof.summary, NO_SUMMARY)?;
    let occurred_at = proof.occurred_at.as_deref().filter(|at| !at.is_empty());
    check(occurred_at.is_none_or(instant::is_iso), NO_TIME)?;
    check(!steps::is_over(case), OVER)?;
    check(!nullish(case.flow), NO_FLOW)?;
    let taken = flows::named(case.flow)?.get("allowedEvidenceTypes");
    let mut taken = taken.and_then(Value::as_array).into_iter().flatten();
    check(taken.any(|kind| kind == proof.kind), NOT_TAKEN)?;
    let is_return = case.flow.is_some_and(|flow| flow == RETURN);
    check(!is_return || proof.kind != "photo", NO_PHOTO)?;
    let is_discrepancy = is_return && proof.kind == "return-discrepancy-photo";
    check(!is_discrepancy, NO_DISCREPANCY)?;

    let is_back = is_return && proof.kind == DELIVERED_BACK;
    let checklist = standing.checked(proof.kind, is_back, now)?;
    let due = match is_back {
        true => {
            let due = millis(now).and_then(|now| time::iso(now + ATTESTATION));
            Some(json!(
                due.ok_or_else(|| Failed("no time to add to".into()))?
            ))
        }
        false => standing.attestation_due.cloned(),
    };
    let waits_for_buyer = |item: &Value| {
        item["ownerRole"] == "buyer" && truthy(item.get("required")) && is_open(item)
    };
    let status = match case.status {
        "waiting-on-buyer" if !checklist.iter().any(waits_for_buyer) => {
            match truthy(standing.seller_due) {
                true => "waiting-on-seller",
                false => steps::READY,
            }
        }
        status => status,
    };
    let priority = standing.priority.filter(|priority| !priority.is_null());
    let priority = priority.cloned().unwrap_or_else(|| json!("normal"));
    let evidence = json!({
        "evidenceId": create_id("sev"),
        "submittedByAccountId": by.account,
        "submittedByRole": by.role,
        "evidenceType": proof.kind,
        "summary": summary,
        "occurredAt": occurred_at,
        "submittedAt": now,
        "attachments": [],
    });
    let payload = value::object(&[
        ("supportRequestId", case.id),
        ("evidence", Some(&evidence)),
        ("status", Some(&json!(status))),
        ("priority", Some(&priority)),
        ("sellerConditionAttestationDueAt", due.as_ref()),
        ("returnInvestigation", standing.investigation),
        ("updatedChecklist", Some(&json!(checklist))),
    ]);
    Ok(Some(event(EVIDENCE, payload)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-12-30T10:00:00.000Z";
    const SELLER: By<'_> = By {
        account: "acc_seller",
        role: "seller",
    };

    fn proof(kind: &'static str) -> Proof {
        Proof {
            kind,
            summary: " It came. ".into(),
            occurred_at: None,
        }
    }

    fn item(owner: &str, kinds: &[&str]) -> Value {
        json!({
            "key": "one",
            "label": "One.",
            "ownerRole": owner,
            "evidenceTypes": kinds,
            "required": true,
            "satisfiedAt": null,
        })
    }

    fn opened(flow: &str, status: &str, checklist: &[Value]) -> Value {
        json!({
            "supportRequestId": "sup_1",
            "orderId": "ord_1",
            "orderTotalAmount": "10.00",
            "buyerAccountId": "acc_buyer",
            "sellerAccountId": "acc_seller",
            "openedByAccountId": "acc_buyer",
            "flowType": flow,
            "status": status,
            "priority": "normal",
            "sellerResponseDueAt": null,
            "sellerConditionAttestationDueAt": null,
            "returnInvestigation": null,
            "checklist": checklist,
        })
    }

    /// What evidence makes of a request with this history.
    fn after(history: &[(&str, &Value)], proof: &Proof) -> Result<Value, Stop> {
        let (mut case, mut standing) = (Case::new(), Standing::default());
        for (kind, payload) in history {
            steps::follow(&mut case, kind, payload).unwrap();
            standing.follow(kind, payload);
        }
        submit(&case, &standing, proof, SELLER, NOW).map(|event| event.unwrap().payload)
    }

    #[test]
    fn evidence_ticks_off_what_it_answers() {
        let list = [
            item("buyer", &["condition-notes", "photo"]),
            item("seller", &["seller-attestation"]),
        ];
        let mut opened = opened("product-damaged", "waiting-on-buyer", &list);
        let left = after(&[(OPENED, &opened)], &proof("condition-notes")).unwrap();
        assert_eq!(left["updatedChecklist"][0]["satisfiedAt"], NOW);
        assert_eq!(left["updatedChecklist"][1], list[1]);
        assert_eq!(left["status"], "ready-for-support");
        assert_eq!(left["evidence"]["summary"], "It came.");
        assert_eq!(left["evidence"]["attachments"], json!([]));
        let id = left["evidence"]["evidenceId"].as_str().unwrap();
        assert!(id.starts_with("sev_"));

        opened["sellerResponseDueAt"] = json!(NOW);
        let left = after(&[(OPENED, &opened)], &proof("condition-notes")).unwrap();
        assert_eq!(left["status"], "waiting-on-seller");
        let first = after(&[(OPENED, &opened)], &proof("seller-attestation")).unwrap();
        assert_eq!(first["status"], "waiting-on-buyer");
        let both = [(OPENED, &opened), (EVIDENCE, &first)];
        let left = after(&both, &proof("condition-notes")).unwrap();
        let list = left["updatedChecklist"].as_array().unwrap();
        assert!(list.iter().all(|item| item["satisfiedAt"] == NOW));
        assert_eq!(left["status"], "waiting-on-seller");
    }

    #[test]
    fn a_return_that_arrived_is_for_the_seller_to_look_at() {
        let opened = opened(RETURN, "waiting-on-seller", &[]);
        let history = [(OPENED, &opened)];
        let first = after(&history, &proof(DELIVERED_BACK)).unwrap();
        let due = "2027-01-02T10:00:00.000Z";
        assert_eq!(first["sellerConditionAttestationDueAt"], due);
        let list = first["updatedChecklist"].as_array().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["satisfiedAt"], Value::Null);
        let history = [(OPENED, &opened), (EVIDENCE, &first)];
        let again = after(&history, &proof(DELIVERED_BACK)).unwrap();
        assert_eq!(again["updatedChecklist"], first["updatedChecklist"]);
        let looked = after(&history, &proof("seller-condition-attestation")).unwrap();
        assert_eq!(looked["updatedChecklist"][0]["satisfiedAt"], NOW);
        assert_eq!(looked["sellerConditionAttestationDueAt"], due);
    }

    #[test]
    fn what_a_request_does_not_take_is_refused() {
        let damaged = opened("product-damaged", "open", &[]);
        let returned = opened(RETURN, "open", &[]);
        let over = opened("product-damaged", "closed", &[]);
        let told = |of: &Value, proof: &Proof| after(&[(OPENED, of)], proof);
        let refused = |message| Err(Stop::Refused(message));
        let note = proof(USUAL);
        assert_eq!(after(&[], &note), refused(steps::NOT_OPENED));
        assert_eq!(told(&over, &note), refused(OVER));
        assert_eq!(told(&damaged, &proof("payment-error")), refused(NOT_TAKEN));
        assert_eq!(told(&returned, &proof("photo")), refused(NO_PHOTO));
        let photo = proof("return-discrepancy-photo");
        assert_eq!(told(&returned, &photo), refused(NO_DISCREPANCY));
        let mut said = note.clone();
        said.summary = " ".into();
        assert_eq!(told(&damaged, &said), refused(NO_SUMMARY));
        let mut said = note.clone();
        said.occurred_at = Some("yesterday".into());
        assert_eq!(told(&damaged, &said), refused(NO_TIME));
        said.occurred_at = Some(String::new());
        let left = told(&damaged, &said).unwrap();
        assert_eq!(left["evidence"]["occurredAt"], Value::Null);
        for (at, is) in [
            (NOW, true),
            ("2026-12-30T10:00:00Z", false),
            ("2026-02-30T10:00:00.000Z", false),
            ("2026-12-30", false),
            ("yesterday", false),
        ] {
            assert_eq!(is_written(at), is, "{at}");
        }
        assert_eq!(kind(" photo "), Ok("photo"));
        assert_eq!(kind("Photo"), Err(Stop::Refused(NO_KIND)));
    }

    #[test]
    fn evidence_that_names_files_is_told_apart() {
        for (body, does) in [
            (json!(null), false),
            (json!([]), false),
            (json!({ "attachments": [] }), false),
            (json!({ "attachments": "one" }), false),
            (json!({ "attachmentOperationId": null }), false),
            (json!({ "attachments": [null] }), true),
            (json!({ "attachmentOperationId": "" }), true),
        ] {
            assert_eq!(names_files(&body), does, "{body}");
        }
    }
}
