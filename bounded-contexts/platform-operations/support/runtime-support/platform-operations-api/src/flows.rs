//! The kinds of support case. `support-requests/domain/flow-catalog.ts`.

use crate::list::Row;
use chase_sets_api_mounts::{Failed, rows};
use serde_json::Value;
use std::sync::LazyLock;

/// As the TypeScript API tells it, with the hours at launch.
const CATALOG: &str = r#"
[
  {
    "flowType": "product-not-received",
    "title": "Product not received",
    "openedBy": ["buyer"],
    "initialStatus": "waiting-on-seller",
    "priority": "normal",
    "postDeliveryOpenWindowDays": 30,
    "sellerResponseHours": 48,
    "supportReviewHours": 24,
    "checklist": [
      {
        "key": "buyer-attestation",
        "label": "Buyer confirms the issue in a structured support form.",
        "ownerRole": "buyer",
        "evidenceTypes": ["buyer-attestation"],
        "required": true
      },
      {
        "key": "delivery-evidence",
        "label": "Tracking or delivery evidence is attached or confirmed by the platform.",
        "ownerRole": "seller",
        "evidenceTypes": ["tracking-number", "tracking-status", "delivery-confirmation"],
        "required": true
      }
    ],
    "allowedEvidenceTypes": [
      "buyer-attestation",
      "tracking-number",
      "tracking-status",
      "delivery-confirmation",
      "carrier-claim",
      "support-note"
    ],
    "allowedResponses": [
      "provide-tracking",
      "issue-refund",
      "offer-replacement",
      "challenge-with-evidence",
      "request-support-review"
    ],
    "allowedResolutions": ["full-refund", "replacement", "no-action", "support-reviewed"],
    "defaultResolution": "full-refund",
    "autoResolvesOnSellerSilence": true,
    "automationSummary": "If delivery cannot be proven by the response deadline, the buyer is eligible for a full refund."
  },
  {
    "flowType": "product-not-as-described",
    "title": "Product not as described",
    "openedBy": ["buyer"],
    "initialStatus": "waiting-on-seller",
    "priority": "normal",
    "postDeliveryOpenWindowDays": 30,
    "sellerResponseHours": 48,
    "supportReviewHours": 24,
    "checklist": [
      {
        "key": "buyer-attestation",
        "label": "Buyer confirms the issue in a structured support form.",
        "ownerRole": "buyer",
        "evidenceTypes": ["buyer-attestation"],
        "required": true
      },
      {
        "key": "condition-evidence",
        "label": "Buyer provides photos and condition notes.",
        "ownerRole": "buyer",
        "evidenceTypes": ["photo", "condition-notes"],
        "required": true
      },
      {
        "key": "seller-response",
        "label": "Seller responds with the requested structured action.",
        "ownerRole": "seller",
        "evidenceTypes": ["seller-attestation"],
        "required": false
      }
    ],
    "allowedEvidenceTypes": [
      "buyer-attestation",
      "photo",
      "unboxing-photo",
      "condition-notes",
      "seller-attestation",
      "support-note"
    ],
    "allowedResponses": [
      "accept-return",
      "offer-partial-refund",
      "offer-replacement",
      "challenge-with-evidence",
      "request-support-review"
    ],
    "allowedResolutions": [
      "return-for-refund",
      "partial-refund",
      "replacement",
      "no-action",
      "support-reviewed"
    ],
    "defaultResolution": "return-for-refund",
    "autoResolvesOnSellerSilence": true,
    "automationSummary": "The seller can accept a return, offer a partial refund or a replacement, or send evidence that disputes the problem. If the seller does not respond by the deadline, the buyer is eligible for a return for refund."
  },
  {
    "flowType": "product-damaged",
    "title": "Product arrived damaged",
    "openedBy": ["buyer"],
    "initialStatus": "waiting-on-seller",
    "priority": "normal",
    "postDeliveryOpenWindowDays": 30,
    "sellerResponseHours": 48,
    "supportReviewHours": 24,
    "checklist": [
      {
        "key": "buyer-attestation",
        "label": "Buyer confirms the issue in a structured support form.",
        "ownerRole": "buyer",
        "evidenceTypes": ["buyer-attestation"],
        "required": true
      },
      {
        "key": "damage-evidence",
        "label": "Buyer provides item and package photos.",
        "ownerRole": "buyer",
        "evidenceTypes": ["photo", "unboxing-photo", "condition-notes"],
        "required": true
      },
      {
        "key": "seller-response",
        "label": "Seller responds with the requested structured action.",
        "ownerRole": "seller",
        "evidenceTypes": ["seller-attestation"],
        "required": false
      }
    ],
    "allowedEvidenceTypes": [
      "buyer-attestation",
      "photo",
      "unboxing-photo",
      "condition-notes",
      "carrier-claim",
      "seller-attestation",
      "support-note"
    ],
    "allowedResponses": [
      "accept-return",
      "offer-partial-refund",
      "offer-replacement",
      "issue-refund",
      "challenge-with-evidence",
      "request-support-review"
    ],
    "allowedResolutions": [
      "full-refund",
      "partial-refund",
      "return-for-refund",
      "replacement",
      "support-reviewed"
    ],
    "defaultResolution": "return-for-refund",
    "autoResolvesOnSellerSilence": true,
    "automationSummary": "Support can decide from the damage photos and any carrier claim. If the seller does not respond by the deadline, the buyer is eligible for a return for refund."
  },
  {
    "flowType": "wrong-product-received",
    "title": "Wrong product received",
    "openedBy": ["buyer"],
    "initialStatus": "waiting-on-seller",
    "priority": "normal",
    "postDeliveryOpenWindowDays": 30,
    "sellerResponseHours": 48,
    "supportReviewHours": 24,
    "checklist": [
      {
        "key": "buyer-attestation",
        "label": "Buyer confirms the issue in a structured support form.",
        "ownerRole": "buyer",
        "evidenceTypes": ["buyer-attestation"],
        "required": true
      },
      {
        "key": "wrong-product-evidence",
        "label": "Buyer provides photos of the received product.",
        "ownerRole": "buyer",
        "evidenceTypes": ["photo", "unboxing-photo"],
        "required": true
      },
      {
        "key": "seller-response",
        "label": "Seller responds with the requested structured action.",
        "ownerRole": "seller",
        "evidenceTypes": ["seller-attestation"],
        "required": false
      }
    ],
    "allowedEvidenceTypes": [
      "buyer-attestation",
      "photo",
      "unboxing-photo",
      "seller-attestation",
      "support-note"
    ],
    "allowedResponses": [
      "accept-return",
      "offer-replacement",
      "issue-refund",
      "challenge-with-evidence",
      "request-support-review"
    ],
    "allowedResolutions": ["full-refund", "return-for-refund", "replacement", "support-reviewed"],
    "defaultResolution": "replacement",
    "autoResolvesOnSellerSilence": true,
    "automationSummary": "The seller can send a replacement, refund the order, or send evidence that disputes the problem. If the seller does not respond by the deadline, a replacement is issued."
  },
  {
    "flowType": "missing-products",
    "title": "Missing products",
    "openedBy": ["buyer"],
    "initialStatus": "waiting-on-seller",
    "priority": "normal",
    "postDeliveryOpenWindowDays": 30,
    "sellerResponseHours": 48,
    "supportReviewHours": 24,
    "checklist": [
      {
        "key": "buyer-attestation",
        "label": "Buyer confirms the issue in a structured support form.",
        "ownerRole": "buyer",
        "evidenceTypes": ["buyer-attestation"],
        "required": true
      },
      {
        "key": "missing-quantity",
        "label": "Buyer identifies the missing quantity or missing line.",
        "ownerRole": "buyer",
        "evidenceTypes": ["missing-quantity", "photo"],
        "required": true
      },
      {
        "key": "seller-response",
        "label": "Seller responds with the requested structured action.",
        "ownerRole": "seller",
        "evidenceTypes": ["seller-attestation"],
        "required": false
      }
    ],
    "allowedEvidenceTypes": [
      "buyer-attestation",
      "missing-quantity",
      "photo",
      "seller-attestation",
      "support-note"
    ],
    "allowedResponses": [
      "offer-replacement",
      "offer-partial-refund",
      "issue-refund",
      "challenge-with-evidence",
      "request-support-review"
    ],
    "allowedResolutions": ["partial-refund", "replacement", "full-refund", "support-reviewed"],
    "defaultResolution": "partial-refund",
    "autoResolvesOnSellerSilence": false,
    "automationSummary": "Support uses the missing quantity to work out the amount owed. If the seller does not respond by the deadline, the case moves to support review instead of resolving automatically, because that amount has to be calculated."
  },
  {
    "flowType": "authenticity-concern",
    "title": "Authenticity concern",
    "openedBy": ["buyer"],
    "initialStatus": "ready-for-support",
    "priority": "urgent",
    "postDeliveryOpenWindowDays": null,
    "sellerResponseHours": 24,
    "supportReviewHours": 12,
    "checklist": [
      {
        "key": "buyer-attestation",
        "label": "Buyer confirms the issue in a structured support form.",
        "ownerRole": "buyer",
        "evidenceTypes": ["buyer-attestation"],
        "required": true
      },
      {
        "key": "authenticity-evidence",
        "label": "Buyer provides photos and authenticity notes.",
        "ownerRole": "buyer",
        "evidenceTypes": ["photo", "authenticity-notes"],
        "required": true
      }
    ],
    "allowedEvidenceTypes": [
      "buyer-attestation",
      "photo",
      "authenticity-notes",
      "seller-attestation",
      "support-note"
    ],
    "allowedResponses": ["challenge-with-evidence", "accept-return", "request-support-review"],
    "allowedResolutions": ["return-for-refund", "full-refund", "no-action", "support-reviewed"],
    "defaultResolution": "support-reviewed",
    "autoResolvesOnSellerSilence": false,
    "automationSummary": "Support reviews every authenticity concern. The seller responds by sending evidence."
  },
  {
    "flowType": "return-request",
    "title": "Return request",
    "openedBy": ["buyer"],
    "initialStatus": "waiting-on-seller",
    "priority": "normal",
    "postDeliveryOpenWindowDays": 30,
    "sellerResponseHours": 48,
    "supportReviewHours": 24,
    "checklist": [
      {
        "key": "return-reason",
        "label": "Buyer selects a return reason.",
        "ownerRole": "buyer",
        "evidenceTypes": ["return-reason"],
        "required": true
      },
      {
        "key": "return-condition-evidence",
        "label": "Buyer provides photos of the item as received and condition notes.",
        "ownerRole": "buyer",
        "evidenceTypes": ["photo", "condition-notes"],
        "required": true
      },
      {
        "key": "seller-response",
        "label": "Seller responds with the requested structured action.",
        "ownerRole": "seller",
        "evidenceTypes": ["seller-attestation"],
        "required": false
      }
    ],
    "allowedEvidenceTypes": [
      "return-reason",
      "photo",
      "condition-notes",
      "return-delivery-confirmation",
      "seller-attestation",
      "seller-condition-attestation",
      "return-discrepancy-photo",
      "support-note"
    ],
    "allowedResponses": [
      "accept-return",
      "offer-partial-refund",
      "challenge-with-evidence",
      "request-support-review"
    ],
    "allowedResolutions": ["return-for-refund", "partial-refund", "no-action", "support-reviewed"],
    "defaultResolution": "return-for-refund",
    "autoResolvesOnSellerSilence": true,
    "automationSummary": "The return reason, photos, condition notes, and the seller's confirmation of receipt are recorded before a refund is released. If the seller does not respond by the deadline and the buyer has completed every required item, the return is resolved automatically; otherwise the case moves to support review."
  },
  {
    "flowType": "buyer-cancel-request",
    "title": "Buyer cancellation request",
    "openedBy": ["buyer", "support"],
    "initialStatus": "waiting-on-seller",
    "priority": "normal",
    "postDeliveryOpenWindowDays": null,
    "sellerResponseHours": 24,
    "supportReviewHours": 24,
    "checklist": [
      {
        "key": "buyer-attestation",
        "label": "Buyer confirms the issue in a structured support form.",
        "ownerRole": "buyer",
        "evidenceTypes": ["buyer-attestation"],
        "required": true
      },
      {
        "key": "seller-response",
        "label": "Seller responds with the requested structured action.",
        "ownerRole": "seller",
        "evidenceTypes": ["seller-attestation"],
        "required": false
      }
    ],
    "allowedEvidenceTypes": ["buyer-attestation", "seller-attestation", "support-note"],
    "allowedResponses": [
      "confirm-cancellation",
      "challenge-with-evidence",
      "request-support-review"
    ],
    "allowedResolutions": ["cancel-order", "no-action", "support-reviewed"],
    "defaultResolution": "cancel-order",
    "autoResolvesOnSellerSilence": true,
    "automationSummary": "If the order has not shipped, the seller can confirm the cancellation. If the seller does not respond by the deadline, the cancellation is confirmed automatically.",
    "confirmedResponseResponsibility": {
      "responsibility": "buyer",
      "evidenceBasis": {
        "type": "party-accepted-resolution",
        "reference": "support-policy.confirmed-buyer-cancellation.v1"
      },
      "responsibilityReasonCode": "buyer-cancel-request.buyer-requested-cancellation"
    },
    "automatedResolutionResponsibility": {
      "responsibility": "buyer",
      "evidenceBasis": {
        "type": "deterministic-policy",
        "reference": "support-policy.buyer-cancellation-seller-silence.v1"
      },
      "responsibilityReasonCode": "buyer-cancel-request.buyer-requested-cancellation"
    }
  },
  {
    "flowType": "seller-cannot-fulfill",
    "title": "Seller cannot fulfill",
    "openedBy": ["seller", "support"],
    "initialStatus": "ready-for-support",
    "priority": "urgent",
    "postDeliveryOpenWindowDays": null,
    "sellerResponseHours": null,
    "supportReviewHours": 12,
    "checklist": [
      {
        "key": "seller-cannot-fulfill",
        "label": "Seller confirms the order cannot be fulfilled.",
        "ownerRole": "seller",
        "evidenceTypes": ["seller-attestation"],
        "required": true
      }
    ],
    "allowedEvidenceTypes": ["seller-attestation", "support-note"],
    "allowedResponses": ["confirm-cannot-fulfill", "issue-refund", "request-support-review"],
    "allowedResolutions": ["cancel-order", "full-refund", "support-reviewed"],
    "defaultResolution": "full-refund",
    "autoResolvesOnSellerSilence": false,
    "automationSummary": "The case goes straight to support, so the buyer's refund is not delayed."
  },
  {
    "flowType": "refund-status",
    "title": "Refund status",
    "openedBy": ["buyer", "seller", "support"],
    "initialStatus": "ready-for-support",
    "priority": "normal",
    "postDeliveryOpenWindowDays": null,
    "sellerResponseHours": null,
    "supportReviewHours": 24,
    "checklist": [
      {
        "key": "refund-reference",
        "label": "Refund reference or prior support request is attached when available.",
        "ownerRole": "support",
        "evidenceTypes": ["refund-reference"],
        "required": false
      }
    ],
    "allowedEvidenceTypes": ["refund-reference", "payment-error", "support-note"],
    "allowedResponses": ["request-support-review"],
    "allowedResolutions": ["support-reviewed", "no-action"],
    "defaultResolution": "support-reviewed",
    "autoResolvesOnSellerSilence": false,
    "automationSummary": "Support checks the refund against the payment records."
  },
  {
    "flowType": "shipping-label-or-tracking",
    "title": "Shipping label or tracking problem",
    "openedBy": ["seller", "support"],
    "initialStatus": "ready-for-support",
    "priority": "normal",
    "postDeliveryOpenWindowDays": null,
    "sellerResponseHours": null,
    "supportReviewHours": 24,
    "checklist": [
      {
        "key": "tracking-problem",
        "label": "Seller provides the tracking or label problem details.",
        "ownerRole": "seller",
        "evidenceTypes": ["tracking-number", "tracking-status", "seller-attestation"],
        "required": true
      }
    ],
    "allowedEvidenceTypes": [
      "tracking-number",
      "tracking-status",
      "seller-attestation",
      "support-note"
    ],
    "allowedResponses": ["provide-tracking", "request-support-review"],
    "allowedResolutions": ["support-reviewed", "no-action"],
    "defaultResolution": "support-reviewed",
    "autoResolvesOnSellerSilence": false,
    "automationSummary": "Support or the carrier handles the problem. The buyer does not need to do anything."
  },
  {
    "flowType": "payment-problem",
    "title": "Payment problem",
    "openedBy": ["buyer", "support"],
    "initialStatus": "ready-for-support",
    "priority": "urgent",
    "postDeliveryOpenWindowDays": null,
    "sellerResponseHours": null,
    "supportReviewHours": 12,
    "checklist": [
      {
        "key": "payment-error",
        "label": "Payment error or charge reference is attached.",
        "ownerRole": "buyer",
        "evidenceTypes": ["payment-error", "refund-reference"],
        "required": true
      }
    ],
    "allowedEvidenceTypes": ["payment-error", "refund-reference", "support-note"],
    "allowedResponses": ["request-support-review"],
    "allowedResolutions": ["support-reviewed", "no-action", "full-refund"],
    "defaultResolution": "support-reviewed",
    "autoResolvesOnSellerSilence": false,
    "automationSummary": "Support handles payment problems. The seller does not need to respond."
  }
]
"#;

static FLOWS: LazyLock<Vec<Row>> =
    LazyLock::new(|| serde_json::from_str(CATALOG).expect("the catalog is JSON"));

fn with_hours(flow: &Row, hours: &Value) -> Result<Row, Failed> {
    let own = flow["flowType"].as_str().and_then(|name| hours.get(name));
    let mut flow = flow.clone();
    for key in ["sellerResponseHours", "supportReviewHours"] {
        let hours = own.and_then(|own| own.get(key)).ok_or_else(rows::unread)?;
        flow.insert(key.into(), hours.clone());
    }
    Ok(flow)
}

/// Every kind of case, with the hours of a policy.
pub fn all(hours: &Value) -> Result<Vec<Row>, Failed> {
    FLOWS.iter().map(|flow| with_hours(flow, hours)).collect()
}

/// The kind of a case. One nobody knows is of a row nobody can read.
pub fn named(name: Option<&Value>) -> Result<&'static Row, Failed> {
    let mut flows = FLOWS.iter();
    let known = flows.find(|flow| flow.get("flowType") == name);
    known.ok_or_else(rows::unread)
}

/// The kind of a case, with the hours of a policy.
pub fn one(name: Option<&Value>, hours: &Value) -> Result<Row, Failed> {
    with_hours(named(name)?, hours)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policies::Policy;
    use chase_sets_policy_documents::reads::Policy as _;
    use serde_json::json;

    #[test]
    fn a_kind_of_case_is_told_with_the_hours_in_force() {
        let mut hours = Policy::Deadlines.launch();
        let told = all(&hours).unwrap();
        assert_eq!(json!(told), json!(*FLOWS));
        hours["product-damaged"] = json!({ "sellerResponseHours": 5, "supportReviewHours": 6 });
        let damaged = one(Some(&json!("product-damaged")), &hours).unwrap();
        assert_eq!(damaged["sellerResponseHours"], 5);
        assert_eq!(damaged["supportReviewHours"], 6);
        assert!(damaged.keys().eq(told[2].keys()));
        for unknown in [None, Some(&json!("nothing")), Some(&json!(null))] {
            assert_eq!(one(unknown, &hours), Err(rows::unread()));
        }
        assert_eq!(all(&json!({})), Err(rows::unread()));
    }
}
