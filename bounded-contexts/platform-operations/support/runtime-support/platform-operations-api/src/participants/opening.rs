//! A buyer or a seller opens a support request about an order: `prepareOpen` of `support-requests/api/runtime.ts`,
//! `open-case-claim.ts` and `OpenSupportRequest` of `domain/domain.ts`. An order has one open case at most.
//! One that comes with photos is left to the TypeScript API, which has the store they are in.

use super::{
    ACTIONS, Attempt, FAILED, Halt, History, NO_HISTORY, NO_ORDER, OTHER_HASH, OVERTAKEN, Refusal,
    UNREAD, closed, digest, ids, is_word, load, recorded, stream, text, told,
};
use crate::{
    NAME, flows,
    list::Row,
    orders::{self, NOT_FOUND, NOT_THEIRS, ORDER},
    policies::Policy,
    saying::{MOST, Maker, Stop, event, id_of},
    steps::{self, OPENED},
};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{
    Append, Expected, NewEvent, Pool, Session, StoreError, append_all, read_to_head,
};
use chase_sets_policy_documents::reads;
use chase_sets_projection_runner::{js, time};
use chase_sets_support_hold_collision_runner::{affected_lines, return_context};
use chase_sets_support_request_page_runner::{
    deadlines::{Case, cents},
    value::{list, same},
};
use http::StatusCode;
use serde_json::{Value, json};

const ACTION: [&str; 3] = ACTIONS[0];
/// `ORDER_CASE_CLAIMED_EVENT`: the event that says which case an order had opened last.
pub const CLAIMED: &str = "support.order-open-case.claimed";
const LINES: &str = "support.support-request.affected-line-items-recorded";
const HOUR: i64 = 60 * 60 * 1000;
/// `highValueReviewThresholdAmount`, in cents. Support looks at a return of so much itself.
pub const HIGH_VALUE: i64 = 25_000;

pub const DELIVERY_UNKNOWN: Refusal =
    Refusal(StatusCode::SERVICE_UNAVAILABLE, "order-delivery-unknown");
pub const NO_PHOTOS: &str = "Add the required evidence photos before opening this case.";
pub const ALREADY: &str = "A support case is already open for this order.";
pub const OTHER_CASE: &str = "Support request is already open with different evidence.";
pub const NOT_BY_YOU: &str = "This support flow cannot be opened by that role.";
pub const WHICH_LINES: &str = "Affected line items must include one or more unique line ids.";
pub const NOT_ITS_LINE: &str = "Affected line item is not part of the order.";
pub const NO_FLOW: &str = "Support flow type is not supported.";
pub const NO_SELLER_PHASE: &str =
    "This support flow has no seller-response phase; seller response hours must stay null.";

/// `listOpenSupportRequestIdsForOrder`
pub const OPEN_ONES: &str = "SELECT support_request_id
     FROM support_request_pages
     WHERE order_id = $1
       AND status NOT IN ('resolved', 'closed', 'cancelled')
     ORDER BY opened_at ASC, support_request_id ASC";

/// `getOrderDelivery`: when the last of an order's shipments was delivered, and whether the rows can miss a
/// delivery. One statement, so the rows and their state are read together.
pub const DELIVERY: &str = concat!(
    "SELECT
       (
         SELECT MAX(shipment.delivered_at)::text
         FROM support_shipment_sources AS shipment
         WHERE shipment.order_id = $1
       ) AS last_delivered_at,
       ",
    rows_incomplete!(),
    "
       OR EXISTS (
         SELECT 1
         FROM support_shipment_sources AS shipment
         JOIN event_projection_blocked_streams AS stopped
           ON stopped.stream_id = 'fulfillment.shipment-' || shipment.shipment_id
         WHERE shipment.order_id = $1
           AND stopped.projection_key = ANY($4::text[])
           AND stopped.state IN ('blocked', 'retrying')
       ) AS delivery_unknown"
);
pub const SHIPMENT_SOURCE: &str = "support-shipment-source-projection";
pub const SHIPMENT_CHECKPOINT: &str = "support-shipment-source-projection:fulfillment:v2";

/// Whether a case comes with photos, or the upload they came with.
pub fn names_photos(body: &Value) -> bool {
    let photos = body.get("intakePhotoReferences").and_then(Value::as_array);
    let upload = body.get("attachmentOperationId");
    let is_none = |id: &Value| id.is_null() || id == "";
    photos.is_some_and(|photos| !photos.is_empty()) || upload.is_some_and(|id| !is_none(id))
}

/// What a party asks for, as the hash of it was made: `canonicalParticipantRequest`.
#[derive(Debug, Eq, PartialEq)]
pub(super) struct Wish {
    pub(super) order: String,
    pub(super) flow: String,
    pub(super) lines: Option<Vec<String>>,
}

impl Wish {
    pub(super) fn of(body: &Value) -> Result<Self, Halt> {
        let known = [
            "orderId",
            "flowType",
            "affectedLineIds",
            "intakePhotoReferences",
            "attachmentOperationId",
            "photoRequired",
            "openedByRole",
            "role",
        ];
        let body = closed(body, &known)?;
        let order = text(body.get("orderId"), 128)?;
        let rest = order.strip_prefix("ord_");
        if !rest.is_some_and(|rest| is_word(rest, 1..=128)) {
            return Err(NO_ORDER.into());
        }
        let lines = ids(body.get("affectedLineIds"))?;
        ids(body.get("intakePhotoReferences"))?;
        let flow = text(body.get("flowType"), 80)?;
        if flows::named(Some(&json!(flow))).is_err() {
            return Err(Halt::Domain(NO_FLOW.into()));
        }
        Ok(Self {
            order: order.to_owned(),
            flow: flow.to_owned(),
            lines,
        })
    }

    pub(super) fn canonical(&self) -> String {
        let payload = json!({
            "orderId": self.order,
            "flowType": self.flow,
            "affectedLineIds": self.lines,
        });
        js::stringify(&json!({ "version": 1, "actionKind": ACTION[0], "payload": payload }))
    }
}

/// `POST /support-requests`
pub async fn open(db: &Pool, attempt: &Attempt, body: &Value, maker: &Maker) -> Answer {
    match opened(db, attempt, body, maker).await {
        Ok(told) => Answer::new(StatusCode::CREATED, told),
        Err(halt) => halt.answer(),
    }
}

/// `execute` of an attempt that opens a case. A connection is never held while another is asked for.
async fn opened(db: &Pool, attempt: &Attempt, body: &Value, maker: &Maker) -> Result<Value, Halt> {
    let context = &maker.context;
    let account = context.for_account_id.as_str();
    // The same attempt names the same case, on either host.
    let id = &*id_of("sup", &json!([context.tenant_id, account, attempt.id]));
    let events = load(&mut db.session().await.map_err(|_| UNREAD)?, id, account).await?;
    let history = History::of(&events, id).ok_or(NO_HISTORY)?;
    let wish = Wish::of(body)?;
    if digest(&wish.canonical()) != attempt.hash {
        return Err(OTHER_HASH.into());
    }
    if let Some(done) = history.made(ACTION[0], attempt, id, maker)? {
        return Ok(told(done, maker));
    }

    let order = rows::all(db, ORDER, &[Bind::Text(&wish.order)]).await?;
    let order = order.into_iter().next();
    let order = order.ok_or(Halt::Domain(NOT_FOUND.into()))?;
    let role = orders::role(&order, account).ok_or(Halt::Domain(NOT_THEIRS.into()))?;
    let kind = json!(wish.flow);
    if needs_photos(flows::named(Some(&kind))?, role) {
        return Err(Halt::Domain(NO_PHOTOS.into()));
    }
    // The pages also know the cases from before orders had a stream, but they follow a moment later.
    for shown in rows::all(db, OPEN_ONES, &[Bind::Text(&wish.order)]).await? {
        let shown = shown.get("support_request_id").and_then(Value::as_str);
        let shown = shown.ok_or_else(rows::unread)?;
        if shown != id && is_open(&mut db.session().await.map_err(Failed::from)?, shown).await? {
            return Err(Halt::Domain(ALREADY.into()));
        }
    }
    let has_window = !flows::named(Some(&kind))?["postDeliveryOpenWindowDays"].is_null();
    let delivered = match has_window {
        true => delivery(db, &wish.order).await?,
        false => order.get("delivered_at").cloned().unwrap_or_default(),
    };
    let lines = chosen(&order, wish.lines.as_deref())?;
    let hours = reads::in_force(db, Policy::Deadlines).await?;
    let hours = hours.map_err(|_| Halt::from(FAILED))?;
    let flow = flows::one(Some(&kind), &hours)?;

    let mut session = db.session().await.map_err(Failed::from)?;
    let claim = claim(&mut session, &wish.order, id).await?;
    if steps::is_opened(&history.case) {
        return Err(Halt::Domain(OTHER_CASE.into()));
    }
    let new = New {
        id,
        order: &order,
        flow: &flow,
        delivered: &delivered,
        lines: &lines,
        opener: account,
        role,
        at: &maker.at,
    };
    let (facts, result) = recorded(id, 0, attempt, new.facts()?, ACTION, maker);
    let of = |stream, version, events| Append {
        stream,
        expected: Expected::Version(version),
        context,
        events,
    };
    let own = stream(id);
    let mut appends = vec![of(&own, 0, &facts)];
    if !claim.events.is_empty() {
        appends.push(of(&claim.stream, claim.version, &claim.events));
    }
    match append_all(&mut session, &appends).await {
        Ok(stored) => {
            let own = stored.first().ok_or(FAILED)?;
            maker.commits.record(NAME, &own[..own.len() - 1]);
            Ok(result)
        }
        Err(StoreError::Conflict) => {
            let events = load(&mut session, id, account).await?;
            let history = History::of(&events, id).ok_or(NO_HISTORY)?;
            if let Some(done) = history.made(ACTION[0], attempt, id, maker)? {
                return Ok(told(done, maker));
            }
            // Another case of the order may have been stored first; then this one is refused for that reason.
            self::claim(&mut session, &wish.order, id).await?;
            Err(OVERTAKEN.into())
        }
        Err(_) => Err(FAILED.into()),
    }
}

/// Whether whoever opens a case of this kind has to send photos with it.
fn needs_photos(flow: &Row, role: &str) -> bool {
    let checklist = flow["checklist"].as_array().into_iter().flatten();
    let is_photo = |item: &Value| {
        let kinds = item["evidenceTypes"].as_array();
        kinds.is_some_and(|kinds| kinds.iter().any(|kind| kind == "photo"))
    };
    checklist
        .into_iter()
        .any(|item| item["required"] == true && item["ownerRole"] == role && is_photo(item))
}

/// When the order was delivered, or null. Whoever asks is told to come back while nobody can say.
async fn delivery(db: &Pool, order: &str) -> Result<Value, Halt> {
    let binds = [
        Bind::Text(order),
        Bind::Text(NAME),
        Bind::Text(SHIPMENT_SOURCE),
        Bind::Texts(&[SHIPMENT_CHECKPOINT]),
    ];
    let row = rows::all(db, DELIVERY, &binds).await?.into_iter().next();
    let mut row = row.ok_or_else(rows::unread)?;
    match row.get("delivery_unknown") {
        Some(Value::Bool(false)) => Ok(row.remove("last_delivered_at").unwrap_or_default()),
        _ => Err(DELIVERY_UNKNOWN.into()),
    }
}

/// `selectAffectedLineItems`: the lines of the order the case is about, which are all where none is named.
pub(super) fn chosen(order: &Row, asked: Option<&[String]>) -> Result<Vec<Value>, Halt> {
    let all = list(order.get("affected_line_amounts")).map_err(|_| rows::unread())?;
    let Some(asked) = asked else {
        return Ok(all.to_vec());
    };
    // Two that differ only in the space around them are the same one.
    let is_twice = |(at, id)| asked[..at].contains(id);
    if asked.is_empty() || asked.iter().enumerate().any(is_twice) {
        return Err(Halt::Domain(WHICH_LINES.into()));
    }
    let lines = asked.iter().map(|id| {
        let id = json!(id);
        let line = all.iter().find(|line| same(line.get("lineId"), Some(&id)));
        line.cloned().ok_or(Halt::Domain(NOT_ITS_LINE.into()))
    });
    lines.collect()
}

/// What makes a case the open one of its order, stored with the case or not at all.
struct Claim {
    stream: String,
    version: i64,
    /// None where the order names this case already: the same attempt, whose case is what conflicts.
    events: Vec<NewEvent>,
}

/// `claimOrderCase`
async fn claim(session: &mut Session, order: &str, id: &str) -> Result<Claim, Halt> {
    let stream = format!("support.order-open-case-{order}");
    let events = read_to_head(session, &stream, MOST).await;
    let events = events.map_err(Failed::from)?;
    let last = events.last().map(|last| &last.event);
    let holder = match last {
        None => None,
        Some(last) => {
            let holder = last.payload.get("supportRequestId").and_then(Value::as_str);
            Some(holder.filter(|_| last.kind == CLAIMED).ok_or(FAILED)?)
        }
    };
    let is_own = holder == Some(id);
    if let Some(holder) = holder.filter(|_| !is_own)
        && is_open(session, holder).await?
    {
        return Err(Halt::Domain(ALREADY.into()));
    }
    let named = json!({ "orderId": order, "supportRequestId": id });
    Ok(Claim {
        stream,
        version: last.map_or(0, |last| last.version),
        events: match is_own {
            true => Vec::new(),
            false => vec![event(CLAIMED, named)],
        },
    })
}

/// Whether a case is still open, as its own events say.
async fn is_open(session: &mut Session, id: &str) -> Result<bool, Halt> {
    let events = read_to_head(session, &stream(id), MOST).await;
    let events = events.map_err(Failed::from)?;
    let mut case = Case::new();
    for one in &events {
        steps::follow(&mut case, &one.event.kind, &one.event.payload)?;
    }
    Ok(!steps::is_over(&case))
}

/// A case as it is opened.
struct New<'a> {
    id: &'a str,
    order: &'a Row,
    /// The kind of case, with the hours in force now. A later policy changes nothing of this case.
    flow: &'a Row,
    delivered: &'a Value,
    lines: &'a [Value],
    opener: &'a str,
    role: &'a str,
    at: &'a str,
}

impl New<'_> {
    /// `OpenSupportRequest`
    fn facts(&self) -> Result<Vec<NewEvent>, Halt> {
        let Self { order, flow, .. } = self;
        let by = flow["openedBy"].as_array().into_iter().flatten();
        steps::check(by.into_iter().any(|role| role == self.role), NOT_BY_YOU)?;
        let at = millis(self.at)?;
        let days = flow["postDeliveryOpenWindowDays"].as_i64();
        let delivered = self.delivered.as_str().map(millis).transpose()?;
        if let Some((days, delivered)) = days.zip(delivered)
            && at > delivered + days * 24 * HOUR
        {
            return Err(Stop::Told(format!(
                "Order problems must be reported within {days} days of delivery. Authenticity concerns can \
                 still be reported at any time."
            ))
            .into());
        }
        let total = order.get("total_amount").and_then(Value::as_str);
        let total = total.and_then(cents).ok_or(FAILED)?;
        let is_grave = flow["flowType"] == "return-request" && total >= HIGH_VALUE;
        let status = match is_grave {
            true => json!(steps::READY),
            false => flow["initialStatus"].clone(),
        };
        let usual = flows::named(flow.get("flowType"))?;
        let is_asked = !flow["sellerResponseHours"].is_null();
        steps::check(
            !usual["sellerResponseHours"].is_null() || !is_asked,
            NO_SELLER_PHASE,
        )?;
        let due = |hours: &Value| match hours {
            Value::Null => Ok(None),
            hours => {
                let hours = hours.as_i64().ok_or(FAILED)?;
                time::iso(at + hours * HOUR).map(Some).ok_or(FAILED)
            }
        };
        let checklist = flow["checklist"].as_array().into_iter().flatten();
        let checklist = checklist.map(|item| {
            let mut item = item.clone();
            item["satisfiedAt"] = Value::Null;
            item
        });
        let context = order.get("return_context").unwrap_or(&Value::Null);
        let context = return_context(context).map_err(|_| rows::unread())?;
        let lines = affected_lines(&json!(self.lines)).map_err(|_| rows::unread())?;
        let mut facts = vec![event(
            OPENED,
            json!({
                "supportRequestId": self.id,
                "orderId": order.get("order_id"),
                "orderTotalAmount": crate::decisions::money(total),
                "buyerAccountId": order.get("buyer_account_id"),
                "sellerAccountId": order.get("seller_account_id"),
                "flowType": flow["flowType"],
                "status": status,
                "priority": flow["priority"],
                "openedByAccountId": self.opener,
                "openedByRole": self.role,
                "openedAt": self.at,
                "deliveredAt": self.delivered,
                "postDeliveryOpenWindowDays": flow["postDeliveryOpenWindowDays"],
                "sellerResponseDueAt": due(&flow["sellerResponseHours"])?,
                "supportReviewDueAt": due(&flow["supportReviewHours"])?,
                "sellerConditionAttestationDueAt": null,
                "orderReturnContext": context,
                "returnInvestigation": null,
                "checklist": checklist.collect::<Vec<_>>(),
            }),
        )];
        if !lines.is_empty() {
            let lines = json!({ "supportRequestId": self.id, "affectedLineItems": lines });
            facts.push(event(LINES, lines));
        }
        Ok(facts)
    }
}

fn millis(at: &str) -> Result<i64, Failed> {
    match time::parse(at) {
        time::Parsed::Ms(at) => Ok(at),
        _ => Err(rows::unread()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_policy_documents::reads::Policy as _;

    const NOW: &str = "2026-12-30T10:00:00.000Z";

    fn body() -> Value {
        json!({ "orderId": " ord_1 ", "flowType": "product-not-received" })
    }

    fn with(name: &str, value: Value) -> Value {
        let mut body = body();
        body[name] = value;
        body
    }

    fn order() -> Row {
        let order = json!({
            "order_id": "ord_1",
            "buyer_account_id": "acc_b",
            "seller_account_id": "acc_s",
            "total_amount": "250.00",
            "return_context": [{
                "lineId": "oli_1",
                "listingId": "lst_1",
                "itemTitle": " One ",
                "productSummary": "",
                "quantity": 2,
                "gradedCard": null,
            }],
            "affected_line_amounts": [
                { "lineId": "oli_1", "amount": "200", "currencyCode": "USD" },
                { "lineId": "oli_2", "amount": "50.00", "currencyCode": "usd" },
            ],
        });
        order.as_object().unwrap().clone()
    }

    fn facts(flow: &str, delivered: Value, role: &str) -> Result<Vec<NewEvent>, Halt> {
        let hours = Policy::Deadlines.launch();
        let order = order();
        New {
            id: "sup_1",
            order: &order,
            flow: &flows::one(Some(&json!(flow)), &hours).unwrap(),
            delivered: &delivered,
            lines: &chosen(&order, Some(&["oli_1".into()])).unwrap(),
            opener: "acc_b",
            role,
            at: NOW,
        }
        .facts()
    }

    #[test]
    fn a_case_says_what_its_hash_was_made_of() {
        let wish = Wish::of(&with("affectedLineIds", json!([" oli_1 "]))).unwrap();
        assert_eq!(
            wish.canonical(),
            r#"{"version":1,"actionKind":"open-support-request","payload":{"orderId":"ord_1","flowType":"product-not-received","affectedLineIds":["oli_1"]}}"#
        );
        let more = json!({ "photoRequired": true, "openedByRole": 7, "role": null, "intakePhotoReferences": [] });
        let mut own = body();
        for (name, value) in more.as_object().unwrap() {
            own[name] = value.clone();
        }
        assert_eq!(Wish::of(&own), Wish::of(&body()));
    }

    #[test]
    fn what_no_case_can_be_opened_with_is_refused() {
        let refused = |body: Value| Wish::of(&body).unwrap_err();
        assert_eq!(refused(with("orderId", json!("sup_1"))), NO_ORDER.into());
        assert_eq!(refused(with("orderId", json!("ord_"))), NO_ORDER.into());
        assert_eq!(refused(with("orderId", json!("ord_a b"))), NO_ORDER.into());
        assert_eq!(
            refused(with("orderId", json!(""))),
            super::super::NO_TEXT.into()
        );
        let twice = json!(["oli_1", "oli_1"]);
        assert_eq!(
            refused(with("affectedLineIds", twice)),
            super::super::NO_LIST.into()
        );
        assert_eq!(
            refused(with("more", json!(1))),
            super::super::UNKNOWN_FIELD.into()
        );
        assert_eq!(
            refused(with("flowType", json!("nothing"))),
            Halt::Domain(NO_FLOW.into())
        );
    }

    #[test]
    fn a_case_with_photos_is_left_to_the_typescript_api() {
        assert!(!names_photos(&body()));
        for (name, value, is_left) in [
            ("intakePhotoReferences", json!([]), false),
            ("intakePhotoReferences", json!("a"), false),
            ("intakePhotoReferences", json!(["a"]), true),
            ("attachmentOperationId", json!(null), false),
            ("attachmentOperationId", json!(""), false),
            ("attachmentOperationId", json!("up_1"), true),
        ] {
            assert_eq!(
                names_photos(&with(name, value.clone())),
                is_left,
                "{name} {value}"
            );
        }
    }

    #[test]
    fn only_lines_of_the_order_can_be_named() {
        let order = order();
        assert_eq!(chosen(&order, None).unwrap().len(), 2);
        for asked in [vec![], vec!["oli_1".into(), "oli_1".into()]] {
            assert_eq!(
                chosen(&order, Some(&asked)),
                Err(Halt::Domain(WHICH_LINES.into()))
            );
        }
        assert_eq!(
            chosen(&order, Some(&["oli_3".into()])),
            Err(Halt::Domain(NOT_ITS_LINE.into()))
        );
    }

    #[test]
    fn a_new_case_has_the_deadlines_of_its_kind() {
        let made = facts("product-not-received", Value::Null, "buyer").unwrap();
        let opened = &made[0].payload;
        assert_eq!(opened["status"], "waiting-on-seller");
        assert_eq!(opened["sellerResponseDueAt"], "2027-01-01T10:00:00.000Z");
        assert_eq!(opened["supportReviewDueAt"], "2026-12-31T10:00:00.000Z");
        assert_eq!(opened["checklist"][0]["satisfiedAt"], Value::Null);
        assert_eq!(opened["orderReturnContext"][0]["itemTitle"], "One");
        assert_eq!(
            opened["orderReturnContext"][0]["productSummary"],
            Value::Null
        );
        assert_eq!(
            made[1].payload["affectedLineItems"],
            json!([{ "lineId": "oli_1", "amount": "200.00", "currencyCode": "usd" }])
        );
    }

    #[test]
    fn support_looks_at_a_dear_return_itself() {
        let made = facts("return-request", Value::Null, "buyer").unwrap();
        assert_eq!(made[0].payload["status"], steps::READY);
    }

    #[test]
    fn a_case_is_opened_in_time_and_by_who_may() {
        let on = |at: &str| facts("product-not-received", json!(at), "buyer");
        assert!(on("2026-11-30 10:00:00+00").is_ok());
        let late = on("2026-11-30 09:59:59.999+00").unwrap_err();
        assert!(matches!(late, Halt::Domain(told) if told.contains("within 30 days")));
        assert_eq!(
            facts("product-not-received", Value::Null, "seller"),
            Err(Halt::Domain(NOT_BY_YOU.into()))
        );
    }

    #[test]
    fn photos_are_asked_of_who_has_them() {
        let needs =
            |flow: &str, role| needs_photos(flows::named(Some(&json!(flow))).unwrap(), role);
        assert!(needs("product-damaged", "buyer"));
        assert!(!needs("product-damaged", "seller"));
        assert!(!needs("product-not-received", "buyer"));
    }
}
