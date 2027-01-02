//! The plan of an import at Scrydex. Each of its requests is paid for, so the plan says how many an
//! import takes as far as Catalog has counted the set. Scrydex itself is not asked, and what is
//! left of the account's credits is not known here.
use std::collections::BTreeMap;

use chase_sets_projection_runner::js;
use serde_json::{Value, json};

use crate::import::Asked;
use crate::profile::Profile;

pub const PROVIDER: &str = "scrydex";

/// The newest count of each unit's set that is still current, by unit.
pub type Counts = BTreeMap<String, Value>;

/// What Catalog has to have counted for a unit's estimate.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Count {
    pub unit: String,
    pub profile_key: String,
    pub profile_version: String,
    pub kind: Kind,
    pub language: String,
    pub set: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    OnePieceCards,
    LorcanaCards,
    OnePieceSealed,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Form {
    Set,
    Cards,
    Sealed,
}

/// The game's name in texts, whether it is Lorcana, and what the unit imports.
fn known(unit: &str) -> Option<(&'static str, bool, Form)> {
    let (is_lorcana, form) = match unit {
        "scrydex:one-piece:set:reference-data" => (false, Form::Set),
        "scrydex:one-piece:single-card:source-observation-import" => (false, Form::Cards),
        "scrydex:one-piece:sealed-product:source-observation-import" => (false, Form::Sealed),
        "scrydex:lorcana:set:reference-data" => (true, Form::Set),
        "scrydex:lorcana:single-card:source-observation-import" => (true, Form::Cards),
        "scrydex:lorcana:sealed-product:source-observation-import" => (true, Form::Sealed),
        _ => return None,
    };
    Some((
        if is_lorcana { "Lorcana" } else { "One Piece" },
        is_lorcana,
        form,
    ))
}

/// The one active version of a unit that can be asked for its list, which counts belong to.
pub fn counted_by<'a>(profiles: &'a [Profile], unit: &str, list: &str) -> Option<&'a Profile> {
    let mut own = profiles.iter().filter(|profile| {
        let lists = profile.record["profile"]["optionQueries"].as_array();
        js::trim(profile.provider()).to_lowercase() == PROVIDER
            && profile.unit == unit
            && profile.is_active()
            && profile.can("provider-option-query")
            && lists.is_some_and(|lists| lists.iter().any(|one| one["queryKind"] == list))
    });
    own.next().filter(|_| own.next().is_none())
}

/// Which count an import is estimated with. Without one the estimate is not available.
pub fn count(
    profiles: &[Profile],
    unit: &str,
    set: &str,
    language: Option<&str>,
) -> Result<Option<Count>, String> {
    let Some((_, is_lorcana, form)) = known(unit).filter(|(.., form)| *form != Form::Set) else {
        return Ok(None);
    };
    let list = if form == Form::Sealed {
        "sealed-products"
    } else {
        "cards"
    };
    let Some(profile) = counted_by(profiles, unit, list) else {
        return Ok(None);
    };
    let kind = match (is_lorcana, form) {
        (true, Form::Sealed) => return Err("Lorcana sealed counts are not supported.".into()),
        (true, _) => Kind::LorcanaCards,
        (false, Form::Sealed) => Kind::OnePieceSealed,
        (false, _) => Kind::OnePieceCards,
    };
    Ok(Some(Count {
        unit: unit.to_owned(),
        profile_key: profile.key().to_owned(),
        profile_version: profile.version().to_owned(),
        kind,
        language: js::trim(language.unwrap_or("en")).to_lowercase(),
        set: set.to_owned(),
    }))
}

/// The counts that the units of a plan are estimated with.
pub fn counts(plan: &Value, profiles: &[Profile]) -> Vec<Count> {
    let units = plan["units"].as_array().into_iter().flatten();
    let wanted = units.filter_map(|unit| {
        let own = |name: &str| {
            let text = unit["childExecutionScope"][name].as_str().map(js::trim);
            text.filter(|text| !text.is_empty())
        };
        let set = own("setId").or(own("setName"))?;
        let key = unit["unitKey"].as_str()?;
        count(profiles, key, set, own("language")).ok().flatten()
    });
    wanted.collect()
}

/// The pages of a counted set.
fn pages(count: &Value) -> Option<u64> {
    let size = count["pageSize"].as_u64().filter(|size| *size > 0)?;
    Some(count["totalCount"].as_u64()?.div_ceil(size).max(1))
}

/// The estimate of a unit's import, as a plan keeps it. An error is why it cannot be planned.
pub fn plan(
    unit: &str,
    asked: Asked<'_>,
    language: Option<&str>,
    profiles: &[Profile],
    counts: &Counts,
) -> Result<Value, String> {
    let Some((game, is_lorcana, form)) = known(unit) else {
        return Err(format!(
            "Scrydex adapter does not support Catalog integration unit '{unit}'."
        ));
    };
    let set = asked.set_id.or(asked.set_name).ok_or_else(|| {
        let (what, needs) = match form {
            Form::Set => ("set reference", "expansionId"),
            Form::Cards => ("card", "expansionId or cardId"),
            Form::Sealed => ("sealed-product", "expansionId or sealedProductId"),
        };
        format!("Scrydex {game} {what} import planning requires {needs}.")
    })?;
    let mut estimate = json!({
        "targetCount": null,
        "requestStrategy": "bulk-first",
        "estimatedRequestCount": null,
        "countSource": null,
        "enforcedAdmissionMaximum": null,
        "estimateState": "estimate-unavailable",
        "estimateReason": null,
        "usageCheckState": "unknown",
        "creditDiagnostic": null,
        "degradedDiagnostic": null,
        "transportSteps": null,
    });
    const PROVENANCE: &str = "Attach payload provenance";
    let (steps, reason) = match form {
        Form::Set => {
            estimate["targetCount"] = json!(1);
            estimate["requestStrategy"] = json!("single-record");
            estimate["estimatedRequestCount"] = json!(1);
            estimate["estimateState"] = json!("estimated");
            estimate["transportSteps"] = json!([
                format!("Fetch Scrydex {game} expansion by id"),
                "Sanitize set reference payload",
                PROVENANCE,
            ]);
            return Ok(estimate);
        }
        Form::Cards => {
            let (by, asks) = if is_lorcana {
                (
                    "expansion ID",
                    "Lorcana set imports use q=expansion.id:<set>.",
                )
            } else {
                (
                    "printings set",
                    "set imports use q=printings:<set> to include reprints.",
                )
            };
            (
                json!([
                    format!("Search Scrydex {game} cards by {by} with max page size"),
                    "Sanitize card payloads",
                    PROVENANCE,
                ]),
                format!(
                    "Card page count requires fresh exact-query Scrydex count evidence; {asks}"
                ),
            )
        }
        Form::Sealed => (
            json!([
                format!("Fetch Scrydex {game} expansion sealed products with max page size"),
                "Sanitize sealed-product payloads",
                PROVENANCE,
            ]),
            "Sealed-product page count requires fresh exact-query Scrydex count evidence.".into(),
        ),
    };
    estimate["transportSteps"] = steps;
    let counted = count(profiles, unit, set, language)?.and_then(|_| counts.get(unit));
    match counted.and_then(|source| Some((source, pages(source)?))) {
        Some((source, pages)) => {
            estimate["estimatedRequestCount"] = json!(pages);
            estimate["countSource"] = source.clone();
            estimate["estimateState"] = json!("estimated");
        }
        None => estimate["estimateReason"] = json!(reason),
    }
    Ok(estimate)
}
