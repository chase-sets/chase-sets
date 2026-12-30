//! The support case a remedy effect is recorded on: `evolveSupportRequest` for
//! the members `RecordSupportRemedyEffect` reads, and that command's decision.
use crate::{Effect, Stop};
use chase_sets_projection_runner::{Fact, js, time};
use chase_sets_support_request_page_runner::{
    remedy::{
        apply_fact, apply_waiver, approve, authorize, auto_close, create, holds, request, reserve,
        waive, workflow_remedy,
    },
    resolution::normalize,
    value::{Js, NULL, fields, is, list, member, nullish, object, same, set, text, truthy},
};
use serde_json::{Value, json};

pub const EFFECT_RECORDED: &str = "support.support-request.remedy-effect-recorded";
pub const REFUND_RELEASED: &str = "support.support-request.refund-released.v1";
pub const REMEDY_COMPLETED: &str = "support.support-request.remedy-completed.v1";
const CSAT_OUTCOME: &str = "platform-operations.csat-outcome-fact.v1";

/// An event the command decides.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub kind: &'static str,
    pub payload: Value,
}

/// What the command reads of a folded support case.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Case {
    /// The id it was opened with. None is a case that is not opened.
    id: Option<String>,
    remedy: Value,
    approval: Value,
    /// The effects recorded before their remedy was authorized, each the
    /// recorded event's whole data.
    deferred: Vec<Value>,
}

/// `remedyHasProcessedFact` of a remedy that exists.
fn processed(remedy: Js<'_>, key: Js<'_>) -> Result<bool, Stop> {
    for effect in list(member(remedy, "effects")?)? {
        if holds(member(Some(effect), "facts")?, "idempotencyKey", key)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether one of the deferred effects has this fact's key.
fn deferred(entries: &[Value], fact: Js<'_>) -> Result<bool, Stop> {
    for entry in entries {
        let held = member(member(Some(entry), "fact")?, "idempotencyKey")?;
        if same(held, member(fact, "idempotencyKey")?) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// `requiredText`: a value that is not text has no `trim`.
fn required(value: Js<'_>) -> Result<&str, Stop> {
    match value.and_then(Value::as_str).map(js::trim) {
        None | Some("") => Err(Stop::Poison),
        Some(text) => Ok(text),
    }
}

/// `isoTimestamp`.
fn timestamp(value: Js<'_>) -> Result<&str, Stop> {
    let text = required(value)?;
    match time::parse(text) {
        time::Parsed::Ms(_) => Ok(text),
        time::Parsed::NaN => Err(Stop::Poison),
        time::Parsed::Unknown => Err(Stop::Time),
    }
}

impl Case {
    /// A whole stream folded.
    pub fn fold(history: &[Fact]) -> Result<Self, Stop> {
        let mut case = Self::default();
        for event in history {
            case.evolve(&event.kind, &event.payload)?;
        }
        Ok(case)
    }

    /// `state.remedy?.remedyId === event.data.remedyId`.
    fn remedies(&self, id: Js<'_>) -> Result<bool, Stop> {
        let held = match &self.remedy {
            Value::Null => None,
            remedy => member(Some(remedy), "remedyId")?,
        };
        Ok(same(held, id))
    }

    /// `getAuthorizedRefundTrigger`: what releases the refund of remedy `id`, when
    /// that is the one the case was given.
    pub fn refund_trigger(&self, id: Js<'_>) -> Result<Js<'_>, Stop> {
        if self.remedies(id)? {
            return member(Some(&self.remedy), "refundTrigger");
        }
        Ok(None)
    }

    /// Keeps what a change makes of the approval workflow of remedy `id`.
    fn approval(
        &mut self,
        id: Js<'_>,
        change: impl FnOnce(Js<'_>) -> Result<Option<Value>, Stop>,
    ) -> Result<(), Stop> {
        let held = Some(&self.approval);
        if same(workflow_remedy(held)?, id)
            && let Some(next) = change(held)?
        {
            self.approval = next;
        }
        Ok(())
    }

    /// `evolveSupportRequest`.
    pub fn evolve(&mut self, kind: &str, payload: &Value) -> Result<(), Stop> {
        let data = Some(payload);
        let of = |name| member(data, name);
        let id = of("remedyId")?;
        let Some(name) = kind.strip_prefix("support.support-request.") else {
            return if kind == CSAT_OUTCOME {
                Ok(())
            } else {
                Err(Stop::Poison)
            };
        };
        match name {
            "opened" => {
                // A case opened under anything but text is not one a command wrote.
                let Some(Value::String(id)) = of("supportRequestId")? else {
                    return Err(Stop::Coercion);
                };
                *self = Self {
                    id: Some(id.clone()),
                    ..Self::default()
                };
            }
            "affected-line-items-recorded"
            | "escalated"
            | "closed"
            | "cancelled"
            | "response-reminder-emitted"
            | "review-reminder-emitted"
            | "return-delivered"
            | "return-condition-disputed"
            | "return-decided"
            | "return-refund-released"
            | "platform-coverage-requested.v1"
            | "participant-attempt-recorded" => {}
            // Each reads a member of the part it records, and throws without it.
            "evidence-submitted" => {
                member(of("evidence")?, "submittedAt")?;
            }
            "response-recorded" => {
                member(of("response")?, "submittedAt")?;
            }
            "offer-accepted" | "offer-declined" => {
                member(of("offer")?, "decidedAt")?;
            }
            "resolved" => {
                normalize(of("resolution")?, of("flowType")?)?;
            }
            "remedy-proposed" => self.approval = of("workflow")?.unwrap_or(NULL).clone(),
            "remedy-approved" => {
                let approval = of("approval")?;
                self.approval(id, |held| approve(held, approval))?;
            }
            "remedy-effect-retry-requested" => {
                self.approval(id, |held| request(held, data, false))?;
            }
            "remedy-correction-requested" => {
                self.approval(id, |held| request(held, data, true))?;
            }
            "remedy-authorized.v1" => {
                let mut facts = Vec::new();
                for entry in &self.deferred {
                    let entry = Some(entry);
                    let coverage = member(entry, "coverageId")?;
                    if same(member(entry, "remedyId")?, id)
                        && (nullish(coverage) || same(coverage, of("coverageId")?))
                    {
                        facts.push(member(entry, "fact")?);
                    }
                }
                self.remedy = create(data, &facts)?;
                if truthy(Some(&self.approval))
                    && let Some(next) = authorize(Some(&self.approval), of("occurredAt")?)?
                {
                    self.approval = next;
                }
            }
            "remedy-effect-recorded" => {
                let fact = of("fact")?;
                if self.remedies(id)? {
                    self.remedy = apply_fact(Some(&self.remedy), fact)?;
                } else if deferred(&self.deferred, fact)? {
                    return Ok(());
                } else {
                    self.deferred.push(payload.clone());
                }
                self.approval(id, |held| reserve(held, fact))?;
            }
            "remedy-effect-waived" => {
                if self.remedies(id)? {
                    let waiver = of("waiver")?;
                    self.remedy = apply_waiver(Some(&self.remedy), of("effect")?, waiver)?;
                    self.approval(id, |held| waive(held, waiver))?;
                }
            }
            "refund-released.v1" => {
                if self.remedies(id)? {
                    let mut next = fields(Some(&self.remedy))?;
                    set(&mut next, "refundReleasedAt", of("occurredAt")?);
                    self.remedy = Value::Object(next);
                }
            }
            "remedy-completed.v1" => {
                if self.remedies(id)? {
                    let at = of("completedAt")?;
                    let mut next = fields(Some(&self.remedy))?;
                    set(&mut next, "status", Some(&json!("completed")));
                    set(&mut next, "completedAt", at);
                    set(&mut next, "refundId", of("refundId")?);
                    // The close date is not kept, but a time it cannot be made
                    // from throws.
                    auto_close(at)?;
                    self.remedy = Value::Object(next);
                }
            }
            _ => return Err(Stop::Poison),
        }
        Ok(())
    }

    /// `RecordSupportRemedyEffect`: the effect, and with a remedy the refund it
    /// releases and the remedy it completes. A case's status is not read.
    pub fn record(&self, effect: &Effect<'_>) -> Result<Vec<Decision>, Stop> {
        let Some(id) = &self.id else {
            return Err(Stop::Poison);
        };
        let fact = json!({
            "effect": effect.kind,
            "outcome": "satisfied",
            "sourceFactType": effect.source_type,
            "sourceFactId": required(Some(&json!(effect.source_id)))?,
            "idempotencyKey": required(effect.key)?,
            "occurredAt": timestamp(effect.at)?,
            "reasonCode": effect.reason,
            "refundId": null,
            "amount": null,
            "currencyCode": null,
            "allocation": null,
        });
        let remedy = Some(&self.remedy).filter(|remedy| truthy(Some(*remedy)));
        if (remedy.is_some() && processed(remedy, fact.get("idempotencyKey"))?)
            || deferred(&self.deferred, Some(&fact))?
        {
            return Ok(vec![]);
        }
        // No source writes an id that is not text, and a comparison of two
        // others is not worth porting.
        let Some(Value::String(remedy_id)) = effect.remedy else {
            return Err(Stop::Coercion);
        };
        if let Some(remedy) = remedy
            && (!is(member(Some(remedy), "remedyId")?, remedy_id)
                || !holds(
                    member(Some(remedy), "effects")?,
                    "effect",
                    Some(&json!(effect.kind)),
                )?)
        {
            return Err(Stop::Poison);
        }
        let mut decided = vec![Decision {
            kind: EFFECT_RECORDED,
            payload: json!({
                "supportRequestId": id,
                "remedyId": remedy_id,
                "coverageId": null,
                "fact": fact,
            }),
        }];
        if remedy.is_some() {
            let remedy = apply_fact(remedy, Some(&fact))?;
            decided.extend(automatic(&remedy, &fact)?);
        }
        Ok(decided)
    }
}

/// `effectSatisfied`: an effect the remedy does not have is satisfied.
fn satisfied(remedy: Js<'_>, kind: &str) -> Result<bool, Stop> {
    for effect in list(member(remedy, "effects")?)? {
        let effect = Some(effect);
        if is(member(effect, "effect")?, kind) {
            return settled(effect);
        }
    }
    Ok(true)
}

fn settled(effect: Js<'_>) -> Result<bool, Stop> {
    let status = member(effect, "status")?;
    Ok(is(status, "satisfied") || is(status, "waived"))
}

/// `refundTriggerSatisfied`. A trigger without an effect of its own, as an
/// immediate one, waits for nothing.
fn triggered(remedy: Js<'_>) -> Result<bool, Stop> {
    let effect = match member(remedy, "refundTrigger")?.and_then(Value::as_str) {
        Some("delivered") => "return-delivered",
        Some("carrier-accepted") => "carrier-accepted",
        Some("facility-intake") => "facility-intake",
        Some("operator-release") => "operator-release",
        _ => return Ok(true),
    };
    satisfied(remedy, effect)
}

/// `appendAutomaticRemedyEvents`, at the fact's time and because of it.
fn automatic(remedy: &Value, fact: &Value) -> Result<Vec<Decision>, Stop> {
    let remedy = Some(remedy);
    let of = |name| member(remedy, name);
    let (at, cause) = (fact.get("occurredAt"), fact.get("sourceFactId"));
    let one = json!(1);
    let shared = [
        ("factSchemaVersion", Some(&one)),
        ("supportRequestId", of("supportRequestId")?),
        ("remedyId", of("remedyId")?),
        ("coverageId", of("coverageId")?),
        ("allocation", of("allocation")?),
        ("causationId", cause),
        ("policyVersion", of("policyVersion")?),
        ("occurredAt", at),
    ];
    let key = |suffix: &str| -> Result<Value, Stop> {
        let key = text(of("authorizationIdempotencyKey")?)?;
        Ok(json!(format!("{key}:{suffix}")))
    };
    let mut decided = Vec::new();
    let mut released = of("refundReleasedAt")? != Some(NULL);
    if !released && satisfied(remedy, "coverage-reservation")? && triggered(remedy)? {
        let refund = of("remedy")?;
        let own = [
            ("refundAmount", member(refund, "amount")?),
            ("currencyCode", member(refund, "currencyCode")?),
            ("refundTrigger", of("refundTrigger")?),
            ("idempotencyKey", Some(&key("refund-released")?)),
        ];
        decided.push(Decision {
            kind: REFUND_RELEASED,
            payload: object(&[&shared[..], &own[..]].concat()),
        });
        released = true;
    }
    let mut complete = released && of("completedAt")? == Some(NULL);
    for effect in list(of("effects")?)? {
        complete = complete && settled(Some(effect))?;
    }
    if complete {
        let own = [
            ("refundId", of("refundId")?),
            ("returnDirective", of("returnDirective")?),
            ("completedAt", at),
            ("idempotencyKey", Some(&key("remedy-completed")?)),
        ];
        decided.push(Decision {
            kind: REMEDY_COMPLETED,
            payload: object(&[&shared[..], &own[..]].concat()),
        });
    }
    Ok(decided)
}
