//! Support > Support requests (admin-web's `/support/requests`, Platform Operations'
//! `SupportOperationsPage` and `EntityDetailDrawer`): the operations queue with its status
//! tabs, filters, applied-filter chips, Escalate overdue and pages, and the selected request
//! (`requestId` in the address) in a sheet over it: its summary, the adjudication comparison, the
//! recommended action, the checklist, notes, offers, the audit trail with its photos, the full
//! case context and the other actions. Read from and written to
//! `/api/marketplace/support-requests/ops` as the signed-in staff member; every route needs
//! `support.platform.manage`, as the API's do.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /support/requests?<queue>&requestId&action&afterWrite&escalated&skipped&capped&escalationTotal` | the queue, with the request's sheet |
//! | `POST /support/requests?<queue>` | Escalate overdue, then the queue with its counts |
//! | `GET /support/requests/{id}?<queue>` | the queue with the request's sheet, as admin-web redirects |
//! | `POST /support/requests/{id}?<queue>` | a case or remedy action (`intent`: note, response, escalate, resolve, close, cancel, and the remedy panel's), then the sheet; a remedy preview is the sheet with it |
//! | `GET /support/requests/{id}/attachments/{attachment}` | an evidence photo, relayed from the API |
//!
//! The remedy panel draws what the ops read offers (`remedy_offer`): the active policy's choices,
//! the remedy currency, and each action the request takes now with its idempotency key and whether
//! this staff member may take it.
use std::time::SystemTime;

use corten::{
    Relay,
    form::DrawZone,
    http::{Body, HeaderMap, HeaderName, HeaderValue, StatusCode},
    prelude::*,
};
use jiff::tz::TimeZone;
use platform::receipt::Receipt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::views;
use crate::{
    api::{ApiError, Caller as ApiCaller, Method, segment},
    app::{Shared, read_failed, sign_in},
    auth::{Staff, SupportPlatformManage, Viewer},
    text::{Pilot, Sup},
};

const CONTEXT: &str = "platform-operations";
const BASE: &str = "/api/marketplace/support-requests";
const DEFAULT_LIMIT: u32 = 50;
const MAX_LIMIT: u32 = 250;

#[corten::routes(state = crate::app::Shared, area = crate::support::requests::url::Requests, caller = crate::auth::Staff<crate::auth::SupportPlatformManage>)]
pub mod url {
    use corten::{Fields, Route};
    use serde::Deserialize;

    /// The queue's filters and page, as admin-web names them.
    #[derive(Clone, Debug, Default, Fields, Route)]
    #[serde(rename_all = "camelCase")]
    #[route(query)]
    pub struct Queue {
        pub status: Option<String>,
        pub priority: Option<String>,
        pub search: Option<String>,
        pub flow_type: Option<String>,
        pub contested: Option<String>,
        pub overdue: Option<String>,
        pub limit: Option<String>,
        pub offset: Option<String>,
    }

    /// The selected request, what was just done to it, and Escalate overdue's counts.
    #[derive(Clone, Debug, Default, Deserialize, Route)]
    #[serde(rename_all = "camelCase")]
    #[route(query)]
    pub struct Notice {
        pub request_id: Option<String>,
        pub action: Option<String>,
        /// The write's receipt, named as on every pilot screen.
        #[serde(rename = "afterWrite")]
        pub after_write: Option<String>,
        pub escalated: Option<String>,
        pub skipped: Option<String>,
        pub capped: Option<String>,
        pub escalation_total: Option<String>,
    }

    /// The queue; a `POST` is Escalate overdue.
    #[derive(Clone, Debug, Default)]
    #[route("/support/requests", get = queue, post = escalate_overdue)]
    pub struct Requests {
        #[route(query)]
        pub queue: Queue,
        #[route(query)]
        pub notice: Notice,
    }

    /// A request: its sheet over the queue; a `POST` is a case action.
    #[route("/support/requests/{id}", get = request, post = act)]
    pub struct Request<'a> {
        pub id: &'a str,
        #[route(query)]
        pub queue: Queue,
    }

    /// An evidence photo of a request.
    #[route("/support/requests/{id}/attachments/{attachment}", get = attachment)]
    pub struct Attachment<'a> {
        pub id: &'a str,
        pub attachment: &'a str,
    }
}

/// The area: its routes, its stylesheet and the sheet's script.
pub fn area(area: Area<url::Requests>, shared: Shared) -> Area<url::Requests> {
    url::area(area, shared).components(views::REQUESTS)
}

/// The pilot's own address for an admin-web Support requests path (the queue, or a request's sheet
/// by `requestId`), which keeps admin-web's query; else `None`.
pub fn serves(path: &str) -> Option<String> {
    let rest = path.strip_prefix("/support/requests")?;
    (rest.is_empty() || rest.starts_with('?')).then(|| path.to_owned())
}

/// The status tabs, in admin-web's order (`all` is the API's default queue).
pub const STATUSES: [&str; 9] = [
    "all",
    "unresolved",
    "open",
    "waiting-on-buyer",
    "waiting-on-seller",
    "ready-for-support",
    "resolved",
    "closed",
    "cancelled",
];
pub const PRIORITIES: [&str; 3] = ["all", "normal", "urgent"];
/// The flows, in admin-web's order: the issue type filter's values when the flows cannot be read.
pub const FLOW_TYPES: [&str; 12] = [
    "product-not-received",
    "product-not-as-described",
    "product-damaged",
    "wrong-product-received",
    "missing-products",
    "authenticity-concern",
    "return-request",
    "buyer-cancel-request",
    "seller-cannot-fulfill",
    "refund-status",
    "shipping-label-or-tracking",
    "payment-problem",
];
/// A support response's types (admin-web's `responseTypeItems`).
pub const RESPONSE_TYPES: [&str; 9] = [
    "request-support-review",
    "provide-tracking",
    "accept-return",
    "offer-partial-refund",
    "offer-replacement",
    "issue-refund",
    "challenge-with-evidence",
    "confirm-cancellation",
    "confirm-cannot-fulfill",
];
/// The resolutions, in admin-web's order; a request offers those its flow allows.
pub const RESOLUTIONS: [&str; 7] =
    ["support-reviewed", "full-refund", "partial-refund", "return-for-refund", "replacement", "cancel-order", "no-action"];

/// A buyer remedy's kinds, funding allocations and return directives, as admin-web offers them.
pub const REMEDY_KINDS: [&str; 2] = ["full-refund", "partial-refund"];
pub const FUNDING_KINDS: [&str; 3] = ["platform-funded", "split", "seller-funded"];
pub const RETURN_DIRECTIVES: [&str; 3] = ["no-return", "return-to-seller", "return-to-platform"];
/// What the remedy workflow offers on a request (`SupportRemedyOffer`), as the ops read answers it
/// for the signed-in staff member.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default, rename_all = "camelCase")]
pub struct RemedyOffer {
    pub policy_version: String,
    pub choices: RemedyChoices,
    pub currency_code: String,
    pub propose: Option<ActionOffer>,
    pub approve: Option<ActionOffer>,
    pub correct: Option<ActionOffer>,
    pub effects: Vec<EffectOffer>,
}

/// The choices the active platform remedy policy allows.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default, rename_all = "camelCase")]
pub struct RemedyChoices {
    pub refund_triggers: Vec<String>,
    pub eligible_reason_codes: Vec<String>,
    pub return_exception_reason_codes: Vec<String>,
    pub escalation_reason_codes: Vec<String>,
    pub split_funding_allowed: bool,
}

/// An action the request takes now: the key its command expects, and whether this staff member may
/// take it.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default, rename_all = "camelCase")]
pub struct ActionOffer {
    pub idempotency_key: String,
    pub allowed: bool,
}

/// The recovery an execution effect takes now.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default)]
pub struct EffectOffer {
    pub effect: String,
    pub retry: Option<ActionOffer>,
    pub waive: Option<ActionOffer>,
    pub release: Option<ActionOffer>,
}

impl RemedyOffer {
    /// The funding allocations the policy allows, in admin-web's order.
    pub fn funding_kinds(&self) -> Vec<&'static str> {
        FUNDING_KINDS.into_iter().filter(|kind| *kind != "split" || self.choices.split_funding_allowed).collect()
    }

    /// The recovery offered for an effect, if any.
    pub fn effect(&self, effect: &str) -> Option<&EffectOffer> {
        self.effects.iter().find(|offer| offer.effect == effect)
    }
}

/// The queue as it was asked for: each filter a value admin-web offers, else all; the page.
#[derive(Clone, Debug, Serialize, ToJson)]
pub struct Filters {
    pub status: String,
    pub priority: String,
    pub search: String,
    pub flow_type: String,
    pub contested: bool,
    pub overdue: bool,
    pub limit: u32,
    pub offset: u32,
}

impl Filters {
    fn read(queue: &url::Queue) -> Self {
        let one = |value: &Option<String>, known: &[&str]| {
            value.as_deref().map(str::trim).filter(|v| known.contains(v)).unwrap_or("all").to_owned()
        };
        let number = |value: &Option<String>| value.as_deref().and_then(|v| v.trim().parse::<u32>().ok());
        Filters {
            status: one(&queue.status, &STATUSES),
            priority: one(&queue.priority, &PRIORITIES),
            search: queue.search.as_deref().unwrap_or_default().trim().to_owned(),
            flow_type: one(&queue.flow_type, &FLOW_TYPES),
            contested: queue.contested.as_deref() == Some("true"),
            overdue: queue.overdue.as_deref() == Some("true"),
            limit: number(&queue.limit).filter(|l| *l > 0).unwrap_or(DEFAULT_LIMIT).min(MAX_LIMIT),
            offset: number(&queue.offset).unwrap_or(0),
        }
    }

    /// This queue in an address; `status` and `offset` changed when given.
    pub fn at(&self, status: Option<&str>, offset: Option<u32>) -> url::Queue {
        let set = |value: &str| (value != "all").then(|| value.to_owned());
        let offset = offset.unwrap_or(self.offset);
        url::Queue {
            status: set(status.unwrap_or(&self.status)),
            priority: set(&self.priority),
            search: (!self.search.is_empty()).then(|| self.search.clone()),
            flow_type: set(&self.flow_type),
            contested: self.contested.then(|| "true".to_owned()),
            overdue: self.overdue.then(|| "true".to_owned()),
            limit: (self.limit != DEFAULT_LIMIT || offset > 0).then(|| self.limit.to_string()),
            offset: (offset > 0).then(|| offset.to_string()),
        }
    }

    /// The API's query, as admin-web sends it.
    fn query(&self) -> String {
        let mut parts = vec![format!("limit={}", self.limit), format!("offset={}", self.offset)];
        for (key, value) in [("status", &self.status), ("priority", &self.priority)] {
            if value != "all" {
                parts.push(format!("{key}={}", segment(value)));
            }
        }
        if !self.search.is_empty() {
            parts.push(format!("search={}", segment(&self.search)));
        }
        if self.flow_type != "all" {
            parts.push(format!("flowType={}", segment(&self.flow_type)));
        }
        if self.contested {
            parts.push("contested=true".to_owned());
        }
        if self.overdue {
            parts.push("overdue=true".to_owned());
        }
        parts.join("&")
    }
}

/// A checklist requirement.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Requirement {
    pub key: String,
    pub label: String,
    pub required: bool,
    #[serde(default)]
    pub satisfied_at: Option<String>,
}

/// A queued request (`SupportRequestListRow`), as far as the queue shows it.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Row {
    pub support_request_id: String,
    #[serde(default)]
    pub display_reference: Option<String>,
    pub order_id: String,
    pub flow_type: String,
    pub status: String,
    pub priority: String,
    #[serde(default)]
    pub seller_response_due_at: Option<String>,
    #[serde(default)]
    pub support_review_due_at: Option<String>,
    #[serde(default)]
    pub seller_condition_attestation_due_at: Option<String>,
    #[serde(default)]
    pub checklist: Vec<Requirement>,
    #[serde(default)]
    pub contested: Option<bool>,
    /// The operator policy the ops reads work out (the list's carries only the deadline).
    #[serde(default, rename = "operatorPolicy")]
    pub operator_policy: Policy,
}

/// A request's operator policy (`SupportOperatorPolicy`): its earliest deadline, the action to
/// recommend, the responsibility reasons an operator may choose, and the refund ceiling and prefill.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    #[serde(default)]
    pub deadline_at: Option<String>,
    #[serde(default)]
    pub recommended_action: Option<String>,
    #[serde(default)]
    pub responsibility_reasons: Vec<Reason>,
    #[serde(default)]
    pub refund_cap: Option<String>,
    #[serde(default)]
    pub refund_prefill: Option<String>,
}

/// A responsibility reason an operator may choose (`SupportResponsibilityReasonDefinition`).
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Reason {
    pub code: String,
    pub responsibility: String,
    pub operator_label: String,
}

impl Row {
    /// What the request is called: its display reference, else its id.
    pub fn reference(&self) -> &str {
        self.display_reference.as_deref().filter(|r| !r.is_empty()).unwrap_or(&self.support_request_id)
    }

    /// Whether the case is over.
    pub fn terminal(&self) -> bool {
        matches!(self.status.as_str(), "resolved" | "closed" | "cancelled")
    }

    /// The earliest deadline, as the ops reads answer it. A case that is over has none, though the
    /// reads keep the last one it had.
    pub fn next_deadline(&self) -> Option<&str> {
        self.operator_policy.deadline_at.as_deref().filter(|_| !self.terminal())
    }

    /// The required checklist items, and how many are satisfied.
    pub fn checklist_counts(&self) -> (usize, usize) {
        let required: Vec<_> = self.checklist.iter().filter(|item| item.required).collect();
        (required.iter().filter(|item| item.satisfied_at.is_some()).count(), required.len())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Queue {
    pub items: Vec<Row>,
    pub total: u64,
    pub count: u64,
}

/// Evidence or a note a party or support submitted.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    pub evidence_id: String,
    pub submitted_by_role: String,
    pub evidence_type: String,
    pub summary: String,
    pub submitted_at: String,
    #[serde(default)]
    pub attachments: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Response {
    pub response_id: String,
    pub response_type: String,
    pub submitted_by_role: String,
    pub summary: String,
    pub submitted_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    pub offer_id: String,
    pub offered_by_role: String,
    pub resolution_type: String,
    #[serde(default)]
    pub refund_amount: Option<String>,
    pub summary: String,
    pub offered_at: String,
    pub status: String,
    #[serde(default)]
    pub decided_by_role: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Resolution {
    pub summary: String,
    #[serde(default)]
    pub refund_amount: Option<String>,
    #[serde(default)]
    pub resolved_by_role: Option<String>,
    pub resolved_at: String,
}

/// The flow's facts the sheet uses.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Flow {
    #[serde(default)]
    pub allowed_resolutions: Vec<String>,
}

/// A request (`SupportRequestDetailResponse`), as far as the sheet shows it.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Detail {
    #[serde(flatten)]
    pub row: Row,
    pub buyer_account_id: String,
    pub seller_account_id: String,
    #[serde(default)]
    pub evidence: Vec<Evidence>,
    #[serde(default)]
    pub responses: Vec<Response>,
    #[serde(default)]
    pub offers: Vec<Offer>,
    #[serde(default)]
    pub pending_offer: Option<Offer>,
    #[serde(default)]
    pub resolution: Option<Resolution>,
    #[serde(default)]
    pub escalated_at: Option<String>,
    #[serde(default)]
    pub escalated_by_role: Option<String>,
    #[serde(default)]
    pub escalation_reason: Option<String>,
    #[serde(default)]
    pub order_return_context: Vec<Value>,
    #[serde(default)]
    pub affected_line_items: Vec<Value>,
    #[serde(default)]
    pub closure_eligible: bool,
    #[serde(default)]
    pub closure_blocking_reasons: Vec<String>,
    #[serde(default)]
    pub remedy: Option<Remedy>,
    #[serde(default)]
    pub remedy_approval: Option<RemedyWorkflow>,
    #[serde(default)]
    pub remedy_offer: RemedyOffer,
    #[serde(default)]
    pub return_shipping: Option<ReturnShipping>,
    #[serde(default, rename = "returnEnding")]
    pub return_ending: Option<ReturnEnding>,
    /// What the refund of a return waits for (`ReturnGate`).
    #[serde(default)]
    pub return_refund_gate_status: Option<String>,
    #[serde(default)]
    pub return_refund_release_due_at: Option<String>,
    #[serde(default)]
    pub return_condition_disputed_at: Option<String>,
    pub flow: Flow,
}

/// What the refund of a return waits for, while support can do something about it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReturnGate {
    /// The item, whose delivery the carrier normally reports.
    Delivery,
    /// The seller's time to check it.
    Inspection,
    /// Support: the seller reported a problem with it.
    Disputed,
    /// Nothing: support decided against a refund, and the item goes back to the buyer.
    Refused,
}

/// A return the refund waited for that ended without the item (`SupportOperationsReturnEnding`).
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default, rename_all = "camelCase")]
pub struct ReturnEnding {
    pub reason: String,
    pub ship_by_deadline_at: String,
    /// What the buyer is told to do.
    pub next_step: ReturnNextStep,
    /// What support can do about it.
    pub support_action: String,
}

/// The buyer's next step (`SupportReturnEndingNextStep`): its `kind` says which fields it has.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default, rename_all = "camelCase")]
pub struct ReturnNextStep {
    pub kind: String,
    pub support_request_id: Option<String>,
    pub display_reference: Option<String>,
    pub report_by: Option<String>,
}

/// A case's return shipment (`return_shipping`), as far as the sheet shows it.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default)]
pub struct ReturnShipping {
    pub failure_reason: Option<String>,
}

impl ReturnShipping {
    /// What support has to know or check about a label that stays paid for, or may.
    pub fn unsettled_label(&self, t: Sup) -> Option<&'static str> {
        match self.failure_reason.as_deref()? {
            "unused-label-refund-refused" => Some(t.ops_return_label_refund_refused()),
            "unused-label-account-changed" => Some(t.ops_return_label_account_changed()),
            "label-purchase-unconfirmed" => Some(t.ops_return_label_unconfirmed()),
            _ => None,
        }
    }
}

/// A remedy's approval workflow (`RemedyApprovalWorkflow`), as far as the panel shows it.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default, rename_all = "camelCase")]
pub struct RemedyWorkflow {
    pub terms: RemedyTerms,
    pub status: String,
    pub reservation_status: String,
    pub reservation_reason_code: Option<String>,
    pub required_approval_count: u64,
    pub approvals: Vec<Value>,
    pub audit_trail: Vec<RemedyAudit>,
}

/// The terms a remedy was proposed with.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default, rename_all = "camelCase")]
pub struct RemedyTerms {
    pub remedy_id: String,
    pub remedy: BuyerRemedy,
    pub allocation: Allocation,
    pub return_directive: String,
    pub refund_trigger: String,
    pub policy_version: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default, rename_all = "camelCase")]
pub struct BuyerRemedy {
    pub kind: String,
    pub amount: String,
    pub currency_code: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default, rename_all = "camelCase")]
pub struct Allocation {
    pub funding_kind: String,
}

/// An entry of a remedy's audit trail.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default, rename_all = "camelCase")]
pub struct RemedyAudit {
    pub action: String,
    pub actor_type: String,
    pub actor_account_id: Option<String>,
    pub reason_code: String,
    pub occurred_at: String,
    pub correlation_id: String,
}

/// An authorized remedy's execution (`RemedyExecution`): its effects.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default, rename_all = "camelCase")]
pub struct Remedy {
    pub remedy_id: String,
    pub effects: Vec<RemedyEffect>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default, rename_all = "camelCase")]
pub struct RemedyEffect {
    pub effect: String,
    pub status: String,
    pub facts: Vec<EffectFact>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default, rename_all = "camelCase")]
pub struct EffectFact {
    pub reason_code: String,
    pub occurred_at: String,
    pub idempotency_key: String,
}

impl RemedyEffect {
    pub fn latest(&self) -> Option<&EffectFact> {
        self.facts.last()
    }
}

/// What a remedy proposal would do (`PlatformRemedyProposalPreview`).
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default, rename_all = "camelCase")]
pub struct RemedyPreview {
    pub customer_outcome: String,
    pub seller_impact: String,
    pub protection_reserve_impact: String,
    pub return_label_cost_payer: String,
    pub refund_trigger: String,
    pub reservation_expires_at: Option<String>,
    pub required_approval_count: u64,
    pub requires_elevated_approval: bool,
    pub return_override_required: bool,
    pub policy_version: String,
}

/// A remedy proposal as the form holds it: the offered defaults, else what was just previewed or
/// refused.
#[derive(Clone, Debug, Default, Serialize, ToJson)]
pub struct RemedyDraft {
    pub kind: String,
    pub amount: String,
    pub currency_code: String,
    pub funding_kind: String,
    pub seller_funded_amount: String,
    pub platform_funded_amount: String,
    pub return_directive: String,
    pub refund_trigger: String,
    pub reason_code: String,
    pub return_exception_reason_code: String,
    pub rationale: String,
    pub evidence_references: String,
}

impl RemedyDraft {
    /// admin-web's defaults: the decided refund in the offered currency, platform funded, no
    /// return, and the policy's first refund trigger, reason and return exception.
    pub fn start(detail: &Detail) -> Self {
        let decided = detail.decided_refund().unwrap_or_default().to_owned();
        let offer = &detail.remedy_offer;
        let first = |codes: &[String]| codes.first().cloned().unwrap_or_default();
        RemedyDraft {
            kind: REMEDY_KINDS[0].to_owned(),
            amount: decided.clone(),
            currency_code: offer.currency_code.clone(),
            funding_kind: FUNDING_KINDS[0].to_owned(),
            seller_funded_amount: "0.00".to_owned(),
            platform_funded_amount: decided,
            return_directive: RETURN_DIRECTIVES[0].to_owned(),
            refund_trigger: first(&offer.choices.refund_triggers),
            reason_code: first(&offer.choices.eligible_reason_codes),
            return_exception_reason_code: first(&offer.choices.return_exception_reason_codes),
            rationale: String::new(),
            evidence_references: String::new(),
        }
    }
}

/// An operator's case action (admin-web's `OperatorAction`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaseAction {
    Response,
    Escalate,
    Resolve,
}

impl Detail {
    pub fn terminal(&self) -> bool {
        self.row.terminal()
    }

    /// The recommended action, as the ops read answers it: Resolve, Escalate, else Respond.
    pub fn recommended(&self) -> CaseAction {
        match self.row.operator_policy.recommended_action.as_deref() {
            Some("resolve") => CaseAction::Resolve,
            Some("escalate") => CaseAction::Escalate,
            _ => CaseAction::Response,
        }
    }

    /// Whether the sheet shows the adjudication comparison.
    pub fn adjudicating(&self) -> bool {
        !self.terminal() && (self.row.contested == Some(true) || self.row.status == "ready-for-support")
    }

    /// What the refund waits for. The case itself is usually closed by then, so its status does not say.
    pub fn return_gate(&self) -> Option<ReturnGate> {
        match self.return_refund_gate_status.as_deref()? {
            "awaiting-return-delivery" => Some(ReturnGate::Delivery),
            "awaiting-return-inspection" => Some(ReturnGate::Inspection),
            "return-condition-disputed" => Some(ReturnGate::Disputed),
            "return-refund-declined" => Some(ReturnGate::Refused),
            _ => None,
        }
    }

    /// Whether a remedy decides the refund: one that runs, or a proposed one that support can still approve
    /// (`refundWaitsForNoRemedySql`). The refund is then never sent for the return alone.
    pub fn remedy_decides(&self) -> bool {
        let proposed = |w: &RemedyWorkflow| matches!(w.status.as_str(), "reservation-pending" | "approval-pending" | "approved");
        self.remedy.is_some() || self.remedy_approval.as_ref().is_some_and(proposed)
    }

    /// Whether a proposed remedy ran out of time before anyone approved it. Its refund is then not sent for the
    /// return alone either, until support sends it. A proposal that support had sent back reads as run out too,
    /// once its time is over, but holds no refund.
    pub fn remedy_ran_out(&self) -> bool {
        let sent_back = |w: &RemedyWorkflow| w.audit_trail.iter().any(|entry| entry.action == "correction-requested");
        self.remedy.is_none() && self.remedy_approval.as_ref().is_some_and(|w| w.status == "expired" && !sent_back(w))
    }

    /// Whether the request has a remedy lifecycle to show (admin-web's condition for its panel).
    pub fn has_remedy(&self) -> bool {
        self.decided_refund().is_some() || self.remedy_approval.is_some() || self.remedy.is_some()
    }

    /// The refund the support decision recorded, which a remedy proposal starts from.
    pub fn decided_refund(&self) -> Option<&str> {
        self.resolution.as_ref().and_then(|r| r.refund_amount.as_deref()).filter(|a| !a.is_empty())
    }

    /// The resolutions the flow allows, in admin-web's order.
    pub fn resolutions(&self) -> Vec<&'static str> {
        RESOLUTIONS.into_iter().filter(|r| self.flow.allowed_resolutions.iter().any(|a| a == r)).collect()
    }

    /// The refund ceiling (the affected lines' total, which the domain enforces), as the ops read
    /// answers it.
    pub fn refund_cap(&self) -> Option<&str> {
        self.row.operator_policy.refund_cap.as_deref()
    }

    /// The responsibility reasons an operator may choose for the request's flow.
    pub fn reasons(&self) -> &[Reason] {
        &self.row.operator_policy.responsibility_reasons
    }

    /// The case's activity, newest first (admin-web's `auditItems`): kind, summary, when and photos.
    pub fn activity(&self) -> Vec<Activity<'_>> {
        let mut items: Vec<Activity<'_>> = Vec::new();
        for item in &self.evidence {
            let kind = if item.evidence_type == "support-note" { ActivityKind::Note } else { ActivityKind::Evidence };
            items.push(Activity { kind, summary: &item.summary, at: &item.submitted_at, attachments: &item.attachments });
        }
        for item in &self.responses {
            items.push(Activity {
                kind: ActivityKind::Response,
                summary: &item.summary,
                at: &item.submitted_at,
                attachments: &[],
            });
        }
        for item in &self.offers {
            items.push(Activity { kind: ActivityKind::Offer, summary: &item.summary, at: &item.offered_at, attachments: &[] });
        }
        if let Some(at) = &self.escalated_at {
            let summary = self.escalation_reason.as_deref().unwrap_or_default();
            items.push(Activity { kind: ActivityKind::Escalation, summary, at, attachments: &[] });
        }
        if let Some(resolution) = &self.resolution {
            let at = &resolution.resolved_at;
            items.push(Activity { kind: ActivityKind::Resolution, summary: &resolution.summary, at, attachments: &[] });
        }
        items.sort_by(|a, b| b.at.cmp(a.at));
        items
    }
}

#[derive(Clone, Copy, Debug)]
pub enum ActivityKind {
    Note,
    Evidence,
    Response,
    Offer,
    Escalation,
    Resolution,
}

/// An entry of the audit trail.
pub struct Activity<'a> {
    pub kind: ActivityKind,
    pub summary: &'a str,
    pub at: &'a str,
    pub attachments: &'a [String],
}

/// A flow's title, from the API's flows.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct FlowTitle {
    pub flow_type: String,
    pub title: String,
}

#[derive(Deserialize)]
struct Flows {
    items: Vec<FlowTitle>,
}

/// What Escalate overdue did.
#[derive(Clone, Debug, Serialize, ToJson)]
pub struct Escalation {
    pub escalated: u64,
    pub skipped: u64,
    pub capped: bool,
    pub total: u64,
}

/// The page: what it shows and what a data client gets.
#[derive(Serialize, ToJson)]
pub struct QueueScreen {
    pub filters: Filters,
    pub queue: Queue,
    /// That the queue could not be read (admin-web's "Support operations API unavailable").
    pub unavailable: bool,
    /// The issue types, with the API's titles when it answered them.
    pub flows: Vec<FlowTitle>,
    pub escalation: Option<Escalation>,
    /// The selected request, or why it could not be read.
    pub selected: Option<Detail>,
    pub selected_failed: bool,
    /// What was just done to it, why a case action was refused, and whether the read is behind it.
    pub action: Option<String>,
    pub refusal: Option<String>,
    pub catching_up: bool,
    /// The marketplace's origin, for an order's purchase and sale pages.
    pub marketplace: Option<String>,
    /// A proposal's preview, and the proposal as it was filled in (after a preview or a refusal).
    pub remedy_preview: Option<RemedyPreview>,
    pub remedy_draft: Option<RemedyDraft>,
    /// A refused case action, as it was filled in.
    #[serde(skip)]
    pub typed: Option<ActionForm>,
}

/// The marketplace's origin (`CHASE_SETS_MARKETPLACE_ORIGIN`), when configured.
fn marketplace() -> Option<String> {
    crate::reported::marketplace_origin().map(str::to_owned)
}

async fn queue(
    req: Req,
    Caller(staff): Caller<Staff<SupportPlatformManage>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::Requests>,
) -> HtmlResult {
    let filters = Filters::read(&route.queue);
    let notice = &route.notice;
    let number = |value: &Option<String>| value.as_deref().and_then(|v| v.parse::<u64>().ok());
    let escalation = match (number(&notice.escalated), number(&notice.skipped)) {
        (Some(escalated), Some(skipped)) => Some(Escalation {
            escalated,
            skipped,
            capped: notice.capped.as_deref() == Some("true"),
            total: number(&notice.escalation_total).unwrap_or(0),
        }),
        _ => None,
    };
    let selected = notice.request_id.as_deref().map(str::trim).filter(|id| !id.is_empty());
    let shown = Shown {
        selected,
        receipt: Receipt::from_param(notice.after_write.as_deref()),
        action: notice.action.clone(),
        escalation,
        ..Shown::default()
    };
    draw(&req, &staff.viewer, &config, &headers, filters, shown, StatusCode::OK).await
}

/// What the page shows besides the queue.
#[derive(Default)]
struct Shown<'a> {
    selected: Option<&'a str>,
    receipt: Option<Receipt>,
    action: Option<String>,
    refusal: Option<String>,
    escalation: Option<Escalation>,
    preview: Option<RemedyPreview>,
    draft: Option<RemedyDraft>,
    typed: Option<ActionForm>,
}

async fn read_detail(caller: &ApiCaller<'_>, id: &str) -> Result<Detail, ApiError> {
    caller.read(&format!("{BASE}/ops/{}", segment(id)), CONTEXT).await
}

async fn draw(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    filters: Filters,
    shown: Shown<'_>,
    status: StatusCode,
) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, shown.receipt.as_ref());
    let queue_path = format!("{BASE}/ops?{}", filters.query());
    let flows_path = format!("{BASE}/flows");
    let detail = async {
        match shown.selected {
            Some(id) => Some(read_detail(&caller, id).await),
            None => None,
        }
    };
    let (queue, flows, detail) =
        tokio::join!(caller.read::<Queue>(&queue_path, CONTEXT), caller.read::<Flows>(&flows_path, CONTEXT), detail);
    let mut catching_up = false;
    let (queue, unavailable) = match queue {
        Ok(queue) => (queue, false),
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(req),
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => return read_failed(req, error, false),
        // The write's projection is not readable yet: the queue is read without it.
        Err(error) if shown.receipt.is_some() && error.catching_up() => {
            catching_up = true;
            let plain = config.platform.caller(headers, config.proto, None);
            match plain.read::<Queue>(&queue_path, CONTEXT).await {
                Ok(queue) => (queue, false),
                Err(_) => (Queue { items: Vec::new(), total: 0, count: 0 }, true),
            }
        }
        // admin-web shows the queue empty under its "unavailable" banner.
        Err(error) => {
            tracing::warn!("the support operations queue could not be read: {error}");
            (Queue { items: Vec::new(), total: 0, count: 0 }, true)
        }
    };
    let (selected, selected_failed) = match detail {
        None => (None, false),
        Some(Ok(detail)) => (Some(detail), false),
        Some(Err(error)) if shown.receipt.is_some() && error.catching_up() => {
            catching_up = true;
            let plain = config.platform.caller(headers, config.proto, None);
            match read_detail(&plain, shown.selected.unwrap_or_default()).await {
                Ok(detail) => (Some(detail), false),
                Err(_) => (None, true),
            }
        }
        Some(Err(error)) => {
            tracing::warn!("a support request could not be read: {error}");
            (None, true)
        }
    };
    let flows = match flows {
        Ok(flows) if !flows.items.is_empty() => flows.items,
        _ => FLOW_TYPES.iter().map(|f| FlowTitle { flow_type: (*f).to_owned(), title: (*f).to_owned() }).collect(),
    };
    let screen = QueueScreen {
        filters,
        queue,
        unavailable,
        flows,
        escalation: shown.escalation,
        selected,
        selected_failed,
        action: shown.action,
        refusal: shown.refusal,
        catching_up,
        marketplace: marketplace(),
        remedy_preview: shown.preview,
        remedy_draft: shown.draft,
        typed: shown.typed,
    };
    let t: Sup = req.t();
    let title = match &screen.selected {
        Some(detail) => t.ops_detail_route_meta_title(detail.row.reference()).to_string(),
        None => t.ops_route_meta_title().to_owned(),
    };
    let view = html! { <views::RequestsPage t={t} p={req.t()} screen={&screen} now={SystemTime::now()} /> };
    req.screen_with_status(
        status,
        &screen,
        html! {
            <crate::views::Layout req={req} viewer={Some(viewer)} title={&title} head="">
                {view}
            </crate::views::Layout>
        },
    )
}

/// Escalate overdue: the API escalates up to 100 overdue requests, and the queue says how many.
async fn escalate_overdue(
    req: Req,
    Caller(staff): Caller<Staff<SupportPlatformManage>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::Requests>,
) -> HtmlResult {
    let filters = Filters::read(&route.queue);
    let caller = config.platform.caller(&headers, config.proto, None);
    let request = caller.request(Method::POST, &format!("{BASE}/ops/escalate-overdue"), CONTEXT).json(&json!({ "limit": 100 }));
    match caller.write::<Value>(request).await {
        Ok((answer, receipt)) => {
            let count = |key: &str| answer[key].as_u64().unwrap_or(0).to_string();
            let notice = url::Notice {
                after_write: receipt.map(|r| r.param()),
                escalated: Some(count("escalated")),
                skipped: Some(count("skipped")),
                capped: Some(answer["capped"].as_bool().unwrap_or(false).to_string()),
                escalation_total: Some(count("total")),
                ..url::Notice::default()
            };
            req.redirect(&url::Requests { queue: filters.at(None, None), notice })
        }
        Err(error) => match refused(&req, error) {
            Refused::Page(refusal, status) => {
                let shown = Shown { refusal: Some(refusal), ..Shown::default() };
                draw(&req, &staff.viewer, &config, &headers, filters, shown, status).await
            }
            Refused::Answer(answer) => answer,
        },
    }
}

/// admin-web's request page is its sheet over the queue.
async fn request(
    req: Req,
    Caller(_): Caller<Staff<SupportPlatformManage>>,
    Params(route): Params<url::Request<'_>>,
) -> HtmlResult {
    let filters = Filters::read(&route.queue);
    let notice = url::Notice { request_id: Some(route.id.to_string()), ..url::Notice::default() };
    req.redirect(&url::Requests { queue: filters.at(None, None), notice })
}

/// What a refused write answers: the page again with the API's message and a status, or not
/// the page (sign in, or the API failing).
enum Refused {
    Page(String, StatusCode),
    Answer(HtmlResult),
}

fn refused(req: &Req, error: ApiError) -> Refused {
    match error.status() {
        Some(StatusCode::UNAUTHORIZED) => Refused::Answer(sign_in(req)),
        Some(status) if status.is_client_error() => {
            let t: Sup = req.t();
            let message = error.refusal().unwrap_or(t.ops_detail_route_request_failed()).to_owned();
            let status = match status {
                StatusCode::CONFLICT | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND => status,
                _ => StatusCode::UNPROCESSABLE_ENTITY,
            };
            Refused::Page(message, status)
        }
        _ => Refused::Answer(Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY))),
    }
}

/// A case action's fields (admin-web's form names).
#[derive(Clone, Debug, Default, Fields)]
#[serde(default, rename_all = "camelCase")]
pub struct ActionForm {
    pub intent: String,
    pub summary: String,
    pub response_type: String,
    pub reason: String,
    pub resolution_type: String,
    pub refund_amount: String,
    pub responsibility_finding: String,
    pub evidence_basis_type: String,
    pub remedy_kind: String,
    pub remedy_amount: String,
    pub currency_code: String,
    pub funding_kind: String,
    pub seller_funded_amount: String,
    pub platform_funded_amount: String,
    pub return_directive: String,
    pub refund_trigger: String,
    pub reason_code: String,
    pub return_exception_reason_code: String,
    pub rationale: String,
    pub evidence_references: String,
    pub idempotency_key: String,
    pub remedy_id: String,
    pub effect: String,
    /// The day a returned item came back, empty for today.
    pub arrived_on: String,
}

impl ActionForm {
    /// When a returned item came back, as the API takes it: none for today, which is now, and noon on an
    /// earlier day, both in the operator's zone. A day to come, or no day, is not one.
    fn arrival(&self, now: SystemTime, zone: &TimeZone) -> Result<Option<String>, ()> {
        let typed = self.arrived_on.trim();
        if typed.is_empty() {
            return Ok(None);
        }
        let day: jiff::civil::Date = typed.parse().map_err(|_| ())?;
        let today = zone.to_datetime(jiff::Timestamp::try_from(now).map_err(|_| ())?).date();
        match day.cmp(&today) {
            std::cmp::Ordering::Less => {
                let noon = zone.to_timestamp(day.at(12, 0, 0, 0)).map_err(|_| ())?;
                Ok(Some(noon.strftime("%Y-%m-%dT%H:%M:%S.000Z").to_string()))
            }
            std::cmp::Ordering::Equal => Ok(None),
            std::cmp::Ordering::Greater => Err(()),
        }
    }

    /// A decision that names an amount and is not a partial refund. A full refund or a return has its own
    /// amount, so one typed beside it says two things.
    fn mistakes_amount(&self) -> bool {
        self.intent == "resolve" && self.resolution_type != "partial-refund" && !self.refund_amount.trim().is_empty()
    }

    /// The API call an intent makes, and the action the sheet then reports; none for an intent
    /// admin-web does not know.
    fn call(&self, id: &str, zone: &TimeZone) -> Option<(String, Value, &'static str)> {
        let at = format!("{BASE}/ops/{}", segment(id));
        Some(match self.intent.as_str() {
            "note" => (format!("{at}/evidence"), json!({ "evidenceType": "support-note", "summary": self.summary }), "note"),
            "response" => {
                (format!("{at}/responses"), json!({ "responseType": self.response_type, "summary": self.summary }), "response")
            }
            "escalate" => (format!("{at}/escalate"), json!({ "reason": self.reason }), "escalate"),
            "resolve" => {
                let (responsibility, code) =
                    self.responsibility_finding.split_once('|').unwrap_or((&self.responsibility_finding, ""));
                // admin-web's evidence basis references.
                let reference = if self.evidence_basis_type == "insufficient-evidence" {
                    "support-workbench.insufficient-evidence.v1"
                } else {
                    "support-workbench.operator-adjudication.v1"
                };
                let refund = Some(self.refund_amount.as_str()).filter(|a| !a.is_empty());
                (
                    format!("{at}/resolve"),
                    json!({
                        "resolutionType": self.resolution_type,
                        "summary": self.summary,
                        "refundAmount": refund,
                        "responsibility": responsibility,
                        "evidenceBasis": { "type": self.evidence_basis_type, "reference": reference },
                        "responsibilityReasonCode": code,
                    }),
                    "resolve",
                )
            }
            "record-return" => {
                let body =
                    self.arrival(SystemTime::now(), zone).ok()?.map_or_else(|| json!({}), |at| json!({ "deliveredAt": at }));
                (format!("{at}/return-delivery"), body, "return-recorded")
            }
            "release-return-refund" => (format!("{at}/return-refund/release"), json!({}), "return-refund-released"),
            "close" => (format!("{at}/close"), json!({}), "close"),
            "cancel" => (format!("{at}/cancel"), json!({ "reason": self.reason }), "cancel"),
            "propose-remedy" => (format!("{at}/remedy-proposals"), self.remedy_body(), "remedy-proposed"),
            "approve-remedy" => (format!("{at}/remedy-proposals/approve"), self.reasoned(), "remedy-approved"),
            "retry-remedy-effect" => {
                let body = json!({
                    "reasonCode": self.reason_code, "rationale": self.rationale, "idempotencyKey": self.idempotency_key,
                });
                (format!("{}/retry", self.effect_path(&at)), body, "remedy-retry-requested")
            }
            "waive-remedy-effect" => (format!("{}/override", self.effect_path(&at)), self.reasoned(), "remedy-effect-waived"),
            "release-remedy-refund" => {
                let body = json!({
                    "reasonCode": self.reason_code, "idempotencyKey": self.idempotency_key, "effect": "operator-release",
                });
                (format!("{at}/remedies/{}/effects", segment(&self.remedy_id)), body, "remedy-refund-released")
            }
            "request-remedy-correction" => (format!("{at}/remedy-corrections"), self.reasoned(), "remedy-correction-requested"),
            _ => return None,
        })
    }

    /// A remedy proposal's body (admin-web's `remedyBody`); the API splits the evidence references
    /// by line.
    fn remedy_body(&self) -> Value {
        let exception = Some(self.return_exception_reason_code.as_str()).filter(|c| !c.is_empty());
        json!({
            "remedy": { "kind": self.remedy_kind, "amount": self.remedy_amount, "currencyCode": self.currency_code },
            "allocation": {
                "sellerFundedAmount": self.seller_funded_amount,
                "platformFundedAmount": self.platform_funded_amount,
                "currencyCode": self.currency_code,
                "fundingKind": self.funding_kind,
            },
            "returnDirective": self.return_directive,
            "refundTrigger": self.refund_trigger,
            "reasonCode": self.reason_code,
            "returnExceptionReasonCode": exception,
            "rationale": self.rationale,
            "evidenceReferences": self.evidence_references,
            "idempotencyKey": self.idempotency_key,
        })
    }

    /// An approval's, waiver's or correction's body: the reason, rationale and evidence.
    fn reasoned(&self) -> Value {
        json!({
            "reasonCode": self.reason_code,
            "rationale": self.rationale,
            "evidenceReferences": self.evidence_references,
            "idempotencyKey": self.idempotency_key,
        })
    }

    fn effect_path(&self, at: &str) -> String {
        format!("{at}/remedies/{}/effects/{}", segment(&self.remedy_id), segment(&self.effect))
    }

    /// The proposal as it was filled in.
    fn draft(&self) -> RemedyDraft {
        RemedyDraft {
            kind: self.remedy_kind.clone(),
            amount: self.remedy_amount.clone(),
            currency_code: self.currency_code.clone(),
            funding_kind: self.funding_kind.clone(),
            seller_funded_amount: self.seller_funded_amount.clone(),
            platform_funded_amount: self.platform_funded_amount.clone(),
            return_directive: self.return_directive.clone(),
            refund_trigger: self.refund_trigger.clone(),
            reason_code: self.reason_code.clone(),
            return_exception_reason_code: self.return_exception_reason_code.clone(),
            rationale: self.rationale.clone(),
            evidence_references: self.evidence_references.clone(),
        }
    }
}

async fn act(
    req: Req,
    Caller(staff): Caller<Staff<SupportPlatformManage>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::Request<'_>>,
    Form(form): Form<ActionForm>,
) -> HtmlResult {
    let id: &str = &route.id;
    let filters = Filters::read(&route.queue);
    let back = |action: Option<&str>, after_write: Option<String>| url::Requests {
        queue: filters.at(None, None),
        notice: url::Notice {
            request_id: Some(id.to_owned()),
            action: action.map(str::to_owned),
            after_write,
            ..url::Notice::default()
        },
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    let proposing = matches!(form.intent.as_str(), "preview-remedy" | "propose-remedy");
    let draft = proposing.then(|| form.draft());
    // A preview writes nothing: the sheet again, with what the proposal would do.
    if form.intent == "preview-remedy" {
        let path = format!("{BASE}/ops/{}/remedy-proposals/preview", segment(id));
        let request = caller.request(Method::POST, &path, CONTEXT).json(&form.remedy_body());
        let shown = Shown { selected: Some(id), draft, ..Shown::default() };
        let (shown, status) = match caller.write::<RemedyPreview>(request).await {
            Ok((preview, _)) => (Shown { preview: Some(preview), ..shown }, StatusCode::OK),
            Err(error) => match refused(&req, error) {
                Refused::Page(refusal, status) => (Shown { refusal: Some(refusal), ..shown }, status),
                Refused::Answer(answer) => return answer,
            },
        };
        return draw(&req, &staff.viewer, &config, &headers, filters, shown, status).await;
    }
    let p: Pilot = req.t();
    let zone = TimeZone::get(DrawZone::from(req.zone()).name()).unwrap_or(TimeZone::UTC);
    let mistake = if form.mistakes_amount() {
        Some(p.support_decision_amount_only_partial())
    } else if form.intent == "record-return" && form.arrival(SystemTime::now(), &zone).is_err() {
        Some(p.support_return_arrived_invalid())
    } else {
        None
    };
    if let Some(mistake) = mistake {
        let refusal = Some(mistake.to_owned());
        let shown = Shown { selected: Some(id), refusal, typed: Some(form), ..Shown::default() };
        return draw(&req, &staff.viewer, &config, &headers, filters, shown, StatusCode::UNPROCESSABLE_ENTITY).await;
    }
    // admin-web does nothing for an intent it does not know.
    let Some((path, body, done)) = form.call(id, &zone) else { return req.redirect(&back(None, None)) };
    match caller.write::<Value>(caller.request(Method::POST, &path, CONTEXT).json(&body)).await {
        Ok((_, receipt)) => req.redirect(&back(Some(done), receipt.map(|r| r.param()))),
        Err(error) => match refused(&req, error) {
            Refused::Page(refusal, status) => {
                // What was filled in is kept.
                let typed = (!proposing).then_some(form);
                let shown = Shown { selected: Some(id), refusal: Some(refusal), draft, typed, ..Shown::default() };
                draw(&req, &staff.viewer, &config, &headers, filters, shown, status).await
            }
            Refused::Answer(answer) => answer,
        },
    }
}

/// An evidence photo, as the API sends it to staff.
async fn attachment(
    _req: Req,
    Caller(_): Caller<Staff<SupportPlatformManage>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::Attachment<'_>>,
) -> corten::Result<Relay> {
    let path = format!("{BASE}/{}/attachments/{}", segment(&route.id), segment(&route.attachment));
    let caller = config.platform.caller(&headers, config.proto, None);
    let res = caller
        .request(Method::GET, &path, CONTEXT)
        .send()
        .await
        .map_err(|error| corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY))?;
    match res.status().as_u16() {
        200..=299 => {}
        401 | 403 => return Err(corten::Error::status(StatusCode::FORBIDDEN)),
        404 => return Err(corten::Error::status(StatusCode::NOT_FOUND)),
        status => {
            tracing::warn!("a support attachment answered {status}");
            return Err(corten::Error::status(StatusCode::BAD_GATEWAY));
        }
    }
    let mut kept = HeaderMap::new();
    for name in ["content-type", "content-length", "cache-control", "etag"] {
        if let Some(value) = res.headers().get(name).and_then(|v| HeaderValue::from_bytes(v.as_bytes()).ok()) {
            kept.insert(HeaderName::from_static(name), value);
        }
    }
    let bytes = res.bytes().await.map_err(|error| corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY))?;
    Ok(Relay::new(StatusCode::OK, kept, Body::from(bytes)))
}

/// A private evidence photo's id, from its reference (`support-attachment:v1:{id}:{sha256}:{ext}`).
pub fn attachment_id(reference: &str) -> Option<&str> {
    let mut parts = reference.strip_prefix("support-attachment:v1:")?.split(':');
    let id = parts.next()?;
    let sha = parts.next()?;
    let ext = parts.next()?;
    let ok = id.starts_with("sea_")
        && id.len() > 4
        && id[4..].bytes().all(|b| b.is_ascii_alphanumeric())
        && sha.len() == 64
        && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && matches!(ext, "jpg" | "png" | "webp")
        && parts.next().is_none();
    ok.then_some(id)
}

/// A deadline's countdown (admin-web's `countdownParts`): whether it has passed, and how long in
/// whole minutes, hours (under two days) or days, rounded up.
pub fn countdown(due: SystemTime, now: SystemTime) -> (bool, u64, &'static str) {
    let (overdue, delta) = match due.duration_since(now) {
        Ok(left) => (false, left),
        Err(past) => (true, past.duration()),
    };
    let minutes = delta.as_millis().div_ceil(60_000).max(1) as u64;
    if minutes < 60 {
        return (overdue, minutes, if minutes == 1 { "minute" } else { "minutes" });
    }
    let hours = minutes.div_ceil(60);
    if hours < 48 {
        return (overdue, hours, if hours == 1 { "hour" } else { "hours" });
    }
    let days = hours.div_ceil(24);
    (overdue, days, if days == 1 { "day" } else { "days" })
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn a_countdown_rounds_up_to_its_largest_unit() {
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        assert_eq!(countdown(now + Duration::from_secs(30), now), (false, 1, "minute"));
        assert_eq!(countdown(now + Duration::from_secs(61 * 60), now), (false, 2, "hours"));
        assert_eq!(countdown(now - Duration::from_secs(3 * 86_400), now), (true, 3, "days"));
    }

    #[test]
    fn only_a_private_reference_has_an_attachment_id() {
        let sha = "b".repeat(64);
        assert_eq!(attachment_id(&format!("support-attachment:v1:sea_01J9:{sha}:png")), Some("sea_01J9"));
        assert_eq!(attachment_id("https://example.test/photo.png"), None);
        assert_eq!(attachment_id(&format!("support-attachment:v1:sea_01J9:{sha}:gif")), None);
    }
}
