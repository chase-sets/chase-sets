//! What each unit of each provider can do now: `readCatalogIntegrationReadiness`. The words of the
//! adapters and what they make of their fixtures are in `readiness/units.ndjson`, which
//! `source-observations/api/governance/native-readiness-units.test.ts` writes and holds.

use crate::usage::Usage;
use catalog_control_plane_readiness::readiness::ReadinessEvidence;
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind, unread},
};
use chase_sets_catalog_api::requests::Unit;
use chase_sets_catalog_bulk_review_jobs_runner::promotion::rollout::Controls;
use chase_sets_catalog_sync_scope_planner::{Blocker, gates::Readiness};
use chase_sets_event_store::Pool;
use serde_json::{Map, Value, json};
use std::sync::LazyLock;

/// Whose units are the stored versions of its profile.
const TCGPLAYER: &str = "tcgplayer";
/// Whose unit is read by the version in force.
const TCGDEX: &str = "tcgdex";
/// Who is asked.
const SCRYDEX: &str = "scrydex";
/// What Scrydex says of the account goes where this stands, and what it says after a check that went
/// well stands behind it.
const CHECKED: &str = "scrydex-account-usage-checked";
/// What it says of a key that is there.
const CONFIGURED: &str = "scrydex-credentials-configured";

struct Known {
    units: Vec<Value>,
    /// A key that Scrydex does not know, one it does not let in, and none at all.
    refused: Vec<Value>,
    /// What its transport says without a key.
    without_a_key: Value,
}

static KNOWN: LazyLock<Known> = LazyLock::new(|| {
    let lines = include_str!("readiness/units.ndjson").lines();
    let lines = lines.map(|line| serde_json::from_str(line).expect("a test writes them"));
    let mut units: Vec<Value> = lines.collect();
    let mut last = units.pop().expect("the last line tells of keys");
    let Value::Array(refused) = last["refused"].take() else {
        panic!("the last line tells of refused keys");
    };
    Known {
        units,
        refused,
        without_a_key: last["withoutAKey"].take(),
    }
});

/// A stored version, as far as a unit is made of it.
#[derive(Debug, PartialEq)]
pub struct Version {
    provider: String,
    version: String,
    unit: String,
    name: Option<String>,
    connector: Option<String>,
    /// Whether records may be imported by it now. `isActiveSourceObservationImportProfileVersion`
    imports: bool,
    in_force: bool,
}

/// An older row keeps its JSON as a text.
const VERSIONS: &str = "SELECT provider_key, profile_version,
        coalesce(nullif(ingestion_unit_key, ''), contract->'ingestionUnitIdentity'->>'unitKey') AS unit_key,
        profile->>'displayName' AS name, profile->'connector'->>'kind' AS connector,
        active AND lifecycle = 'active' AS in_force,
        profile->>'status' = 'active' AND profile->'capabilities' ? 'source-observation-import' AS imports
     FROM (
        SELECT *,
            CASE jsonb_typeof(profile_json) WHEN 'string' THEN (profile_json #>> '{}')::jsonb ELSE profile_json END AS profile,
            CASE jsonb_typeof(executable_mapping_contract_json) WHEN 'string'
                THEN (executable_mapping_contract_json #>> '{}')::jsonb ELSE executable_mapping_contract_json END AS contract
        FROM catalog_provider_integration_profile_versions
        WHERE provider_key IN ($1, $2)
     ) AS stored
     ORDER BY provider_key ASC, profile_version DESC, profile_key ASC";

impl Version {
    fn read(row: &Map<String, Value>) -> Result<Self, Failed> {
        let maybe = |name: &str| row.get(name).and_then(Value::as_str).map(str::to_owned);
        let text = |name: &str| maybe(name).ok_or_else(unread);
        let holds = |name: &str| row.get(name) == Some(&Value::Bool(true));
        Ok(Self {
            provider: text("provider_key")?,
            version: text("profile_version")?,
            unit: text("unit_key")?,
            name: maybe("name"),
            connector: maybe("connector"),
            imports: holds("imports"),
            in_force: holds("in_force"),
        })
    }

    /// `listIntegrationUnits` of TCGplayer's adapter.
    fn descriptor(&self) -> Result<Value, Failed> {
        let unit = Unit::parse(&self.unit).ok_or_else(unread)?;
        Ok(json!({
            "providerKey": unit.provider,
            "unitKey": unit.key,
            "productDomain": unit.domain,
            "productForm": unit.form,
            "displayName": self.name.as_deref().ok_or_else(unread)?,
            "ingestionPurpose": unit.purpose(),
            "profileVersion": self.version,
        }))
    }
}

pub async fn versions(db: &Pool) -> Result<Vec<Version>, Failed> {
    let binds = [Bind::Text(TCGDEX), Bind::Text(TCGPLAYER)];
    let rows = rows::all(db, VERSIONS, &binds).await?;
    rows.iter().map(Version::read).collect()
}

/// The version by which TCGdex is read. The TypeScript has no answer without exactly one either.
fn in_force(versions: &[Version]) -> Result<&Version, Failed> {
    let mut found = versions
        .iter()
        .filter(|one| one.provider == TCGDEX && one.in_force);
    match (found.next(), found.next()) {
        (Some(one), None) if one.imports => Ok(one),
        _ => Err(Failed(
            "TCGdex has no one profile version in force that imports".into(),
        )),
    }
}

/// Fails where the versions leave nothing to tell, before anybody is asked for the rest.
pub fn check(versions: &[Version]) -> Result<(), Failed> {
    in_force(versions)?;
    let mut stored = versions.iter().filter(|one| one.provider == TCGPLAYER);
    stored.try_for_each(|version| version.descriptor().map(drop))
}

/// How a unit stands while it is planned: `getCredentialReadiness` and `getTransportDiagnostics` of its
/// provider's adapter. An adapter tells of all its units at once. None where Scrydex has to be asked first, and
/// where there is no answer without the TypeScript.
pub fn standing(
    (of, unit): (&str, &str),
    versions: &[Version],
    usage: Option<&Usage>,
) -> Option<Readiness> {
    let known = KNOWN.units.iter().find(|known| provider(known) == of)?;
    Some(match of {
        TCGDEX => match in_force(versions) {
            Ok(version) => stands(&of_tcgdex(known, version).ok()?, unit),
            Err(_) => unverified(unit),
        },
        SCRYDEX => stands(&of_scrydex(known, usage?), unit),
        _ => stands(known, unit),
    })
}

/// How a unit stands whose adapter fails.
fn unverified(unit: &str) -> Readiness {
    Readiness {
        credentials: vec![json!({
            "unitKey": unit,
            "requirement": "unknown",
            "sourceKind": "unknown",
            "state": "unknown",
            "importBlocking": true,
            "diagnosticCode": "credential-readiness-unavailable",
        })],
        transport: vec![json!({
            "unitKey": unit,
            "code": "transport-diagnostics-unavailable",
            "severity": "error",
            "retryAfterSeconds": null,
        })],
        blockers: vec![
            Blocker::new(
                "provider-credential-not-ready",
                "Provider credential readiness could not be verified.",
                "Restore provider credential readiness evidence before confirming this sync.",
            ),
            Blocker::new(
                "provider-transport-blocked",
                "Provider transport diagnostics could not be verified.",
                "Restore provider transport evidence before confirming this sync.",
            ),
        ],
    }
}

/// `appendProviderReadinessBlockers`
fn stands(unit: &Value, key: &str) -> Readiness {
    let of = |name: &str| {
        let all = unit[name].as_array().into_iter().flatten();
        all.filter(|one| one["unitKey"].as_str().is_none_or(|of| of == key))
    };
    let says = |one: &Value| one["message"].as_str().unwrap_or_default().to_owned();
    let is_asked = provider(unit) == SCRYDEX;
    let mut told = Readiness::default();
    for one in of("credentialReadiness") {
        told.credentials.push(json!({
            "unitKey": one["unitKey"],
            "requirement": one["requirement"],
            "sourceKind": if is_asked { "environment-secret" } else { "none" },
            "state": one["state"],
            "importBlocking": one["importBlocking"],
            "diagnosticCode": one["diagnosticCode"],
        }));
        if one["importBlocking"] == true {
            told.blockers.push(Blocker::new(
                "provider-credential-not-ready",
                says(one),
                "Restore provider credential readiness before confirming this sync.",
            ));
        }
    }
    for one in of("transportDiagnostics") {
        told.transport.push(json!({
            "unitKey": one["unitKey"],
            "code": one["code"],
            "severity": one["severity"],
            "retryAfterSeconds": one["retryAfterSeconds"],
        }));
        if one["severity"] == "error" {
            told.blockers.push(Blocker::new(
                "provider-transport-blocked",
                says(one),
                "Clear the provider transport blocker before confirming this sync.",
            ));
        }
    }
    told
}

/// The whole document. `since` is when the settings were read.
pub fn told(
    versions: &[Version],
    controls: &Controls,
    usage: &Usage,
    (since, now): (&str, &str),
) -> Result<Value, Failed> {
    let mut units = Vec::new();
    for (at, known) in KNOWN.units.iter().enumerate() {
        match provider(known) {
            TCGDEX => units.push(of_tcgdex(known, in_force(versions)?)?),
            TCGPLAYER => {
                // All of its units go where the first stands.
                if at > 0 && provider(&KNOWN.units[at - 1]) == TCGPLAYER {
                    continue;
                }
                let stored = versions.iter().filter(|one| one.provider == TCGPLAYER);
                for version in stored {
                    units.push(of_tcgplayer(known, version)?);
                }
            }
            SCRYDEX => units.push(of_scrydex(known, usage)),
            _ => units.push(known.clone()),
        }
    }
    for unit in &mut units {
        stopped(unit, controls);
    }
    let evidence = json!({
        "generatedAt": now,
        "rolloutControls": controls.snapshot(since),
        "units": units,
        "providerUsage": [&usage.seen],
    });
    let evidence: ReadinessEvidence = rows::read(evidence)?;
    let mut told = serde_json::to_value(evidence.project()).map_err(|_| unread())?;
    as_node_writes(&mut told);
    Ok(told)
}

fn provider(unit: &Value) -> &str {
    unit["descriptor"]["providerKey"]
        .as_str()
        .unwrap_or_default()
}

fn of_tcgdex(known: &Value, version: &Version) -> Result<Value, Failed> {
    let mut unit = known.clone();
    unit["descriptor"]["profileVersion"] = version.version.as_str().into();
    let connector = version.connector.as_deref().ok_or_else(unread)?;
    for one in unit["transportDiagnostics"]
        .as_array_mut()
        .into_iter()
        .flatten()
    {
        let message = one["message"].as_str().unwrap_or_default();
        one["message"] = message.replace("{connectorKind}", connector).into();
    }
    Ok(unit)
}

/// `known` is any unit of TCGplayer, which says the same of the transport of each.
fn of_tcgplayer(known: &Value, version: &Version) -> Result<Value, Failed> {
    let descriptor = version.descriptor()?;
    let mut proven = KNOWN.units.iter();
    let proven = proven.find(|one| one["descriptor"]["unitKey"] == descriptor["unitKey"]);
    let mut unit = known.clone();
    unit["dryRun"] = proven.map_or(Value::Null, |one| one["dryRun"].clone());
    unit["descriptor"] = descriptor;
    Ok(unit)
}

fn of_scrydex(known: &Value, usage: &Usage) -> Value {
    let mut unit = known.clone();
    let mut diagnostics = Vec::new();
    for one in known["transportDiagnostics"]
        .as_array()
        .into_iter()
        .flatten()
    {
        match one["code"].as_str() {
            Some(CHECKED) => diagnostics.extend(usage.diagnostics()),
            Some("scrydex-account-usage-stale-window") => {}
            Some(CONFIGURED) if usage.has_no_key() => diagnostics.push(KNOWN.without_a_key.clone()),
            _ => diagnostics.push(one.clone()),
        }
    }
    unit["transportDiagnostics"] = diagnostics.into();
    let refused = usage.refusal().and_then(|at| KNOWN.refused.get(at));
    if let Some(Value::Object(refused)) = refused {
        for one in unit["credentialReadiness"]
            .as_array_mut()
            .into_iter()
            .flatten()
        {
            for (member, value) in refused {
                one[member] = value.clone();
            }
        }
    }
    unit
}

/// Puts in what the settings of this process stop the unit from doing.
fn stopped(unit: &mut Value, controls: &Controls) {
    let key = unit["descriptor"]["unitKey"].as_str().unwrap_or_default();
    let stopping = |capability: &str| {
        let stopping = controls.stopping(capability, provider(unit), key);
        let told = stopping.iter().map(
            |one| json!({ "controlId": one.id, "severity": one.severity, "message": one.says }),
        );
        told.collect::<Vec<_>>()
    };
    let transport = stopping("provider-transport");
    let options = stopping("provider-option-query");
    let imports = stopping("import");
    unit["transport"] = json!({ "allowed": transport.is_empty(), "controls": transport });
    unit["optionQueryControls"] = options.into();
    unit["importControls"] = imports.into();
}

/// Node writes a whole number without a point.
pub fn as_node_writes(value: &mut Value) {
    match value {
        Value::Number(number) if number.is_f64() => {
            if let Some(whole) = number.as_f64().and_then(rows::whole) {
                *value = whole.into();
            }
        }
        Value::Array(all) => all.iter_mut().for_each(as_node_writes),
        Value::Object(all) => all.values_mut().for_each(as_node_writes),
        _ => {}
    }
}

#[cfg(test)]
pub mod tests;
