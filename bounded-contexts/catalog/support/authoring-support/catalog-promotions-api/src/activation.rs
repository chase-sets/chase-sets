//! `POST /source-observations/provider-profiles/{providerKey}/{profileVersion}/activate`: puts a version
//! of how the Catalog reads a provider in force, if it still reads what its fixtures hold.
//! `activateCatalogProviderProfileVersionForReview` of `providers/provider-profile-review.ts`.

mod cases;

use cases::Failure;
use chase_sets_api_mounts::{Answer, Caller, Failed, Params, Query, rows::unread};
use chase_sets_catalog_api::{
    Refused,
    requests::{IMPORT, Named, Stop, Version, activate, is_truthy, stored_mapping},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub async fn answer(
    db: &Pool,
    caller: &Caller,
    params: &Params,
    query: &Query,
) -> Result<Answer, Stop> {
    let named = Named::of_path(params, query)?;
    let told = activate(db, caller, &named, may_start).await?;
    Ok(Answer::ok(told))
}

/// `all` are the versions of the provider.
fn may_start(version: &Version, all: &[Version]) -> Result<(), Stop> {
    let name = format!("{}@{}", version.provider, version.version);
    can_import(version, &name)?;
    let Some(contract) = &version.contract else {
        let told = format!(
            "Activating {name} requires an executable Source Observation mapping contract."
        );
        return Err(Refused(told).into());
    };
    let failures = cases::failures(version, contract)?;
    if !failures.is_empty() {
        let lines: Vec<String> = failures
            .iter()
            .map(|Failure { flow, path, told }| format!("{name} {flow} {path}: {told}"))
            .collect();
        let told = format!(
            "Activating {name} failed fixture harness validation:\n{}",
            lines.join("\n")
        );
        let failures = failures.into_iter();
        let failures = failures.map(|Failure { flow, path, told }| {
            let mut fault = fault("fixture-harness-failure", &path, &told);
            fault["flow"] = flow.into();
            fault
        });
        return Err(blocked(&told, failures.collect()));
    }
    is_accounted_for(version, all, &name)
}

/// `assertImportEligibilityForActivation`
fn can_import(version: &Version, name: &str) -> Result<(), Stop> {
    let capabilities = version.profile["capabilities"].as_array();
    if capabilities
        .ok_or_else(unread)?
        .iter()
        .any(|one| one == IMPORT)
    {
        return Ok(());
    }
    let needs = "requires the source-observation-import capability so new provider imports can use this profile.";
    let fault = fault(
        "import-eligibility",
        "profile.capabilities",
        &format!("Activation {needs}"),
    );
    Err(blocked(&format!("Activating {name} {needs}"), vec![fault]))
}

/// `assertMigrationEvidenceForActivation`: somebody has to say why records may be read in another way
/// than by the version in force.
fn is_accounted_for(version: &Version, all: &[Version], name: &str) -> Result<(), Stop> {
    let Some(mapping) = stored_mapping(version) else {
        return Ok(());
    };
    let mut in_force = all
        .iter()
        .filter(|one| one.active && one.lifecycle == "active" && one.competes_with(version));
    let in_force = in_force.find_map(|one| Some((one, stored_mapping(one)?)));
    let is_said = version.migration["evidenceText"]
        .as_str()
        .is_some_and(|text| !js::trim(text).is_empty());
    let is_new = in_force.is_some_and(|(one, known)| {
        (&one.profile_key, &one.version) != (&version.profile_key, &version.version)
            && known != mapping
    });
    if is_said || !is_new {
        return Ok(());
    }
    let needs = "explicit migration evidence before activation.";
    let fault = fault(
        "missing-migration-evidence",
        "migrationEvidence.evidenceText",
        &format!("Source Observation mapping fingerprint changes require {needs}"),
    );
    let told = format!(
        "Activating {name} changes Source Observation mapping fingerprint and requires {needs}"
    );
    Err(blocked(&told, vec![fault]))
}

fn fault(code: &str, path: &str, told: &str) -> Value {
    json!({ "code": code, "path": path, "diagnosticText": told, "severity": "error" })
}

/// `CatalogProviderProfileActivationValidationError`
fn blocked(told: &str, faults: Vec<Value>) -> Stop {
    let body = json!({
        "error": {
            "code": "profile_activation_blocked",
            "message": told,
            "diagnostics": faults,
        },
    });
    Stop::Told(Answer::new(StatusCode::BAD_REQUEST, body))
}

/// Whether a contract says how a record becomes an observation: `isSourceObservationContract`.
fn is_reader(contract: &Value) -> bool {
    is_truthy(&contract["sourceObservation"])
}

/// What of a stored contract cannot be read is no news for whoever asks.
fn read<T>(value: Option<T>) -> Result<T, Failed> {
    value.ok_or_else(unread)
}
