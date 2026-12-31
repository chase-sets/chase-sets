//! What an import says of the scope whose sync asked for it: a row of `catalog_scope_sync_state`.
//! `recordCatalogScopeSyncStateForChildJob` and `scope-sync-state/domain/state.ts`.

use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

/// The members of an import's scope, in the order it is compared in.
const MEMBERS: [&str; 10] = [
    "provider",
    "profileKey",
    "ingestionUnitKey",
    "language",
    "seriesId",
    "setId",
    "productLineId",
    "setName",
    "productId",
    "planningFingerprint",
];

/// `normalizeIntegrationJobScope`, without the members that are blank.
fn normalized(scope: &Value) -> Map<String, Value> {
    let execution = scope.get("execution");
    let is_sealed = execution.is_some_and(|execution| execution == "extension-sealed-products");
    let mut kept = Map::new();
    for member in MEMBERS {
        let said = scope[member].as_str().unwrap_or_default();
        // The browser's own words for a set are kept as they are.
        let said = if is_sealed && member == "setName" {
            said
        } else {
            js::trim(said)
        };
        if !said.is_empty() {
            kept.insert(member.into(), said.into());
        }
    }
    kept.extend(execution.map(|execution| ("execution".to_owned(), execution.clone())));
    kept
}

/// The row for an import that waits again, of the sync `run` that asked for it. None where the run
/// has no such unit, or does not say enough of it to be stored.
pub fn waiting(run: &Value, job: &Value, at: &str) -> Option<Value> {
    let scope = normalized(&job["scope"]);
    let units = run["selectedUnits"].as_array()?;
    let unit = units
        .iter()
        .find(|unit| normalized(&unit["childExecutionScope"]) == scope)?;
    let asked = &run["scope"];
    let reference = &asked["reference"];
    let text = |of: &Value| of.as_str().map(str::to_owned);
    let (domain, kind) = (text(&asked["productDomain"])?, text(&reference["kind"])?);
    for member in [
        "providerKey",
        "unitKey",
        "displayName",
        "role",
        "requirement",
    ] {
        unit[member].as_str()?;
    }

    let mut child = unit["childExecutionScope"].as_object()?.clone();
    child.insert(
        "profileContentDigest".into(),
        unit["profileContentDigest"].clone(),
    );
    child.retain(|_, value| {
        let said = value.as_str().unwrap_or_default();
        !js::trim(said).is_empty()
    });
    let result = &job["result"];
    Some(json!({
        "scope_key": key(asked),
        "provider_key": unit["providerKey"],
        "unit_key": unit["unitKey"],
        "product_domain": domain,
        "product_form": asked["productForm"],
        "language_code": asked["languageCode"],
        "reference_kind": kind,
        "scope_record_id": reference["scopeRecordId"],
        "display_name": unit["displayName"],
        "role": unit["role"],
        "requirement": unit["requirement"],
        "child_execution_scope": child,
        "state": "pending",
        "last_sync_run_id": job["syncRunId"],
        "last_job_id": job["jobId"],
        "last_operator_status": "queued",
        "observed_count": result["observed"],
        "changed_count": result["imported"],
        "requested_count": result["requested"],
        "failed_count": result["failed"],
        "error_message": null,
        "last_started_at": job["startedAt"],
        "last_completed_at": job["completedAt"],
        "updated_at": at,
    }))
}

/// `computeCatalogSyncScopeKey`
pub fn key(asked: &Value) -> String {
    let said = |of: &Value| {
        let text = js::trim(of.as_str().unwrap_or_default()).to_owned();
        Some(text).filter(|text| !text.is_empty())
    };
    let small = |of: &Value| said(of).map(|text| text.to_lowercase());
    let reference = &asked["reference"];
    let named = json!({
        "languageCode": small(&asked["languageCode"]),
        "productDomain": small(&asked["productDomain"]),
        "productForm": small(&asked["productForm"]),
        "reference": said(&reference["scopeRecordId"]),
        "referenceKind": small(&reference["kind"]),
    });
    let digest = Sha256::digest(js::stringify(&named));
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run() -> Value {
        json!({
            "scope": {
                "productDomain": " Pokemon ", "productForm": "", "languageCode": "EN",
                "reference": { "kind": "Set", "scopeRecordId": " csr_1 " },
            },
            "selectedUnits": [
                { "childExecutionScope": { "provider": "tcgdex", "setId": "base2" } },
                {
                    "childExecutionScope": { "setId": " base1 ", "provider": "tcgdex", "language": " " },
                    "profileContentDigest": "d", "providerKey": "tcgdex", "unitKey": "cards",
                    "displayName": "Cards", "role": "primary", "requirement": "required",
                },
            ],
        })
    }

    #[test]
    fn a_waiting_import_is_kept_under_the_scope_of_its_sync() {
        let job = json!({
            "jobId": "job_1", "syncRunId": "job_0", "startedAt": "a", "completedAt": null,
            "scope": { "provider": "tcgdex", "setId": "base1" },
            "result": { "observed": 3, "imported": 1, "requested": 2, "failed": 0 },
        });
        let row = waiting(&run(), &job, "now").unwrap();
        assert_eq!(
            row["child_execution_scope"],
            json!({ "setId": " base1 ", "provider": "tcgdex", "profileContentDigest": "d" })
        );
        assert_eq!(row["state"], "pending");
        assert_eq!(
            (&row["observed_count"], &row["changed_count"]),
            (&json!(3), &json!(1))
        );
        // The digest of {"languageCode":"en","productDomain":"pokemon","productForm":null,
        // "reference":"csr_1","referenceKind":"set"}.
        let named = r#"{"languageCode":"en","productDomain":"pokemon","productForm":null,"reference":"csr_1","referenceKind":"set"}"#;
        let digest = Sha256::digest(named);
        let digest: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(row["scope_key"], digest);

        let another = json!({ "scope": { "provider": "tcgdex", "setId": "base3" } });
        assert_eq!(waiting(&run(), &another, "now"), None);
        // The first unit has no name to be stored under.
        let unnamed = json!({ "scope": { "provider": "tcgdex", "setId": "base2" } });
        assert_eq!(waiting(&run(), &unnamed, "now"), None);
    }

    #[test]
    fn a_browser_s_words_for_a_set_are_compared_as_they_are() {
        let of = |execution: &str, name: &str| {
            normalized(&json!({ "execution": execution, "setName": name }))
        };
        assert_ne!(
            of("extension-sealed-products", " a"),
            of("extension-sealed-products", "a")
        );
        assert_eq!(
            of("extension-set-names", " a"),
            of("extension-set-names", "a")
        );
    }
}
