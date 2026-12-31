//! What may become of a remedy, as the events of its request tell: `decideSupportRequest` of
//! `support-requests/domain/domain.ts` for the steps that move money, with `remedy.ts` and `remedy-approval.ts`.
//! Settlement keeps the platform's part and Payments refunds by the events of these. This host asks neither.

use crate::{
    remedy_policy::{CORRECT, OVERRIDE_RETURN, PROPOSE, RETRY, WAIVE, signed},
    remedy_terms::OTHER_AMOUNT,
    saying::{Stop, event},
    steps::{self, OPENED, check, opened, worded},
};
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_event_store::NewEvent;
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use chase_sets_support_request_page_runner::{
    self as page,
    deadlines::Case,
    remedy::{self, EFFECT_KINDS},
    value::{self, Js, NULL, is, list, member, nullish, same, set, truthy},
};
use serde_json::{Value, json};

const PROPOSED: &str = "support.support-request.remedy-proposed";
const COVERAGE: &str = "support.support-request.platform-coverage-requested.v1";
const APPROVED: &str = "support.support-request.remedy-approved";
const AUTHORIZED: &str = "support.support-request.remedy-authorized.v1";
const RETRIED: &str = "support.support-request.remedy-effect-retry-requested";
const CORRECTED: &str = "support.support-request.remedy-correction-requested";
const RECORDED: &str = "support.support-request.remedy-effect-recorded";
const WAIVED: &str = "support.support-request.remedy-effect-waived";
const RELEASED: &str = "support.support-request.refund-released.v1";
const COMPLETED: &str = "support.support-request.remedy-completed.v1";
const RETURN_RELEASED: &str = "support.support-request.return-refund-released";

pub const NO_RETURN: &str = "This case has no pending return refund for support to release.";
pub const WITH_REMEDY: &str = "The refund of this case goes with its platform remedy.";
pub const NOT_DECIDED: &str = "A remedy can only be proposed after the support decision is made.";
pub const NO_MONEY: &str = "Only a monetary support decision can propose this remedy.";
pub const HAS_REMEDY: &str = "This support request already has an authorized remedy.";
pub const OTHER_CASE: &str = "Remedy proposal belongs to another case.";
pub const OTHER_PROPOSAL: &str = "This support request already has a different remedy proposal.";
pub const RETURNED: &str = "The return refund of this case was already released.";
pub const REFUNDED: &str = "This case's refund was already sent with the decision, so it can't be paid again through a remedy.";
pub const WHY_PROPOSE: &str = "A platform remedy proposal requires a rationale.";
pub const NO_EVIDENCE: &str = "A platform remedy requires at least one evidence reference.";
pub const MUCH_EVIDENCE: &str =
    "A platform remedy supports at most 20 evidence references of 200 characters each.";
pub const WHY_KEEP: &str = "Return override requires an exception reason.";
pub const NOT_PROPOSED: &str = "A remedy must be proposed before approval.";
pub const NOT_RESERVED: &str = "Protection coverage must be reserved before approval.";
pub const RUN_OUT: &str = "Protection coverage reservation expired before approval.";
pub const ONE_EACH: &str = "Each required approval must come from a distinct operator.";
pub const NOT_THE_SAME: &str = "Dual control requires an approver distinct from the proposer.";
pub const WHICH_APPROVAL: &str = "Approval requires a structured reason.";
pub const WHY_APPROVE: &str = "Approval requires a rationale.";
pub const NO_RETRY: &str = "A remedy must be authorized before an effect can be retried.";
pub const NO_TRAIL: &str = "Remedy approval audit state is required for a retry.";
pub const OTHER_RETRY: &str = "Retry belongs to a different remedy.";
pub const NOT_RETRYABLE: &str = "Only a retryable failed effect can be retried.";
pub const WHICH_RETRY: &str = "Retry requires a structured reason.";
pub const WHY_RETRY: &str = "Retry requires a rationale.";
pub const NO_CORRECTION: &str = "A remedy must be proposed before requesting a correction.";
pub const NO_PROOF: &str = "Correction request requires evidence references.";
pub const WHICH_CORRECTION: &str = "Correction requires a structured reason.";
pub const WHY_CORRECT: &str = "Correction requires a rationale.";
pub const WHICH_RELEASE: &str = "Remedy effect reason code is required.";
pub const OTHER_EFFECT: &str = "Remedy effect belongs to a different remedy.";
pub const NOT_REQUIRED: &str = "Remedy effect is not required by the authorized policy.";
pub const NO_OVERRIDE: &str = "A remedy must be authorized before an effect can be overridden.";
pub const OTHER_OVERRIDE: &str = "Remedy override belongs to a different remedy.";
pub const EMPTY_EVIDENCE: &str = "Evidence reference cannot be empty.";
pub const NO_WAIVER_EVIDENCE: &str = "Remedy override requires an evidence reference.";
pub const WHICH_WAIVER: &str = "Remedy override requires a structured reason.";
pub const WHY_WAIVE: &str = "Remedy override requires a rationale.";

/// `financialEffectKinds`: what only the context that did it can tell.
pub const FINANCIAL: [&str; 3] = [
    "coverage-reservation",
    "refund-completion",
    "settlement-reconciliation",
];

/// `caseRefundAlreadyMade`: why a remedy could not be paid any more. Payments makes one refund for a case, with the
/// decision or with the release of a return.
pub fn refund_made(resolution: Js<'_>, gate: Js<'_>) -> Option<&'static str> {
    if ["full-refund", "partial-refund"]
        .iter()
        .any(|kind| is(resolution, kind))
    {
        Some(REFUNDED)
    } else {
        is(gate, "return-refund-released").then_some(RETURNED)
    }
}

fn known<T>(read: Result<T, page::Stop>) -> Result<T, Failed> {
    read.map_err(|stop| Failed(format!("a remedy cannot be read: {stop:?}")))
}

/// A request with its remedy whole, of which `Case` keeps only what every step needs.
pub struct Held<'a> {
    pub case: Case<'a>,
    /// `RemedyExecution`, or null.
    pub remedy: Value,
    /// The facts of effects that were not of the request's own remedy, each as it was recorded.
    deferred: Vec<&'a Value>,
}

/// What a step leaves: its events, the remedy it was about, and what there is to say of that.
#[derive(Debug, PartialEq)]
pub struct Made {
    pub events: Vec<NewEvent>,
    pub remedy: Value,
    pub status: Value,
}

pub type Making = Result<Made, Stop>;

/// Who does it, why, and by which name the step can be sent again.
#[derive(Clone, Copy, Debug)]
pub struct Act<'a> {
    pub account: &'a str,
    /// The person.
    pub user: &'a str,
    pub reason: &'a str,
    pub rationale: &'a str,
    pub evidence: &'a [String],
    pub key: &'a str,
    pub at: &'a str,
}

/// How a proposal is judged, by the policy it was made under.
#[derive(Clone, Copy, Debug)]
pub struct Demands<'a> {
    pub expires: Option<&'a str>,
    pub approvals: i64,
    pub needs_elevated: bool,
    pub is_exception: bool,
    pub exception: Option<&'a str>,
}

fn moment(text: Js<'_>) -> Result<Option<i64>, Failed> {
    match text {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => match time::parse(text) {
            Parsed::Ms(at) => Ok(Some(at)),
            Parsed::NaN | Parsed::Unknown => Err(rows::unread()),
        },
        Some(_) => Err(rows::unread()),
    }
}

/// `evidenceReferences`
fn evidence(given: &[String]) -> Result<Vec<&str>, Stop> {
    let given = given.iter().map(|one| js::trim(one));
    let given: Vec<&str> = given.filter(|one| !one.is_empty()).collect();
    check(!given.is_empty(), NO_EVIDENCE)?;
    let is_long = given.iter().any(|one| js::length(one) > 200);
    check(given.len() <= 20 && !is_long, MUCH_EVIDENCE)?;
    let mut once = Vec::new();
    for one in given {
        if !once.contains(&one) {
            once.push(one);
        }
    }
    Ok(once)
}

fn effect_named(name: &str) -> Result<&'static str, Stop> {
    let known = EFFECT_KINDS.into_iter().find(|known| *known == name);
    known.ok_or_else(|| Stop::Told(format!("Unknown remedy effect: {name}")))
}

impl<'a> Held<'a> {
    pub fn new() -> Self {
        Self {
            case: Case::new(),
            remedy: Value::Null,
            deferred: Vec::new(),
        }
    }

    /// `evolveSupportRequest`
    pub fn follow(&mut self, kind: &str, payload: &'a Value) -> Result<(), Failed> {
        steps::follow(&mut self.case, kind, payload)?;
        let of = |name: &str| payload.get(name);
        let is_own = same(self.remedy.get("remedyId"), of("remedyId"));
        match kind {
            OPENED => {
                self.remedy = Value::Null;
                self.deferred.clear();
            }
            AUTHORIZED => self.remedy = known(self.begun(payload))?,
            RECORDED if is_own => {
                self.remedy = known(remedy::apply_fact(Some(&self.remedy), of("fact")))?;
            }
            RECORDED => {
                let key = known(member(of("fact"), "idempotencyKey"))?;
                if !self.has_deferred(key) {
                    self.deferred.push(payload);
                }
            }
            WAIVED if is_own => {
                let next = remedy::apply_waiver(Some(&self.remedy), of("effect"), of("waiver"));
                self.remedy = known(next)?;
            }
            RELEASED if is_own => self.put(&[("refundReleasedAt", of("occurredAt"))]),
            COMPLETED if is_own => self.put(&[
                ("status", Some(&json!("completed"))),
                ("completedAt", of("completedAt")),
                ("refundId", of("refundId")),
            ]),
            _ => {}
        }
        Ok(())
    }

    fn put(&mut self, members: &[(&str, Js<'_>)]) {
        if let Some(remedy) = self.remedy.as_object_mut() {
            for (name, value) in members {
                set(remedy, name, *value);
            }
        }
    }

    fn has_deferred(&self, key: Js<'_>) -> bool {
        let mut deferred = self.deferred.iter();
        deferred.any(|one| same(one.get("fact").and_then(|it| it.get("idempotencyKey")), key))
    }

    /// `createRemedyExecution` with the facts that came before it.
    fn begun(&self, authorization: &Value) -> Result<Value, page::Stop> {
        let of = |name: &str| authorization.get(name);
        let mut facts = Vec::new();
        for one in &self.deferred {
            let coverage = one.get("coverageId");
            let is_covered = nullish(coverage) || same(coverage, of("coverageId"));
            if same(one.get("remedyId"), of("remedyId")) && is_covered {
                facts.push(one.get("fact"));
            }
        }
        remedy::create(Some(authorization), &facts)
    }

    fn has_remedy(&self) -> bool {
        !self.remedy.is_null()
    }

    /// The workflow of the proposal, or none.
    fn proposal(&self) -> Option<&Value> {
        Some(&self.case.approval).filter(|approval| !approval.is_null())
    }

    /// The proposal a step was about, as it is after it.
    fn made(&self, events: Vec<NewEvent>, proposal: &Value, is_begun: bool) -> Making {
        let remedy = known(remedy::workflow_remedy(Some(proposal)))?;
        let status = match is_begun {
            true => json!("remedy-in-progress"),
            false => proposal.get("status").unwrap_or(NULL).clone(),
        };
        Ok(Made {
            events,
            remedy: remedy.unwrap_or(NULL).clone(),
            status,
        })
    }

    /// `assertCaseRefundNotMade`
    fn not_refunded(&self) -> Result<(), Stop> {
        let kind = self.case.resolution.get("resolutionType");
        match refund_made(kind, Some(&json!(self.case.gate))) {
            Some(made) => Err(Stop::Refused(made)),
            None => Ok(()),
        }
    }

    /// `ReleaseReturnRefund` by support.
    pub fn release_return(&self, account: &str, at: &str) -> Making {
        opened(&self.case)?;
        let gates = ["awaiting-return-inspection", "return-condition-disputed"];
        check(gates.contains(&self.case.gate), NO_RETURN)?;
        let until = self.proposal();
        let until = moment(until.and_then(|proposal| proposal.get("reservationExpiresAt")))?;
        let now = moment(Some(&json!(at)))?;
        let has_run_out = until.is_some() && now >= until;
        // A proposal nobody can approve any more never pays anything.
        let is_over = !self.has_remedy() && has_run_out;
        check(is_over || !self.case.waits_for_remedy(), WITH_REMEDY)?;
        let payload = value::object(&[
            ("supportRequestId", self.case.id),
            ("orderId", self.case.order),
            ("releasedAt", Some(&json!(at))),
            ("releasedByAccountId", Some(&json!(account))),
            ("releasedByRole", Some(&json!("support"))),
        ]);
        Ok(Made {
            events: vec![event(RETURN_RELEASED, payload)],
            remedy: Value::Null,
            status: json!("return-refund-released"),
        })
    }

    /// `ProposeSupportRemedy`. The remedy is new, so no fact of it can have come before.
    pub fn propose(&self, terms: &Value, demands: Demands<'_>, act: Act<'_>) -> Making {
        opened(&self.case)?;
        check(self.case.status == "resolved", NOT_DECIDED)?;
        let decided = self.case.resolution.get("refundAmount");
        check(truthy(decided), NO_MONEY)?;
        check(!self.has_remedy(), HAS_REMEDY)?;
        check(
            same(terms.get("supportRequestId"), self.case.id),
            OTHER_CASE,
        )?;
        let decided = decided.and_then(Value::as_str).ok_or_else(rows::unread)?;
        let amount = terms["remedy"]["amount"].as_str().unwrap_or_default();
        check(signed(amount)? == signed(decided)?, OTHER_AMOUNT)?;
        if let Some(proposal) = self.proposal() {
            let held = known(member(proposal.get("terms"), "idempotencyKey"))?;
            check(same(held, terms.get("idempotencyKey")), OTHER_PROPOSAL)?;
            return self.made(Vec::new(), proposal, false);
        }
        self.not_refunded()?;
        let workflow = workflow(terms, demands, act)?;
        let payload = json!({ "supportRequestId": self.case.id, "workflow": workflow });
        let mut events = vec![event(PROPOSED, payload)];
        events.extend(coverage(terms).map(|payload| event(COVERAGE, payload)));
        self.made(events, &workflow, false)
    }

    /// `ApproveSupportRemedy`
    pub fn approve(&self, permission: &'static str, act: Act<'_>) -> Making {
        opened(&self.case)?;
        let proposal = self.proposal().ok_or(Stop::Refused(NOT_PROPOSED))?;
        let approvals = proposal.get("approvals");
        let key = json!(act.key);
        if known(remedy::holds(approvals, "idempotencyKey", Some(&key)))? {
            return self.made(Vec::new(), proposal, self.has_remedy());
        }
        self.not_refunded()?;
        let approval = approval(proposal, permission, act)?;
        let id = known(remedy::workflow_remedy(Some(proposal)))?;
        let payload = value::object(&[
            ("supportRequestId", self.case.id),
            ("remedyId", id),
            ("approval", Some(&approval)),
        ]);
        let mut events = vec![event(APPROVED, payload)];
        let approved = known(remedy::approve(Some(proposal), Some(&approval)))?;
        let approved = approved.ok_or_else(rows::unread)?;
        if !is(approved.get("status"), "approved") {
            return self.made(events, &approved, self.has_remedy());
        }
        check(!self.has_remedy(), HAS_REMEDY)?;
        let mut authorization = known(value::fields(approved.get("terms")))?;
        set(&mut authorization, "occurredAt", Some(&json!(act.at)));
        let authorization = Value::Object(authorization);
        let begun = known(self.begun(&authorization))?;
        events.push(event(AUTHORIZED, authorization));
        events.extend(known(followed(begun, Some(&json!(act.at)), Some(&key)))?);
        self.made(events, &approved, true)
    }

    /// `RetrySupportRemedyEffect`
    pub fn retry(&self, id: &str, effect: &str, act: Act<'_>) -> Making {
        opened(&self.case)?;
        check(self.has_remedy(), NO_RETRY)?;
        let proposal = self.proposal().ok_or(Stop::Refused(NO_TRAIL))?;
        check(is(self.remedy.get("remedyId"), id), OTHER_RETRY)?;
        let made = |events| Made {
            events,
            remedy: json!(id),
            status: json!("retry-requested"),
        };
        if self.has_done(proposal, act.key)? {
            return Ok(made(Vec::new()));
        }
        let effect = effect_named(effect)?;
        let status = self.effect(effect)?.and_then(|held| held.get("status"));
        check(is(status, "failed-retryable"), NOT_RETRYABLE)?;
        let payload = json!({
            "supportRequestId": self.case.id,
            "remedyId": id,
            "effect": effect,
            "requestedByAccountId": act.account,
            "permissionUsed": RETRY,
            "reasonCode": worded(act.reason, WHICH_RETRY)?,
            "rationale": worded(act.rationale, WHY_RETRY)?,
            "idempotencyKey": act.key,
            "requestedAt": act.at,
        });
        Ok(made(vec![event(RETRIED, payload)]))
    }

    /// `RequestSupportRemedyCorrection`
    pub fn correct(&self, act: Act<'_>) -> Making {
        opened(&self.case)?;
        let proposal = self.proposal().ok_or(Stop::Refused(NO_CORRECTION))?;
        let id = known(remedy::workflow_remedy(Some(proposal)))?;
        let made = |events| Made {
            events,
            remedy: id.unwrap_or(NULL).clone(),
            status: json!("correction-requested"),
        };
        if self.has_done(proposal, act.key)? {
            return Ok(made(Vec::new()));
        }
        let evidence = act.evidence.iter().map(|one| js::trim(one));
        let evidence: Vec<&str> = evidence.filter(|one| !one.is_empty()).collect();
        check(!evidence.is_empty(), NO_PROOF)?;
        let reason = worded(act.reason, WHICH_CORRECTION)?;
        let rationale = worded(act.rationale, WHY_CORRECT)?;
        let payload = value::object(&[
            ("supportRequestId", self.case.id),
            ("remedyId", id),
            ("requestedByAccountId", Some(&json!(act.account))),
            ("permissionUsed", Some(&json!(CORRECT))),
            ("reasonCode", Some(&json!(reason))),
            ("rationale", Some(&json!(rationale))),
            ("evidenceReferences", Some(&json!(evidence))),
            ("idempotencyKey", Some(&json!(act.key))),
            ("requestedAt", Some(&json!(act.at))),
        ]);
        Ok(made(vec![event(CORRECTED, payload)]))
    }

    /// `RecordSupportRemedyEffect` of a refund that support lets go. `act.at` is when they say they did.
    pub fn release(&self, id: &str, act: Act<'_>) -> Making {
        opened(&self.case)?;
        let effect = "operator-release";
        let key = json!(act.key);
        let fact = json!({
            "effect": effect,
            "outcome": "satisfied",
            "sourceFactType": "support.support-request.operator-release-recorded",
            "sourceFactId": act.key,
            "idempotencyKey": act.key,
            "occurredAt": act.at,
            "reasonCode": worded(act.reason, WHICH_RELEASE)?,
            "refundId": null,
            "amount": null,
            "currencyCode": null,
            "allocation": null,
        });
        let made = |events| Made {
            events,
            remedy: json!(id),
            status: json!("effect-recorded"),
        };
        let mut is_known = self.has_deferred(Some(&key));
        for held in self.effects()? {
            is_known |= known(remedy::holds(
                held.get("facts"),
                "idempotencyKey",
                Some(&key),
            ))?;
        }
        if is_known {
            return Ok(made(Vec::new()));
        }
        if self.has_remedy() {
            check(is(self.remedy.get("remedyId"), id), OTHER_EFFECT)?;
            check(self.effect(effect)?.is_some(), NOT_REQUIRED)?;
        }
        let payload = json!({
            "supportRequestId": self.case.id,
            "remedyId": id,
            "coverageId": null,
            "fact": fact,
        });
        let mut events = vec![event(RECORDED, payload)];
        if self.has_remedy() {
            let next = known(remedy::apply_fact(Some(&self.remedy), Some(&fact)))?;
            events.extend(known(followed(next, fact.get("occurredAt"), Some(&key)))?);
        }
        Ok(made(events))
    }

    /// `OverrideSupportRemedyEffect`
    pub fn waive(&self, id: &str, effect: &str, act: Act<'_>) -> Making {
        opened(&self.case)?;
        check(self.has_remedy(), NO_OVERRIDE)?;
        check(is(self.remedy.get("remedyId"), id), OTHER_OVERRIDE)?;
        let effect = effect_named(effect)?;
        if FINANCIAL.contains(&effect) {
            return Err(Stop::Told(format!(
                "The {effect} effect requires an owning-context fact and cannot be waived."
            )));
        }
        let mut evidence = Vec::new();
        for one in act.evidence {
            evidence.push(worded(one, EMPTY_EVIDENCE)?);
        }
        check(!evidence.is_empty(), NO_WAIVER_EVIDENCE)?;
        let waiver = json!({
            "idempotencyKey": act.key,
            "actorAccountId": act.account,
            "permissionUsed": WAIVE,
            "reasonCode": worded(act.reason, WHICH_WAIVER)?,
            "rationale": worded(act.rationale, WHY_WAIVE)?,
            "evidenceReferences": evidence,
            "waivedAt": act.at,
        });
        let held = self.effect(effect)?.ok_or(Stop::Refused(NOT_REQUIRED))?;
        let made = |events| Made {
            events,
            remedy: json!(id),
            status: json!("effect-waived"),
        };
        if is(held["waiver"].get("idempotencyKey"), act.key) {
            return Ok(made(Vec::new()));
        }
        let kind = json!(effect);
        let next = remedy::apply_waiver(Some(&self.remedy), Some(&kind), Some(&waiver));
        let next = known(next)?;
        let payload = json!({
            "supportRequestId": self.case.id,
            "remedyId": id,
            "effect": effect,
            "waiver": waiver,
        });
        let mut events = vec![event(WAIVED, payload)];
        let follows = followed(next, waiver.get("waivedAt"), waiver.get("idempotencyKey"));
        events.extend(known(follows)?);
        Ok(made(events))
    }

    fn effects(&self) -> Result<&[Value], Failed> {
        match self.has_remedy() {
            true => known(list(self.remedy.get("effects"))),
            false => Ok(&[]),
        }
    }

    fn effect(&self, name: &str) -> Result<Option<&Value>, Failed> {
        let mut effects = self.effects()?.iter();
        Ok(effects.find(|held| is(held.get("effect"), name)))
    }

    /// Whether the trail of the proposal has a step of this name.
    fn has_done(&self, proposal: &Value, key: &str) -> Result<bool, Failed> {
        let trail = proposal.get("auditTrail");
        known(remedy::holds(trail, "correlationId", Some(&json!(key))))
    }
}

/// `createRemedyApprovalWorkflow`
fn workflow(terms: &Value, demands: Demands<'_>, act: Act<'_>) -> Result<Value, Stop> {
    let key = act.key;
    let reason = &terms["reasonCode"];
    let is_covered = !terms["coverageId"].is_null();
    let step = |action: &str, actor: Option<&str>, reason: &Value, key: String| {
        json!({
            "action": action,
            "actorType": if actor.is_some() { "human" } else { "system" },
            "actorAccountId": actor.map(|_| act.account),
            "permissionUsed": actor,
            "reasonCode": reason,
            "rationale": null,
            "evidenceReferences": [],
            "occurredAt": act.at,
            "correlationId": key,
        })
    };
    let rationale = worded(act.rationale, WHY_PROPOSE)?;
    let evidence = evidence(act.evidence)?;
    let mut proposed = step("proposal", Some(PROPOSE), reason, key.to_owned());
    proposed["rationale"] = json!(rationale);
    proposed["evidenceReferences"] = json!(evidence);
    let mut trail = vec![proposed];
    if demands.is_exception {
        let exception = json!(worded(demands.exception.unwrap_or_default(), WHY_KEEP)?);
        let key = format!("{key}:return-override");
        let mut kept = step("return-override", Some(OVERRIDE_RETURN), &exception, key);
        // As it was sent, which the entry before it is not.
        kept["rationale"] = json!(act.rationale);
        kept["evidenceReferences"] = json!(act.evidence);
        trail.push(kept);
    }
    if is_covered {
        let key = format!("{key}:coverage-requested");
        trail.push(step("reservation-requested", None, reason, key));
    }
    Ok(json!({
        "terms": terms,
        "proposedByAccountId": act.account,
        "proposedByUserId": act.user,
        "proposalPermissionUsed": PROPOSE,
        "proposalRationale": rationale,
        "evidenceReferences": evidence,
        "proposedAt": act.at,
        "reservationExpiresAt": demands.expires,
        "reservationStatus": if is_covered { "pending" } else { "not-required" },
        "reservationReasonCode": null,
        "requiredApprovalCount": demands.approvals,
        "requiresElevatedApproval": demands.needs_elevated,
        "returnOverrideUsed": demands.is_exception,
        "returnExceptionReasonCode": demands.exception,
        "approvals": [],
        "status": if is_covered { "reservation-pending" } else { "approval-pending" },
        "correctionReasonCode": null,
        "auditTrail": trail,
    }))
}

/// `createCoverageRequestedEvent`: what Settlement keeps the platform's part by. None where it has none.
fn coverage(terms: &Value) -> Option<Value> {
    if terms["coverageId"].is_null() {
        return None;
    }
    let key = terms["idempotencyKey"].as_str().unwrap_or_default();
    Some(json!({
        "factSchemaVersion": 1,
        "supportRequestId": terms["supportRequestId"],
        "remedyId": terms["remedyId"],
        "coverageId": terms["coverageId"],
        "requestedAmount": terms["allocation"]["platformFundedAmount"],
        "currencyCode": terms["allocation"]["currencyCode"],
        "reasonCode": terms["reasonCode"],
        "idempotencyKey": format!("{key}:coverage-requested"),
        "causationId": key,
        "policyVersion": terms["policyVersion"],
        "occurredAt": terms["occurredAt"],
    }))
}

/// `RemedyOperator`: the person, and the account they act for.
#[derive(Clone, Copy, Debug)]
pub struct Operator<'a> {
    pub account: &'a str,
    pub user: &'a str,
}

/// `decidedBy`: people are compared, so one person counts once in every account they use. A record from before the
/// person was kept is compared by account, because nobody can tell which colleague it was.
pub fn decided_by(account: Js<'_>, user: Js<'_>, by: Operator<'_>) -> bool {
    match user.filter(|user| truthy(Some(user))) {
        Some(user) => is(Some(user), by.user),
        None => is(account, by.account),
    }
}

/// `createRemedyApproval`
fn approval(proposal: &Value, permission: &str, act: Act<'_>) -> Result<Value, Stop> {
    let of = |name: &str| proposal.get(name);
    let reserved = of("reservationStatus");
    check(!is(reserved, "pending"), NOT_RESERVED)?;
    if is(reserved, "rejected") {
        let reason = of("reservationReasonCode").filter(|reason| !reason.is_null());
        let reason = match reason {
            None => "unknown".to_owned(),
            reason => known(value::text(reason))?,
        };
        return Err(Stop::Told(format!(
            "Protection coverage was rejected: {reason}."
        )));
    }
    let until = of("reservationExpiresAt").filter(|until| truthy(Some(until)));
    if let Some(until) = moment(until)? {
        check(moment(Some(&json!(act.at)))? < Some(until), RUN_OUT)?;
    }
    let status = of("status");
    if !is(status, "approval-pending") {
        let status = known(value::text(status))?;
        return Err(Stop::Told(format!(
            "A remedy can only be approved while its workflow is approval-pending; this workflow is {status}."
        )));
    }
    let by_now = Operator {
        account: act.account,
        user: act.user,
    };
    for held in known(list(of("approvals")))? {
        let by = |name| known(member(Some(held), name));
        let is_theirs = decided_by(by("approvedByAccountId")?, by("approvedByUserId")?, by_now);
        check(!is_theirs, ONE_EACH)?;
    }
    let needs = of("requiredApprovalCount").and_then(Value::as_f64);
    let needs_two = needs.ok_or_else(rows::unread)? > 1.0;
    let is_own = decided_by(of("proposedByAccountId"), of("proposedByUserId"), by_now);
    check(!needs_two || !is_own, NOT_THE_SAME)?;
    Ok(json!({
        "approvedByAccountId": act.account,
        "approvedByUserId": act.user,
        "permissionUsed": permission,
        "reasonCode": worded(act.reason, WHICH_APPROVAL)?,
        "rationale": worded(act.rationale, WHY_APPROVE)?,
        "evidenceReferences": evidence(act.evidence)?,
        "idempotencyKey": act.key,
        "approvedAt": act.at,
    }))
}

/// `appendAutomaticRemedyEvents`: the refund, once nothing is left to wait for, and the end of the remedy, once
/// all of it is done.
fn followed(mut remedy: Value, at: Js<'_>, cause: Js<'_>) -> Result<Vec<NewEvent>, page::Stop> {
    let effects = list(remedy.get("effects"))?;
    let is_done = |held: &Value| {
        let status = held.get("status");
        is(status, "satisfied") || is(status, "waived")
    };
    let is_there = |name: &str| {
        let held = effects.iter().find(|held| is(held.get("effect"), name));
        held.is_none_or(is_done)
    };
    let trigger = remedy.get("refundTrigger").and_then(Value::as_str);
    let is_triggered = match trigger {
        Some("immediate") => true,
        Some("delivered") => is_there("return-delivered"),
        Some(trigger) => is_there(trigger),
        None => return Err(page::Stop::Data),
    };
    let is_whole = effects.iter().all(is_done);
    let is_reserved = is_there("coverage-reservation");
    let key = value::text(remedy.get("authorizationIdempotencyKey"))?;
    let common = |remedy: &Value, name: &str, own: &[(&str, Js<'_>)]| {
        let of = |name: &str| remedy.get(name);
        let mut members = vec![
            ("factSchemaVersion", Some(json!(1))),
            ("supportRequestId", of("supportRequestId").cloned()),
            ("remedyId", of("remedyId").cloned()),
            ("coverageId", of("coverageId").cloned()),
            ("allocation", of("allocation").cloned()),
            ("idempotencyKey", Some(json!(format!("{key}:{name}")))),
            ("causationId", cause.cloned()),
            ("policyVersion", of("policyVersion").cloned()),
            ("occurredAt", at.cloned()),
        ];
        members.extend(own.iter().map(|(name, value)| (*name, value.cloned())));
        let members = members.iter().map(|(name, value)| (*name, value.as_ref()));
        value::object(&members.collect::<Vec<_>>())
    };
    let mut events = Vec::new();
    let is_null = |remedy: &Value, name: &str| remedy.get(name) == Some(NULL);
    if is_null(&remedy, "refundReleasedAt") && is_reserved && is_triggered {
        let paid = remedy.get("remedy");
        let payload = common(
            &remedy,
            "refund-released",
            &[
                ("refundAmount", member(paid, "amount")?),
                ("currencyCode", member(paid, "currencyCode")?),
                ("refundTrigger", remedy.get("refundTrigger")),
            ],
        );
        events.push(event(RELEASED, payload));
        if let Some(remedy) = remedy.as_object_mut() {
            set(remedy, "refundReleasedAt", at);
        }
    }
    if !is_null(&remedy, "refundReleasedAt") && is_null(&remedy, "completedAt") && is_whole {
        let payload = common(
            &remedy,
            "remedy-completed",
            &[
                ("refundId", remedy.get("refundId")),
                ("returnDirective", remedy.get("returnDirective")),
                ("completedAt", at),
            ],
        );
        events.push(event(COMPLETED, payload));
    }
    Ok(events)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        remedy_policy::{APPROVE, APPROVE_ELEVATED},
        steps::NOT_OPENED,
    };

    const T0: &str = "2026-12-30T10:00:00.000Z";
    const T1: &str = "2026-12-30T11:00:00.000Z";
    const LATER: &str = "2026-12-31T10:00:00.000Z";

    type History = Vec<(&'static str, Value)>;

    fn before() -> History {
        vec![
            (
                OPENED,
                json!({
                    "supportRequestId": "sup_1",
                    "orderId": "ord_1",
                    "flowType": "product-damaged",
                    "status": "open",
                }),
            ),
            (
                crate::decisions::RESOLVED,
                json!({
                    "supportRequestId": "sup_1",
                    "flowType": "product-damaged",
                    "resolution": {
                        "resolutionType": "return-for-refund",
                        "summary": "s",
                        "refundAmount": "20.00",
                        "resolvedAt": T0,
                    },
                }),
            ),
        ]
    }

    fn after(history: &History) -> Held<'_> {
        let mut held = Held::new();
        for (kind, payload) in history {
            held.follow(kind, payload).unwrap();
        }
        held
    }

    /// Stores what a step made, and tells the types of it.
    fn add(history: &mut History, made: Making) -> Vec<&'static str> {
        let events = made.unwrap().events;
        let kinds = events.iter().map(|event| event.kind).collect();
        history.extend(events.into_iter().map(|event| (event.kind, event.payload)));
        kinds
    }

    fn told(made: Making) -> String {
        match made.unwrap_err() {
            Stop::Refused(message) => message.into(),
            Stop::Told(message) => message,
            other => panic!("{other:?}"),
        }
    }

    fn terms(coverage: Option<&str>, trigger: &str) -> Value {
        let (seller, platform, funding) = match coverage {
            Some(_) => ("7.50", "12.50", "split"),
            None => ("20.00", "0.00", "seller-funded"),
        };
        json!({
            "factSchemaVersion": 1,
            "supportRequestId": "sup_1",
            "remedyId": "rmd_1",
            "idempotencyKey": "p:acc_1",
            "causationId": null,
            "policyVersion": "v",
            "occurredAt": T0,
            "coverageId": coverage,
            "remedy": { "kind": "full-refund", "amount": "20.00", "currencyCode": "usd" },
            "allocation": {
                "sellerFundedAmount": seller,
                "platformFundedAmount": platform,
                "currencyCode": "usd",
                "fundingKind": funding,
            },
            "returnDirective": "no-return",
            "refundTrigger": trigger,
            "reasonCode": "carrier-exception",
        })
    }

    fn one() -> Demands<'static> {
        Demands {
            expires: None,
            approvals: 1,
            needs_elevated: false,
            is_exception: false,
            exception: None,
        }
    }

    fn two() -> Demands<'static> {
        Demands {
            expires: Some(LATER),
            approvals: 2,
            needs_elevated: true,
            ..one()
        }
    }

    /// Whoever it is acts for one account.
    fn act<'a>(user: &'a str, key: &'a str, evidence: &'a [String]) -> Act<'a> {
        Act {
            account: "acc_1",
            user,
            reason: " because ",
            rationale: " it is so ",
            evidence,
            key,
            at: T1,
        }
    }

    fn proof() -> Vec<String> {
        [" a ", "", "b", "a"].map(str::to_owned).into()
    }

    fn proposed(trigger: &str) -> History {
        let (mut history, proof) = (before(), proof());
        let made = after(&history).propose(
            &terms(None, trigger),
            one(),
            act("usr_1", "p:acc_1", &proof),
        );
        assert_eq!(add(&mut history, made), [PROPOSED]);
        history
    }

    fn fact(
        effect: &str,
        outcome: &str,
        key: &str,
        coverage: Option<&str>,
    ) -> (&'static str, Value) {
        let payload = json!({
            "supportRequestId": "sup_1",
            "remedyId": "rmd_1",
            "coverageId": coverage,
            "fact": {
                "effect": effect,
                "outcome": outcome,
                "sourceFactId": key,
                "idempotencyKey": key,
                "occurredAt": T0,
                "reasonCode": "r",
                "refundId": null,
            },
        });
        (RECORDED, payload)
    }

    #[test]
    fn a_remedy_of_the_seller_is_paid_with_its_one_approval() {
        let mut history = proposed("immediate");
        let workflow = history.last().unwrap().1["workflow"].clone();
        assert_eq!(workflow["status"], "approval-pending");
        assert_eq!(workflow["evidenceReferences"], json!(["a", "b"]));
        assert_eq!(workflow["proposalRationale"], "it is so");
        assert_eq!(workflow["auditTrail"].as_array().unwrap().len(), 1);
        let proof = proof();
        let made = after(&history).approve(APPROVE, act("usr_1", "a:acc_1", &proof));
        let status = made.as_ref().unwrap().status.clone();
        assert_eq!(status, "remedy-in-progress");
        assert_eq!(add(&mut history, made), [APPROVED, AUTHORIZED, RELEASED]);
        let (_, released) = history.last().unwrap();
        assert_eq!(
            *released,
            json!({
                "factSchemaVersion": 1,
                "supportRequestId": "sup_1",
                "remedyId": "rmd_1",
                "coverageId": null,
                "allocation": terms(None, "immediate")["allocation"],
                "idempotencyKey": "p:acc_1:refund-released",
                "causationId": "a:acc_1",
                "policyVersion": "v",
                "occurredAt": T1,
                "refundAmount": "20.00",
                "currencyCode": "usd",
                "refundTrigger": "immediate",
            })
        );
        // The same approval again finds it done, and nobody else can give one.
        let again = after(&history).approve(APPROVE, act("usr_1", "a:acc_1", &proof));
        let again = again.unwrap();
        assert_eq!((again.events.len(), again.status), (0, status));
        let more = after(&history).approve(APPROVE, act("usr_2", "a:acc_2", &proof));
        assert_eq!(
            told(more),
            "A remedy can only be approved while its workflow is approval-pending; this workflow is authorized."
        );
    }

    #[test]
    fn a_shared_remedy_waits_for_the_platform_and_for_two_people() {
        let (mut history, proof) = (before(), proof());
        let shared = terms(Some("cov_1"), "immediate");
        let made = after(&history).propose(&shared, two(), act("usr_1", "p:acc_1", &proof));
        assert_eq!(made.as_ref().unwrap().status, "reservation-pending");
        assert_eq!(add(&mut history, made), [PROPOSED, COVERAGE]);
        let (_, asked) = history.last().unwrap();
        assert_eq!(asked["requestedAmount"], "12.50");
        assert_eq!(asked["idempotencyKey"], "p:acc_1:coverage-requested");
        let approve = |history: &History, user: &str, key: &str, permission, at: &str| {
            let act = Act {
                at,
                ..act(user, key, &proof)
            };
            after(history).approve(permission, act)
        };
        assert_eq!(
            told(approve(&history, "usr_2", "a", APPROVE, T1)),
            NOT_RESERVED
        );
        let mut rejected = history.clone();
        rejected.push(fact(
            "coverage-reservation",
            "failed-terminal",
            "f",
            Some("cov_1"),
        ));
        assert_eq!(
            told(approve(&rejected, "usr_2", "a", APPROVE, T1)),
            "Protection coverage was rejected: r."
        );
        history.push(fact(
            "coverage-reservation",
            "satisfied",
            "f",
            Some("cov_1"),
        ));
        assert_eq!(
            told(approve(&history, "usr_2", "a", APPROVE, LATER)),
            RUN_OUT
        );
        assert_eq!(
            told(approve(&history, "usr_1", "a", APPROVE, T1)),
            NOT_THE_SAME
        );
        let first = approve(&history, "usr_2", "a", APPROVE, T1);
        assert_eq!(first.as_ref().unwrap().status, "approval-pending");
        assert_eq!(add(&mut history, first), [APPROVED]);
        assert_eq!(
            told(approve(&history, "usr_2", "b", APPROVE_ELEVATED, T1)),
            ONE_EACH
        );
        // Two without the one that is needed are not enough.
        let mut weak = history.clone();
        let made = approve(&weak, "usr_3", "b", APPROVE, T1);
        assert_eq!(add(&mut weak, made), [APPROVED]);
        let last = approve(&history, "usr_3", "b", APPROVE_ELEVATED, T1);
        assert_eq!(add(&mut history, last), [APPROVED, AUTHORIZED, RELEASED]);
        assert_eq!(after(&history).remedy["effects"][0]["status"], "satisfied");
    }

    #[test]
    fn people_are_counted_and_not_their_accounts() {
        let (mut history, proof) = (before(), proof());
        let whole = terms(None, "immediate");
        let made = after(&history).propose(&whole, two(), act("usr_1", "p", &proof));
        assert_eq!(add(&mut history, made), [PROPOSED]);
        let approve = |history: &History, user: &str, account: &str| {
            // A key that was used is a repeat, whoever sends it.
            let key = format!("{user} for {account}");
            let act = Act {
                account,
                ..act(user, &key, &proof)
            };
            after(history).approve(APPROVE_ELEVATED, act)
        };
        // Whoever proposed it is the same person in another account, and a colleague is somebody else.
        assert_eq!(told(approve(&history, "usr_1", "acc_2")), NOT_THE_SAME);
        let mut unnamed = history.clone();
        let first = approve(&history, "usr_2", "acc_1");
        assert_eq!(add(&mut history, first), [APPROVED]);
        let approval = &history.last().unwrap().1["approval"];
        assert_eq!(approval["approvedByUserId"], "usr_2");
        assert_eq!(told(approve(&history, "usr_2", "acc_2")), ONE_EACH);
        assert!(approve(&history, "usr_3", "acc_1").is_ok());

        // From before the person was kept, the account decides.
        let forget = |of: &mut Value, name: &str| drop(of.as_object_mut().unwrap().remove(name));
        forget(
            &mut unnamed.last_mut().unwrap().1["workflow"],
            "proposedByUserId",
        );
        assert_eq!(told(approve(&unnamed, "usr_2", "acc_1")), NOT_THE_SAME);
        let first = approve(&unnamed, "usr_1", "acc_2");
        assert_eq!(add(&mut unnamed, first), [APPROVED]);
        forget(
            &mut unnamed.last_mut().unwrap().1["approval"],
            "approvedByUserId",
        );
        assert_eq!(told(approve(&unnamed, "usr_2", "acc_2")), ONE_EACH);
        assert!(approve(&unnamed, "usr_1", "acc_3").is_ok());
    }

    #[test]
    fn a_proposal_stands_and_is_refused_in_turn() {
        let proof = proof();
        let by = |key| act("usr_1", key, &proof);
        let whole = terms(None, "immediate");
        assert_eq!(
            told(Held::new().propose(&whole, one(), by("k"))),
            NOT_OPENED
        );
        let mut open = before();
        open.pop();
        assert_eq!(
            told(after(&open).propose(&whole, one(), by("k"))),
            NOT_DECIDED
        );
        let mut free = before();
        free[1].1["resolution"]["refundAmount"] = Value::Null;
        assert_eq!(told(after(&free).propose(&whole, one(), by("k"))), NO_MONEY);
        let mut other = whole.clone();
        other["remedy"]["amount"] = json!("19.99");
        assert_eq!(
            told(after(&before()).propose(&other, one(), by("k"))),
            OTHER_AMOUNT
        );

        let history = proposed("immediate");
        let again = after(&history)
            .propose(&whole, one(), by("p:acc_1"))
            .unwrap();
        assert_eq!((again.events.len(), again.remedy), (0, json!("rmd_1")));
        let mut other = whole.clone();
        other["idempotencyKey"] = json!("q:acc_1");
        assert_eq!(
            told(after(&history).propose(&other, one(), by("q"))),
            OTHER_PROPOSAL
        );

        let mut paid = before();
        paid.push((RETURN_RELEASED, json!({})));
        assert_eq!(told(after(&paid).propose(&whole, one(), by("k"))), RETURNED);
        for kind in ["full-refund", "partial-refund"] {
            let mut paid = before();
            paid[1].1["resolution"]["resolutionType"] = json!(kind);
            assert_eq!(told(after(&paid).propose(&whole, one(), by("k"))), REFUNDED);
            // One that was proposed before is only named again.
            let mut paid = proposed("immediate");
            paid[1].1["resolution"]["resolutionType"] = json!(kind);
            let held = after(&paid);
            let again = held.propose(&whole, one(), by("p:acc_1")).unwrap();
            assert!(again.events.is_empty());
            assert_eq!(told(held.approve(APPROVE, by("k"))), REFUNDED);
        }
        let plain = before();
        let held = after(&plain);
        let act = Act {
            rationale: " ",
            evidence: &[],
            ..by("k")
        };
        assert_eq!(told(held.propose(&whole, one(), act)), WHY_PROPOSE);
        let act = Act {
            evidence: &[],
            ..by("k")
        };
        assert_eq!(told(held.propose(&whole, one(), act)), NO_EVIDENCE);
        let long = ["\u{1f600}".repeat(101)];
        let act = Act {
            evidence: &long,
            ..by("k")
        };
        assert_eq!(told(held.propose(&whole, one(), act)), MUCH_EVIDENCE);
        let kept = Demands {
            is_exception: true,
            ..one()
        };
        assert_eq!(told(held.propose(&whole, kept, by("k"))), WHY_KEEP);
        let kept = Demands {
            exception: Some(" lost "),
            ..kept
        };
        let made = held.propose(&whole, kept, by("k")).unwrap();
        let trail = &made.events[0].payload["workflow"]["auditTrail"];
        assert_eq!(trail[1]["reasonCode"], "lost");
        assert_eq!(trail[1]["rationale"], " it is so ");
        assert_eq!(trail[1]["evidenceReferences"], json!([" a ", "", "b", "a"]));
        assert_eq!(trail[1]["correlationId"], "k:return-override");
    }

    fn authorized(trigger: &str) -> History {
        let (mut history, proof) = (proposed(trigger), proof());
        let made = after(&history).approve(APPROVE, act("usr_2", "a", &proof));
        add(&mut history, made);
        history
    }

    #[test]
    fn support_lets_a_refund_go_once() {
        let mut history = authorized("operator-release");
        assert_eq!(history.last().unwrap().0, AUTHORIZED);
        let release = |history: &History, id: &str, key: &str| {
            after(history).release(id, act("usr_1", key, &[]))
        };
        assert_eq!(told(release(&history, "rmd_2", "r")), OTHER_EFFECT);
        assert_eq!(
            told(release(&authorized("immediate"), "rmd_1", "r")),
            NOT_REQUIRED
        );
        let made = release(&history, "rmd_1", "r");
        assert_eq!(add(&mut history, made), [RECORDED, RELEASED]);
        assert_eq!(history.last().unwrap().1["causationId"], "r");
        assert_eq!(release(&history, "rmd_1", "r").unwrap().events, []);
        let more = release(&history, "rmd_1", "s").unwrap();
        assert_eq!(more.events.len(), 1);
    }

    #[test]
    fn a_release_that_comes_before_its_remedy_counts_from_then_on() {
        let (mut history, proof) = (proposed("operator-release"), proof());
        let made = after(&history).release("rmd_1", act("usr_1", "r", &[]));
        assert_eq!(add(&mut history, made), [RECORDED]);
        assert_eq!(
            after(&history)
                .release("rmd_1", act("usr_1", "r", &[]))
                .unwrap()
                .events,
            []
        );
        let made = after(&history).approve(APPROVE, act("usr_2", "a", &proof));
        assert_eq!(add(&mut history, made), [APPROVED, AUTHORIZED, RELEASED]);
    }

    #[test]
    fn an_effect_is_waived_only_where_nobody_else_has_to_tell_of_it() {
        let mut history = authorized("delivered");
        let proof = ["a".to_owned()];
        let waive = |history: &History, id: &str, effect: &str, act: Act<'_>| {
            after(history).waive(id, effect, act)
        };
        let by = || act("usr_1", "w", &proof);
        assert_eq!(told(waive(&before(), "rmd_1", "x", by())), NO_OVERRIDE);
        assert_eq!(told(waive(&history, "rmd_2", "x", by())), OTHER_OVERRIDE);
        assert_eq!(
            told(waive(&history, "rmd_1", "x", by())),
            "Unknown remedy effect: x"
        );
        assert_eq!(
            told(waive(&history, "rmd_1", "refund-completion", by())),
            "The refund-completion effect requires an owning-context fact and cannot be waived."
        );
        let gone = ["a".to_owned(), " ".to_owned()];
        for (act, message) in [
            (
                Act {
                    evidence: &gone,
                    reason: "",
                    ..by()
                },
                EMPTY_EVIDENCE,
            ),
            (
                Act {
                    evidence: &[],
                    reason: "",
                    ..by()
                },
                NO_WAIVER_EVIDENCE,
            ),
            (
                Act {
                    reason: "",
                    rationale: "",
                    ..by()
                },
                WHICH_WAIVER,
            ),
            (
                Act {
                    rationale: "",
                    ..by()
                },
                WHY_WAIVE,
            ),
        ] {
            assert_eq!(
                told(waive(&history, "rmd_1", "facility-intake", act)),
                message
            );
        }
        assert_eq!(
            told(waive(&history, "rmd_1", "facility-intake", by())),
            NOT_REQUIRED
        );
        let made = waive(&history, "rmd_1", "return-delivered", by());
        assert_eq!(add(&mut history, made), [WAIVED, RELEASED]);
        assert_eq!(
            waive(&history, "rmd_1", "return-delivered", by())
                .unwrap()
                .events,
            []
        );
    }

    #[test]
    fn the_last_effect_ends_the_remedy() {
        let mut history = authorized("operator-release");
        for (effect, key) in [
            ("refund-completion", "f"),
            ("settlement-reconciliation", "g"),
        ] {
            let (kind, mut payload) = fact(effect, "satisfied", key, None);
            payload["fact"]["refundId"] = json!("ref_1");
            history.push((kind, payload));
        }
        let made = after(&history).release("rmd_1", act("usr_1", "r", &[]));
        assert_eq!(add(&mut history, made), [RECORDED, RELEASED, COMPLETED]);
        let (_, completed) = history.last().unwrap();
        assert_eq!(completed["refundId"], "ref_1");
        assert_eq!(
            (&completed["completedAt"], &completed["occurredAt"]),
            (&json!(T1), &json!(T1))
        );
        assert_eq!(completed["returnDirective"], "no-return");
        assert_eq!(after(&history).remedy["status"], "completed");
    }

    #[test]
    fn what_failed_is_tried_again_once_for_each_key() {
        let mut history = authorized("immediate");
        let retry = |history: &History, id: &str, effect: &str, act: Act<'_>| {
            after(history).retry(id, effect, act)
        };
        let by = || act("usr_1", "t", &[]);
        assert_eq!(
            told(retry(&proposed("immediate"), "rmd_1", "x", by())),
            NO_RETRY
        );
        assert_eq!(told(retry(&history, "rmd_2", "x", by())), OTHER_RETRY);
        assert_eq!(
            told(retry(&history, "rmd_1", "x", by())),
            "Unknown remedy effect: x"
        );
        assert_eq!(
            told(retry(&history, "rmd_1", "refund-completion", by())),
            NOT_RETRYABLE
        );
        history.push(fact("refund-completion", "failed-retryable", "f", None));
        let act = Act { reason: "", ..by() };
        assert_eq!(
            told(retry(&history, "rmd_1", "refund-completion", act)),
            WHICH_RETRY
        );
        let act = Act {
            rationale: "",
            ..by()
        };
        assert_eq!(
            told(retry(&history, "rmd_1", "refund-completion", act)),
            WHY_RETRY
        );
        let made = retry(&history, "rmd_1", "refund-completion", by());
        assert_eq!(add(&mut history, made), [RETRIED]);
        // The key is looked for before the effect is.
        assert_eq!(retry(&history, "rmd_1", "x", by()).unwrap().events, []);
    }

    #[test]
    fn a_correction_ends_the_approvals() {
        let (mut history, proof) = (proposed("immediate"), proof());
        assert_eq!(
            told(after(&before()).correct(act("usr_1", "c", &proof))),
            NO_CORRECTION
        );
        let act = |reason, rationale, evidence| Act {
            reason,
            rationale,
            ..act("usr_1", "c", evidence)
        };
        assert_eq!(told(after(&history).correct(act("", "", &[]))), NO_PROOF);
        assert_eq!(
            told(after(&history).correct(act("", "", &proof))),
            WHICH_CORRECTION
        );
        assert_eq!(
            told(after(&history).correct(act("a", "", &proof))),
            WHY_CORRECT
        );
        let made = after(&history).correct(act("a", "b", &proof));
        assert_eq!(add(&mut history, made), [CORRECTED]);
        assert_eq!(
            history.last().unwrap().1["evidenceReferences"],
            json!(["a", "b", "a"])
        );
        assert_eq!(
            after(&history).correct(act("", "", &[])).unwrap().events,
            []
        );
        let refused = told(after(&history).approve(APPROVE, act("a", "b", &proof)));
        assert!(refused.ends_with("this workflow is correction-requested."));
    }

    #[test]
    fn a_return_is_paid_for_unless_a_remedy_can_still_be() {
        let arrived = (
            "support.support-request.return-delivered",
            json!({ "returnRefundReleaseDueAt": T0 }),
        );
        let release = |history: &History, at: &str| after(history).release_return("acc_1", at);
        assert_eq!(told(release(&before(), T1)), NO_RETURN);
        let mut history = before();
        history.push(arrived.clone());
        let made = release(&history, T1);
        assert_eq!(add(&mut history, made), [RETURN_RELEASED]);
        assert_eq!(told(release(&history, T1)), NO_RETURN);

        let mut waiting = proposed("immediate");
        waiting.push(arrived);
        assert_eq!(told(release(&waiting, T1)), WITH_REMEDY);
        for (until, status, is_paid) in [
            (json!(T1), "approval-pending", true),
            (json!(LATER), "approval-pending", false),
            (json!(null), "approval-pending", false),
            (json!(LATER), "correction-requested", true),
            (json!(LATER), "reservation-rejected", true),
        ] {
            waiting[2].1["workflow"]["reservationExpiresAt"] = until;
            waiting[2].1["workflow"]["status"] = json!(status);
            assert_eq!(release(&waiting, T1).is_ok(), is_paid, "{status}");
        }
        // A remedy that was begun is paid, however long ago its reserve ran out.
        waiting[2].1["workflow"]["reservationExpiresAt"] = json!(T1);
        waiting.push((AUTHORIZED, terms(None, "operator-release")));
        assert_eq!(told(release(&waiting, T1)), WITH_REMEDY);
    }
}
