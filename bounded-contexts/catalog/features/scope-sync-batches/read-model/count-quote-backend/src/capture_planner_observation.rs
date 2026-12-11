//! Project the output and count-source observations of one Catalog planner
//! resolution. No second plan, count read, or confirmation is performed here.

use serde_json::{
    Value, from_str, json,
    value::{RawValue, to_raw_value},
};

use crate::{
    capture_schema::{object, planner},
    count_fingerprint,
    fingerprint::Fields,
    schema::string,
};

#[derive(Clone, Copy)]
pub enum CapturePlannerReadMode<'a> {
    Preview,
    PreConfirm { compared_fingerprint: &'a str },
}

/// From the planner and count reader that served this single invocation, not
/// separate reads of current state or a caller's proposed plan.
pub struct CapturePlannerObservation<'a> {
    pub preview: &'a RawValue,
    pub plans: &'a [&'a RawValue],
    pub winners: &'a [&'a RawValue],
}

#[derive(Debug)]
pub struct CapturedPlannerRead {
    pub evidence: Box<RawValue>,
    pub response: Box<RawValue>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct PlannerObservationRefused;

pub fn capture_count_planner_read(
    request_id: &str,
    mode: CapturePlannerReadMode<'_>,
    observation: CapturePlannerObservation<'_>,
) -> Result<CapturedPlannerRead, PlannerObservationRefused> {
    project(request_id, mode, observation).ok_or(PlannerObservationRefused)
}

fn project(
    request_id: &str,
    mode: CapturePlannerReadMode<'_>,
    observation: CapturePlannerObservation<'_>,
) -> Option<CapturedPlannerRead> {
    if observation.plans.len() > 1 || observation.winners.len() > 2 {
        return None;
    }
    let preview = object(observation.preview)?;
    let fingerprint = string(preview.get("planFingerprint")?)?;
    let allowed = from_str::<bool>(preview.get("confirmAllowed")?.get()).ok()?;
    let mut selected = Vec::with_capacity(3);
    let scopes = observation
        .plans
        .iter()
        .map(|entry| capture_scope(entry, &mut selected))
        .collect::<Option<Vec<_>>>()?;
    let winners = capture_winners(observation.winners, &selected)?;
    let (phase, compared, refusal) = match mode {
        CapturePlannerReadMode::Preview => (
            "preview",
            None,
            (!allowed).then_some("scope_sync_batch_blocked"),
        ),
        CapturePlannerReadMode::PreConfirm {
            compared_fingerprint,
        } => (
            "pre-confirm",
            Some(compared_fingerprint),
            if compared_fingerprint != fingerprint {
                Some("scope_sync_batch_stale_preview")
            } else {
                (!allowed).then_some("scope_sync_batch_blocked")
            },
        ),
    };
    let eligible = refusal.is_none();
    let evidence = to_raw_value(&json!({
        "phase": phase, "requestId": request_id,
        "planFingerprint": fingerprint, "comparedFingerprint": compared,
        "eligible": eligible, "refusal": refusal.map(|code| code.replace('_', "-")),
        "effectsCapability": false,
        "plan": {
            "selection": preview.get("selection")?, "budget": preview.get("budget")?,
            "resolvedAt": preview.get("resolvedAt")?, "status": preview.get("status")?,
            "blockers": blockers(preview.get("blockers")?)?, "scopes": scopes,
        },
        "winners": winners,
    }))
    .ok()?;
    if !planner::read(&evidence) {
        return None;
    }
    let response = if let Some(compared) = compared {
        to_raw_value(&json!({
            "comparedFingerprint": compared, "currentFingerprint": fingerprint,
            "eligible": eligible, "refusal": refusal, "effectsCapability": false,
        }))
        .ok()?
    } else {
        observation.preview.to_owned()
    };
    Some(CapturedPlannerRead { response, evidence })
}

fn blockers(raw: &RawValue) -> Option<Vec<Value>> {
    from_str::<Vec<&RawValue>>(raw.get())
        .ok()?
        .into_iter()
        .map(|blocker| {
            let row = object(blocker)?;
            Some(json!({
                "code": row.get("code")?, "scopeRecordId": row.get("scopeRecordId")?,
                "providerKey": row.get("providerKey")?,
            }))
        })
        .collect()
}

fn blocker_codes(raw: &RawValue) -> Option<Vec<&RawValue>> {
    from_str::<Vec<&RawValue>>(raw.get())
        .ok()?
        .into_iter()
        .map(|blocker| object(blocker)?.get("code").copied())
        .collect()
}

fn capture_scope<'a>(raw: &'a RawValue, selected: &mut Vec<SelectedUnit<'a>>) -> Option<Value> {
    let entry = object(raw)?;
    let participation = object(entry.get("participationPreview")?)?;
    let units = from_str::<Vec<&RawValue>>(participation.get("units")?.get()).ok()?;
    if units.len() > 3 {
        return None;
    }
    let units = units
        .into_iter()
        .map(|unit| capture_unit(unit, selected))
        .collect::<Option<Vec<_>>>()?;
    Some(json!({
        "scopeRecordId": entry.get("scopeRecordId")?,
        "scopeRecordVersion": entry.get("scopeRecordVersion")?,
        "mappingVersions": entry.get("mappingVersions")?,
        "profileVersions": entry.get("profileVersions")?,
        "scope": entry.get("scope")?, "providerUnitCount": entry.get("providerUnitCount")?,
        "status": participation.get("status")?, "startAllowed": participation.get("startAllowed")?,
        "blockers": blockers(entry.get("blockers")?)?,
        "participationBlockers": blocker_codes(participation.get("blockers")?)?,
        "units": units,
    }))
}

#[derive(PartialEq, Eq)]
struct Profile {
    unit: String,
    key: String,
    version: String,
}

impl Profile {
    fn read(fields: &Fields<'_>) -> Option<Self> {
        Some(Self {
            unit: string(fields.get("unitKey")?)?,
            key: string(fields.get("profileKey")?)?,
            version: string(fields.get("profileVersion")?)?,
        })
    }
}

struct SelectedUnit<'a> {
    profile: Profile,
    consumed: Option<&'a RawValue>,
}

fn capture_unit<'a>(raw: &'a RawValue, selected: &mut Vec<SelectedUnit<'a>>) -> Option<Value> {
    let unit = object(raw)?;
    let estimate = object(unit.get("estimate")?)?;
    let source = estimate
        .get("countSource")
        .copied()
        .filter(|s| s.get() != "null");
    let source_id = match source {
        Some(source) => Some(*object(source)?.get("sourceId")?),
        None => None,
    };
    if unit.get("selected")?.get() == "true" && string(unit.get("providerKey")?)? == "scrydex" {
        selected.push(SelectedUnit {
            profile: Profile::read(&unit)?,
            consumed: source,
        });
    }
    Some(json!({
        "providerKey": unit.get("providerKey")?, "unitKey": unit.get("unitKey")?,
        "profileKey": unit.get("profileKey")?, "profileVersion": unit.get("profileVersion")?,
        "selected": unit.get("selected")?, "defaultSelected": unit.get("defaultSelected")?,
        "eligibility": unit.get("eligibility")?, "requirement": unit.get("requirement")?,
        "role": unit.get("role")?, "blockers": blocker_codes(unit.get("blockers")?)?,
        "estimate": {
            "countSourceId": source_id, "targetCount": estimate.get("targetCount")?,
            "estimatedRequestCount": estimate.get("estimatedRequestCount")?,
            "requestStrategy": estimate.get("requestStrategy")?,
            "estimateState": estimate.get("estimateState")?,
            "usageCheckState": estimate.get("usageCheckState"),
        },
    }))
}

fn capture_winners(winners: &[&RawValue], selected: &[SelectedUnit<'_>]) -> Option<Vec<Value>> {
    let mut claimed = [false; 3];
    let mut rows = Vec::with_capacity(winners.len());
    for raw in winners {
        let winner = object(raw)?;
        let query = object(winner.get("query")?)?;
        let profile = Profile::read(&query)?;
        let mut owners = selected
            .iter()
            .enumerate()
            .filter(|(_, unit)| unit.profile == profile);
        let (index, unit) = owners.next()?;
        if owners.next().is_some() || claimed[index] {
            return None;
        }
        claimed[index] = true;
        let source = *winner.get("source")?;
        match unit.consumed {
            None if source.get() == "null" => (),
            Some(consumed)
                if count_fingerprint(consumed).ok()? == count_fingerprint(source).ok()?
                    && count_fingerprint(object(consumed)?.get("query")?).ok()?
                        == count_fingerprint(winner.get("query")?).ok()? =>
            {
                ()
            }
            _ => return None,
        }
        rows.push((
            string(query.get("kind")?)?,
            json!({
                "kind": query.get("kind")?,
                "query": winner.get("query")?, "source": source, "readAt": winner.get("readAt")?,
            }),
        ));
    }
    if selected
        .iter()
        .zip(claimed)
        .any(|(unit, claimed)| unit.consumed.is_some() && !claimed)
    {
        return None;
    }
    // The only valid kinds are cards and sealed; their ASCII order is the
    // incumbent localeCompare order.
    rows.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    Some(rows.into_iter().map(|(_, row)| row).collect())
}
