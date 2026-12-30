//! The support case facts: the mappers of `support-dispute-notifications.ts`.
//! An opened case is stored, and the facts after it that carry only its id
//! find their parties there.
use crate::commerce::{COMMERCE, OPERATIONAL, ORDER_CRITICAL, linked, version};
use crate::copy::t;
use crate::message::{Message, object, text, web};
use crate::value::{Js, Stop, data, link, member, reference, truthy};
use crate::{
    CASE_CANCELLED, CASE_ESCALATED, CASE_OFFER_DECLINED, CASE_OPENED, CASE_REMINDER, CASE_RESOLVED,
    CASE_RESPONSE, CASE_RETURN_DECIDED, CASE_RETURN_DELIVERED, CASE_RETURN_DISPUTED,
    CASE_RETURN_REFUNDED,
};
use chase_sets_projection_runner::Fact;
use serde_json::{Map, Value};

/// `createPostgresSupportCaseDirectory`'s write of an opened case.
pub const RECORD_CASE_SQL: &str = r#"INSERT INTO notification_support_cases (
           support_request_id,
           order_id,
           buyer_account_id,
           seller_account_id,
           flow_type,
           seller_response_due_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (support_request_id) DO UPDATE
         SET order_id = EXCLUDED.order_id,
             buyer_account_id = EXCLUDED.buyer_account_id,
             seller_account_id = EXCLUDED.seller_account_id,
             flow_type = EXCLUDED.flow_type,
             seller_response_due_at = EXCLUDED.seller_response_due_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE notification_support_cases.last_stream_version < EXCLUDED.last_stream_version"#;

/// Its read of the case a later fact names.
pub const CASE_SQL: &str = r#"SELECT support_request_id, order_id, buyer_account_id, seller_account_id, flow_type, seller_response_due_at
         FROM notification_support_cases
         WHERE support_request_id = $1
         LIMIT 1"#;

const COPY: &str = "notifications.intents.supportDispute.";
const ID: &str = "supportRequestId";

/// The case a message is about, from a fact that carries its parties or from
/// the stored row.
#[derive(Debug, PartialEq)]
pub struct Case {
    pub id: Js,
    pub order: Js,
    pub buyer: Js,
    pub seller: Js,
}

impl Case {
    fn of(data: &Map<String, Value>) -> Result<Self, Stop> {
        let id = linked(data.get(ID), ID)?;
        case_link(&id)?;
        Ok(Self {
            id,
            order: Js::read(data.get("orderId"), "orderId")?,
            buyer: Js::read(data.get("buyerAccountId"), "buyerAccountId")?,
            seller: Js::read(data.get("sellerAccountId"), "sellerAccountId")?,
        })
    }

    /// `accountForRole`: anyone but the buyer is the seller.
    fn party(&self, role: Option<&Value>) -> &Js {
        if is(role, "buyer") {
            &self.buyer
        } else {
            &self.seller
        }
    }

    fn both(&self) -> [&Js; 2] {
        [&self.buyer, &self.seller]
    }
}

/// What a kind of case message says, beside the case itself.
struct Copy<'a> {
    message_type: &'static str,
    critical: bool,
    title: &'static str,
    body: String,
    template_id: &'static str,
    /// The template data between the case's references and its link.
    rest: &'a [(&'static str, Option<String>)],
    /// The key's stage, then what tells this fact from another of its stage.
    stage: &'static str,
    subject: Option<String>,
}

/// `caseWebNotification`.
fn notify(case: &Case, account: &Js, copy: &Copy<'_>) -> Result<Message, Stop> {
    let href = case_link(&case.id)?;
    let order = reference(&case.order);
    let mut fields = vec![
        ("supportReference", reference(&case.id).json()),
        ("orderReference", order.json()),
    ];
    fields.extend_from_slice(copy.rest);
    fields.push(("actionHref", Some(text(&href))));
    let subject = copy.subject.as_ref().map(|s| format!("{s}:"));
    let (criticality, category) = if copy.critical {
        (COMMERCE, ORDER_CRITICAL)
    } else {
        (OPERATIONAL, OPERATIONAL)
    };
    Ok(Message {
        message_type: copy.message_type,
        criticality,
        category: Some(category),
        recipient: account.clone(),
        title: say(copy.title, &[("orderReference", &order)]),
        body: copy.body.clone(),
        template_id: copy.template_id,
        template_version: version(),
        template_data: object(&fields),
        channels: vec![web(account, Some(&href))],
        key: format!(
            "notifications:support:{}:{}:{}{}",
            copy.stage,
            case.id.render(),
            subject.unwrap_or_default(),
            account.render()
        ),
        href: Some(href),
        actor: account.clone(),
    })
}

/// An opened case's row, then its messages: the seller's, then the buyer's.
pub fn opened(row: &Fact) -> Result<([Option<String>; 7], [Message; 2]), Stop> {
    let data = data(row)?;
    let case = Case::of(data)?;
    let flow = Js::read(data.get("flowType"), "flowType")?;
    let due = Js::read(data.get("sellerResponseDueAt"), "sellerResponseDueAt")?;
    let stored = [
        case.id.bind(),
        case.order.bind(),
        case.buyer.bind(),
        case.seller.bind(),
        flow.bind(),
        due.bind(),
        Some(row.version.to_string()),
    ];
    let seller = Copy {
        message_type: CASE_OPENED,
        critical: true,
        title: "openedSeller.title",
        body: say("openedSeller.body", &[("deadline", &deadline(&due))]),
        template_id: "support_dispute_opened_seller",
        rest: &[("flowType", flow.json()), ("deadline", due.json())],
        stage: "opened",
        subject: None,
    };
    let to_seller = notify(&case, &case.seller, &seller)?;
    let buyer = Copy {
        message_type: CASE_OPENED,
        critical: false,
        title: "openedBuyer.title",
        body: say("openedBuyer.body", &[]),
        template_id: "support_dispute_opened_buyer",
        rest: &[("flowType", flow.json())],
        stage: "opened",
        subject: None,
    };
    let to_buyer = notify(&case, &case.buyer, &buyer)?;
    Ok((stored, [to_seller, to_buyer]))
}

/// A resolved case's messages, from the parties its fact carries.
pub fn resolved(row: &Fact) -> Result<Vec<Message>, Stop> {
    let data = data(row)?;
    let resolution = |name| member(data.get("resolution"), name, "resolution");
    let kind = resolution("resolutionType")?;
    let basis = member(resolution("evidenceBasis")?, "type", "evidenceBasis")?;
    let case = Case::of(data)?;
    let kind = Js::read(kind, "resolutionType")?;
    let refund = Js::read(resolution("refundAmount")?, "refundAmount")?;
    let resolved_at = Js::read(resolution("resolvedAt")?, "resolvedAt")?;
    let basis = Js::read(basis, "evidenceBasis")?;
    let outcome = Js::text(say(&format!("resolution.{}", kind.render()), &[]));
    let body = match basis.as_str() {
        Some("operator-finding") => "resolved.body.adjudicated",
        Some("party-accepted-resolution") => "resolved.body.agreement",
        Some("deterministic-policy") => "resolved.body.automated",
        _ => "resolved.body.generic",
    };
    let binding = Js::bool(basis.as_str() == Some("operator-finding"));
    let copy = Copy {
        message_type: CASE_RESOLVED,
        critical: true,
        title: "resolved.title",
        body: say(body, &[("outcome", &outcome)]),
        template_id: "support_dispute_resolved",
        rest: &[
            ("resolutionType", kind.json()),
            ("refundAmount", refund.json()),
            ("evidenceBasis", basis.json()),
            ("binding", binding.json()),
        ],
        stage: "resolved",
        subject: Some(resolved_at.render()),
    };
    each(&case, &copy)
}

/// The id a later fact looks its case up by; NULL finds none.
pub fn case_id(row: &Fact) -> Result<Option<String>, Stop> {
    Ok(Js::read(data(row)?.get(ID), ID)?.bind())
}

/// The messages of a fact about a stored case.
pub fn followed(row: &Fact, case: &Case) -> Result<Vec<Message>, Stop> {
    let data = data(row)?;
    match row.kind.as_str() {
        CASE_RESPONSE => response(data, case),
        CASE_OFFER_DECLINED => offer_declined(data, case),
        CASE_REMINDER => reminder(data, case),
        CASE_ESCALATED => each(
            case,
            &Copy {
                message_type: CASE_ESCALATED,
                critical: false,
                title: "escalated.title",
                body: say("escalated.body", &[]),
                template_id: "support_dispute_escalated",
                rest: &[],
                stage: "escalated",
                subject: Some(at(data, "escalatedAt")?),
            },
        ),
        CASE_CANCELLED => each(
            case,
            &Copy {
                message_type: CASE_CANCELLED,
                critical: false,
                title: "cancelled.title",
                body: say("cancelled.body", &[]),
                template_id: "support_dispute_cancelled",
                rest: &[],
                stage: "cancelled",
                subject: Some(at(data, "cancelledAt")?),
            },
        ),
        CASE_RETURN_DELIVERED => {
            let name = "returnRefundReleaseDueAt";
            let due = Js::read(data.get(name), name)?;
            let copy = Copy {
                message_type: CASE_RETURN_DELIVERED,
                critical: true,
                title: "returnDelivered.title",
                body: say("returnDelivered.body", &[("deadline", &deadline(&due))]),
                template_id: "support_dispute_return_delivered",
                rest: &[("deadline", due.json())],
                stage: "return-delivered",
                subject: Some(at(data, "deliveredAt")?),
            };
            Ok(vec![notify(case, &case.seller, &copy)?])
        }
        CASE_RETURN_DISPUTED => {
            let copy = Copy {
                message_type: CASE_RETURN_DISPUTED,
                critical: false,
                title: "returnDisputed.title",
                body: say("returnDisputed.body", &[]),
                template_id: "support_dispute_return_disputed",
                rest: &[],
                stage: "return-disputed",
                subject: Some(at(data, "disputedAt")?),
            };
            Ok(vec![notify(case, &case.buyer, &copy)?])
        }
        CASE_RETURN_DECIDED => return_decided(data, case),
        CASE_RETURN_REFUNDED => {
            let copy = Copy {
                message_type: CASE_RETURN_REFUNDED,
                critical: true,
                title: "returnRefundReleased.title",
                body: say("returnRefundReleased.body", &[]),
                template_id: "support_dispute_return_refund_released",
                rest: &[],
                stage: "return-refund-released",
                subject: Some(at(data, "releasedAt")?),
            };
            Ok(vec![notify(case, &case.buyer, &copy)?])
        }
        _ => Ok(Vec::new()),
    }
}

/// An offer goes to whoever must answer it, a plain response to the other
/// party. Neither tells anyone when that is support.
fn response(data: &Map<String, Value>, case: &Case) -> Result<Vec<Message>, Stop> {
    let offer = data.get("offer");
    let of = |name| offer.and_then(|offer| offer.get(name));
    let kind = || Js::read(of("resolutionType"), "resolutionType");
    let (account, title, body, template_id, subject);
    if truthy(offer) {
        let role = of("pendingWithRole");
        if is(role, "support") {
            return Ok(Vec::new());
        }
        let by = Js::read(of("offeredByRole"), "offeredByRole")?;
        let by = Js::text(say(&format!("party.{}", by.render()), &[]));
        let offered = Js::text(say(&format!("resolution.{}", kind()?.render()), &[]));
        account = case.party(role);
        title = "offerRecorded.title";
        body = say(
            "offerRecorded.body",
            &[("offeredBy", &by), ("resolution", &offered)],
        );
        template_id = "support_dispute_offer_recorded";
        subject = format!("offer:{}", Js::read(of("offerId"), "offerId")?.render());
    } else {
        let told = |name| member(data.get("response"), name, "response");
        let role = told("submittedByRole")?;
        account = if is(role, "buyer") {
            &case.seller
        } else if is(role, "seller") {
            &case.buyer
        } else {
            return Ok(Vec::new());
        };
        title = "responseRecorded.title";
        body = say("responseRecorded.body", &[]);
        template_id = "support_dispute_response_recorded";
        let id = Js::read(told("responseId")?, "responseId")?;
        subject = format!("response:{}", id.render());
    }
    // `offer !== null`: an absent offer counts as one.
    let has_offer = Js::bool(!matches!(offer, Some(Value::Null)));
    let refund = Js::read(of("refundAmount"), "refundAmount")?.or(Js::NULL);
    let copy = Copy {
        message_type: CASE_RESPONSE,
        critical: true,
        title,
        body,
        template_id,
        rest: &[
            ("hasOffer", has_offer.json()),
            ("resolutionType", kind()?.or(Js::NULL).json()),
            ("refundAmount", refund.json()),
        ],
        stage: "response",
        subject: Some(subject),
    };
    Ok(vec![notify(case, account, &copy)?])
}

/// The party who made the offer learns the case goes on, unless support did.
fn offer_declined(data: &Map<String, Value>, case: &Case) -> Result<Vec<Message>, Stop> {
    let offer = |name| member(data.get("offer"), name, "offer");
    let role = offer("offeredByRole")?;
    if is(role, "support") {
        return Ok(Vec::new());
    }
    let kind = Js::read(offer("resolutionType")?, "resolutionType")?;
    let id = Js::read(offer("offerId")?, "offerId")?;
    let copy = Copy {
        message_type: CASE_OFFER_DECLINED,
        critical: false,
        title: "offerDeclined.title",
        body: say("offerDeclined.body", &[]),
        template_id: "support_dispute_offer_declined",
        rest: &[("resolutionType", kind.json())],
        stage: "offer-declined",
        subject: Some(id.render()),
    };
    Ok(vec![notify(case, case.party(role), &copy)?])
}

/// The party whose response is due. A fact without a `deadlineOutcome` is an
/// older one, told apart by the time it was sent.
fn reminder(data: &Map<String, Value>, case: &Case) -> Result<Vec<Message>, Stop> {
    let role = data.get("actingRole");
    if is(role, "support") {
        return Ok(Vec::new());
    }
    let outcome = data.get("deadlineOutcome");
    let of = |name| outcome.and_then(|outcome| outcome.get(name));
    let due = Js::read(data.get("dueAt"), "dueAt")?;
    let due_label = deadline(&due);
    let (body, subject) = if truthy(outcome) {
        let label = if is(of("type"), "support-review") {
            say("responseReminder.outcome.supportReview", &[])
        } else {
            let kind = Js::read(of("resolutionType"), "resolutionType")?.render();
            say(&format!("responseReminder.outcome.{kind}"), &[])
        };
        let values = [("deadline", &due_label), ("outcome", &Js::text(label))];
        (say("responseReminder.body", &values), due.render())
    } else {
        (
            say("responseReminder.legacyBody", &[("deadline", &due_label)]),
            at(data, "remindedAt")?,
        )
    };
    let outcome_type = Js::read(of("type"), "deadlineOutcome")?.or(Js::NULL);
    let kind = if outcome_type.as_str() == Some("automatic-resolution") {
        Js::read(of("resolutionType"), "resolutionType")?
    } else {
        Js::NULL
    };
    let copy = Copy {
        message_type: CASE_REMINDER,
        critical: true,
        title: "responseReminder.title",
        body,
        template_id: "support_dispute_response_reminder",
        rest: &[
            ("deadline", due.json()),
            ("deadlineOutcomeType", outcome_type.json()),
            ("resolutionType", kind.json()),
        ],
        stage: "response-reminder",
        subject: Some(subject),
    };
    Ok(vec![notify(case, case.party(role), &copy)?])
}

/// What support decided on a disputed return, the seller first. The buyer hears
/// of a full refund when it is released, and nobody of an outcome not known here.
fn return_decided(data: &Map<String, Value>, case: &Case) -> Result<Vec<Message>, Stop> {
    let outcome = data.get("outcome").and_then(Value::as_str);
    let (outcome, told) = match outcome {
        Some("full") => ("full", &["seller"][..]),
        Some("part") => ("part", &["seller", "buyer"][..]),
        Some("none") => ("none", &["seller", "buyer"][..]),
        _ => return Ok(Vec::new()),
    };
    let decided_at = at(data, "decidedAt")?;
    let to = |role: &&str| {
        let account = if *role == "buyer" {
            &case.buyer
        } else {
            &case.seller
        };
        let copy = Copy {
            message_type: CASE_RETURN_DECIDED,
            critical: true,
            title: "returnDecided.title",
            body: say(&format!("returnDecided.{outcome}.{role}.body"), &[]),
            template_id: "support_dispute_return_decided",
            rest: &[("outcome", Some(text(outcome)))],
            stage: "return-decided",
            subject: Some(decided_at.clone()),
        };
        notify(case, account, &copy)
    };
    told.iter().map(to).collect()
}

/// The same message to the buyer, then the seller.
fn each(case: &Case, copy: &Copy<'_>) -> Result<Vec<Message>, Stop> {
    let to = |account| notify(case, account, copy);
    case.both().into_iter().map(to).collect()
}

fn say(key: &str, values: &[(&str, &Js)]) -> String {
    t(&format!("{COPY}{key}"), values)
}

/// `deadlineLabel`.
fn deadline(due: &Js) -> Js {
    if due.nullish() {
        Js::text(say("noDeadline", &[]))
    } else {
        due.clone()
    }
}

/// A time as a key renders it.
fn at(data: &Map<String, Value>, name: &'static str) -> Result<String, Stop> {
    Ok(Js::read(data.get(name), name)?.render())
}

fn is(value: Option<&Value>, text: &str) -> bool {
    value.and_then(Value::as_str) == Some(text)
}

fn case_link(id: &Js) -> Result<String, Stop> {
    link("/account/support/", id, ID)
}
