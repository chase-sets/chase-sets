//! What the seller or support answers to a support request, the offer a party takes, and what support decides:
//! `decideSupportRequest` of `support-requests/domain/domain.ts` for the steps that name an amount or say who is
//! responsible. Payments and Ordering refund or cancel by the events of these.

use crate::{
    NAME, flows,
    saying::{Stop, event, one_of},
    steps::{ACCEPTED, By, READY, RESPONSE, check, decided, is_over, opened, worded},
};
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_event_store::{NewEvent, Session, Type, column, create_id};
use chase_sets_projection_runner::js;
use chase_sets_support_request_page_runner::{
    deadlines::{Basis, Case, cents, refunds, signed_cents},
    order_refund::{Paid, REFUND_BASIS, REFUND_CHECKPOINTS, REFUND_SOURCE},
    remedy::auto_close,
    resolution::{EVIDENCE_BASES, RESPONSIBILITIES, responsible},
    value::{self, Js, NULL, is, same},
};
use serde_json::{Value, json};

pub const RESOLVED: &str = "support.support-request.resolved";

/// `SupportResponseType`
pub const RESPONSES: [&str; 9] = [
    "provide-tracking",
    "accept-return",
    "offer-partial-refund",
    "offer-replacement",
    "issue-refund",
    "challenge-with-evidence",
    "confirm-cancellation",
    "confirm-cannot-fulfill",
    "request-support-review",
];
/// `SupportResolutionType`
pub const RESOLUTIONS: [&str; 7] = [
    "full-refund",
    "partial-refund",
    "return-for-refund",
    "replacement",
    "cancel-order",
    "no-action",
    "support-reviewed",
];
const PARTIAL: &str = "partial-refund";

pub const NO_RESPONSE_TYPE: &str = "Support response type is not supported.";
pub const NO_RESOLUTION_TYPE: &str = "Support resolution type is not supported.";
pub const NO_RESPONSE: &str = "Closed support requests cannot accept responses.";
pub const WHAT_RESPONSE: &str = "Support response must include a summary.";
pub const OTHER_RESPONSE: &str = "This response is not accepted for the support flow.";
pub const NOT_ANSWERING: &str = "Support responses must come from the seller or support.";
pub const WITH_SUPPORT: &str =
    "This support request has been escalated; only support can act on it now.";
pub const OFFER_OPEN: &str =
    "Pending support offers must be accepted or declined before another response.";
pub const CHALLENGED: &str =
    "This support request already has a seller challenge; further disagreement must be escalated.";
pub const NO_OFFERED_RESOLUTION: &str = "Only offer responses can include an offer resolution.";
pub const NO_OFFERED_AMOUNT: &str = "Only offer responses can include a refund amount.";
pub const OTHER_OFFER: &str = "Offer resolution does not match the response type.";
pub const NOT_OFFERED: &str = "This offer resolution is not accepted for the support flow.";
pub const ONLY_PARTIAL: &str = "Only partial refund offers can include a refund amount.";
pub const NO_LINES: &str = "Affected line-item facts are not available for this support request.";
pub const WHICH_LINES: &str = "At least one affected line item is required.";
pub const LINES_TWICE: &str = "Affected line items cannot be duplicated.";
pub const OTHER_LINE: &str = "Offer references a line item outside the support request.";
pub const ONE_CURRENCY: &str = "Affected line items must use one currency.";
pub const OTHER_CURRENCY: &str = "Offer currency must match affected lines.";
pub const NO_CURRENCY: &str = "Currency must be a three-letter currency code.";
pub const NO_AMOUNT: &str = "Refund amount must be a valid money amount.";
pub const NOTHING: &str = "Refund amount must be greater than zero.";
pub const NO_TOTAL: &str = "Support request order total is required for refund validation.";
pub const ABOVE_LINES: &str = "Refund amount cannot exceed affected line totals.";
pub const ABOVE_ORDER: &str = "Offer refund amount cannot exceed the order total.";
pub const NOTHING_LEFT: &str = "Nothing is left to refund on this order.";
pub const NO_ACCEPTANCE: &str = "Closed support requests cannot accept offers.";
pub const TAKEN: &str = "Offer accepted by the counterparty.";
pub const NO_EVIDENCE: &str = "Return refund resolution requires completed return evidence.";
pub const HIGH_VALUE: &str = "High-value return refunds require support review.";
pub const NO_RESOLUTION: &str = "Closed support requests cannot be resolved.";
pub const OTHER_RESOLUTION: &str = "This resolution is not accepted for the support flow.";
pub const ONLY_SUPPORT: &str = "Escalated support requests can only be resolved by support.";
pub const NOT_SUPPORT: &str = "Only support can adjudicate a support request directly.";
pub const NO_FINDING: &str =
    "Support adjudication requires an operator finding or insufficient evidence basis.";
pub const WHAT_RESOLUTION: &str = "Support resolution must include a summary.";
pub const RESOLVED_OTHERWISE: &str = "Support request already has a different resolution.";
pub const CONFIRMED: &str = "Seller confirmed the buyer cancellation request.";
pub const NO_RESPONSIBILITY: &str = "Support responsibility is not supported.";
pub const NO_BASIS: &str = "Support evidence basis is not supported.";
pub const NO_REFERENCE: &str = "Support evidence basis must include a stable reference.";
pub const NO_REASON: &str = "Support responsibility reason code is required.";
pub const OTHER_REASON: &str = "Support responsibility reason is not supported for this flow.";
pub const OTHER_RESPONSIBILITY: &str = "Support responsibility does not match its reason code.";
pub const UNSURE: &str = "Insufficient evidence can only produce undetermined responsibility.";
pub const LEGACY: &str = "Legacy evidence can only produce undetermined responsibility.";

/// What a decision leaves, in the order it is stored. Nothing where it was taken before.
pub type Decisions = Result<Vec<NewEvent>, Stop>;

/// How much is asked to be refunded, of which lines and in which currency.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Ask {
    pub amount: Option<String>,
    pub lines: Option<Vec<String>>,
    pub currency: Option<String>,
}

/// An answer of the seller or of support, which may offer something.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reply {
    pub kind: &'static str,
    pub summary: String,
    /// What is offered.
    pub resolution: Option<&'static str>,
    pub refund: Ask,
}

/// What support decides, and why.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Verdict {
    pub resolution: &'static str,
    pub summary: String,
    pub refund: Ask,
    pub responsibility: String,
    /// What the finding rests on, and where that can be found.
    pub basis: [String; 2],
    pub reason: String,
}

/// `normalizeResponseType`
pub fn response(text: &str) -> Result<&'static str, Stop> {
    one_of(&RESPONSES, text, NO_RESPONSE_TYPE)
}

/// `normalizeResolutionType`
pub fn resolution(text: &str) -> Result<&'static str, Stop> {
    one_of(&RESOLUTIONS, text, NO_RESOLUTION_TYPE)
}

/// `expectedOfferResolution`: what an answer offers. None where it offers nothing.
pub fn offered(response: &str) -> Option<&'static str> {
    match response {
        "accept-return" => Some("return-for-refund"),
        "offer-partial-refund" => Some(PARTIAL),
        "offer-replacement" => Some("replacement"),
        _ => None,
    }
}

/// `refundBasisFor`: what was paid for an order and what went back, where a decision refunds something. None
/// for an order whose own events are too old to say.
pub async fn basis(
    session: &mut Session,
    order: &str,
    resolution: Option<&str>,
) -> Result<Option<Basis>, Stop> {
    if !resolution.is_some_and(refunds) {
        return Ok(None);
    }
    match paid(session, order).await? {
        Paid::Unknown => Err(Stop::Unsettled),
        Paid::Unrecorded => Ok(None),
        Paid::Known(basis) => Ok(Some(basis)),
    }
}

/// `getSupportOrderRefundBasis`
pub async fn paid(session: &mut Session, order: &str) -> Result<Paid, Failed> {
    let checkpoints = &REFUND_CHECKPOINTS[..];
    let rows = session
        .query(
            REFUND_BASIS,
            &[
                (&order, Type::TEXT),
                (&NAME, Type::TEXT),
                (&REFUND_SOURCE, Type::TEXT),
                (&checkpoints, Type::TEXT_ARRAY),
            ],
        )
        .await?;
    let row = rows.first().ok_or_else(rows::unread)?;
    let mut amounts = [None; 5];
    for (at, amount) in amounts.iter_mut().enumerate() {
        *amount = column(row, at + 1)?;
    }
    let paid = Paid::of(column(row, 6)?, column(row, 0)?, amounts);
    paid.map_err(|_| rows::unread())
}

pub fn money(cents: i64) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}

fn currency(code: &str) -> Result<String, Stop> {
    let code = js::trim(code).to_lowercase();
    let is_code = code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_lowercase());
    check(is_code, NO_CURRENCY)?;
    Ok(code)
}

/// `normalizeMoneyAmount` of a refund, in cents. None where nothing is asked for.
fn asked(amount: Option<&str>) -> Result<Option<i64>, Stop> {
    let amount = amount.filter(|amount| !js::trim(amount).is_empty());
    amount
        .map(|amount| cents(amount).ok_or(Stop::Refused(NO_AMOUNT)))
        .transpose()
}

/// The most that can be refunded, as it is told and in cents, and what is asked for.
#[derive(Debug)]
struct Refund {
    most: Option<(String, i64)>,
    amount: Option<i64>,
}

impl Refund {
    /// `assertRefundAmountWithinAffectedLines` with `selectAffectedLineItems`. `amount` is None where the
    /// resolution does not take what was asked for.
    fn of(
        case: &Case<'_>,
        ask: &Ask,
        amount: Option<&str>,
        basis: Option<&Basis>,
        is_needed: bool,
    ) -> Result<Self, Stop> {
        let own = value::list(case.lines).map_err(|_| rows::unread())?;
        let most = if own.is_empty() {
            check(ask.lines.is_none(), NO_LINES)?;
            if let Some(code) = ask.currency.as_deref().filter(|code| !code.is_empty()) {
                currency(code)?;
            }
            match basis {
                Some(basis) => Some(of_lines(case, basis, &[], 0)?),
                None => total(case.total)?,
            }
        } else {
            let (lines, sum) = chosen(own, ask)?;
            Some(match basis {
                Some(basis) => of_lines(case, basis, &lines, sum)?,
                None => (money(sum), sum),
            })
        };
        let amount = asked(amount)?;
        let Some(cents) = amount else {
            check(!is_needed, NOTHING)?;
            return Ok(Self { most, amount });
        };
        check(cents > 0, NOTHING)?;
        let (words, most_cents) = most.as_ref().ok_or(Stop::Refused(NO_TOTAL))?;
        if cents > *most_cents {
            return Err(match (basis, own.is_empty()) {
                (Some(_), _) => Stop::Told(format!("This refund cannot be more than {words}.")),
                (None, false) => Stop::Refused(ABOVE_LINES),
                (None, true) => Stop::Refused(ABOVE_ORDER),
            });
        }
        Ok(Self { most, amount })
    }

    /// `refundAmountForResolution`
    fn amount(self, resolution: &str) -> Result<Option<String>, Stop> {
        let asked = self.amount.map(money);
        if !refunds(resolution) {
            return Ok(asked);
        }
        let Some((words, most)) = self.most else {
            return Ok(asked);
        };
        check(most > 0, NOTHING_LEFT)?;
        if resolution == "full-refund" && self.amount.is_some_and(|amount| amount != most) {
            return Err(Stop::Told(format!(
                "A full refund is {words}. To refund less, choose a partial refund."
            )));
        }
        Ok(Some(asked.unwrap_or(words)))
    }
}

/// The total of the order, as the case was opened with it.
fn total(total: Js<'_>) -> Result<Option<(String, i64)>, Stop> {
    if total == Some(NULL) {
        return Ok(None);
    }
    let words = total.and_then(Value::as_str).ok_or_else(rows::unread)?;
    let cents = signed_cents(total).map_err(|_| rows::unread())?;
    Ok(Some((words.to_owned(), cents)))
}

/// `fullSupportRefundAmount`
fn of_lines(
    case: &Case<'_>,
    basis: &Basis,
    lines: &[Value],
    sum: i64,
) -> Result<(String, i64), Stop> {
    let flow = case.flow.and_then(Value::as_str).ok_or_else(rows::unread)?;
    let most = basis.refund(flow, lines, || Ok(sum));
    let most = most.map_err(|_| rows::unread())?;
    Ok((money(most), most))
}

/// The lines a refund is of, which are all unless some are named, and their sum.
fn chosen(own: &[Value], ask: &Ask) -> Result<(Vec<Value>, i64), Stop> {
    let named = |line: &Value, name: &str| {
        let text = line.get(name).and_then(Value::as_str);
        text.map(str::to_owned).ok_or_else(rows::unread)
    };
    let ids = match &ask.lines {
        Some(ids) => ids.clone(),
        None => {
            let ids = own.iter().map(|line| named(line, "lineId"));
            ids.collect::<Result<_, _>>()?
        }
    };
    check(!ids.is_empty(), WHICH_LINES)?;
    let is_twice = |(at, id): (usize, &String)| ids[..at].contains(id);
    check(!ids.iter().enumerate().any(is_twice), LINES_TWICE)?;
    let mut lines = Vec::new();
    for id in &ids {
        let line = own.iter().find(|line| is(line.get("lineId"), id));
        lines.push(line.ok_or(Stop::Refused(OTHER_LINE))?.clone());
    }
    let mut code: Option<String> = None;
    let mut is_one = true;
    for line in &lines {
        let own = currency(&named(line, "currencyCode")?)?;
        is_one &= code.get_or_insert_with(|| own.clone()) == &own;
    }
    check(is_one, ONE_CURRENCY)?;
    if let Some(asked) = &ask.currency {
        check(code == Some(currency(asked)?), OTHER_CURRENCY)?;
    }
    let mut sum = 0;
    for line in &lines {
        sum += cents(&named(line, "amount")?).ok_or_else(rows::unread)?;
    }
    Ok((lines, sum))
}

/// `assertReturnRefundReleaseAllowed`
fn returned(case: &Case<'_>, resolution: &str, role: &str) -> Result<(), Stop> {
    if !is(case.flow, "return-request") || !refunds(resolution) {
        return Ok(());
    }
    let has_evidence = case.has_evidence().map_err(|_| rows::unread())?;
    check(has_evidence, NO_EVIDENCE)?;
    let is_high = case.is_high_value().map_err(|_| rows::unread())?;
    check(!is_high || role == "support", HIGH_VALUE)
}

/// `createSupportResponsibilityFact`, as three members of a resolution.
fn finding(
    flow: &str,
    responsibility: &str,
    [kind, reference]: [&str; 2],
    reason: &str,
) -> Result<Value, Stop> {
    let responsibility = one_of(&RESPONSIBILITIES, responsibility, NO_RESPONSIBILITY)?;
    let kind = one_of(&EVIDENCE_BASES, kind, NO_BASIS)?;
    let reference = worded(reference, NO_REFERENCE)?;
    let reason = worded(reason, NO_REASON)?;
    let found = responsible(flow, reason).ok_or(Stop::Refused(OTHER_REASON))?;
    check(found == responsibility, OTHER_RESPONSIBILITY)?;
    let is_open = responsibility == "undetermined";
    check(kind != "insufficient-evidence" || is_open, UNSURE)?;
    check(kind != "legacy" || is_open, LEGACY)?;
    Ok(json!({
        "responsibility": responsibility,
        "evidenceBasis": { "type": kind, "reference": reference },
        "responsibilityReasonCode": reason,
    }))
}

/// One object with the members of both.
fn joined(mut one: Value, other: &Value) -> Value {
    if let (Some(one), Some(other)) = (one.as_object_mut(), other.as_object()) {
        one.extend(other.clone());
    }
    one
}

/// The event that a case is decided, which closes by itself a week later.
fn resolved(case: &Case<'_>, resolution: &Value, now: &str) -> Result<NewEvent, Stop> {
    let closes = auto_close(Some(&json!(now))).map_err(|_| rows::unread())?;
    let payload = value::object(&[
        ("supportRequestId", case.id),
        ("orderId", case.order),
        ("buyerAccountId", case.buyer),
        ("sellerAccountId", case.seller),
        ("flowType", case.flow),
        ("resolution", Some(resolution)),
        ("autoCloseDueAt", Some(&json!(closes))),
    ]);
    Ok(event(RESOLVED, payload))
}

/// Whether the case's flow allows this answer or this end.
fn allows(case: &Case<'_>, list: &str, name: &str) -> Result<bool, Stop> {
    let allowed = flows::named(case.flow)?.get(list).and_then(Value::as_array);
    Ok(allowed.is_some_and(|allowed| allowed.iter().any(|one| one == name)))
}

/// `RecordSupportResponse`
pub fn respond(
    case: &Case<'_>,
    reply: &Reply,
    by: By<'_>,
    basis: Option<&Basis>,
    now: &str,
) -> Decisions {
    opened(case)?;
    check(!is_over(case), NO_RESPONSE)?;
    let summary = worded(&reply.summary, WHAT_RESPONSE)?;
    let is_allowed = allows(case, "allowedResponses", reply.kind)?;
    check(is_allowed, OTHER_RESPONSE)?;
    check(["seller", "support"].contains(&by.role), NOT_ANSWERING)?;
    let is_escalated = case.escalated_at != Some(NULL);
    check(!is_escalated || by.role == "support", WITH_SUPPORT)?;
    check(case.offer == Some(NULL), OFFER_OPEN)?;
    let is_challenge = reply.kind == "challenge-with-evidence";
    check(!is_challenge || !case.is_challenged, CHALLENGED)?;
    let id = create_id("srp");
    let offer = offer(case, reply, summary, &id, by, basis, now)?;
    // Whoever answers here, an offer waits for the buyer.
    let status = match is_challenge || offer.is_some() {
        true => "waiting-on-buyer",
        false => READY,
    };
    let response = json!({
        "responseId": id,
        "responseType": reply.kind,
        "submittedByAccountId": by.account,
        "submittedByRole": by.role,
        "summary": summary,
        "submittedAt": now,
        "offerId": offer.as_ref().map(|offer| &offer["offerId"]),
    });
    let payload = value::object(&[
        ("supportRequestId", case.id),
        ("response", Some(&response)),
        ("offer", offer.as_ref().or(Some(NULL))),
        ("status", Some(&json!(status))),
    ]);
    let mut events = vec![event(RESPONSE, payload)];
    // Only a request to cancel allows this answer, and it ends the request.
    if reply.kind == "confirm-cancellation" {
        let found = flows::named(case.flow)?.get("confirmedResponseResponsibility");
        let resolution = joined(
            json!({
                "resolutionType": "cancel-order",
                "summary": CONFIRMED,
                "refundAmount": null,
                "resolvedByAccountId": by.account,
                "resolvedByRole": by.role,
                "resolvedAt": now,
            }),
            found.ok_or_else(rows::unread)?,
        );
        events.push(resolved(case, &resolution, now)?);
    }
    Ok(events)
}

/// `buildOffer`
fn offer(
    case: &Case<'_>,
    reply: &Reply,
    summary: &str,
    response: &str,
    by: By<'_>,
    basis: Option<&Basis>,
    now: &str,
) -> Result<Option<Value>, Stop> {
    let asked = reply.refund.amount.as_deref();
    let Some(expected) = offered(reply.kind) else {
        check(reply.resolution.is_none(), NO_OFFERED_RESOLUTION)?;
        check(asked.is_none(), NO_OFFERED_AMOUNT)?;
        return Ok(None);
    };
    let resolution = reply.resolution.ok_or(Stop::Refused(NO_RESOLUTION_TYPE))?;
    check(resolution == expected, OTHER_OFFER)?;
    check(allows(case, "allowedResolutions", resolution)?, NOT_OFFERED)?;
    let is_partial = resolution == PARTIAL;
    let amount = asked.filter(|_| is_partial);
    let refund = Refund::of(case, &reply.refund, amount, basis, is_partial)?;
    let refund = refund.amount(resolution)?;
    check(is_partial || asked.is_none(), ONLY_PARTIAL)?;
    Ok(Some(json!({
        "offerId": create_id("sof"),
        "responseId": response,
        "offeredByAccountId": by.account,
        "offeredByRole": by.role,
        "pendingWithRole": "buyer",
        "responseType": reply.kind,
        "resolutionType": resolution,
        "refundAmount": refund,
        "summary": summary,
        "offeredAt": now,
        "status": "pending",
        "decidedByAccountId": null,
        "decidedByRole": null,
        "decidedAt": null,
        "decisionSummary": null,
    })))
}

/// `AcceptSupportOffer`
pub fn accept(case: &Case<'_>, offer: &str, by: By<'_>, now: &str) -> Decisions {
    opened(case)?;
    check(!is_over(case), NO_ACCEPTANCE)?;
    let offer = decided(case, offer, "accepted", TAKEN, by, now)?;
    let part = |name: &str| offer.get(name);
    let text = |name: &str| value::text(part(name)).map_err(|_| rows::unread());
    let (id, kind) = (text("offerId")?, text("resolutionType")?);
    let flow = case.flow.and_then(Value::as_str).ok_or_else(rows::unread)?;
    let found = finding(
        flow,
        "undetermined",
        ["party-accepted-resolution", &format!("support-offer.{id}")],
        &format!("{flow}.accepted-resolution-without-cause-finding"),
    )?;
    let summary = format!("Party agreement accepted offer {id}: {}", text("summary")?);
    let resolution = value::object(&[
        ("resolutionType", part("resolutionType")),
        ("summary", Some(&json!(summary))),
        ("refundAmount", part("refundAmount")),
        ("resolvedByAccountId", Some(&json!(by.account))),
        ("resolvedByRole", Some(&json!(by.role))),
        ("resolvedAt", Some(&json!(now))),
    ]);
    returned(case, &kind, by.role)?;
    let taken = value::object(&[
        ("supportRequestId", case.id),
        ("offer", Some(&Value::Object(offer.clone()))),
        ("status", Some(&json!(case.status))),
    ]);
    Ok(vec![
        event(ACCEPTED, taken),
        resolved(case, &joined(resolution, &found), now)?,
    ])
}

/// `ResolveSupportRequest`. A party is refused, with the first reason there is.
pub fn resolve(
    case: &Case<'_>,
    verdict: &Verdict,
    by: By<'_>,
    basis: Option<&Basis>,
    now: &str,
) -> Decisions {
    opened(case)?;
    check(
        !["closed", "cancelled"].contains(&case.status),
        NO_RESOLUTION,
    )?;
    let kind = verdict.resolution;
    check(allows(case, "allowedResolutions", kind)?, OTHER_RESOLUTION)?;
    let is_support = by.role == "support";
    let is_escalated = case.escalated_at != Some(NULL);
    check(!is_escalated || is_support, ONLY_SUPPORT)?;
    returned(case, kind, by.role)?;
    let is_resolved = case.status == "resolved";
    let ask = verdict.refund.amount.as_deref().filter(|_| refunds(kind));
    let refund = if is_resolved && is(case.resolution.get("resolutionType"), kind) {
        // The decision stands. What is left to refund has changed since, so it is not worked out again.
        let known = case.resolution.get("refundAmount").cloned();
        asked(ask)?.map(|cents| json!(money(cents))).or(known)
    } else {
        let refund = Refund::of(case, &verdict.refund, ask, basis, kind == PARTIAL)?;
        Some(json!(refund.amount(kind)?))
    };
    let flow = case.flow.and_then(Value::as_str).ok_or_else(rows::unread)?;
    let [rests_on, reference] = &verdict.basis;
    let found = finding(
        flow,
        &verdict.responsibility,
        [rests_on, reference],
        &verdict.reason,
    )?;
    check(is_support, NOT_SUPPORT)?;
    let is_found = ["operator-finding", "insufficient-evidence"]
        .iter()
        .any(|kind| found["evidenceBasis"]["type"] == *kind);
    check(is_found, NO_FINDING)?;
    let resolution = value::object(&[
        ("resolutionType", Some(&json!(kind))),
        (
            "summary",
            Some(&json!(worded(&verdict.summary, WHAT_RESOLUTION)?)),
        ),
        ("refundAmount", refund.as_ref()),
        ("resolvedByAccountId", Some(&json!(by.account))),
        ("resolvedByRole", Some(&json!(by.role))),
        ("resolvedAt", Some(&json!(now))),
    ]);
    let resolution = joined(resolution, &found);
    if is_resolved {
        check(is_same(&case.resolution, &resolution), RESOLVED_OTHERWISE)?;
        return Ok(Vec::new());
    }
    Ok(vec![resolved(case, &resolution, now)?])
}

/// `resolutionsMatch`, down to the moment of both.
fn is_same(one: &Value, other: &Value) -> bool {
    let own = [
        "resolutionType",
        "summary",
        "refundAmount",
        "resolvedByAccountId",
        "resolvedByRole",
        "resolvedAt",
        "responsibility",
        "responsibilityReasonCode",
    ];
    let basis = |of: &'_ Value, name: &str| of["evidenceBasis"].get(name).cloned();
    own.iter()
        .all(|name| same(one.get(*name), other.get(*name)))
        && ["type", "reference"]
            .iter()
            .all(|name| same(basis(one, name).as_ref(), basis(other, name).as_ref()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::steps::{CLOSED, ESCALATED, EVIDENCE, OPENED, follow};

    const NOW: &str = "2026-12-30T10:00:00.000Z";
    const BUYER: By<'_> = By {
        account: "acc_buyer",
        role: "buyer",
    };
    const SELLER: By<'_> = By {
        account: "acc_seller",
        role: "seller",
    };
    const SUPPORT: By<'_> = By {
        account: "acc_support",
        role: "support",
    };

    type History = Vec<(&'static str, Value)>;

    /// A request of this kind, with one thing the buyer has to show where `is_shown` is false.
    fn opened_as(flow: &str, total: &str, is_shown: bool) -> History {
        let shown = is_shown.then_some(NOW);
        let payload = json!({
            "supportRequestId": "sup_1",
            "orderId": "ord_1",
            "orderTotalAmount": total,
            "buyerAccountId": "acc_buyer",
            "sellerAccountId": "acc_seller",
            "openedByAccountId": "acc_buyer",
            "flowType": flow,
            "status": "waiting-on-seller",
            "checklist": [{ "key": "photo", "required": true, "satisfiedAt": shown }],
        });
        vec![(OPENED, payload)]
    }

    fn damaged() -> History {
        opened_as("product-damaged", "40.00", true)
    }

    fn with_lines(lines: Value) -> History {
        let mut history = damaged();
        let kind = "support.support-request.affected-line-items-recorded";
        history.push((kind, json!({ "affectedLineItems": lines })));
        history
    }

    fn two_lines() -> History {
        with_lines(json!([
            { "lineId": "oli_1", "amount": "10.00", "currencyCode": "USD" },
            { "lineId": "oli_2", "amount": "20.00", "currencyCode": "usd" },
        ]))
    }

    fn after<R>(history: &History, look: impl FnOnce(&Case<'_>) -> R) -> R {
        let mut case = Case::new();
        for (kind, payload) in history {
            follow(&mut case, kind, payload).unwrap();
        }
        look(&case)
    }

    fn paid(refunded: i64) -> Basis {
        Basis {
            lines: vec!["oli_1".into(), "oli_2".into()],
            items: 3000,
            tax: 300,
            taxable: 3000,
            paid: 4000,
            refunded,
        }
    }

    fn reply(kind: &'static str) -> Reply {
        Reply {
            kind,
            summary: " It is bent. ".into(),
            resolution: offered(kind),
            refund: Ask::default(),
        }
    }

    fn partial(amount: &str) -> Reply {
        let mut reply = reply("offer-partial-refund");
        reply.refund.amount = Some(amount.into());
        reply
    }

    fn verdict(kind: &'static str) -> Verdict {
        Verdict {
            resolution: kind,
            summary: " Decided. ".into(),
            refund: Ask::default(),
            responsibility: "undetermined".into(),
            basis: ["insufficient-evidence".into(), " support-policy.1 ".into()],
            reason: "product-damaged.conflicting-evidence".into(),
        }
    }

    fn respond_to(history: &History, reply: &Reply, basis: Option<&Basis>) -> Decisions {
        after(history, |case| respond(case, reply, SELLER, basis, NOW))
    }

    fn decide(history: &History, verdict: &Verdict, basis: Option<&Basis>) -> Decisions {
        after(history, |case| resolve(case, verdict, SUPPORT, basis, NOW))
    }

    /// What a history is once these were stored.
    fn followed(mut history: History, events: Vec<NewEvent>) -> History {
        history.extend(events.into_iter().map(|event| (event.kind, event.payload)));
        history
    }

    fn told(message: &str) -> Decisions {
        Err(Stop::Told(message.into()))
    }

    #[test]
    fn an_answer_without_an_offer_goes_to_support_or_back_to_the_buyer() {
        for (kind, status) in [
            ("request-support-review", READY),
            ("issue-refund", READY),
            ("challenge-with-evidence", "waiting-on-buyer"),
        ] {
            let mut events = respond_to(&damaged(), &reply(kind), None).unwrap();
            let event = events.pop().unwrap();
            assert!(events.is_empty() && event.kind == RESPONSE);
            let mut payload = event.payload;
            let id = payload["response"]["responseId"].take();
            assert!(id.as_str().unwrap().starts_with("srp_"));
            let wanted = json!({
                "supportRequestId": "sup_1",
                "response": {
                    "responseId": null,
                    "responseType": kind,
                    "submittedByAccountId": "acc_seller",
                    "submittedByRole": "seller",
                    "summary": "It is bent.",
                    "submittedAt": NOW,
                    "offerId": null,
                },
                "offer": null,
                "status": status,
            });
            assert_eq!(payload, wanted);
        }
    }

    #[test]
    fn an_offer_waits_for_the_buyer() {
        let events = respond_to(&damaged(), &partial(" 5.5 "), Some(&paid(0))).unwrap();
        let payload = &events[0].payload;
        let (response, offer) = (&payload["response"], &payload["offer"]);
        assert_eq!(payload["status"], "waiting-on-buyer");
        assert!(offer["offerId"].as_str().unwrap().starts_with("sof_"));
        assert_eq!(offer["offerId"], response["offerId"]);
        assert_eq!(offer["responseId"], response["responseId"]);
        assert_eq!(offer.as_object().unwrap().len(), 15);
        for (name, value) in [
            ("refundAmount", json!("5.50")),
            ("resolutionType", json!("partial-refund")),
            ("pendingWithRole", json!("buyer")),
            ("offeredByRole", json!("seller")),
            ("status", json!("pending")),
            ("decidedAt", json!(null)),
        ] {
            assert_eq!(offer[name], value, "{name}");
        }
        // A return gives back everything that is left, and a replacement nothing.
        for (kind, amount) in [
            ("accept-return", json!("38.00")),
            ("offer-replacement", json!(null)),
        ] {
            let events = respond_to(&damaged(), &reply(kind), Some(&paid(200))).unwrap();
            assert_eq!(events[0].payload["offer"]["refundAmount"], amount, "{kind}");
        }
    }

    #[test]
    fn an_answer_that_cannot_be_given_is_refused() {
        let taken = followed(
            damaged(),
            respond_to(&damaged(), &partial("1"), None).unwrap(),
        );
        let challenge = reply("challenge-with-evidence");
        let challenged = followed(damaged(), respond_to(&damaged(), &challenge, None).unwrap());
        let mut escalated = damaged();
        escalated.push((ESCALATED, json!({ "escalatedAt": NOW })));
        let mut closed = damaged();
        closed.push((CLOSED, json!({ "closedAt": NOW })));
        let mut silent = reply("issue-refund");
        silent.summary = " \u{feff}".into();
        let mut other = reply("accept-return");
        other.resolution = Some("full-refund");
        let mut nothing = reply("accept-return");
        nothing.resolution = None;
        let mut named = reply("issue-refund");
        named.resolution = Some("full-refund");
        let mut amount = reply("issue-refund");
        amount.refund.amount = Some(String::new());
        let mut returned = reply("accept-return");
        returned.refund.amount = Some("1.00".into());
        let missing = opened_as("missing-products", "40.00", true);
        for (history, reply, message) in [
            (&vec![], &silent, crate::steps::NOT_OPENED),
            (&closed, &silent, NO_RESPONSE),
            (&damaged(), &silent, WHAT_RESPONSE),
            (&damaged(), &reply("provide-tracking"), OTHER_RESPONSE),
            (&missing, &reply("accept-return"), OTHER_RESPONSE),
            (&escalated, &challenge, WITH_SUPPORT),
            (&taken, &challenge, OFFER_OPEN),
            (&challenged, &challenge, CHALLENGED),
            (&damaged(), &named, NO_OFFERED_RESOLUTION),
            (&damaged(), &amount, NO_OFFERED_AMOUNT),
            (&damaged(), &nothing, NO_RESOLUTION_TYPE),
            (&damaged(), &other, OTHER_OFFER),
            (&damaged(), &returned, ONLY_PARTIAL),
        ] {
            let refused = respond_to(history, reply, None);
            assert_eq!(refused, Err(Stop::Refused(message)));
        }
        after(&damaged(), |case| {
            let refused = respond(case, &challenge, BUYER, None, NOW);
            assert_eq!(refused, Err(Stop::Refused(NOT_ANSWERING)));
        });
        after(&escalated, |case| {
            assert!(respond(case, &challenge, SUPPORT, None, NOW).is_ok());
        });
    }

    #[test]
    fn a_refund_is_of_what_is_left() {
        let left = paid(3500);
        for (amount, basis, refused) in [
            ("", None, Stop::Refused(NOTHING)),
            ("0", None, Stop::Refused(NOTHING)),
            ("-1", None, Stop::Refused(NO_AMOUNT)),
            ("1.234", None, Stop::Refused(NO_AMOUNT)),
            ("40.01", None, Stop::Refused(ABOVE_ORDER)),
            (
                "5.01",
                Some(&left),
                Stop::Told("This refund cannot be more than 5.00.".into()),
            ),
        ] {
            let told = respond_to(&damaged(), &partial(amount), basis);
            assert_eq!(told, Err(refused), "{amount}");
        }
        assert!(respond_to(&damaged(), &partial("5.00"), Some(&left)).is_ok());
        assert!(respond_to(&damaged(), &partial("40.00"), None).is_ok());
        let nothing = respond_to(&damaged(), &reply("accept-return"), Some(&paid(4000)));
        assert_eq!(nothing, Err(Stop::Refused(NOTHING_LEFT)));
    }

    #[test]
    fn a_refund_is_of_the_lines_that_are_named() {
        let of = |lines: Option<&[&str]>,
                  currency: Option<&str>,
                  amount: &str,
                  basis: Option<&Basis>| {
            let mut reply = partial(amount);
            reply.refund.lines = lines.map(|lines| lines.iter().map(ToString::to_string).collect());
            reply.refund.currency = currency.map(Into::into);
            let events = respond_to(&two_lines(), &reply, basis);
            events.map(|events| events[0].payload["offer"]["refundAmount"].clone())
        };
        assert_eq!(
            of(Some(&["oli_2"]), Some("Usd"), "20", None),
            Ok(json!("20.00"))
        );
        assert_eq!(of(None, None, "30.00", None), Ok(json!("30.00")));
        // With their share of the sales tax, where it is known.
        assert_eq!(
            of(Some(&["oli_1"]), None, "11", Some(&paid(0))),
            Ok(json!("11.00"))
        );
        let above = Stop::Told("This refund cannot be more than 11.00.".into());
        assert_eq!(
            of(Some(&["oli_1"]), None, "11.01", Some(&paid(0))),
            Err(above)
        );
        for (lines, currency, amount, message) in [
            (Some(&["oli_2"][..]), None, "20.01", ABOVE_LINES),
            (Some(&[][..]), None, "1", WHICH_LINES),
            (Some(&["oli_1", "oli_1"][..]), None, "1", LINES_TWICE),
            (Some(&["oli_3"][..]), None, "1", OTHER_LINE),
            (None, Some("EUR"), "1", OTHER_CURRENCY),
            (None, Some("euro"), "1", NO_CURRENCY),
            (None, Some(""), "1", NO_CURRENCY),
        ] {
            let refused = of(lines, currency, amount, None);
            assert_eq!(refused, Err(Stop::Refused(message)));
        }
        let mut reply = partial("1");
        reply.refund.currency = Some(String::new());
        assert!(respond_to(&damaged(), &reply, None).is_ok());
        reply.refund.currency = Some("euro".into());
        let refused = respond_to(&damaged(), &reply, None);
        assert_eq!(refused, Err(Stop::Refused(NO_CURRENCY)));
        reply.refund.lines = Some(Vec::new());
        let refused = respond_to(&damaged(), &reply, None);
        assert_eq!(refused, Err(Stop::Refused(NO_LINES)));
        let mixed = with_lines(json!([
            { "lineId": "oli_1", "amount": "10.00", "currencyCode": "USD" },
            { "lineId": "oli_2", "amount": "20.00", "currencyCode": "EUR" },
        ]));
        let refused = respond_to(&mixed, &partial("1"), None);
        assert_eq!(refused, Err(Stop::Refused(ONE_CURRENCY)));
    }

    #[test]
    fn a_confirmed_cancellation_ends_the_request() {
        let history = opened_as("buyer-cancel-request", "40.00", true);
        let events = respond_to(&history, &reply("confirm-cancellation"), None).unwrap();
        let [response, end] = &events[..] else {
            panic!("not two events");
        };
        assert_eq!((response.kind, end.kind), (RESPONSE, RESOLVED));
        assert_eq!(response.payload["status"], READY);
        let resolution = &end.payload["resolution"];
        assert_eq!(resolution["resolutionType"], "cancel-order");
        assert_eq!(resolution["responsibility"], "buyer");
        assert_eq!(resolution["resolvedByRole"], "seller");
        assert_eq!(resolution.as_object().unwrap().len(), 9);
        assert_eq!(end.payload["autoCloseDueAt"], "2027-01-06T10:00:00.000Z");
        // The finding is one the rules of a finding let through.
        after(&followed(history, events), |case| {
            assert_eq!(case.status, "resolved");
        });
    }

    #[test]
    fn an_offer_is_taken_once_by_whom_it_waits_for() {
        let history = followed(
            damaged(),
            respond_to(&damaged(), &partial("5"), None).unwrap(),
        );
        let id = history[1].1["offer"]["offerId"].as_str().unwrap();
        let events = after(&history, |case| accept(case, id, BUYER, NOW)).unwrap();
        let [taken, end] = &events[..] else {
            panic!("not two events");
        };
        assert_eq!((taken.kind, end.kind), (ACCEPTED, RESOLVED));
        assert_eq!(taken.payload["status"], "waiting-on-buyer");
        let offer = &taken.payload["offer"];
        assert_eq!(offer["status"], "accepted");
        assert_eq!(offer["decidedByAccountId"], "acc_buyer");
        assert_eq!(offer["decisionSummary"], TAKEN);
        let wanted = json!({
            "resolutionType": "partial-refund",
            "summary": format!("Party agreement accepted offer {id}: It is bent."),
            "refundAmount": "5.00",
            "resolvedByAccountId": "acc_buyer",
            "resolvedByRole": "buyer",
            "resolvedAt": NOW,
            "responsibility": "undetermined",
            "evidenceBasis": {
                "type": "party-accepted-resolution",
                "reference": format!("support-offer.{id}"),
            },
            "responsibilityReasonCode": "product-damaged.accepted-resolution-without-cause-finding",
        });
        assert_eq!(end.payload["resolution"], wanted);
        let refused = |history: &History, id: &str, by, message| {
            let tried = after(history, |case| accept(case, id, by, NOW));
            assert_eq!(tried, Err(Stop::Refused(message)));
        };
        refused(&history, id, SELLER, crate::steps::NOT_THEIRS);
        refused(&history, "sof_2", BUYER, crate::steps::NO_OFFER);
        refused(&damaged(), id, BUYER, crate::steps::NO_OFFER);
        refused(&followed(history.clone(), events), id, BUYER, NO_ACCEPTANCE);
    }

    #[test]
    fn a_return_needs_its_evidence_and_support_where_it_is_worth_much() {
        for (total, is_shown, by, message) in [
            ("40.00", false, BUYER, Some(NO_EVIDENCE)),
            ("250.00", true, BUYER, Some(HIGH_VALUE)),
            ("249.99", true, BUYER, None),
        ] {
            let history = opened_as("return-request", total, is_shown);
            let offers = respond_to(&history, &reply("accept-return"), None).unwrap();
            let history = followed(history, offers);
            let id = history[1].1["offer"]["offerId"].as_str().unwrap();
            let tried = after(&history, |case| accept(case, id, by, NOW));
            assert_eq!(tried.err(), message.map(Stop::Refused));
        }
        let mut wanted = verdict("return-for-refund");
        wanted.reason = "return-request.conflicting-evidence".into();
        let high = opened_as("return-request", "250.00", true);
        assert!(decide(&high, &wanted, None).is_ok());
        let unshown = opened_as("return-request", "250.00", false);
        let refused = decide(&unshown, &wanted, None);
        assert_eq!(refused, Err(Stop::Refused(NO_EVIDENCE)));
        wanted.resolution = "no-action";
        assert!(decide(&unshown, &wanted, None).is_ok());
        // The last thing the buyer sent counts.
        let mut shown = unshown;
        let list = json!([{ "key": "photo", "required": true, "satisfiedAt": NOW }]);
        shown.push((
            EVIDENCE,
            json!({ "status": READY, "updatedChecklist": list }),
        ));
        wanted.resolution = "return-for-refund";
        assert!(decide(&shown, &wanted, None).is_ok());
    }

    #[test]
    fn support_decides_once() {
        let mut wanted = verdict("full-refund");
        let events = decide(&damaged(), &wanted, Some(&paid(500))).unwrap();
        let resolution = &events[0].payload["resolution"];
        assert_eq!(resolution["refundAmount"], "35.00");
        assert_eq!(resolution["summary"], "Decided.");
        assert_eq!(resolution["evidenceBasis"]["reference"], "support-policy.1");
        let over = followed(damaged(), events);
        // The same again in the same moment changes nothing, whatever is left by now.
        assert_eq!(decide(&over, &wanted, Some(&paid(4000))), Ok(vec![]));
        let later = after(&over, |case| {
            resolve(case, &wanted, SUPPORT, None, "2026-12-30T10:00:00.001Z")
        });
        assert_eq!(later, Err(Stop::Refused(RESOLVED_OTHERWISE)));
        wanted.refund.amount = Some("1.00".into());
        let less = decide(&damaged(), &wanted, Some(&paid(500)));
        let words = "A full refund is 35.00. To refund less, choose a partial refund.";
        assert_eq!(less, told(words));
        // What is asked for is left out of a decision that refunds nothing.
        wanted.resolution = "replacement";
        let events = decide(&damaged(), &wanted, None).unwrap();
        assert_eq!(events[0].payload["resolution"]["refundAmount"], Value::Null);
    }

    #[test]
    fn a_decision_that_cannot_be_taken_is_refused() {
        let good = verdict("full-refund");
        let with = |change: &dyn Fn(&mut Verdict)| {
            let mut verdict = good.clone();
            change(&mut verdict);
            verdict
        };
        for (verdict, message) in [
            (verdict("cancel-order"), OTHER_RESOLUTION),
            (verdict("partial-refund"), NOTHING),
            (
                with(&|v| v.responsibility = "nobody".into()),
                NO_RESPONSIBILITY,
            ),
            (with(&|v| v.basis[0] = String::new()), NO_BASIS),
            (with(&|v| v.basis[1] = " ".into()), NO_REFERENCE),
            (with(&|v| v.reason = String::new()), NO_REASON),
            (
                with(&|v| v.reason = "return-request.conflicting-evidence".into()),
                OTHER_REASON,
            ),
            (
                with(&|v| v.responsibility = "seller".into()),
                OTHER_RESPONSIBILITY,
            ),
            (
                with(&|v| {
                    v.responsibility = "carrier".into();
                    v.reason = "product-damaged.carrier-damage".into();
                }),
                UNSURE,
            ),
            (
                with(&|v| {
                    v.responsibility = "carrier".into();
                    v.reason = "product-damaged.carrier-damage".into();
                    v.basis[0] = "legacy".into();
                }),
                LEGACY,
            ),
            (with(&|v| v.basis[0] = "legacy".into()), NO_FINDING),
            (with(&|v| v.summary = " ".into()), WHAT_RESOLUTION),
        ] {
            let refused = decide(&damaged(), &verdict, None);
            assert_eq!(refused, Err(Stop::Refused(message)));
        }
        let mut closed = damaged();
        closed.push((CLOSED, json!({ "closedAt": NOW })));
        assert_eq!(
            decide(&closed, &good, None),
            Err(Stop::Refused(NO_RESOLUTION))
        );
    }

    #[test]
    fn no_party_decides() {
        let good = verdict("no-action");
        let mut escalated = opened_as("return-request", "40.00", true);
        escalated.push((ESCALATED, json!({ "escalatedAt": NOW })));
        for by in [BUYER, SELLER] {
            let tried = |history: &History, verdict: &Verdict| {
                after(history, |case| resolve(case, verdict, by, None, NOW))
            };
            assert_eq!(tried(&escalated, &good), Err(Stop::Refused(ONLY_SUPPORT)));
            let mut full = verdict("full-refund");
            assert_eq!(tried(&damaged(), &full), Err(Stop::Refused(NOT_SUPPORT)));
            full.summary = String::new();
            full.basis[0] = "operator-finding".into();
            assert_eq!(tried(&damaged(), &full), Err(Stop::Refused(NOT_SUPPORT)));
        }
    }
}
