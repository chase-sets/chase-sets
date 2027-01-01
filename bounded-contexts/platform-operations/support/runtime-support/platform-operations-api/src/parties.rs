//! The support requests of an account, as their buyer or seller reads them:
//! `support-requests/read-model/party-request.ts`, `api/support-flow-projection.ts` and the reads of a
//! party in `read-model/queries.ts`.

use crate::{
    cases, endings, flows,
    list::{Row, counted, not_found},
    policies::Policy,
};
use chase_sets_api_mounts::{
    Answer, Failed, Page, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_policy_documents::reads;
use chase_sets_support_request_page_runner::{
    Stop,
    value::{Js, fields, is, list, member, truthy},
};
use serde_json::{Value, json};

pub const NOT_FOUND: &str = "Support request not found.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Party {
    Buyer,
    Seller,
}

impl Party {
    pub fn role(self) -> &'static str {
        match self {
            Self::Buyer => "buyer",
            Self::Seller => "seller",
        }
    }
}

/// `partyColumns`: what both parties read as it is stored. A column that is neither here nor shaped
/// below stays with support.
pub const COLUMNS: [&str; 28] = [
    "support_request_id",
    "display_reference",
    "order_id",
    "buyer_account_id",
    "seller_account_id",
    "flow_type",
    "status",
    "priority",
    "opened_by_account_id",
    "opened_by_role",
    "opened_at",
    "updated_at",
    "seller_response_due_at",
    "seller_response_paused",
    "support_review_due_at",
    "seller_condition_attestation_due_at",
    "order_return_context",
    "affected_line_items",
    "return_investigation",
    "checklist",
    "closed_at",
    "escalated_at",
    "escalated_by_role",
    "return_refund_gate_status",
    "return_delivered_at",
    "return_refund_release_due_at",
    "return_condition_disputed_at",
    "case_presentation",
];

/// What the return of a case is to a party. The refund of a label nobody used is between the carrier and
/// the platform, and so is a purchase that has to be checked after the return closed: both parties read
/// of a return without a label. The buyer reads what a label cost where the buyer pays for it, and the
/// seller does not get the buyer's label.
fn narrowed(mut row: Row, party: Party) -> Row {
    let shipping = row
        .get_mut("return_shipping")
        .and_then(Value::as_object_mut);
    let Some(shipping) = shipping else {
        return row;
    };
    let is_between = match shipping.get("failure_reason").and_then(Value::as_str) {
        Some("label-purchase-unconfirmed") => !is(shipping.get("status"), "requested"),
        Some("unused-label-refund-refused" | "unused-label-account-changed") => true,
        _ => false,
    };
    if is_between {
        shipping.insert("label_status".into(), json!("pending"));
        shipping.insert("failure_reason".into(), Value::Null);
    }
    let kept: &[&str] = match party {
        Party::Buyer if is(shipping.get("cost_payer"), "buyer") => &[],
        Party::Buyer => &["postage_amount_cents", "postage_currency"],
        Party::Seller => &["label_document_url"],
    };
    for key in kept {
        shipping.insert((*key).into(), Value::Null);
    }
    row
}

/// `partyAccount`: a party knows the accounts of the two. Support answers as support.
fn hide(told: &mut Row, role: &str, account: &str) {
    let role = told.get(role).and_then(Value::as_str);
    if !matches!(role, Some("buyer" | "seller")) {
        told.insert(account.into(), Value::Null);
    }
}

/// `partyOffer`
fn offer(offer: &Value) -> Result<Value, Stop> {
    let mut told = fields(Some(offer))?;
    hide(&mut told, "offeredByRole", "offeredByAccountId");
    hide(&mut told, "decidedByRole", "decidedByAccountId");
    Ok(told.into())
}

/// `partyResolution`: what was decided, and on what kind of basis.
fn resolution(resolution: &Value) -> Result<Value, Stop> {
    let mut told = fields(Some(resolution))?;
    let basis = told.shift_remove("evidenceBasis");
    told.shift_remove("responsibilityReasonCode");
    hide(&mut told, "resolvedByRole", "resolvedByAccountId");
    let kind = member(basis.as_ref(), "type")?;
    told.insert("evidenceBasis".into(), json!({ "type": kind }));
    Ok(told.into())
}

/// `supportRequestForParty`, of a row that is `narrowed`.
fn told(row: &Row, party: Party, now: i64) -> Result<Row, Stop> {
    let stored = |column: &str| row.get(column).filter(|it| truthy(Some(it)));
    let of = |column: &str, shape: fn(&Value) -> Result<Value, Stop>| {
        Ok(stored(column).map(shape).transpose()?.unwrap_or_default())
    };
    let ending = endings::of_return(row, party, now)?;
    let remedy = endings::remedy_status(row, party, ending.is_some())?;
    let mut told = Row::new();
    for column in COLUMNS {
        let value = row.get(column).ok_or(Stop::Data)?;
        told.insert(column.into(), value.clone());
    }
    told.insert("pending_offer".into(), of("pending_offer", offer)?);
    told.insert("resolution".into(), of("resolution", resolution)?);
    // Support's own words of why it took the case are not told.
    let reason = match is(row.get("escalated_by_role"), "support") {
        true => None,
        false => stored("escalation_reason"),
    };
    told.insert("escalation_reason".into(), json!(reason));
    let status = |remedy: &Value| Ok(json!({ "status": member(Some(remedy), "status")? }));
    told.insert("remedy".into(), of("remedy", status)?);
    let shipping = |shipping: &Value| {
        let mut told = fields(Some(shipping))?;
        for key in ["failure_reason", "order_delivered_at", "newer_request"] {
            told.shift_remove(key);
        }
        Ok(told.into())
    };
    told.insert("return_shipping".into(), of("return_shipping", shipping)?);
    told.insert("returnEnding".into(), json!(ending));
    told.insert("customerRemedyStatus".into(), remedy);
    Ok(told)
}

fn unread(_: Stop) -> Failed {
    rows::unread()
}

/// `GET /support-requests/purchases` and `GET /support-requests/sales`
pub async fn requests(
    db: &Pool,
    query: &Query,
    party: Party,
    account: &str,
) -> Result<Answer, Failed> {
    let page = match Page::held(query, 50.0, 250.0) {
        Ok(page) => page,
        Err(refusal) => return Ok(refusal),
    };
    let own = format!("{}_account_id = $1", party.role());
    let count = format!("SELECT count(*) AS count FROM support_request_pages WHERE {own}");
    let binds = [Bind::Text(account)];
    let total = counted(rows::all(db, &count, &binds).await?.first(), "count")?;
    // The times it goes by are the texts that are told.
    let items = format!(
        "{} WHERE {own} ORDER BY updated_at DESC, support_request_id DESC LIMIT $2 OFFSET $3",
        cases::select("")
    );
    let binds = [
        Bind::Text(account),
        Bind::Whole(page.limit),
        Bind::Whole(page.offset),
    ];
    let at = cases::millis(&now())?;
    let items = rows::all(db, &items, &binds).await?.into_iter().map(|row| {
        let row = narrowed(cases::compatible(row, at)?, party);
        let mut told = told(&row, party, at).map_err(unread)?;
        let due = [
            "seller_response_due_at",
            "support_review_due_at",
            "seller_condition_attestation_due_at",
        ];
        let mut due = due.iter().filter_map(|column| row.get(*column));
        let next = due.find(|time| !time.is_null()).cloned();
        told.insert("nextDeadline".into(), next.unwrap_or_default());
        Ok(told)
    });
    let items = items.collect::<Result<Vec<_>, Failed>>()?;
    let count = items.len();
    Ok(Answer::ok(
        json!({ "items": items, "total": total, "count": count }),
    ))
}

/// `GET /support-requests/flows`
pub async fn kinds(db: &Pool) -> Result<Answer, Failed> {
    Ok(match reads::in_force(db, Policy::Deadlines).await? {
        Ok(hours) => Answer::ok(json!({ "items": flows::all(&hours)? })),
        Err(refusal) => refusal,
    })
}

/// A case of an account, and the side it is on.
pub struct Request {
    row: Row,
    party: Party,
    /// What that side is told of it.
    pub told: Row,
}

/// `getAccountSupportRequest`
pub async fn request(db: &Pool, id: &str, account: &str) -> Result<Option<Request>, Failed> {
    let Some(row) = cases::of_party(db, id, account).await? else {
        return Ok(None);
    };
    let party = match is(row.get("buyer_account_id"), account) {
        true => Party::Buyer,
        false => Party::Seller,
    };
    let at = cases::millis(&now())?;
    let row = narrowed(cases::compatible(row, at)?, party);
    let told = whole(&row, party, at).map_err(unread)?;
    Ok(Some(Request { row, party, told }))
}

/// `GET /support-requests/{id}`
pub async fn detail(db: &Pool, id: &str, account: &str) -> Result<Answer, Failed> {
    let Some(request) = request(db, id, account).await? else {
        return Ok(not_found(NOT_FOUND));
    };
    let Request {
        row,
        party,
        told: mut request,
    } = request;
    let hours = match reads::in_force(db, Policy::Deadlines).await? {
        Ok(hours) => hours,
        Err(refusal) => return Ok(refusal),
    };
    let flow = flow(flows::one(row.get("flow_type"), &hours)?, party, &request);
    let policy = policy(&request, party, account, &flow).map_err(unread)?;
    request.insert("flow".into(), flow.into());
    request.insert("participantPolicy".into(), policy);
    Ok(Answer::ok(request.into()))
}

/// `supportRequestDetailForParty`
fn whole(row: &Row, party: Party, now: i64) -> Result<Row, Stop> {
    let mut told = told(row, party, now)?;
    let entries = |column: &str| list(row.get(column));
    let sent = |entry: &Value| {
        let mut told = fields(Some(entry))?;
        hide(&mut told, "submittedByRole", "submittedByAccountId");
        Ok(Value::Object(told))
    };
    // A note of support is its own record, unlike what else it adds to a case.
    let is_shown = |entry: &&Value| {
        !is(entry.get("submittedByRole"), "support")
            || !is(entry.get("evidenceType"), "support-note")
    };
    let evidence = entries("evidence")?.iter().filter(is_shown).map(sent);
    let evidence = evidence.collect::<Result<Vec<_>, Stop>>()?;
    told.insert("evidence".into(), evidence.into());
    let responses = entries("responses")?.iter().map(sent);
    let responses = responses.collect::<Result<Vec<_>, Stop>>()?;
    told.insert("responses".into(), responses.into());
    let offers = entries("offers")?.iter().map(offer);
    let offers = offers.collect::<Result<Vec<_>, Stop>>()?;
    told.insert("offers".into(), offers.into());
    Ok(told)
}

/// `projectSupportFlow`: what a party reads of the kind of its case, with the answers open to it.
fn flow(flow: Row, party: Party, request: &Row) -> Row {
    let mut told = shown(&flow);
    if party == Party::Buyer || !request["escalated_at"].is_null() {
        told.insert("allowedResponses".into(), json!([]));
    }
    told.insert("allowedResolutions".into(), json!([]));
    told
}

/// What anybody reads of the kind of a case. Support reads all of it.
pub fn shown(flow: &Row) -> Row {
    let of = |key: &str| (key.to_owned(), flow[key].clone());
    let told = [
        "flowType",
        "title",
        "automationSummary",
        "allowedResponses",
        "allowedResolutions",
        "checklist",
        "allowedEvidenceTypes",
        "sellerResponseHours",
        "supportReviewHours",
    ];
    told.map(of).into_iter().collect()
}

/// Something of the checklist that is still to be given.
fn is_open(item: &Value) -> bool {
    truthy(item.get("required")) && item.get("satisfiedAt").is_some_and(Value::is_null)
}

/// `nextActorFor`: an offer comes before the checklist, and that before the status.
fn next_actor(request: &Row) -> Result<Value, Stop> {
    let status = request["status"].as_str().unwrap_or_default();
    if matches!(status, "resolved" | "closed" | "cancelled") {
        return Ok(Value::Null);
    }
    let offered = request.get("pending_offer");
    if truthy(offered) {
        let actor = member(offered, "pendingWithRole")?;
        return actor.cloned().ok_or(Stop::Data);
    }
    let mut items = list(request.get("checklist"))?.iter();
    let open = items.find(|item| is_open(item) && !is(item.get("ownerRole"), "support"));
    if let Some(item) = open {
        return item.get("ownerRole").cloned().ok_or(Stop::Data);
    }
    Ok(json!(match status {
        "waiting-on-buyer" => "buyer",
        "waiting-on-seller" => "seller",
        _ => "support",
    }))
}

/// `projectSupportParticipantPolicy`: who acts next, until when, and what this party may do now.
fn policy(request: &Row, party: Party, account: &str, flow: &Row) -> Result<Value, Stop> {
    let actor = next_actor(request)?;
    let first = |columns: [&str; 2]| {
        let mut times = columns.into_iter().map(|column| &request[column]);
        times.find(|time| !time.is_null())
    };
    let review = "support_review_due_at";
    let until = match actor.as_str() {
        Some("seller") => first([
            "seller_condition_attestation_due_at",
            "seller_response_due_at",
        ]),
        Some("support") => first([review, review]),
        _ => first(["seller_response_due_at", review]),
    };
    let actions = match is(Some(&actor), party.role()) {
        true => actions(request, party, account, flow)?,
        false => Vec::new(),
    };
    Ok(json!({ "nextActor": actor, "deadlineAt": until, "actions": actions }))
}

/// `actingParticipantActions`
fn actions(request: &Row, party: Party, account: &str, flow: &Row) -> Result<Vec<Value>, Stop> {
    let kinds = |kinds: &[&str]| -> Vec<Value> {
        kinds.iter().map(|kind| json!({ "kind": kind })).collect()
    };
    let may_ask = |flow: Js<'_>| Ok(list(flow)?.contains(&json!("request-support-review")));
    let items = list(request.get("checklist"))?.iter();
    let wanted = items.filter(|item| is(item.get("ownerRole"), party.role()) && is_open(item));
    let wanted: Vec<Value> = wanted
        .map(|item| json!({ "kind": "submit-evidence", "checklistItemKey": item.get("key") }))
        .collect();
    let mut actions = if truthy(request.get("pending_offer")) {
        kinds(&["accept-offer", "decline-offer"])
    } else if !wanted.is_empty() {
        wanted
    } else if party == Party::Buyer {
        kinds(&["escalate"])
    } else if may_ask(flow.get("allowedResponses"))? {
        kinds(&["record-response", "escalate"])
    } else {
        kinds(&["record-response"])
    };
    if is(request.get("opened_by_account_id"), account) {
        actions.extend(kinds(&["cancel"]));
    }
    Ok(actions)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_796_119_200_000;

    fn row(change: Value) -> Row {
        let mut row: Row = COLUMNS
            .map(|it| (it.to_owned(), json!(null)))
            .into_iter()
            .collect();
        let more = json!({
            "status": "open", "checklist": [], "evidence": [], "responses": [], "offers": [],
            "buyer_account_id": "acc_b", "seller_account_id": "acc_s", "opened_by_account_id": "acc_b",
        });
        for change in [more, change] {
            row.extend(change.as_object().unwrap().clone());
        }
        row
    }

    #[test]
    fn a_label_is_told_to_whom_it_concerns() {
        let seen = |change: Value, party| {
            let mut shipping = json!({
                "status": "ready-to-ship", "label_status": "ready", "cost_payer": "buyer",
                "label_document_url": "u", "postage_amount_cents": 425, "postage_currency": "USD",
                "failure_reason": null,
            });
            let changes = change.as_object().unwrap().clone();
            shipping.as_object_mut().unwrap().extend(changes);
            let row = narrowed(row(json!({ "return_shipping": shipping })), party);
            let told = [
                "label_status",
                "label_document_url",
                "postage_amount_cents",
                "postage_currency",
                "failure_reason",
            ];
            json!(told.map(|key| row["return_shipping"][key].clone()))
        };
        let (buyer, seller) = (Party::Buyer, Party::Seller);
        for (change, party, told) in [
            (json!({}), buyer, json!(["ready", "u", 425, "USD", null])),
            (
                json!({ "cost_payer": "seller" }),
                buyer,
                json!(["ready", "u", null, null, null]),
            ),
            (
                json!({ "cost_payer": "seller" }),
                seller,
                json!(["ready", null, 425, "USD", null]),
            ),
            (
                json!({ "failure_reason": "unused-label-refund-refused" }),
                buyer,
                json!(["pending", "u", 425, "USD", null]),
            ),
            (
                json!({ "failure_reason": "label-purchase-unconfirmed" }),
                buyer,
                json!(["pending", "u", 425, "USD", null]),
            ),
            (
                json!({ "failure_reason": "label-purchase-unconfirmed", "status": "requested" }),
                buyer,
                json!(["ready", "u", 425, "USD", "label-purchase-unconfirmed"]),
            ),
        ] {
            assert_eq!(seen(change.clone(), party), told, "{change} {party:?}");
        }
        let none = row(json!({ "return_shipping": null }));
        assert_eq!(narrowed(none.clone(), buyer), none);
    }

    #[test]
    fn what_support_keeps_to_itself_is_not_told() {
        let support = json!({
            "offeredByRole": "support", "offeredByAccountId": "acc_o", "decidedByRole": "buyer",
            "decidedByAccountId": "acc_b", "submittedByRole": "support", "submittedByAccountId": "acc_o",
            "evidenceType": "support-note", "resolvedByRole": "support", "resolvedByAccountId": "acc_o",
            "evidenceBasis": { "type": "operator-finding", "reference": "r" },
            "responsibilityReasonCode": "c", "status": "s", "terms": 1,
        });
        let row = row(json!({
            "pending_offer": support, "resolution": support, "offers": [support],
            "responses": [support], "evidence": [support, { "submittedByRole": "buyer" }],
            "escalated_by_role": "support", "escalation_reason": "why", "cancellation_reason": "why",
            "return_shipping": { "failure_reason": "f", "order_delivered_at": 1, "newer_request": 2, "status": "s" },
        }));
        let told = whole(&row, Party::Buyer, NOW).unwrap();
        for of in [&told["pending_offer"], &told["offers"][0]] {
            assert_eq!(of["offeredByAccountId"], json!(null));
            assert_eq!(of["decidedByAccountId"], "acc_b");
        }
        assert_eq!(told["resolution"]["resolvedByAccountId"], json!(null));
        assert_eq!(
            told["resolution"]["evidenceBasis"],
            json!({ "type": "operator-finding" })
        );
        assert_eq!(told["resolution"].get("responsibilityReasonCode"), None);
        assert_eq!(told["responses"][0]["submittedByAccountId"], json!(null));
        assert_eq!(told["evidence"], json!([{ "submittedByRole": "buyer" }]));
        assert_eq!(told["escalation_reason"], json!(null));
        assert_eq!(told["return_shipping"], json!({ "status": "s" }));
        assert_eq!(told.get("cancellation_reason"), None);
        let escalated = json!({ "escalated_by_role": "buyer", "escalation_reason": "why" });
        let told = super::told(&self::row(escalated), Party::Seller, NOW).unwrap();
        assert_eq!(told["escalation_reason"], "why");
    }

    #[test]
    fn one_acts_next_and_only_that_one_may() {
        let item = |owner: &str, required: bool, at: Value| json!({ "key": owner, "ownerRole": owner, "required": required, "satisfiedAt": at });
        let (open, done) = (json!(null), json!("t"));
        let offer = json!({ "pendingWithRole": "buyer" });
        for (change, actor, buyer, seller) in [
            (json!({}), json!("support"), json!([]), json!([])),
            (
                json!({ "status": "closed", "pending_offer": offer }),
                json!(null),
                json!([]),
                json!([]),
            ),
            (
                json!({ "status": "waiting-on-seller", "pending_offer": offer }),
                json!("buyer"),
                json!(["accept-offer", "decline-offer", "cancel"]),
                json!([]),
            ),
            (
                json!({ "status": "waiting-on-buyer", "checklist": [
                    item("support", true, open.clone()), item("buyer", false, open.clone()),
                    item("buyer", true, done), item("seller", true, open),
                ] }),
                json!("seller"),
                json!([]),
                json!(["submit-evidence"]),
            ),
            (
                json!({ "status": "waiting-on-buyer" }),
                json!("buyer"),
                json!(["escalate", "cancel"]),
                json!([]),
            ),
            (
                json!({ "status": "waiting-on-seller" }),
                json!("seller"),
                json!([]),
                json!(["record-response", "escalate"]),
            ),
            (
                json!({ "status": "waiting-on-seller", "escalated_at": "t" }),
                json!("seller"),
                json!([]),
                json!(["record-response"]),
            ),
        ] {
            let request = row(change.clone());
            for (party, account, actions) in [
                (Party::Buyer, "acc_b", buyer),
                (Party::Seller, "acc_s", seller),
            ] {
                let kind = flows::named(Some(&json!("product-damaged")))
                    .unwrap()
                    .clone();
                let flow = flow(kind, party, &request);
                assert_eq!(flow["allowedResolutions"], json!([]));
                let told = policy(&request, party, account, &flow).unwrap();
                assert_eq!(told["nextActor"], actor, "{change}");
                let kinds = told["actions"].as_array().unwrap().iter();
                let kinds: Vec<_> = kinds.map(|action| action["kind"].clone()).collect();
                assert_eq!(json!(kinds), actions, "{change} {party:?}");
            }
        }
    }
}
