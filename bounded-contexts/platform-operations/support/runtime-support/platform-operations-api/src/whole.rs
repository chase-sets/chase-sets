//! A support request as support reads it whole, with what there is to decide about it: `GET /ops/:id` of
//! `support-requests/api/route.ts` and `projectSupportOperatorPolicy` of `read-model/queries.ts`.

use crate::{
    cases,
    decisions::{self, money},
    endings, flows,
    list::{Row, not_found},
    parties,
    policies::Policy,
    remedy_offers, remedy_policy,
    saying::{self, Stop},
};
use chase_sets_api_mounts::{
    Answer, Caller, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_policy_documents::reads;
use chase_sets_support_request_page_runner::{
    self as page,
    deadlines::cents,
    order_refund::Paid,
    resolution::responsible,
    value::{is, locale_compare},
};
use serde_json::{Value, json};
use std::cmp::Ordering;

/// `operatorReasons`: the findings support can choose from for each kind of case, and what they are called.
pub const REASONS: [(&str, &[(&str, &str)]); 12] = [
    (
        "product-not-received",
        &[
            ("seller-did-not-ship", "Seller did not ship the order"),
            ("carrier-loss", "Carrier lost the shipment"),
            (
                "platform-tracking-error",
                "Platform tracking data was incorrect",
            ),
            (
                "conflicting-evidence",
                "Evidence conflicts or is insufficient",
            ),
        ],
    ),
    (
        "product-not-as-described",
        &[
            (
                "seller-misdescription",
                "Seller materially misdescribed the product",
            ),
            ("buyer-misread-listing", "Buyer misread an accurate listing"),
            (
                "shared-description-ambiguity",
                "Both parties contributed to listing ambiguity",
            ),
            (
                "conflicting-evidence",
                "Evidence conflicts or is insufficient",
            ),
        ],
    ),
    (
        "product-damaged",
        &[
            (
                "seller-inadequate-packaging",
                "Seller packaging was inadequate",
            ),
            (
                "buyer-post-delivery-damage",
                "Damage occurred after buyer delivery",
            ),
            ("carrier-damage", "Carrier handling damaged the shipment"),
            (
                "shared-packaging-and-handling",
                "Seller packaging and carrier handling both contributed",
            ),
            (
                "conflicting-evidence",
                "Evidence conflicts or is insufficient",
            ),
        ],
    ),
    (
        "wrong-product-received",
        &[
            ("seller-sent-wrong-product", "Seller sent the wrong product"),
            (
                "buyer-selected-wrong-product",
                "Buyer selected the wrong product",
            ),
            (
                "platform-order-routing-error",
                "Platform order routing was incorrect",
            ),
            (
                "conflicting-evidence",
                "Evidence conflicts or is insufficient",
            ),
        ],
    ),
    (
        "missing-products",
        &[
            (
                "seller-omitted-products",
                "Seller omitted products from the package",
            ),
            (
                "buyer-quantity-misunderstanding",
                "Buyer misunderstood the listed quantity",
            ),
            (
                "carrier-package-loss",
                "Carrier loss affected part of the shipment",
            ),
            (
                "platform-order-record-error",
                "Platform order quantity was incorrect",
            ),
            (
                "conflicting-evidence",
                "Evidence conflicts or is insufficient",
            ),
        ],
    ),
    (
        "authenticity-concern",
        &[
            (
                "seller-authenticity-misrepresentation",
                "Seller misrepresented authenticity",
            ),
            (
                "platform-verification-error",
                "Platform verification was incorrect",
            ),
            (
                "conflicting-evidence",
                "Evidence conflicts or is insufficient",
            ),
        ],
    ),
    (
        "return-request",
        &[
            ("buyer-remorse", "Buyer changed their mind"),
            (
                "seller-misdescription",
                "Seller materially misdescribed the product",
            ),
            (
                "shared-agreed-return",
                "Both parties materially contributed and agreed to return",
            ),
            (
                "conflicting-evidence",
                "Evidence conflicts or is insufficient",
            ),
        ],
    ),
    (
        "buyer-cancel-request",
        &[
            (
                "buyer-requested-cancellation",
                "Buyer requested cancellation after fulfillment started",
            ),
            (
                "shared-cancellation-cause",
                "Both parties materially contributed to cancellation",
            ),
            (
                "conflicting-evidence",
                "Evidence conflicts or is insufficient",
            ),
        ],
    ),
    (
        "seller-cannot-fulfill",
        &[
            (
                "seller-unable-to-fulfill",
                "Seller could not fulfill the order",
            ),
            (
                "platform-fulfillment-block",
                "A platform failure prevented fulfillment",
            ),
            (
                "conflicting-evidence",
                "Evidence conflicts or is insufficient",
            ),
        ],
    ),
    (
        "refund-status",
        &[
            (
                "seller-refund-not-initiated",
                "Seller did not initiate the agreed refund",
            ),
            (
                "platform-refund-processing-delay",
                "Platform refund processing was delayed",
            ),
            (
                "conflicting-evidence",
                "Evidence conflicts or is insufficient",
            ),
        ],
    ),
    (
        "shipping-label-or-tracking",
        &[
            (
                "seller-shipping-error",
                "Seller shipping information was incorrect",
            ),
            (
                "carrier-tracking-error",
                "Carrier tracking information was incorrect",
            ),
            (
                "platform-label-error",
                "Platform label generation was incorrect",
            ),
            (
                "conflicting-evidence",
                "Evidence conflicts or is insufficient",
            ),
        ],
    ),
    (
        "payment-problem",
        &[
            (
                "buyer-payment-method-failure",
                "Buyer payment method failed",
            ),
            (
                "platform-payment-processing-error",
                "Platform payment processing failed",
            ),
            (
                "conflicting-evidence",
                "Evidence conflicts or is insufficient",
            ),
        ],
    ),
];

/// The findings of a kind of case, with who is responsible by each.
fn reasons(flow: &str) -> Result<Vec<Value>, Failed> {
    let known = REASONS.iter().find(|(name, _)| *name == flow);
    let (_, reasons) = known.ok_or_else(rows::unread)?;
    let told = reasons.iter().map(|(suffix, label)| {
        let code = format!("{flow}.{suffix}");
        let responsibility = responsible(flow, &code).ok_or_else(rows::unread)?;
        Ok(json!({
            "code": code,
            "responsibility": responsibility,
            "operatorLabel": label,
            "operatorSelectable": true,
        }))
    });
    told.collect()
}

/// `operatorRefundCap`: the most support can refund, in cents. None while that is not known, and where neither
/// the order nor the lines of the case say what was paid.
fn cap(row: &Row, flow: &str, paid: &Paid) -> Result<Option<i64>, Failed> {
    let lines = row.get("affected_line_items").and_then(Value::as_array);
    let lines = lines.map(Vec::as_slice).unwrap_or_default();
    let amount = |line: &Value| line.get("amount")?.as_str().and_then(cents);
    match paid {
        Paid::Unknown => Ok(None),
        Paid::Known(basis) => {
            let sum = || {
                let sum = lines.iter().map(amount).sum::<Option<i64>>();
                sum.ok_or(page::Stop::Poison)
            };
            let most = basis.refund(flow, lines, sum);
            most.map(Some).map_err(|_| rows::unread())
        }
        Paid::Unrecorded if lines.is_empty() => Ok(None),
        Paid::Unrecorded => {
            let in_currency = |line: &Value| {
                line.get("currencyCode")?.as_str()?;
                amount(line)
            };
            Ok(lines.iter().map(in_currency).sum())
        }
    }
}

/// `operatorRefundPrefill`: the amount last offered, where it can still be refunded.
fn prefill(row: &Row, cap: Option<i64>) -> Result<Option<i64>, Failed> {
    fn amount(offer: &Value) -> Option<&Value> {
        offer.get("refundAmount").filter(|it| !it.is_null())
    }
    let pending = row.get("pending_offer").and_then(amount);
    let offers = row.get("offers").and_then(Value::as_array);
    let mut last: Option<(&Value, &Value)> = None;
    for offer in offers.into_iter().flatten() {
        if !offer.is_object() {
            return Err(rows::unread());
        }
        let Some(amount) = amount(offer) else {
            continue;
        };
        let at = offer.get("offeredAt").ok_or_else(rows::unread)?;
        let is_later = match last {
            None => true,
            Some((before, _)) => {
                let order = locale_compare(Some(at), Some(before));
                order.map_err(|_| rows::unread())? == Ordering::Greater
            }
        };
        if is_later {
            last = Some((at, amount));
        }
    }
    let Some(offered) = pending.or(last.map(|(_, amount)| amount)) else {
        return Ok(cap);
    };
    let offered = cents(offered.as_str().ok_or_else(rows::unread)?);
    let is_within = |offered: &i64| cap.is_none_or(|cap| *offered <= cap);
    Ok(offered.filter(is_within).or(cap))
}

/// `projectSupportOperatorPolicy`. While what was paid is not known no amount is suggested.
fn policy(row: &Row, paid: &Paid, now: i64) -> Result<Value, Failed> {
    let flow = row.get("flow_type").and_then(Value::as_str);
    let flow = flow.ok_or_else(rows::unread)?;
    let deadline = cases::deadline(row)?;
    let due = deadline.as_str().map(cases::millis).transpose()?;
    let action = if is(row.get("status"), "ready-for-support") {
        "resolve"
    } else if due.is_some_and(|due| due <= now) {
        "escalate"
    } else {
        "response"
    };
    let cap = cap(row, flow, paid)?;
    // An offer nobody can read is one also while no amount is told.
    let suggested = prefill(row, cap)?;
    let prefill = suggested.filter(|_| !matches!(paid, Paid::Unknown));
    Ok(json!({
        "deadlineAt": deadline,
        "recommendedAction": action,
        "responsibilityReasons": reasons(flow)?,
        "refundCap": cap.map(money),
        "refundPrefill": prefill.map(money),
    }))
}

/// The columns as `detailSelect` lists them: what the parties sent and offered comes after the checklist.
fn ordered(mut row: Row) -> Row {
    let sent = ["evidence", "responses", "offers"];
    let mut sent = sent.map(|column| (column.to_owned(), row.shift_remove(column)));
    let mut told = Row::new();
    for (column, value) in row {
        let is_checklist = column == "checklist";
        told.insert(column, value);
        if is_checklist {
            let sent = sent.iter_mut();
            told.extend(sent.filter_map(|(column, value)| Some((column.clone(), value.take()?))));
        }
    }
    told
}

/// `GET /support-requests/ops/{id}`
pub async fn detail(db: &Pool, id: &str, caller: &Caller) -> Result<Answer, Failed> {
    saying::answered(told(db, id, caller).await)
}

async fn told(db: &Pool, id: &str, caller: &Caller) -> Result<Answer, Stop> {
    let sql = format!(
        "{} WHERE support_request_id = $1",
        cases::select(", evidence, responses, offers")
    );
    let rows = rows::all(db, &sql, &[Bind::Text(id)]).await?;
    let Some(row) = rows.into_iter().next() else {
        return Ok(not_found(parties::NOT_FOUND));
    };
    let now = now();
    let at = cases::millis(&now)?;
    let row = ordered(cases::compatible(row, at)?);
    let order = row.get("order_id").and_then(Value::as_str);
    let order = order.ok_or_else(rows::unread)?;
    let paid = decisions::paid(&mut db.session().await?, order).await?;
    let hours = match reads::in_force(db, Policy::Deadlines).await? {
        Ok(hours) => hours,
        Err(refusal) => return Ok(refusal),
    };
    let flow = flows::one(row.get("flow_type"), &hours)?;
    let remedies = remedy_policy::in_force(db, &now).await?;
    let unread = |_: page::Stop| rows::unread();
    let more = [
        ("operatorPolicy", policy(&row, &paid, at)?),
        (
            "returnEnding",
            json!(endings::for_support(&row, at).map_err(unread)?),
        ),
        ("flow", parties::shown(&flow).into()),
        (
            "remedy_offer",
            remedy_offers::of_case(&row, &remedies, caller, at).map_err(unread)?,
        ),
    ];
    let mut told = row;
    told.extend(more.map(|(name, value)| (name.to_owned(), value)));
    Ok(Answer::ok(told.into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_support_request_page_runner::deadlines::Basis;

    const NOW: i64 = 1_796_119_200_000;

    fn row(change: Value) -> Row {
        let mut row = json!({
            "flow_type": "product-damaged",
            "status": "waiting-on-seller",
            "seller_response_due_at": null,
            "support_review_due_at": null,
            "seller_condition_attestation_due_at": null,
            "affected_line_items": [{ "lineId": "oli_1", "amount": "5.00", "currencyCode": "usd" }],
            "pending_offer": null,
            "offers": [],
        });
        let row = row.as_object_mut().unwrap();
        row.extend(change.as_object().unwrap().clone());
        row.clone()
    }

    fn paid() -> Paid {
        Paid::Known(Basis {
            lines: vec!["oli_1".into(), "oli_2".into()],
            items: 1000,
            tax: 100,
            taxable: 1000,
            paid: 1400,
            refunded: 0,
        })
    }

    fn told(row: &Row, paid: &Paid) -> Value {
        policy(row, paid, NOW).unwrap()
    }

    #[test]
    fn what_is_late_goes_to_support_and_what_is_there_is_decided() {
        let action = |change: Value| told(&row(change), &paid())["recommendedAction"].clone();
        let due = |at: &str| json!({ "seller_response_due_at": at });
        assert_eq!(action(json!({})), "response");
        assert_eq!(action(due("2026-12-01 10:00:00+00")), "escalate");
        assert_eq!(action(due("2026-12-01 10:00:00.001+00")), "response");
        let ready = json!({ "status": "ready-for-support", "support_review_due_at": "2026-11-01 10:00:00+00" });
        assert_eq!(action(ready), "resolve");
    }

    #[test]
    fn the_most_to_refund_is_told_where_it_is_known() {
        let of = |change: Value, paid: &Paid| {
            let told = told(&row(change), paid);
            (told["refundCap"].clone(), told["refundPrefill"].clone())
        };
        let same = |amount: &str| (json!(amount), json!(amount));
        let none = (json!(null), json!(null));
        assert_eq!(of(json!({}), &paid()), same("5.50"));
        assert_eq!(
            of(json!({ "affected_line_items": [] }), &paid()),
            same("14.00")
        );
        assert_eq!(of(json!({}), &Paid::Unknown), none);
        assert_eq!(of(json!({}), &Paid::Unrecorded), same("5.00"));
        for lines in [
            json!([]),
            json!(null),
            json!([{ "amount": "5.00" }]),
            json!([{ "amount": 5, "currencyCode": "usd" }]),
        ] {
            let change = json!({ "affected_line_items": lines });
            assert_eq!(of(change, &Paid::Unrecorded), none);
        }
        let odd = row(json!({ "affected_line_items": [{ "lineId": "oli_1" }] }));
        assert_eq!(policy(&odd, &paid(), NOW), Err(rows::unread()));
    }

    #[test]
    fn the_last_offer_is_suggested_where_it_can_still_be_refunded() {
        let of = |change: Value| told(&row(change), &paid())["refundPrefill"].clone();
        let offer = |day: u8, amount: Value| json!({ "offeredAt": format!("2026-12-0{day}T10:00:00.000Z"), "refundAmount": amount });
        let offers = [
            offer(1, json!("1.00")),
            offer(3, json!("3")),
            offer(4, json!(null)),
            offer(2, json!("2.00")),
        ];
        assert_eq!(of(json!({ "offers": offers })), "3.00");
        let pending = offer(1, json!("4.00"));
        assert_eq!(
            of(json!({ "offers": offers, "pending_offer": pending })),
            "4.00"
        );
        // One that is above the most, or no amount, is not suggested.
        for amount in ["5.51", "much"] {
            let pending = offer(1, json!(amount));
            assert_eq!(of(json!({ "pending_offer": pending })), "5.50", "{amount}");
        }
        assert!(prefill(&row(json!({ "offers": [null] })), None).is_err());
        assert!(policy(&row(json!({ "offers": [null] })), &Paid::Unknown, 0).is_err());
        let alone = row(json!({ "affected_line_items": [], "offers": offers }));
        assert_eq!(told(&alone, &Paid::Unrecorded)["refundPrefill"], "3.00");
    }

    #[test]
    fn the_findings_are_those_of_the_kind_of_case() {
        let told = told(&row(json!({})), &paid());
        let reasons = told["responsibilityReasons"].as_array().unwrap();
        assert_eq!(
            reasons[0].to_string(),
            r#"{"code":"product-damaged.seller-inadequate-packaging","responsibility":"seller","operatorLabel":"Seller packaging was inadequate","operatorSelectable":true}"#
        );
        for (flow, own) in REASONS {
            assert_eq!(super::reasons(flow).unwrap().len(), own.len());
        }
        assert_eq!(super::reasons("nothing"), Err(rows::unread()));
    }

    #[test]
    fn what_was_sent_is_told_after_the_checklist() {
        let row =
            json!({ "checklist": 1, "contested": 2, "evidence": 3, "responses": 4, "offers": 5 });
        let told = ordered(row.as_object().unwrap().clone());
        let names = ["checklist", "evidence", "responses", "offers", "contested"];
        assert!(told.keys().eq(names));
    }
}
