//! The remedy a case carries and its approval workflow: the domain functions
//! the incumbent applies to the page it read (`remedy.ts`,
//! `remedy-approval.ts`), and `writeRemedyProjection`. The domain functions are
//! public for the runner that appends to a case, which folds it with them.
use crate::sql::REMEDY_SQL;
use crate::value::{
    Js, NULL, fields, is, list, locale_compare, member, nullish, object, same, set, spread, text,
    truthy,
};
use crate::*;
use chase_sets_projection_runner::{js, time};
use serde_json::{Map, Value, json};
use std::cmp::Ordering;

/// `remedyEffectKinds`, the order a remedy lists its effects in.
pub const EFFECT_KINDS: [&str; 8] = [
    "coverage-reservation",
    "return-label-available",
    "carrier-accepted",
    "return-delivered",
    "facility-intake",
    "operator-release",
    "refund-completion",
    "settlement-reconciliation",
];
const ELEVATED: &str = "support.remedies.approve-elevated";

/// `requiredEffectKinds`.
fn required_effects(authorization: Js<'_>) -> Result<Vec<&'static str>, Stop> {
    let funding = member(member(authorization, "allocation")?, "fundingKind")?;
    let directive = member(authorization, "returnDirective")?;
    let trigger = member(authorization, "refundTrigger")?;
    let needed = |effect: &str| match effect {
        "refund-completion" | "settlement-reconciliation" => true,
        "coverage-reservation" => !is(funding, "seller-funded"),
        "return-label-available" => !is(directive, "no-return"),
        "carrier-accepted" => is(trigger, "carrier-accepted"),
        "return-delivered" => is(trigger, "delivered"),
        "facility-intake" => is(trigger, "facility-intake") || is(directive, "return-to-platform"),
        _ => is(trigger, "operator-release"),
    };
    Ok(EFFECT_KINDS.into_iter().filter(|e| needed(e)).collect())
}

/// Facts by when they occurred, then by their source fact's id, both through
/// `localeCompare`; equal ones keep their order.
fn ordered(facts: &[Value]) -> Result<Vec<Value>, Stop> {
    // The one comparison of two facts is known; which pairs a longer sort
    // compares is the engine's own, so a time that is not text is refused.
    let pair = facts.len() == 2;
    let mut sorted: Vec<&Value> = Vec::with_capacity(facts.len());
    for fact in facts {
        if facts.len() > 2 && !matches!(member(Some(fact), "occurredAt")?, Some(Value::String(_))) {
            return Err(Stop::Order);
        }
        let mut at = sorted.len();
        while at > 0 {
            let order = compare(sorted[at - 1], fact).map_err(|stop| match stop {
                Stop::Poison if !pair => Stop::Order,
                stop => stop,
            })?;
            if order != Ordering::Greater {
                break;
            }
            at -= 1;
        }
        sorted.insert(at, fact);
    }
    Ok(sorted.into_iter().cloned().collect())
}

fn compare(left: &Value, right: &Value) -> Result<Ordering, Stop> {
    let (left, right) = (Some(left), Some(right));
    let (from, to) = (member(left, "occurredAt")?, member(right, "occurredAt")?);
    if same(from, to) {
        return locale_compare(
            member(left, "sourceFactId")?,
            member(right, "sourceFactId")?,
        );
    }
    locale_compare(from, to)
}

/// `effectStatus`: the latest fact's outcome, unless the effect was waived
/// and that outcome does not satisfy it.
fn effect_status(facts: &[Value], waiver: Js<'_>) -> Result<Value, Stop> {
    let facts = ordered(facts)?;
    let outcome = match facts.last() {
        None => None,
        latest => member(latest, "outcome")?,
    };
    Ok(if is(outcome, "satisfied") {
        json!("satisfied")
    } else if truthy(waiver) {
        json!("waived")
    } else if nullish(outcome) {
        json!("pending")
    } else {
        outcome.unwrap_or(NULL).clone()
    })
}

/// `executionStatus`.
fn execution_status(effects: &[Value], completed_at: Js<'_>) -> Result<&'static str, Stop> {
    if truthy(completed_at) {
        return Ok("completed");
    }
    for effect in effects {
        let status = member(Some(effect), "status")?;
        if is(status, "failed-retryable") || is(status, "failed-terminal") {
            return Ok("action-required");
        }
    }
    Ok("in-progress")
}

/// `latestRefundId`: the last refund any effect's facts name.
fn latest_refund(effects: &[Value]) -> Result<Value, Stop> {
    let mut latest = Value::Null;
    for effect in effects {
        for fact in list(member(Some(effect), "facts")?)? {
            let id = member(Some(fact), "refundId")?;
            if truthy(id) {
                latest = id.unwrap_or(NULL).clone();
            }
        }
    }
    Ok(latest)
}

/// `createRemedyExecution`.
pub fn create(authorization: Js<'_>, deferred: &[Js<'_>]) -> Result<Value, Stop> {
    let mut effects = Vec::new();
    for effect in required_effects(authorization)? {
        let mut facts = Vec::new();
        for fact in deferred {
            if is(member(*fact, "effect")?, effect) {
                facts.push(fact.unwrap_or(NULL).clone());
            }
        }
        effects.push(json!({
            "effect": effect,
            "required": true,
            "status": effect_status(&facts, None)?,
            "facts": facts,
            "waiver": null,
        }));
    }
    let from = |key| member(authorization, key);
    let status = json!(execution_status(&effects, None)?);
    let refund = latest_refund(&effects)?;
    let effects = Value::Array(effects);
    Ok(object(&[
        ("remedyId", from("remedyId")?),
        ("coverageId", from("coverageId")?),
        ("supportRequestId", from("supportRequestId")?),
        ("remedy", from("remedy")?),
        ("allocation", from("allocation")?),
        ("returnDirective", from("returnDirective")?),
        ("refundTrigger", from("refundTrigger")?),
        ("policyVersion", from("policyVersion")?),
        ("authorizationReasonCode", from("reasonCode")?),
        ("authorizationIdempotencyKey", from("idempotencyKey")?),
        ("authorizedAt", from("occurredAt")?),
        ("status", Some(&status)),
        ("effects", Some(&effects)),
        ("refundReleasedAt", Some(NULL)),
        ("refundId", Some(&refund)),
        ("completedAt", Some(NULL)),
    ]))
}

/// Whether any of `items` holds `key` under `name`, reading them in order as
/// `some` does.
pub fn holds(items: Js<'_>, name: &str, key: Js<'_>) -> Result<bool, Stop> {
    for item in list(items)? {
        if same(member(Some(item), name)?, key) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// `applyRemedyEffectFact`.
pub fn apply_fact(remedy: Js<'_>, fact: Js<'_>) -> Result<Value, Stop> {
    let mut effects = Vec::new();
    for effect in list(member(remedy, "effects")?)? {
        let of = |key| member(Some(effect), key);
        if !same(of("effect")?, member(fact, "effect")?)
            || holds(
                of("facts")?,
                "idempotencyKey",
                member(fact, "idempotencyKey")?,
            )?
        {
            effects.push(effect.clone());
            continue;
        }
        let mut facts = list(of("facts")?)?.to_vec();
        facts.push(fact.unwrap_or(NULL).clone());
        let facts = ordered(&facts)?;
        let status = effect_status(&facts, of("waiver")?)?;
        let mut next = fields(Some(effect))?;
        set(&mut next, "facts", Some(&Value::Array(facts)));
        set(&mut next, "status", Some(&status));
        effects.push(Value::Object(next));
    }
    let status = json!(execution_status(&effects, member(remedy, "completedAt")?)?);
    let refund = latest_refund(&effects)?;
    let mut next = fields(remedy)?;
    set(&mut next, "effects", Some(&Value::Array(effects)));
    set(&mut next, "status", Some(&status));
    set(&mut next, "refundId", Some(&refund));
    Ok(Value::Object(next))
}

/// `applyRemedyEffectWaiver`.
pub fn apply_waiver(remedy: Js<'_>, kind: Js<'_>, waiver: Js<'_>) -> Result<Value, Stop> {
    let mut effects = Vec::new();
    for effect in list(member(remedy, "effects")?)? {
        if !same(member(Some(effect), "effect")?, kind) {
            effects.push(effect.clone());
            continue;
        }
        let facts = spread(member(Some(effect), "facts")?)?;
        let status = effect_status(facts, waiver)?;
        let mut next = fields(Some(effect))?;
        set(&mut next, "waiver", waiver);
        set(&mut next, "status", Some(&status));
        effects.push(Value::Object(next));
    }
    let status = json!(execution_status(&effects, member(remedy, "completedAt")?)?);
    let mut next = fields(remedy)?;
    set(&mut next, "effects", Some(&Value::Array(effects)));
    set(&mut next, "status", Some(&status));
    Ok(Value::Object(next))
}

/// One entry of the workflow's audit trail (`auditEntry`). An entry without
/// an actor is the system's.
struct Audit<'a> {
    action: &'a str,
    actor: Option<(Js<'a>, Js<'a>)>,
    reason: Js<'a>,
    rationale: Js<'a>,
    references: Js<'a>,
    at: Js<'a>,
    correlation: Js<'a>,
}

/// `{ ...workflow, ...changes, auditTrail: [...workflow.auditTrail, entry] }`.
fn audited(workflow: Js<'_>, changes: &[(&str, Js<'_>)], entry: Audit<'_>) -> Result<Value, Stop> {
    let or = |value: Js<'_>, other: Value| {
        if nullish(value) {
            other
        } else {
            value.unwrap_or(NULL).clone()
        }
    };
    let (kind, (actor, permission)) = match entry.actor {
        Some(actor) => ("human", actor),
        None => ("system", (Some(NULL), Some(NULL))),
    };
    let mut trail = spread(member(workflow, "auditTrail")?)?.to_vec();
    trail.push(object(&[
        ("action", Some(&json!(entry.action))),
        ("actorType", Some(&json!(kind))),
        ("actorAccountId", actor),
        ("permissionUsed", permission),
        ("reasonCode", entry.reason),
        ("rationale", Some(&or(entry.rationale, Value::Null))),
        ("evidenceReferences", Some(&or(entry.references, json!([])))),
        ("occurredAt", entry.at),
        ("correlationId", entry.correlation),
    ]));
    let mut next = fields(workflow)?;
    for (key, value) in changes {
        set(&mut next, key, *value);
    }
    set(&mut next, "auditTrail", Some(&Value::Array(trail)));
    Ok(Value::Object(next))
}

fn seen(workflow: Js<'_>, correlation: Js<'_>) -> Result<bool, Stop> {
    holds(
        member(workflow, "auditTrail")?,
        "correlationId",
        correlation,
    )
}

/// `applyRemedyReservationFact`. `None` leaves the workflow as it is.
pub fn reserve(workflow: Js<'_>, fact: Js<'_>) -> Result<Option<Value>, Stop> {
    let key = member(fact, "idempotencyKey")?;
    if !is(member(fact, "effect")?, "coverage-reservation") || seen(workflow, key)? {
        return Ok(None);
    }
    let reserved = is(member(fact, "outcome")?, "satisfied");
    let status = member(workflow, "status")?;
    let follows = [
        "reservation-pending",
        "reservation-rejected",
        "approval-pending",
    ]
    .into_iter()
    .any(|driven| is(status, driven));
    let reason = member(fact, "reasonCode")?;
    let (reservation, next, action) = if reserved {
        ("reserved", "approval-pending", "reservation-reserved")
    } else {
        ("rejected", "reservation-rejected", "reservation-rejected")
    };
    let next = json!(next);
    audited(
        workflow,
        &[
            ("reservationStatus", Some(&json!(reservation))),
            ("reservationReasonCode", reason),
            ("status", if follows { Some(&next) } else { status }),
        ],
        Audit {
            action,
            actor: None,
            reason,
            rationale: None,
            references: None,
            at: member(fact, "occurredAt")?,
            correlation: key,
        },
    )
    .map(Some)
}

/// `applyRemedyApproval`.
pub fn approve(workflow: Js<'_>, approval: Js<'_>) -> Result<Option<Value>, Stop> {
    let key = member(approval, "idempotencyKey")?;
    let approvals = member(workflow, "approvals")?;
    if holds(approvals, "idempotencyKey", key)? {
        return Ok(None);
    }
    let mut approvals = list(approvals)?.to_vec();
    approvals.push(approval.unwrap_or(NULL).clone());
    let enough = match member(workflow, "requiredApprovalCount")? {
        None => false,
        Some(Value::Null | Value::Bool(_)) => true,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| approvals.len() as f64 >= n),
        Some(_) => return Err(Stop::Coercion),
    };
    let status = if enough
        && (!truthy(member(workflow, "requiresElevatedApproval")?)
            || holds(
                Some(&Value::Array(approvals.clone())),
                "permissionUsed",
                Some(&json!(ELEVATED)),
            )?) {
        "approved"
    } else {
        "approval-pending"
    };
    let of = |name| member(approval, name);
    audited(
        workflow,
        &[
            ("approvals", Some(&Value::Array(approvals))),
            ("status", Some(&json!(status))),
        ],
        Audit {
            action: "approval",
            actor: Some((of("approvedByAccountId")?, of("permissionUsed")?)),
            reason: of("reasonCode")?,
            rationale: of("rationale")?,
            references: of("evidenceReferences")?,
            at: of("approvedAt")?,
            correlation: key,
        },
    )
    .map(Some)
}

/// `markRemedyWorkflowAuthorized`.
pub fn authorize(workflow: Js<'_>, at: Js<'_>) -> Result<Option<Value>, Stop> {
    if is(member(workflow, "status")?, "authorized") {
        return Ok(None);
    }
    let terms = member(workflow, "terms")?;
    audited(
        workflow,
        &[("status", Some(&json!("authorized")))],
        Audit {
            action: "authorization",
            actor: None,
            reason: member(terms, "reasonCode")?,
            rationale: None,
            references: None,
            at,
            correlation: member(terms, "idempotencyKey")?,
        },
    )
    .map(Some)
}

/// `applyRemedyRetryRequest` and, with the correction's own members,
/// `applyRemedyCorrectionRequest`.
pub fn request(workflow: Js<'_>, data: Js<'_>, correction: bool) -> Result<Option<Value>, Stop> {
    let of = |name| member(data, name);
    if seen(workflow, of("idempotencyKey")?)? {
        return Ok(None);
    }
    let corrected = json!("correction-requested");
    let changes = [
        ("status", Some(&corrected)),
        ("correctionReasonCode", of("reasonCode")?),
    ];
    audited(
        workflow,
        if correction { &changes[..] } else { &[] },
        Audit {
            action: if correction {
                "correction-requested"
            } else {
                "retry-requested"
            },
            actor: Some((of("requestedByAccountId")?, of("permissionUsed")?)),
            reason: of("reasonCode")?,
            rationale: of("rationale")?,
            references: if correction {
                of("evidenceReferences")?
            } else {
                None
            },
            at: of("requestedAt")?,
            correlation: of("idempotencyKey")?,
        },
    )
    .map(Some)
}

/// `applyRemedyWaiverAudit`.
pub fn waive(workflow: Js<'_>, waiver: Js<'_>) -> Result<Option<Value>, Stop> {
    let of = |name| member(waiver, name);
    if seen(workflow, of("idempotencyKey")?)? {
        return Ok(None);
    }
    audited(
        workflow,
        &[],
        Audit {
            action: "effect-waived",
            actor: Some((of("actorAccountId")?, of("permissionUsed")?)),
            reason: of("reasonCode")?,
            rationale: of("rationale")?,
            references: of("evidenceReferences")?,
            at: of("waivedAt")?,
            correlation: of("idempotencyKey")?,
        },
    )
    .map(Some)
}

/// `addAutoCloseWindow`: seven days on, in UTC. The incumbent adds them in its
/// process's time zone, which the image and chart leave at UTC (see the README).
/// `new Date(undefined)` renders as a throw and `new Date(null)` is the epoch.
pub fn auto_close(completed_at: Js<'_>) -> Result<String, Stop> {
    let from = match completed_at {
        None => return Err(Stop::Poison),
        Some(Value::Null) => 0,
        Some(Value::String(at)) => match time::parse(at) {
            time::Parsed::Ms(ms) => ms,
            time::Parsed::NaN => return Err(Stop::Poison),
            time::Parsed::Unknown => return Err(Stop::Time),
        },
        Some(_) => return Err(Stop::Time),
    };
    time::iso(time::add_days(from, 7)).ok_or(Stop::Time)
}

/// What a remedy fact does to the page it read.
struct Change<'a> {
    remedy: Value,
    /// `None` keeps the page's.
    approval: Option<Value>,
    deferred: Vec<Value>,
    updated_at: Js<'a>,
    /// `None` keeps the page's; `Some(None)` clears it.
    auto_close: Option<Option<String>>,
}

/// `remedyClosureBlockingReasons`, or the approval still in the way.
fn blocking(remedy: Js<'_>, approval: Js<'_>) -> Result<Vec<String>, Stop> {
    let mut reasons = Vec::new();
    if truthy(remedy) {
        if truthy(member(remedy, "completedAt")?) {
            return Ok(reasons);
        }
        for effect in list(member(remedy, "effects")?)? {
            let status = member(Some(effect), "status")?;
            if !is(status, "satisfied") && !is(status, "waived") {
                let effect = text(member(Some(effect), "effect")?)?;
                reasons.push(format!("{effect}:{}", text(status)?));
            }
        }
    } else if truthy(approval) {
        let status = text(member(approval, "status")?)?;
        reasons.push(format!("remedy-approval:{status}"));
    }
    Ok(reasons)
}

/// `remedyCasePresentation`.
fn presentation(page: &Map<String, Value>, remedy: Js<'_>) -> Result<&'static str, Stop> {
    if is(page.get("status"), "closed") {
        return Ok("closed");
    }
    if nullish(page.get("resolution")) {
        return Ok("decision-pending");
    }
    if !truthy(remedy) {
        return Ok("decision-made");
    }
    let status = member(remedy, "status")?;
    Ok(if is(status, "completed") {
        "remedy-completed"
    } else if is(status, "action-required") {
        "action-required"
    } else {
        "remedy-in-progress"
    })
}

/// `remedyNextAction(remedy) ?? nextApprovalAction`.
fn next_action(remedy: Js<'_>, approval: Js<'_>) -> Result<Option<String>, Stop> {
    if truthy(remedy) && !truthy(member(remedy, "completedAt")?) {
        for (status, action) in [
            ("failed-terminal", "repair-or-authorized-override"),
            ("failed-retryable", "retry"),
            ("pending", "await"),
        ] {
            for effect in list(member(remedy, "effects")?)? {
                if is(member(Some(effect), "status")?, status) {
                    let effect = text(member(Some(effect), "effect")?)?;
                    return Ok(Some(format!("{action}:{effect}")));
                }
            }
        }
    }
    let status = if nullish(approval) {
        None
    } else {
        member(approval, "status")?
    };
    Ok([
        ("reservation-pending", "await:coverage-reservation"),
        ("reservation-rejected", "correction:coverage-reservation"),
        ("approval-pending", "approve:remedy"),
        ("correction-requested", "escalate:correction"),
    ]
    .into_iter()
    .find(|(of, _)| is(status, of))
    .map(|(_, action)| action.to_owned()))
}

/// `repairGuidance`.
fn guidance(remedy: Js<'_>) -> Result<Vec<String>, Stop> {
    let mut lines = Vec::new();
    if !truthy(remedy) {
        return Ok(lines);
    }
    for effect in list(member(remedy, "effects")?)? {
        let status = member(Some(effect), "status")?;
        let verb = if is(status, "failed-retryable") {
            "retry"
        } else if is(status, "failed-terminal") {
            "repair"
        } else {
            continue;
        };
        let reason = match spread(member(Some(effect), "facts")?)?.last() {
            None => None,
            latest => member(latest, "reasonCode")?,
        };
        let reason = if nullish(reason) {
            "unknown".to_owned()
        } else {
            text(reason)?
        };
        let effect = text(member(Some(effect), "effect")?)?;
        lines.push(format!("{verb}:{effect}:{reason}"));
    }
    Ok(lines)
}

/// `writeRemedyProjection`.
fn write(
    data: Js<'_>,
    page: &Map<String, Value>,
    change: Change<'_>,
) -> Result<Option<Statement>, Stop> {
    let remedy = Some(&change.remedy);
    let approval = change.approval.as_ref().or(page.get("remedy_approval"));
    let closure = is(page.get("status"), "resolved")
        && if matches!(approval, Some(Value::Null)) {
            change.remedy.is_null()
        } else {
            !nullish(remedy) && is(member(remedy, "status")?, "completed")
        };
    let auto_close = change.auto_close;
    Ok(Some(Statement {
        sql: REMEDY_SQL,
        values: vec![
            bind(member(data, "supportRequestId")?)?,
            present(remedy),
            Some(js::stringify(&Value::Array(change.deferred))),
            Some(presentation(page, remedy)?.to_owned()),
            Some(closure.to_string()),
            Some(js::stringify(&json!(blocking(remedy, approval)?))),
            next_action(remedy, approval)?,
            Some(js::stringify(&json!(guidance(remedy)?))),
            present(approval),
            bind(change.updated_at)?,
            Some(auto_close.is_some().to_string()),
            auto_close.flatten(),
        ],
    }))
}

/// `value?.terms.remedyId`.
pub fn workflow_remedy(approval: Js<'_>) -> Result<Js<'_>, Stop> {
    if nullish(approval) {
        return Ok(None);
    }
    member(member(approval, "terms")?, "remedyId")
}

/// The write a remedy fact makes over the page it read, or none.
pub fn decide<'a>(
    kind: &str,
    data: Js<'a>,
    page: &Map<String, Value>,
) -> Result<Option<Statement>, Stop> {
    let of = |name| member(data, name);
    let row = |name: &str| page.get(name).unwrap_or(NULL);
    let (remedy, approval) = (row("remedy"), row("remedy_approval"));
    let deferred = match row("deferred_remedy_effect_facts") {
        Value::Null => &[][..],
        facts => list(Some(facts))?,
    };
    let remedy_id = of("remedyId")?;
    // What most facts change nothing of.
    let keep = |updated_at: Js<'a>| Change {
        remedy: remedy.clone(),
        approval: None,
        deferred: deferred.to_vec(),
        updated_at,
        auto_close: None,
    };
    let change = match kind {
        REMEDY_PROPOSED => {
            let workflow = of("workflow")?;
            let mut current = workflow.unwrap_or(NULL).clone();
            let mut matching = Vec::new();
            for entry in deferred {
                let entry = Some(entry);
                let terms = member(workflow, "terms")?;
                if same(member(entry, "remedyId")?, member(terms, "remedyId")?)
                    && same(member(entry, "coverageId")?, member(terms, "coverageId")?)
                {
                    matching.push(entry);
                }
            }
            for entry in matching {
                if let Some(next) = reserve(Some(&current), member(entry, "fact")?)? {
                    current = next;
                }
            }
            Change {
                approval: Some(current),
                auto_close: Some(None),
                ..keep(member(workflow, "proposedAt")?)
            }
        }
        REMEDY_APPROVED | RETRY_REQUESTED | CORRECTION_REQUESTED => {
            if !truthy(Some(approval)) || !same(workflow_remedy(Some(approval))?, remedy_id) {
                return Ok(None);
            }
            let (next, at) = match kind {
                REMEDY_APPROVED => {
                    let given = of("approval")?;
                    (
                        approve(Some(approval), given)?,
                        member(given, "approvedAt")?,
                    )
                }
                kind => (
                    request(Some(approval), data, kind == CORRECTION_REQUESTED)?,
                    of("requestedAt")?,
                ),
            };
            Change {
                approval: next,
                ..keep(at)
            }
        }
        REMEDY_AUTHORIZED => {
            let mut facts = Vec::new();
            for entry in deferred {
                let entry = Some(entry);
                let coverage = member(entry, "coverageId")?;
                if same(member(entry, "remedyId")?, remedy_id)
                    && (nullish(coverage) || same(coverage, of("coverageId")?))
                {
                    facts.push(member(entry, "fact")?);
                }
            }
            let at = of("occurredAt")?;
            Change {
                remedy: create(data, &facts)?,
                approval: if truthy(Some(approval)) {
                    authorize(Some(approval), at)?
                } else {
                    None
                },
                auto_close: Some(None),
                ..keep(at)
            }
        }
        EFFECT_RECORDED => {
            let fact = of("fact")?;
            let at = member(fact, "occurredAt")?;
            let held = if remedy.is_null() {
                None
            } else {
                member(Some(remedy), "remedyId")?
            };
            let applied = same(held, remedy_id);
            let mut change = keep(at);
            if applied {
                change.remedy = apply_fact(Some(remedy), fact)?;
            } else {
                let key = member(fact, "idempotencyKey")?;
                let mut known = false;
                for entry in deferred {
                    let entry = member(Some(entry), "fact")?;
                    if same(member(entry, "idempotencyKey")?, key) {
                        known = true;
                        break;
                    }
                }
                if !known {
                    change.deferred.push(data.unwrap_or(NULL).clone());
                }
            }
            if same(workflow_remedy(Some(approval))?, remedy_id) {
                change.approval = reserve(Some(approval), fact)?;
            }
            change
        }
        EFFECT_WAIVED | REFUND_RELEASED | REMEDY_COMPLETED => {
            if !truthy(Some(remedy)) || !same(member(Some(remedy), "remedyId")?, remedy_id) {
                return Ok(None);
            }
            match kind {
                EFFECT_WAIVED => {
                    let waiver = of("waiver")?;
                    let mut change = keep(member(waiver, "waivedAt")?);
                    change.remedy = apply_waiver(Some(remedy), of("effect")?, waiver)?;
                    if same(workflow_remedy(Some(approval))?, remedy_id) {
                        change.approval = waive(Some(approval), waiver)?;
                    }
                    change
                }
                REFUND_RELEASED => {
                    let at = of("occurredAt")?;
                    let mut next = fields(Some(remedy))?;
                    set(&mut next, "refundReleasedAt", at);
                    Change {
                        remedy: Value::Object(next),
                        ..keep(at)
                    }
                }
                _ => {
                    let at = of("completedAt")?;
                    let mut next = fields(Some(remedy))?;
                    set(&mut next, "status", Some(&json!("completed")));
                    set(&mut next, "completedAt", at);
                    set(&mut next, "refundId", of("refundId")?);
                    Change {
                        remedy: Value::Object(next),
                        auto_close: Some(Some(auto_close(at)?)),
                        ..keep(at)
                    }
                }
            }
        }
        _ => return Err(Stop::Data),
    };
    write(data, page, change)
}
