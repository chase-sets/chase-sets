//! The retained planner read is an observation, not a second plan. The joins
//! here verify the recorded roster and its sources without re-reading either.

use std::collections::HashSet;

use serde_json::{from_str, value::RawValue};

use super::{array, boolean, bounded, budget, count, id, nullable, object, record};
use crate::{
    CountCaptureUnit, count_fingerprint,
    fingerprint::Fields,
    preparation::bounded_integer,
    schema::{count_query, hex64, instant, instant_millis, one_of, shape, string},
};

const PLANNER_PHASE: &[&str] = &["preview", "pre-confirm"];
const KINDS: &[&str] = &["cards", "sealed"];
const CATALOG_MAX: u64 = i32::MAX as u64;

fn records<T>(
    raw: &RawValue,
    max: usize,
    mut decode: impl FnMut(&RawValue) -> Option<T>,
) -> Option<Vec<T>> {
    let values: Vec<&RawValue> = from_str(raw.get()).ok()?;
    if values.len() > max {
        return None;
    }
    values.into_iter().map(&mut decode).collect()
}

fn unique<T: std::hash::Hash + Eq>(keys: impl IntoIterator<Item = T>) -> bool {
    let mut seen = HashSet::new();
    keys.into_iter().all(|key| seen.insert(key))
}

fn unit(raw: &RawValue) -> Option<CountCaptureUnit> {
    from_str(raw.get()).ok()
}

fn units(raw: &RawValue) -> bool {
    // There are exactly three available unit keys; no duplicates are legal.
    records(raw, 3, unit).is_some_and(unique)
}

fn kind_unit(kind: &str) -> Option<CountCaptureUnit> {
    match kind {
        "cards" => Some(CountCaptureUnit::Cards),
        "sealed" => Some(CountCaptureUnit::Sealed),
        _ => None,
    }
}

#[derive(PartialEq, Eq)]
struct Profile {
    unit: CountCaptureUnit,
    key: String,
    version: String,
}

fn profile(fields: &Fields<'_>) -> Option<Profile> {
    let key = fields.get("profileKey")?;
    let version = fields.get("profileVersion")?;
    if !id(key) || !id(version) {
        return None;
    }
    Some(Profile {
        unit: unit(fields.get("unitKey")?)?,
        key: string(key)?,
        version: string(version)?,
    })
}

struct Query {
    profile: Profile,
    kind: String,
    fingerprint: String,
}

fn query(raw: &RawValue) -> Option<Query> {
    if !count_query(raw) {
        return None;
    }
    let fields = object(raw)?;
    let profile = profile(&fields)?;
    let kind = string(fields["kind"])?;
    if Some(profile.unit) != kind_unit(&kind)
        || !one_of(fields["environment"], &["staging"])
        || !id(fields["accountRevision"])
        || !one_of(fields["productDomain"], &["one-piece"])
        || !one_of(fields["languageCode"], &["en"])
        || !one_of(fields["parentValue"], &["OP01"])
    {
        return None;
    }
    Some(Query {
        profile,
        kind,
        fingerprint: count_fingerprint(raw).ok()?,
    })
}

pub(super) fn capture_query(raw: &RawValue) -> bool {
    query(raw).is_some()
}

struct Source {
    source_id: String,
    query_fingerprint: String,
}

fn timestamp(raw: &RawValue) -> Option<i64> {
    instant_millis(&string(raw)?)
}

fn source(raw: &RawValue, page_only: bool) -> Option<Source> {
    let fields = object(raw)?;
    const COMMON: &[&str] = &[
        "query",
        "sourceId",
        "totalCount",
        "pageSize",
        "observedAt",
        "expiresAt",
        "validationKind",
    ];
    const PAGE_ONLY: &[&str] = &["returnedPage", "returnedItemCount"];
    let validation = fields.get("validationKind")?;
    let is_page = one_of(validation, &["page-1-count"]);
    if !(is_page || (!page_only && one_of(validation, &["complete-cache"]))) {
        return None;
    }
    if !shape(&fields, COMMON, if is_page { PAGE_ONLY } else { &[] })
        || !id(fields["sourceId"])
        || timestamp(fields["observedAt"])? > timestamp(fields["expiresAt"])?
    {
        return None;
    }
    let total = bounded_integer(fields["totalCount"], 0, CATALOG_MAX)?;
    let page_size = bounded_integer(fields["pageSize"], 1, CATALOG_MAX)?;
    if is_page
        && !(bounded(fields.get("returnedPage")?, 1, 1)
            && bounded(
                fields.get("returnedItemCount")?,
                total.min(page_size),
                total.min(page_size),
            ))
    {
        return None;
    }
    Some(Source {
        source_id: string(fields["sourceId"])?,
        query_fingerprint: query(fields["query"])?.fingerprint,
    })
}

pub(super) fn count_source(raw: &RawValue, page_only: bool) -> bool {
    source(raw, page_only).is_some()
}

fn plan_selection(raw: &RawValue) -> bool {
    let Some(fields) = object(raw) else {
        return false;
    };
    if fields.get("mode").is_some_and(|v| one_of(v, &["ids"])) {
        shape(&fields, &["mode", "scopeRecordIds"], &[])
            && array(fields["scopeRecordIds"], 0..=1, id)
    } else {
        shape(&fields, &["mode", "query"], &[])
            && one_of(fields["mode"], &["matching-scope"])
            && object(fields["query"]).is_some_and(|fields| {
                shape(
                    &fields,
                    &[],
                    &["productDomain", "scopeKind", "languageCode"],
                ) && optional(&fields, "productDomain", |v| {
                    nullable(v, |v| one_of(v, &["one-piece"]))
                }) && optional(&fields, "scopeKind", |v| {
                    nullable(v, |v| one_of(v, &["set"]))
                }) && optional(&fields, "languageCode", |v| {
                    nullable(v, |v| one_of(v, &["en"]))
                })
            })
    }
}

fn optional(fields: &Fields<'_>, key: &str, valid: impl FnOnce(&RawValue) -> bool) -> bool {
    fields.get(key).is_none_or(|v| valid(v))
}

fn provider_participation(raw: &RawValue) -> bool {
    object(raw).is_some_and(|fields| {
        const KEYS: &[&str] = &["requiredUnitKeys", "selectedUnitKeys", "excludedUnitKeys"];
        shape(&fields, &[], KEYS) && KEYS.iter().all(|key| optional(&fields, key, units))
    })
}

fn scope_reference(raw: &RawValue, scope_id: &RawValue) -> bool {
    object(raw).is_some_and(|fields| {
        shape(
            &fields,
            &["scopeVersion", "productDomain", "reference"],
            &["productForm", "languageCode", "providerParticipation"],
        ) && one_of(fields["scopeVersion"], &["catalog-sync-scope-v2"])
            && one_of(fields["productDomain"], &["one-piece"])
            && optional(&fields, "productForm", |v| nullable(v, id))
            && optional(&fields, "languageCode", |v| {
                nullable(v, |v| one_of(v, &["en"]))
            })
            && optional(&fields, "providerParticipation", |v| {
                nullable(v, provider_participation)
            })
            && record(
                fields["reference"],
                &["kind", "scopeRecordId"],
                |reference| {
                    one_of(reference["kind"], &["set"])
                        && id(reference["scopeRecordId"])
                        && string(reference["scopeRecordId"]) == string(scope_id)
                },
            )
    })
}

fn blocker(raw: &RawValue) -> bool {
    record(raw, &["code", "scopeRecordId", "providerKey"], |fields| {
        id(fields["code"])
            && nullable(fields["scopeRecordId"], id)
            && nullable(fields["providerKey"], id)
    })
}

fn mapping_id(raw: &RawValue) -> Option<String> {
    let fields = object(raw)?;
    (shape(&fields, &["mappingId", "version", "reviewStatus"], &[])
        && id(fields["mappingId"])
        && instant(fields["version"])
        && id(fields["reviewStatus"]))
    .then(|| string(fields["mappingId"]))?
}

fn plan_profile(raw: &RawValue) -> Option<Profile> {
    let fields = object(raw)?;
    if !shape(
        &fields,
        &["providerKey", "unitKey", "profileKey", "profileVersion"],
        &[],
    ) || !one_of(fields["providerKey"], &["scrydex"])
    {
        return None;
    }
    profile(&fields)
}

struct PlannedUnit {
    profile: Profile,
    selected: bool,
    source: Option<String>,
}

fn planned_unit(raw: &RawValue) -> Option<PlannedUnit> {
    let fields = object(raw)?;
    if !shape(
        &fields,
        &[
            "providerKey",
            "unitKey",
            "profileKey",
            "profileVersion",
            "selected",
            "defaultSelected",
            "eligibility",
            "requirement",
            "role",
            "estimate",
            "blockers",
        ],
        &[],
    ) || !one_of(fields["providerKey"], &["scrydex"])
        || !boolean(fields["selected"])
        || !boolean(fields["defaultSelected"])
        || !one_of(fields["eligibility"], &["eligible", "ineligible"])
        || !one_of(fields["requirement"], &["required", "optional"])
        || !one_of(
            fields["role"],
            &[
                "primary-source-observation",
                "supplemental-marketplace-reference",
                "reference-data",
                "image-evidence",
            ],
        )
        || !array(fields["blockers"], 0..=100, id)
    {
        return None;
    }
    Some(PlannedUnit {
        profile: profile(&fields)?,
        selected: fields["selected"].get() == "true",
        source: estimate(fields["estimate"])?,
    })
}

fn estimate(raw: &RawValue) -> Option<Option<String>> {
    let fields = object(raw)?;
    (shape(
        &fields,
        &[
            "countSourceId",
            "targetCount",
            "estimatedRequestCount",
            "requestStrategy",
            "estimateState",
            "usageCheckState",
        ],
        &[],
    ) && nullable(fields["countSourceId"], id)
        && nullable(fields["targetCount"], count)
        && nullable(fields["estimatedRequestCount"], count)
        && nullable(fields["requestStrategy"], |v| {
            one_of(v, &["bulk-first", "single-record", "unknown"])
        })
        && one_of(
            fields["estimateState"],
            &[
                "estimated",
                "estimate-unavailable",
                "not-requested",
                "unavailable",
            ],
        )
        && nullable(fields["usageCheckState"], |v| {
            one_of(
                v,
                &[
                    "checked",
                    "not-supported",
                    "not-configured",
                    "unavailable",
                    "unknown",
                ],
            )
        }))
    .then(|| string(fields["countSourceId"]))
}

fn scope(raw: &RawValue) -> Option<Vec<PlannedUnit>> {
    let fields = object(raw)?;
    if !shape(
        &fields,
        &[
            "scopeRecordId",
            "scopeRecordVersion",
            "mappingVersions",
            "profileVersions",
            "scope",
            "providerUnitCount",
            "status",
            "startAllowed",
            "blockers",
            "participationBlockers",
            "units",
        ],
        &[],
    ) || !id(fields["scopeRecordId"])
        || !instant(fields["scopeRecordVersion"])
        || !scope_reference(fields["scope"], fields["scopeRecordId"])
        || !one_of(fields["status"], &["ready", "degraded", "blocked"])
        || !boolean(fields["startAllowed"])
        || !array(fields["blockers"], 0..=100, blocker)
        || !array(fields["participationBlockers"], 0..=100, id)
    {
        return None;
    }
    let mappings = records(fields["mappingVersions"], 3, mapping_id)?;
    let profiles = records(fields["profileVersions"], 3, plan_profile)?;
    let units = records(fields["units"], 3, planned_unit)?;
    let selected: Vec<_> = units.iter().filter(|unit| unit.selected).collect();
    if !unique(mappings)
        || !unique(profiles.iter().map(|profile| profile.unit))
        || !unique(units.iter().map(|unit| unit.profile.unit))
        || !bounded(
            fields["providerUnitCount"],
            selected.len() as u64,
            selected.len() as u64,
        )
        || profiles.len() != selected.len()
        || !profiles
            .iter()
            .all(|profile| selected.iter().any(|unit| &unit.profile == profile))
    {
        return None;
    }
    Some(units)
}

fn plan(raw: &RawValue) -> Option<Vec<PlannedUnit>> {
    let fields = object(raw)?;
    if !shape(
        &fields,
        &[
            "selection",
            "budget",
            "resolvedAt",
            "status",
            "blockers",
            "scopes",
        ],
        &[],
    ) || !plan_selection(fields["selection"])
        || !budget(fields["budget"])
        || !instant(fields["resolvedAt"])
        || !one_of(fields["status"], &["empty", "blocked", "ready"])
        || !array(fields["blockers"], 0..=100, blocker)
    {
        return None;
    }
    Some(
        records(fields["scopes"], 1, scope)?
            .pop()
            .unwrap_or_default(),
    )
}

struct Winner {
    query: Query,
    source: Option<Source>,
}

impl Winner {
    fn names_source(&self, unit: &PlannedUnit) -> bool {
        self.source.as_ref().is_some_and(|source| {
            self.query.profile == unit.profile
                && unit.source.as_deref() == Some(source.source_id.as_str())
        })
    }
}

fn winner(raw: &RawValue) -> Option<Winner> {
    let fields = object(raw)?;
    if !shape(&fields, &["kind", "query", "source", "readAt"], &[])
        || !one_of(fields["kind"], KINDS)
        || !instant(fields["readAt"])
    {
        return None;
    }
    let query = query(fields["query"])?;
    if !one_of(fields["kind"], &[&query.kind]) {
        return None;
    }
    let source = if fields["source"].get() == "null" {
        None
    } else {
        let source = source(fields["source"], false)?;
        if source.query_fingerprint != query.fingerprint {
            return None;
        }
        Some(source)
    };
    Some(Winner { query, source })
}

pub(crate) fn read(raw: &RawValue) -> bool {
    record(
        raw,
        &[
            "phase",
            "requestId",
            "planFingerprint",
            "comparedFingerprint",
            "eligible",
            "refusal",
            "effectsCapability",
            "plan",
            "winners",
        ],
        |fields| {
            let preview = one_of(fields["phase"], &["preview"]);
            let eligible = fields["eligible"].get() == "true";
            if !one_of(fields["phase"], PLANNER_PHASE)
                || !id(fields["requestId"])
                || !hex64(fields["planFingerprint"])
                || !nullable(fields["comparedFingerprint"], hex64)
                || !boolean(fields["eligible"])
                || !nullable(fields["refusal"], id)
                || fields["effectsCapability"].get() != "false"
                || preview != (fields["comparedFingerprint"].get() == "null")
                || eligible != (fields["refusal"].get() == "null")
            {
                return false;
            }
            let (Some(units), Some(winners)) =
                (plan(fields["plan"]), records(fields["winners"], 2, winner))
            else {
                return false;
            };
            unique(winners.iter().map(|winner| &winner.query.kind))
                && winners.iter().all(|winner| {
                    winner.source.is_none() || units.iter().any(|unit| winner.names_source(unit))
                })
                && units
                    .iter()
                    .filter(|unit| {
                        unit.source.is_some() && unit.profile.unit != CountCaptureUnit::Set
                    })
                    .all(|unit| {
                        winners
                            .iter()
                            .filter(|winner| winner.names_source(unit))
                            .count()
                            == 1
                    })
        },
    )
}

/// Match the observed single scope to the retained roster, not to a new read
/// of the external planner. Mapping order cannot confer or lose authority.
pub(crate) fn matches_baseline(
    plan: &Fields<'_>,
    baseline: &Fields<'_>,
    scope_id: &RawValue,
) -> Option<()> {
    let [scope]: [&RawValue; 1] = from_str(plan.get("scopes")?.get()).ok()?;
    let scope = object(scope)?;
    let selection = object(baseline.get("selection")?)?;
    if string(scope["scopeRecordId"])? != string(scope_id)?
        || string(scope["scopeRecordVersion"])? != string(selection["scopeRecordVersion"])?
    {
        return None;
    }
    let mut mapped = records(scope["mappingVersions"], 3, |raw| {
        let mapping = object(raw)?;
        Some((string(mapping["mappingId"])?, string(mapping["version"])?))
    })?;
    let mut expected_mappings = Vec::with_capacity(3);
    let units = records(scope["units"], 3, planned_unit)?;
    if units.len() != 3 {
        return None;
    }
    let baseline_units: [&RawValue; 3] = from_str(baseline["units"].get()).ok()?;
    for unit in baseline_units {
        let unit = object(unit)?;
        let expected = profile(&unit)?;
        if !units
            .iter()
            .any(|unit| unit.selected && unit.profile == expected)
        {
            return None;
        }
        expected_mappings.push((string(unit["mappingId"])?, string(unit["mappingVersion"])?));
    }
    mapped.sort_unstable();
    expected_mappings.sort_unstable();
    (mapped == expected_mappings).then_some(())
}
