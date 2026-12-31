//! What became of the money a case decided on, as its buyer or seller is told:
//! `support-requests/domain/return-ending.ts` and `projectCustomerRemedyStatus` of `domain/domain.ts`.

use crate::{cases, flows, list::Row, parties::Party};
use chase_sets_projection_runner::time;
use chase_sets_support_request_page_runner::{
    Stop,
    value::{Js, is, list, member, truthy},
};
use serde_json::{Value, json};

fn text(value: Js<'_>) -> &str {
    value.and_then(Value::as_str).unwrap_or_default()
}

fn millis(value: Js<'_>) -> Result<i64, Stop> {
    let text = value.and_then(Value::as_str).ok_or(Stop::Time)?;
    cases::millis(text).map_err(|_| Stop::Time)
}

/// `remedyProposalPending`: a refund is proposed that support can still approve.
fn is_proposed(row: &Row) -> bool {
    let approval = row.get("remedy_approval").and_then(|it| it.get("status"));
    !truthy(row.get("remedy"))
        && matches!(
            text(approval),
            "reservation-pending" | "approval-pending" | "approved"
        )
}

/// `refundWaitsForReturn`
fn waits_for_return(row: &Row) -> Result<bool, Stop> {
    if !is(
        row.get("return_refund_gate_status"),
        "awaiting-return-delivery",
    ) {
        return Ok(false);
    }
    let remedy = row.get("remedy");
    if !truthy(remedy) {
        return Ok(true);
    }
    if is(member(remedy, "status")?, "completed")
        || truthy(member(remedy, "refundReleasedAt")?)
        || is(member(remedy, "returnDirective")?, "no-return")
    {
        return Ok(false);
    }
    let is_on_its_way = list(member(remedy, "effects")?)?.iter().any(|one| {
        matches!(
            text(one.get("effect")),
            "carrier-accepted" | "return-delivered" | "facility-intake"
        ) && matches!(text(one.get("status")), "satisfied" | "waived")
    });
    Ok(!is_on_its_way)
}

/// `endingReason`
fn reason(shipping: Js<'_>, now: i64) -> Result<Option<&'static str>, Stop> {
    let label = text(member(shipping, "label_status")?);
    Ok(match (text(member(shipping, "status")?), label) {
        ("cancelled", _) => Some("cancelled"),
        ("expired", "ready" | "voided") => Some("not-shipped"),
        ("expired", _) => Some("no-label"),
        ("requested", "failed") => Some("label-failed"),
        ("requested" | "ready-to-ship", "voided") => {
            let is_late = millis(member(shipping, "ship_by_deadline_at")?)? <= now;
            Some(if is_late { "not-shipped" } else { "cancelled" })
        }
        _ => None,
    })
}

/// `buyerNextStep`
fn next_step(row: &Row, shipping: Js<'_>, now: i64) -> Result<Value, Stop> {
    if is_proposed(row) {
        return Ok(json!({ "kind": "wait-for-support" }));
    }
    let newer = member(shipping, "newer_request")?;
    if truthy(newer) {
        return Ok(json!({
            "kind": "newer-request",
            "supportRequestId": member(newer, "support_request_id")?,
            "displayReference": member(newer, "display_reference")?,
        }));
    }
    // Some problems can only be reported for a time after the delivery.
    let flow = flows::named(row.get("flow_type")).map_err(|_| Stop::Poison)?;
    let delivered = member(shipping, "order_delivered_at")?.filter(|it| !it.is_null());
    let until = match (flow["postDeliveryOpenWindowDays"].as_i64(), delivered) {
        (Some(days), Some(delivered)) => Some(time::add_days(millis(Some(delivered))?, days)),
        _ => None,
    };
    let report_by = until.map(|until| time::iso(until).ok_or(Stop::Time));
    let report_by = report_by.transpose()?;
    let may_report = is(row.get("status"), "closed")
        && !truthy(row.get("remedy"))
        && !truthy(row.get("remedy_approval"))
        && list(flow.get("openedBy"))?.contains(&json!("buyer"))
        && until.is_none_or(|until| now <= until);
    Ok(if may_report {
        json!({ "kind": "report-again", "flowType": flow["flowType"], "reportBy": report_by })
    } else {
        json!({ "kind": "ask-support", "flowType": "refund-status" })
    })
}

/// `partyReturnEnding`: why the return a refund waited for ended, and what the buyer can still do. The
/// seller has nothing to do.
pub fn of_return(row: &Row, party: Party, now: i64) -> Result<Option<Value>, Stop> {
    let shipping = row.get("return_shipping");
    if !truthy(shipping) || !waits_for_return(row)? {
        return Ok(None);
    }
    let Some(reason) = reason(shipping, now)? else {
        return Ok(None);
    };
    let next = next_step(row, shipping, now)?;
    Ok(Some(json!({
        "reason": reason,
        "shipByDeadlineAt": member(shipping, "ship_by_deadline_at")?,
        "nextStep": if party == Party::Buyer { next } else { Value::Null },
    })))
}

/// `projectSupportReturnEnding`: the same for support, which can still do something about the refund.
pub fn for_support(row: &Row, now: i64) -> Result<Option<Value>, Stop> {
    let Some(mut ending) = of_return(row, Party::Buyer, now)? else {
        return Ok(None);
    };
    let refund = row.get("resolution").and_then(|it| it.get("refundAmount"));
    let newer = row.get("return_shipping");
    let newer = newer.and_then(|it| it.get("newer_request"));
    let action = if is_proposed(row) {
        "finish-proposal"
    } else if truthy(row.get("remedy")) {
        "check-remedy"
    } else if is(row.get("status"), "resolved")
        && !truthy(row.get("remedy_approval"))
        && truthy(refund)
    {
        // Before the newer request: a buyer who only asked about the refund can still get it from this
        // case alone.
        "propose-refund"
    } else if truthy(newer) {
        "see-newer-request"
    } else {
        "none"
    };
    ending["supportAction"] = json!(action);
    Ok(Some(ending))
}

/// How far a remedy is.
fn remedy_state(remedy: Js<'_>, party: Party) -> Result<&'static str, Stop> {
    let effects = list(member(remedy, "effects")?)?;
    let status = |name: &str| {
        let effect = effects.iter().find(|one| is(one.get("effect"), name));
        text(effect.and_then(|one| one.get("status")))
    };
    let is_done = |name: &str| matches!(status(name), "satisfied" | "waived");
    let failed = effects.iter().find(|one| {
        matches!(
            text(one.get("status")),
            "failed-retryable" | "failed-terminal"
        )
    });
    Ok(if is(member(remedy, "status")?, "completed") {
        "completed"
    } else if let Some(failed) = failed {
        match text(failed.get("effect")) {
            "refund-completion" => "refund-failure",
            "return-label-available"
            | "carrier-accepted"
            | "return-delivered"
            | "facility-intake" => "carrier-exception",
            _ => "manual-review",
        }
    } else if is_done("refund-completion") {
        match party {
            Party::Buyer => "refund-confirmed",
            Party::Seller => "settlement-reconciliation-pending",
        }
    } else if truthy(member(remedy, "refundReleasedAt")?) {
        "refund-submitted"
    } else if is_done("return-delivered") && status("facility-intake") == "pending" {
        "awaiting-intake"
    } else if is_done("carrier-accepted") && status("return-delivered") == "pending" {
        "in-transit"
    } else if is_done("return-label-available") {
        "return-label-ready"
    } else {
        "resolution-in-progress"
    })
}

/// `projectCustomerRemedyStatus`: what a remedy, or the proposal of one, means for a party.
pub fn remedy_status(row: &Row, party: Party, has_ended: bool) -> Result<Value, Stop> {
    let remedy = row.get("remedy").filter(|it| truthy(Some(it)));
    let approval = row.get("remedy_approval");
    let terms = remedy.or_else(|| approval?.get("terms"));
    if !truthy(terms) {
        return Ok(Value::Null);
    }
    let state = match remedy {
        _ if has_ended && !is_proposed(row) => "return-ended",
        Some(_) => remedy_state(remedy, party)?,
        None => match text(member(approval, "status")?) {
            "reservation-pending" => "awaiting-coverage-approval",
            "expired" => "expired-deadline",
            "reservation-rejected" | "correction-requested" => "manual-review",
            _ => "proposed-under-review",
        },
    };
    let (amounts, shares) = (member(terms, "remedy")?, member(terms, "allocation")?);
    let funding = text(member(shares, "fundingKind")?);
    let is_buyer = party == Party::Buyer;
    let outcome = match remedy {
        None => "underReview",
        Some(_) if is_buyer && is(member(amounts, "kind")?, "full-refund") => "fullRefund",
        Some(_) if is_buyer => "partialRefund",
        Some(_) if funding == "seller-funded" => "sellerFunded",
        Some(remedy) if is(remedy.get("status"), "completed") => "completedCovered",
        Some(_) => "covered",
    };
    let coverage = match funding {
        "platform-funded" if is_buyer && remedy.is_some() => Some("full"),
        "split" if is_buyer && remedy.is_some() => Some("partial"),
        _ => None,
    };
    let next = match state {
        "completed" | "return-ended" => None,
        "return-label-ready" if is_buyer => Some("ship"),
        "resolution-in-progress" if is_buyer => Some("waitForLabel"),
        "expired-deadline" | "carrier-exception" | "manual-review" => Some("followSupport"),
        "refund-failure" => Some("refundFailure"),
        _ => Some("none"),
    };
    let told = [
        ("state", Some(json!(state))),
        ("terminal", Some(json!(state == "completed"))),
        ("role", Some(json!(party.role()))),
        ("outcome", Some(json!(outcome))),
        ("coverage", Some(json!(coverage))),
        (
            "noFaultFinding",
            Some(json!(!is_buyer && funding != "seller-funded")),
        ),
        (
            "returnDirective",
            member(terms, "returnDirective")?.cloned(),
        ),
        ("refundTrigger", member(terms, "refundTrigger")?.cloned()),
        ("nextAction", Some(json!(next))),
        ("amount", member(amounts, "amount")?.cloned()),
        ("currencyCode", member(amounts, "currencyCode")?.cloned()),
        (
            "sellerAmount",
            member(shares, "sellerFundedAmount")?.cloned(),
        ),
        (
            "platformAmount",
            member(shares, "platformFundedAmount")?.cloned(),
        ),
        (
            "allocationCurrencyCode",
            member(shares, "currencyCode")?.cloned(),
        ),
    ];
    // What was never written of it is not told.
    let told = told
        .into_iter()
        .filter_map(|(key, value)| Some((key.to_owned(), value?)));
    Ok(Value::Object(told.collect()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_796_119_200_000; // 2026-12-01T10:00:00Z

    fn row(change: Value) -> Row {
        let mut row = json!({
            "flow_type": "product-damaged",
            "status": "closed",
            "return_refund_gate_status": "awaiting-return-delivery",
            "remedy": null,
            "remedy_approval": null,
            "return_shipping": {
                "status": "cancelled",
                "label_status": "ready",
                "ship_by_deadline_at": "2026-12-01 10:00:00+00",
                "order_delivered_at": null,
                "newer_request": null,
            },
        });
        for (key, value) in change.as_object().unwrap() {
            match key.as_str() {
                "return_shipping" => {
                    let changes = value.as_object().unwrap().clone();
                    row[key].as_object_mut().unwrap().extend(changes);
                }
                _ => row[key] = value.clone(),
            }
        }
        row.as_object().unwrap().clone()
    }

    fn ending(change: Value, now: i64) -> Result<Option<Value>, Stop> {
        of_return(&row(change), Party::Buyer, now)
    }

    #[test]
    fn a_return_ends_for_one_reason() {
        for (status, label, now, reason) in [
            ("cancelled", "ready", NOW, Some("cancelled")),
            ("expired", "ready", NOW, Some("not-shipped")),
            ("expired", "voided", NOW, Some("not-shipped")),
            ("expired", "pending", NOW, Some("no-label")),
            ("requested", "failed", NOW, Some("label-failed")),
            ("ready-to-ship", "failed", NOW, None),
            ("requested", "voided", NOW, Some("not-shipped")),
            ("ready-to-ship", "voided", NOW - 1, Some("cancelled")),
            ("in-transit", "voided", NOW, None),
            ("requested", "ready", NOW, None),
        ] {
            let shipping = json!({ "status": status, "label_status": label });
            let told = ending(json!({ "return_shipping": shipping }), now).unwrap();
            let told = told.map(|told| told["reason"].clone());
            assert_eq!(told, reason.map(Value::from), "{status} {label}");
        }
        let unclear = json!({ "return_shipping": {
            "status": "requested", "label_status": "voided", "ship_by_deadline_at": "infinity",
        } });
        assert_eq!(ending(unclear, NOW), Err(Stop::Time));
    }

    #[test]
    fn a_refund_that_does_not_wait_for_the_item_has_no_return_that_ended() {
        let remedy = |more: Value| {
            let mut remedy = json!({ "status": "in-progress", "effects": [] });
            let changes = more.as_object().unwrap().clone();
            remedy.as_object_mut().unwrap().extend(changes);
            json!({ "remedy": remedy })
        };
        let effect = |effect: &str, status: &str| {
            remedy(json!({ "effects": [{ "effect": effect, "status": status }] }))
        };
        for waits in [
            json!({}),
            remedy(json!({})),
            effect("carrier-accepted", "pending"),
            effect("return-label-available", "satisfied"),
        ] {
            assert!(ending(waits.clone(), NOW).unwrap().is_some(), "{waits}");
        }
        for not in [
            json!({ "return_refund_gate_status": "return-refund-released" }),
            json!({ "return_refund_gate_status": null }),
            remedy(json!({ "status": "completed" })),
            remedy(json!({ "refundReleasedAt": "2026-12-01T10:00:00.000Z" })),
            remedy(json!({ "returnDirective": "no-return" })),
            effect("carrier-accepted", "satisfied"),
            effect("facility-intake", "waived"),
        ] {
            assert_eq!(ending(not.clone(), NOW), Ok(None), "{not}");
        }
    }

    #[test]
    fn a_buyer_has_one_step_left_and_a_seller_none() {
        let delivered = |at: &str| json!({ "return_shipping": { "order_delivered_at": at } });
        let ask = json!({ "kind": "ask-support", "flowType": "refund-status" });
        let again = |until: Value| json!({ "kind": "report-again", "flowType": "product-damaged", "reportBy": until });
        let newer = json!({ "support_request_id": "sup_2", "display_reference": "SUP-2" });
        for (change, step) in [
            (json!({}), again(json!(null))),
            (
                delivered("2026-11-01 10:00:00+00"),
                again(json!("2026-12-01T10:00:00.000Z")),
            ),
            (delivered("2026-11-01 09:59:59.999+00"), ask.clone()),
            (json!({ "status": "resolved" }), ask.clone()),
            (
                json!({ "flow_type": "shipping-label-or-tracking" }),
                ask.clone(),
            ),
            (json!({ "remedy_approval": { "status": "expired" } }), ask),
            (
                json!({ "remedy_approval": { "status": "approved" } }),
                json!({ "kind": "wait-for-support" }),
            ),
            (
                json!({ "return_shipping": { "newer_request": newer } }),
                json!({
                    "kind": "newer-request", "supportRequestId": "sup_2", "displayReference": "SUP-2",
                }),
            ),
        ] {
            let told = ending(change.clone(), NOW).unwrap().unwrap();
            assert_eq!(told["nextStep"], step, "{change}");
            let told = of_return(&row(change), Party::Seller, NOW)
                .unwrap()
                .unwrap();
            assert_eq!(told["nextStep"], json!(null));
        }
    }

    #[test]
    fn a_remedy_is_told_from_each_side() {
        let terms = json!({
            "status": "in-progress",
            "remedy": { "kind": "full-refund", "amount": "12.50", "currencyCode": "USD" },
            "allocation": {
                "sellerFundedAmount": "10.00", "platformFundedAmount": "2.50",
                "currencyCode": "USD", "fundingKind": "split",
            },
            "returnDirective": "return-to-seller",
            "effects": [{ "effect": "return-label-available", "status": "satisfied" }],
        });
        let row = row(json!({ "remedy": terms }));
        let told = |party, has_ended| remedy_status(&row, party, has_ended).unwrap().to_string();
        assert_eq!(
            told(Party::Buyer, false),
            r#"{"state":"return-label-ready","terminal":false,"role":"buyer","outcome":"fullRefund","coverage":"partial","noFaultFinding":false,"returnDirective":"return-to-seller","nextAction":"ship","amount":"12.50","currencyCode":"USD","sellerAmount":"10.00","platformAmount":"2.50","allocationCurrencyCode":"USD"}"#
        );
        assert_eq!(
            told(Party::Seller, true),
            r#"{"state":"return-ended","terminal":false,"role":"seller","outcome":"covered","coverage":null,"noFaultFinding":true,"returnDirective":"return-to-seller","nextAction":null,"amount":"12.50","currencyCode":"USD","sellerAmount":"10.00","platformAmount":"2.50","allocationCurrencyCode":"USD"}"#
        );
    }
}
