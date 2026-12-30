//! `sweepSupportRequestDeadlines`: what each case whose time has come gets, as
//! the domain decides it again from the case's own stream
//! (`evolveSupportRequest` and `decideSupportRequest` in `domain.ts`).
use crate::remedy::{approve, authorize, auto_close, request, reserve, waive, workflow_remedy};
use crate::resolution::normalize;
use crate::value::{Js, NULL, is, list, member, nullish, object, same, truthy};
use crate::{
    AFFECTED, CANCELLED, CLOSED, CORRECTION_REQUESTED, EFFECT_RECORDED, EFFECT_WAIVED, ESCALATED,
    EVENT_TYPES, EVIDENCE, OFFER_ACCEPTED, OFFER_DECLINED, OPENED, REMEDY_APPROVED,
    REMEDY_AUTHORIZED, REMEDY_COMPLETED, REMEDY_PROPOSED, RESOLVED, RESPONSE, RESPONSE_REMINDER,
    RETRY_REQUESTED, RETURN_DECIDED, RETURN_DELIVERED, RETURN_DISPUTED, RETURN_RELEASED,
    REVIEW_REMINDER, Stop, gate_after,
};
use chase_sets_projection_runner::{Fact, js, time};
use serde_json::{Value, json};

#[cfg(test)]
mod tests;

/// The facts of a case that its page has no handler for.
const UNPAGED: [&str; 2] = [
    "platform-operations.csat-outcome-fact.v1",
    "support.support-request.participant-attempt-recorded",
];
const WAITING_ON_SELLER: &str = "waiting-on-seller";
const READY: &str = "ready-for-support";
const AWAITING_DELIVERY: &str = "awaiting-return-delivery";
const AWAITING_INSPECTION: &str = "awaiting-return-inspection";
const RETURN_FOR_REFUND: &str = "return-for-refund";
/// `returnFlowPolicy.highValueReviewThresholdAmount`.
const HIGH_VALUE_CENTS: i64 = 25_000;
/// A proposal in one of these can still become the case's remedy
/// (`remedyProposalPending`).
const PENDING: [&str; 3] = ["reservation-pending", "approval-pending", "approved"];
/// `returnFlowPolicy.returnRefundInspectionWindowHours`.
const INSPECTION_HOURS: i64 = 120;
/// `returnFlowPolicy.returnDeliveryLateAfterHours`.
const LATE_AFTER_HOURS: i64 = 24;
const HOUR: i64 = 60 * 60 * 1000;
/// `MONEY_AMOUNT_MAX_CENTS`.
const MAX_CENTS: i64 = 999_999_999_999;

/// What the sweep reads of a flow in `supportFlowCatalog`.
#[derive(Debug, PartialEq, Eq)]
pub struct Flow {
    pub name: &'static str,
    /// `defaultResolution`.
    pub default: &'static str,
    /// `autoResolvesOnSellerSilence`.
    pub resolves: bool,
    /// `allowedResolutions`.
    pub allowed: &'static [&'static str],
}

const fn flow(
    name: &'static str,
    default: &'static str,
    resolves: bool,
    allowed: &'static [&'static str],
) -> Flow {
    Flow {
        name,
        default,
        resolves,
        allowed,
    }
}

pub const FLOWS: [Flow; 12] = [
    flow(
        "product-not-received",
        "full-refund",
        true,
        &[
            "full-refund",
            "replacement",
            "no-action",
            "support-reviewed",
        ],
    ),
    flow(
        "product-not-as-described",
        RETURN_FOR_REFUND,
        true,
        &[
            RETURN_FOR_REFUND,
            "partial-refund",
            "replacement",
            "no-action",
            "support-reviewed",
        ],
    ),
    flow(
        "product-damaged",
        RETURN_FOR_REFUND,
        true,
        &[
            "full-refund",
            "partial-refund",
            RETURN_FOR_REFUND,
            "replacement",
            "support-reviewed",
        ],
    ),
    flow(
        "wrong-product-received",
        "replacement",
        true,
        &[
            "full-refund",
            RETURN_FOR_REFUND,
            "replacement",
            "support-reviewed",
        ],
    ),
    flow(
        "missing-products",
        "partial-refund",
        false,
        &[
            "partial-refund",
            "replacement",
            "full-refund",
            "support-reviewed",
        ],
    ),
    flow(
        "authenticity-concern",
        "support-reviewed",
        false,
        &[
            RETURN_FOR_REFUND,
            "full-refund",
            "no-action",
            "support-reviewed",
        ],
    ),
    flow(
        "return-request",
        RETURN_FOR_REFUND,
        true,
        &[
            RETURN_FOR_REFUND,
            "partial-refund",
            "no-action",
            "support-reviewed",
        ],
    ),
    flow(
        "buyer-cancel-request",
        "cancel-order",
        true,
        &["cancel-order", "no-action", "support-reviewed"],
    ),
    flow(
        "seller-cannot-fulfill",
        "full-refund",
        false,
        &["cancel-order", "full-refund", "support-reviewed"],
    ),
    flow(
        "refund-status",
        "support-reviewed",
        false,
        &["support-reviewed", "no-action"],
    ),
    flow(
        "shipping-label-or-tracking",
        "support-reviewed",
        false,
        &["support-reviewed", "no-action"],
    ),
    flow(
        "payment-problem",
        "support-reviewed",
        false,
        &["support-reviewed", "no-action", "full-refund"],
    ),
];

fn flow_of(name: &str) -> Option<&'static Flow> {
    FLOWS.iter().find(|flow| flow.name == name)
}

/// `isRefundReleaseResolution`.
pub fn refunds(resolution: &str) -> bool {
    ["full-refund", "partial-refund", RETURN_FOR_REFUND].contains(&resolution)
}

/// Whether a silent seller's case of this flow, as its page names it, ends in a
/// refund, which needs the order's `Basis` (`refundBasisFor`).
pub fn needs_basis(flow: &str) -> bool {
    flow_of(js::trim(flow)).is_some_and(|flow| flow.resolves && refunds(flow.default))
}

/// `SupportOrderRefundBasis`: what the buyer paid for an order and what went back
/// before, in cents.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Basis {
    pub lines: Vec<String>,
    pub items: i64,
    pub tax: i64,
    pub taxable: i64,
    pub paid: i64,
    pub refunded: i64,
}

impl Basis {
    /// `fullSupportRefundAmount`, in cents, of these lines of the case. Their sum
    /// is only asked for where the refund is of items.
    pub fn refund(
        &self,
        flow: &str,
        lines: &[Value],
        sum: impl FnOnce() -> Result<i64, Stop>,
    ) -> Result<i64, Stop> {
        let left = (self.paid - self.refunded).max(0);
        let chosen = |id: &String| lines.iter().any(|line| is(line.get("lineId"), id));
        let whole = lines.is_empty() || self.lines.iter().all(chosen);
        if whole && flow != "return-request" {
            return Ok(left);
        }
        let items = if lines.is_empty() { self.items } else { sum()? };
        let taxed = i128::from(self.taxable.max(self.items).max(items));
        // To the nearest cent, a half up. It is never more than the whole tax.
        let tax = match taxed {
            0 => 0,
            taxed => (i128::from(self.tax) * i128::from(items) * 2 + taxed) / (taxed * 2),
        };
        Ok((i128::from(items) + tax).min(i128::from(left)) as i64)
    }
}

/// Why a command appends nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Halt {
    /// `SupportDomainError`: the case has moved on since its page was read, and
    /// the sweep passes over it.
    Refused,
    /// Any other throw, or a stored fact this port does not read. It ends the
    /// pass.
    Stop(Stop),
}

impl From<Stop> for Halt {
    fn from(stop: Stop) -> Self {
        Self::Stop(stop)
    }
}

fn check(holds: bool) -> Result<(), Halt> {
    if holds { Ok(()) } else { Err(Halt::Refused) }
}

/// `value === null`: an undefined one is not.
fn null(value: Js<'_>) -> bool {
    value == Some(NULL)
}

/// The members of the folded case that the sweep's commands read, and those of the parties and of support.
#[derive(Clone, Debug)]
pub struct Case<'a> {
    pub id: Js<'a>,
    pub order: Js<'a>,
    pub total: Js<'a>,
    pub buyer: Js<'a>,
    pub seller: Js<'a>,
    /// The account that opened it.
    pub opener: Js<'a>,
    pub flow: Js<'a>,
    pub status: &'a str,
    /// The offer that waits for an answer.
    pub offer: Js<'a>,
    seller_due: Js<'a>,
    review_due: Js<'a>,
    /// The lines of the order it is about, each with its amount.
    pub lines: Js<'a>,
    checklist: Js<'a>,
    /// The last decision, with its finding.
    pub resolution: Value,
    /// Whether the seller sent evidence against it.
    pub is_challenged: bool,
    pub escalated_at: Js<'a>,
    response_reminded: Js<'a>,
    review_reminded: Js<'a>,
    pub gate: &'a str,
    release_due: Js<'a>,
    /// The remedy's id and whether it is completed. A fact or a waiver never
    /// changes that: only `remedy-completed.v1` completes one.
    pub remedy: Option<(Js<'a>, bool)>,
    /// The workflow of the last proposal, null without one.
    pub approval: Value,
    /// The keys of the effect facts that were not the case's own remedy's.
    deferred: Vec<Js<'a>>,
}

const EMPTY: &Value = &Value::Array(Vec::new());

impl Default for Case<'_> {
    fn default() -> Self {
        Self::new()
    }
}

impl<'a> Case<'a> {
    /// `initialSupportRequestState`.
    pub fn new() -> Self {
        let null = Some(NULL);
        Self {
            id: null,
            order: null,
            total: null,
            buyer: null,
            seller: null,
            opener: null,
            flow: null,
            status: "",
            offer: null,
            seller_due: null,
            review_due: null,
            lines: Some(EMPTY),
            checklist: Some(EMPTY),
            resolution: Value::Null,
            is_challenged: false,
            escalated_at: null,
            response_reminded: null,
            review_reminded: null,
            gate: "",
            release_due: null,
            remedy: None,
            approval: Value::Null,
            deferred: Vec::new(),
        }
    }

    fn fold(history: &'a [Fact]) -> Result<Self, Halt> {
        let mut case = Self::new();
        for fact in history {
            case.evolve(&fact.kind, &fact.payload)?;
        }
        Ok(case)
    }

    /// `evolveSupportRequest`.
    pub fn evolve(&mut self, kind: &str, payload: &'a Value) -> Result<(), Halt> {
        if !payload.is_object() {
            return Err(Stop::Data.into());
        }
        let of = |name: &str| payload.get(name);
        // Only ever compared with the statuses a case can have.
        let status = || of("status").and_then(Value::as_str).unwrap_or("");
        match kind {
            OPENED => {
                *self = Self {
                    id: of("supportRequestId"),
                    order: of("orderId"),
                    total: of("orderTotalAmount"),
                    buyer: of("buyerAccountId"),
                    seller: of("sellerAccountId"),
                    opener: of("openedByAccountId"),
                    flow: of("flowType"),
                    status: status(),
                    seller_due: of("sellerResponseDueAt"),
                    review_due: of("supportReviewDueAt"),
                    checklist: of("checklist"),
                    ..Self::new()
                }
            }
            AFFECTED => self.lines = of("affectedLineItems"),
            EVIDENCE => {
                self.status = status();
                self.checklist = of("updatedChecklist");
            }
            RESPONSE => {
                self.status = status();
                let response = of("response").and_then(|response| response.get("responseType"));
                self.is_challenged |= is(response, "challenge-with-evidence");
                if !nullish(of("offer")) {
                    self.offer = of("offer");
                }
            }
            OFFER_DECLINED => {
                self.status = status();
                self.offer = Some(NULL);
            }
            OFFER_ACCEPTED => {
                self.offer = Some(NULL);
                if !nullish(of("status")) {
                    self.status = status();
                }
            }
            ESCALATED => {
                self.status = READY;
                self.escalated_at = of("escalatedAt");
            }
            RESOLVED => {
                // A finding its own rules refuse is a domain error too.
                let kept =
                    normalize(of("resolution"), of("flowType")).map_err(|stop| match stop {
                        Stop::Poison => Halt::Refused,
                        stop => Halt::Stop(stop),
                    })?;
                self.status = "resolved";
                self.gate = if is(kept.get("resolutionType"), RETURN_FOR_REFUND) {
                    AWAITING_DELIVERY
                } else {
                    ""
                };
                self.resolution = kept;
            }
            CLOSED => self.status = "closed",
            CANCELLED => self.status = "cancelled",
            RESPONSE_REMINDER => self.response_reminded = of("remindedAt"),
            REVIEW_REMINDER => self.review_reminded = of("remindedAt"),
            RETURN_DELIVERED => {
                self.gate = AWAITING_INSPECTION;
                self.release_due = of("returnRefundReleaseDueAt");
            }
            RETURN_DISPUTED => self.gate = "return-condition-disputed",
            RETURN_DECIDED => self.gate = gate_after(of("outcome")),
            RETURN_RELEASED => self.gate = "return-refund-released",
            REMEDY_PROPOSED => self.approval = of("workflow").unwrap_or(NULL).clone(),
            REMEDY_APPROVED | RETRY_REQUESTED | CORRECTION_REQUESTED => {
                if self.proposes(of("remedyId"))? {
                    let approval = Some(&self.approval);
                    self.follow(match kind {
                        REMEDY_APPROVED => approve(approval, of("approval"))?,
                        kind => request(approval, Some(payload), kind == CORRECTION_REQUESTED)?,
                    });
                }
            }
            REMEDY_AUTHORIZED => {
                self.remedy = Some((of("remedyId"), false));
                if truthy(Some(&self.approval)) {
                    self.follow(authorize(Some(&self.approval), of("occurredAt"))?);
                }
            }
            EFFECT_RECORDED => {
                let (id, effect) = (of("remedyId"), of("fact"));
                if !self.remedies(id) {
                    let key = member(effect, "idempotencyKey")?;
                    if self.deferred.iter().any(|known| same(*known, key)) {
                        return Ok(());
                    }
                    self.deferred.push(key);
                }
                if self.proposes(id)? {
                    self.follow(reserve(Some(&self.approval), effect)?);
                }
            }
            EFFECT_WAIVED => {
                let id = of("remedyId");
                if self.remedies(id) && self.proposes(id)? {
                    self.follow(waive(Some(&self.approval), of("waiver"))?);
                }
            }
            REMEDY_COMPLETED => {
                if let Some((id, completed)) = &mut self.remedy {
                    *completed |= same(*id, of("remedyId"));
                }
            }
            // `assertNever` throws a domain error.
            kind => check(EVENT_TYPES.contains(&kind) || UNPAGED.contains(&kind))?,
        }
        Ok(())
    }

    /// Whether the case's remedy has this id.
    fn remedies(&self, id: Js<'_>) -> bool {
        same(self.remedy.and_then(|(own, _)| own), id)
    }

    /// Whether the last proposal is for this remedy.
    fn proposes(&self, id: Js<'_>) -> Result<bool, Stop> {
        Ok(same(workflow_remedy(Some(&self.approval))?, id))
    }

    /// The workflow a fact leaves, or None where it changes nothing.
    fn follow(&mut self, next: Option<Value>) {
        if let Some(next) = next {
            self.approval = next;
        }
    }

    /// Whether the refund goes with a remedy, or with a proposal that can still become one.
    pub fn waits_for_remedy(&self) -> bool {
        let status = self.approval.get("status");
        self.remedy.is_some() || PENDING.iter().any(|pending| is(status, pending))
    }

    /// `assertRefundWaitsForNoRemedy`.
    fn without_remedy(&self) -> Result<(), Halt> {
        check(!self.waits_for_remedy())
    }

    /// `requiredChecklistSatisfied`
    pub fn has_evidence(&self) -> Result<bool, Stop> {
        for item in list(self.checklist)? {
            let is_required = truthy(member(Some(item), "required")?);
            if is_required && null(member(Some(item), "satisfiedAt")?) {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// `isHighValueReturnAmount` of the order.
    pub fn is_high_value(&self) -> Result<bool, Stop> {
        Ok(!null(self.total) && signed_cents(self.total)? >= HIGH_VALUE_CENTS)
    }

    fn opened(&self) -> Result<(), Halt> {
        check(!null(self.id))
    }

    fn flow(&self) -> Result<&'static Flow, Halt> {
        self.flow
            .and_then(Value::as_str)
            .and_then(flow_of)
            .ok_or(Halt::Refused)
    }

    /// `EscalateSupportRequest`.
    fn escalate(&self, reason: &str, now: &str) -> Result<Option<Event>, Halt> {
        self.opened()?;
        check(!["resolved", "closed", "cancelled"].contains(&self.status))?;
        if self.status == READY {
            return Ok(None);
        }
        let payload = object(&[
            ("supportRequestId", self.id),
            ("escalatedAt", Some(&json!(now))),
            ("reason", Some(&json!(reason))),
            ("escalatedByAccountId", Some(NULL)),
            ("escalatedByRole", Some(NULL)),
        ]);
        Ok(Some((ESCALATED, payload)))
    }

    /// `ResolveSupportRequest` to a flow's default, by nobody. A case that is
    /// already resolved is refused: the incumbent's command does nothing for the
    /// same decision, and both then leave the case as it is.
    fn resolve(
        &self,
        flow: &Flow,
        hours: i64,
        basis: Option<&Basis>,
        now: &str,
    ) -> Result<Event, Halt> {
        self.opened()?;
        check(!["closed", "cancelled"].contains(&self.status))?;
        let own = self.flow()?;
        check(own.allowed.contains(&flow.default))?;
        check(null(self.escalated_at))?;
        let refunds = refunds(flow.default);
        if own.name == "return-request" && refunds {
            check(self.has_evidence()?)?;
            check(!self.is_high_value()?)?;
        }
        // The same decision stands, and its amount is not worked out again.
        check(
            self.status != "resolved" || !is(self.resolution.get("resolutionType"), flow.default),
        )?;
        let most = self.most(own, basis)?;
        let refund = if refunds {
            // Nothing is left to refund on the order.
            check(null(most.as_ref()) || signed_cents(most.as_ref())? > 0)?;
            most.as_ref()
        } else {
            Some(NULL)
        };
        // The finding's reason belongs to the flow the page names.
        check(own.name == flow.name)?;
        check(self.status != "resolved")?;
        let (responsibility, reference, reason) = match flow.name {
            "buyer-cancel-request" => (
                "buyer",
                "support-policy.buyer-cancellation-seller-silence.v1",
                "buyer-requested-cancellation",
            ),
            _ => (
                "undetermined",
                "support-policy.seller-response-deadline.v1",
                "seller-response-deadline-expired",
            ),
        };
        let resolution = object(&[
            ("resolutionType", Some(&json!(flow.default))),
            (
                "summary",
                Some(&json!(format!(
                    "Automatically resolved: the seller did not respond within the {hours}-hour support window."
                ))),
            ),
            ("refundAmount", refund),
            ("resolvedByAccountId", Some(NULL)),
            ("resolvedByRole", Some(NULL)),
            ("resolvedAt", Some(&json!(now))),
            ("responsibility", Some(&json!(responsibility))),
            (
                "evidenceBasis",
                Some(&json!({ "type": "deterministic-policy", "reference": reference })),
            ),
            (
                "responsibilityReasonCode",
                Some(&json!(format!("{}.{reason}", flow.name))),
            ),
        ]);
        let payload = object(&[
            ("supportRequestId", self.id),
            ("orderId", self.order),
            ("buyerAccountId", self.buyer),
            ("sellerAccountId", self.seller),
            ("flowType", self.flow),
            ("resolution", Some(&resolution)),
            (
                "autoCloseDueAt",
                Some(&json!(auto_close(Some(&json!(now)))?)),
            ),
        ]);
        Ok((RESOLVED, payload))
    }

    /// `selectAffectedLineItems` of every line: the most a refund of them can be.
    /// Without a basis that is their total, or the order's for a case without lines.
    fn most(&self, flow: &Flow, basis: Option<&Basis>) -> Result<Option<Value>, Halt> {
        let lines = list(self.lines)?;
        if lines.is_empty() && basis.is_none() {
            return Ok(self.total.cloned());
        }
        for (at, line) in lines.iter().enumerate() {
            let id = member(Some(line), "lineId")?;
            for other in &lines[..at] {
                check(!same(member(Some(other), "lineId")?, id))?;
            }
        }
        let mut currencies = Vec::new();
        for line in lines {
            let Some(Value::String(code)) = member(Some(line), "currencyCode")? else {
                return Err(Stop::Poison.into());
            };
            let code = js::trim(code).to_lowercase();
            check(code.len() == 3 && code.bytes().all(|b| b.is_ascii_lowercase()))?;
            currencies.push(code);
        }
        check(currencies.iter().all(|code| *code == currencies[0]))?;
        let sum = || {
            let mut sum = 0;
            for line in lines {
                let amount = line.get("amount").and_then(Value::as_str);
                sum += amount.and_then(cents).ok_or(Stop::Poison)?;
            }
            if sum > MAX_CENTS {
                return Err(Stop::Poison);
            }
            Ok(sum)
        };
        let most = match basis {
            Some(basis) => basis.refund(flow.name, lines, sum)?,
            None => sum()?,
        };
        Ok(Some(json!(format!("{}.{:02}", most / 100, most % 100))))
    }

    /// `EmitSupportResponseReminder`.
    fn remind_seller(&self, now: &str) -> Result<Event, Halt> {
        self.opened()?;
        check(self.status == WAITING_ON_SELLER)?;
        check(!null(self.seller_due) && null(self.response_reminded))?;
        let flow = self.flow()?;
        let outcome = if flow.resolves {
            json!({ "type": "automatic-resolution", "resolutionType": flow.default })
        } else {
            json!({ "type": "support-review" })
        };
        let payload = object(&[
            ("supportRequestId", self.id),
            ("remindedAt", Some(&json!(now))),
            ("actingRole", Some(&json!("seller"))),
            ("dueAt", self.seller_due),
            ("deadlineOutcome", Some(&outcome)),
        ]);
        Ok((RESPONSE_REMINDER, payload))
    }

    /// `EmitSupportReviewReminder`.
    fn remind_support(&self, now: &str) -> Result<Event, Halt> {
        self.opened()?;
        check(self.status == READY)?;
        check(!null(self.review_due) && null(self.review_reminded))?;
        let payload = object(&[
            ("supportRequestId", self.id),
            ("remindedAt", Some(&json!(now))),
            ("dueAt", self.review_due),
        ]);
        Ok((REVIEW_REMINDER, payload))
    }

    /// `CloseSupportRequest`. A closed case is refused where the incumbent does
    /// nothing, which leaves it alike.
    fn close(&self, now: &str) -> Result<Event, Halt> {
        self.opened()?;
        check(self.status == "resolved")?;
        check(self.remedy.is_none_or(|(_, completed)| completed))?;
        let payload = object(&[
            ("supportRequestId", self.id),
            ("orderId", self.order),
            ("closedAt", Some(&json!(now))),
        ]);
        Ok((CLOSED, payload))
    }

    /// `RecordCarrierReturnDelivery`. A delivery that is known late gives the
    /// seller the whole window from now on.
    fn deliver(&self, at: &str, now: &str) -> Result<Event, Halt> {
        self.opened()?;
        check(self.gate == AWAITING_DELIVERY)?;
        self.without_remedy()?;
        let (delivered, recorded) = (millis(at)?, millis(now)?);
        let start = if recorded > delivered + LATE_AFTER_HOURS * HOUR {
            recorded
        } else {
            delivered
        };
        let due = time::iso(start + INSPECTION_HOURS * HOUR).ok_or(Stop::Time)?;
        let payload = object(&[
            ("supportRequestId", self.id),
            ("orderId", self.order),
            ("deliveredAt", Some(&json!(at))),
            ("returnRefundReleaseDueAt", Some(&json!(due))),
            ("recordedByAccountId", Some(NULL)),
            ("recordedByRole", Some(NULL)),
        ]);
        Ok((RETURN_DELIVERED, payload))
    }

    /// `ReleaseReturnRefund` by nobody. Times compare as text.
    fn release(&self, now: &str) -> Result<Event, Halt> {
        self.opened()?;
        check(self.gate == AWAITING_INSPECTION)?;
        let due = self.release_due.and_then(Value::as_str);
        check(due.is_some_and(|due| now >= due))?;
        self.without_remedy()?;
        let payload = object(&[
            ("supportRequestId", self.id),
            ("orderId", self.order),
            ("releasedAt", Some(&json!(now))),
            ("releasedByAccountId", Some(NULL)),
            ("releasedByRole", Some(NULL)),
        ]);
        Ok((RETURN_RELEASED, payload))
    }
}

/// `tryMoneyToCents`.
pub fn cents(text: &str) -> Option<i64> {
    let text = js::trim(text);
    let (whole, fraction) = text
        .split_once('.')
        .map_or((text, None), |(w, f)| (w, Some(f)));
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(whole) || fraction.is_some_and(|f| !digits(f) || f.len() > 2) {
        return None;
    }
    // More digits than the largest amount has are above it.
    let whole = whole.trim_start_matches('0');
    if whole.len() > 10 {
        return None;
    }
    format!("0{whole}{:0<2}", fraction.unwrap_or(""))
        .parse()
        .ok()
}

/// `signedMoneyToCents`, which throws a plain error.
pub fn signed_cents(value: Js<'_>) -> Result<i64, Stop> {
    let text = value.and_then(Value::as_str).map(js::trim);
    let text = text.ok_or(Stop::Poison)?;
    match text.strip_prefix('-') {
        // `-` takes no space after it.
        Some(rest) if js::trim(rest) == rest => cents(rest).map(|cents| -cents),
        Some(_) => None,
        None => cents(text),
    }
    .ok_or(Stop::Poison)
}

/// An event's type and data.
pub type Event = (&'static str, Value);

/// What the sweep does with a case it lists.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    /// The seller let the response deadline pass: the flow's default
    /// resolution, or support's review.
    Silence {
        /// The page's `flow_type`.
        flow: String,
        /// The support window stamped on the case.
        hours: i64,
        /// The page's `order_id`.
        order: String,
    },
    RemindSeller,
    RemindSupport,
    Overdue,
    Close,
    /// The carrier delivered the return.
    Delivered {
        /// The label row's time, as `toISOString` writes it.
        at: String,
    },
    Release,
}

/// The whole hours between two times of a page, as `Math.round` has them.
pub fn hours(opened: &str, due: &str) -> Result<i64, Stop> {
    Ok((millis(due)? - millis(opened)? + HOUR / 2).div_euclid(HOUR))
}

/// Whether `numerator` quarters of the way from `opened` to `due` have passed
/// (`fractionalPointIso`, which drops the fraction of a millisecond).
pub fn reached(opened: &str, due: &str, quarters: i64, now: &str) -> Result<bool, Stop> {
    let (opened, due) = (millis(opened)?, millis(due)?);
    Ok((opened * 4 + (due - opened) * quarters) / 4 <= millis(now)?)
}

fn millis(text: &str) -> Result<i64, Stop> {
    match time::parse(text) {
        time::Parsed::Ms(ms) => Ok(ms),
        time::Parsed::NaN | time::Parsed::Unknown => Err(Stop::Time),
    }
}

/// What one step appends to the case whose whole stream this is, or None where
/// the case has moved past it. Only a silent seller's case has a `basis`, and
/// none where the order's own events are too old to give one.
pub fn decide(
    history: &[Fact],
    step: &Step,
    basis: Option<&Basis>,
    now: &str,
) -> Result<Option<Event>, Stop> {
    let decided = Case::fold(history).and_then(|case| match step {
        Step::Silence { flow, hours, .. } => silence(&case, flow, *hours, basis, now),
        Step::RemindSeller => case.remind_seller(now).map(Some),
        Step::RemindSupport => case.remind_support(now).map(Some),
        Step::Overdue => case.escalate("Support deadline reached.", now),
        Step::Close => case.close(now).map(Some),
        Step::Delivered { at } => case.deliver(at, now).map(Some),
        Step::Release => case.release(now).map(Some),
    });
    match decided {
        Ok(event) => Ok(event),
        Err(Halt::Refused) => Ok(None),
        Err(Halt::Stop(stop)) => Err(stop),
    }
}

/// The seller-silence step: the default resolution where the flow has one that
/// needs no judgement, and support's review where it has none or it is refused.
fn silence(
    case: &Case<'_>,
    flow: &str,
    hours: i64,
    basis: Option<&Basis>,
    now: &str,
) -> Result<Option<Event>, Halt> {
    // The sweep reads the page's flow before it guards a case, so an unknown one
    // ends the pass.
    let flow = flow_of(js::trim(flow)).ok_or(Stop::Poison)?;
    if !flow.resolves {
        return case.escalate(
            "Support deadline reached; this flow requires support to determine the remedy.",
            now,
        );
    }
    match case.resolve(flow, hours, basis, now) {
        Ok(event) => Ok(Some(event)),
        Err(Halt::Refused) => case.escalate(
            "Support deadline reached; the default resolution could not be safely applied automatically.",
            now,
        ),
        Err(stop) => Err(stop),
    }
}
