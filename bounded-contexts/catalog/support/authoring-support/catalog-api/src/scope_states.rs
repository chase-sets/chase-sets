//! How far each provider's part of a set is: the rows its imports leave behind.
//! `getCatalogScopeSyncState` and `POST /catalog-sync-scope/state`.

use crate::{Stop, import_unit::key, table::iso_utc};
use chase_sets_api_mounts::{
    Answer, Body, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const STATE: &str = "/api/catalog/source-observations/catalog-sync-scope/state";

const KINDS: [&str; 5] = ["product-line", "series", "expansion", "set", "catalog-item"];

/// `parseCatalogSyncScope`, and that it names a game, which planning asks first.
pub fn read(sent: Option<&Value>) -> Result<Value, &'static str> {
    let sent = sent.filter(|sent| sent.is_object());
    let sent = sent.ok_or("Catalog sync scope is required.")?;
    let reference = &sent["reference"];
    let kind = reference["kind"]
        .as_str()
        .filter(|kind| KINDS.contains(kind));
    let kind = kind.ok_or("Catalog sync scope reference.kind must be product-line, series, expansion, set, or catalog-item.")?;
    let said = |value: &Value| js::trim(value.as_str().unwrap_or_default()).to_owned();
    let record = said(&reference["scopeRecordId"]);
    if record.is_empty() {
        return Err("Catalog sync scope reference.scopeRecordId is required.");
    }
    let domain = said(&sent["productDomain"]);
    if domain.is_empty() {
        return Err("Catalog sync scope productDomain is required.");
    }
    let language = sent["languageCode"].as_str();
    let asked = &sent["providerParticipation"];
    let units = |member: &str| {
        let units = asked[member].as_array().into_iter().flatten();
        let units: Option<Vec<String>> = units.map(coerce::string).collect();
        units.ok_or("Catalog sync scope providerParticipation must name units by their keys.")
    };
    let participation = match asked.is_object() {
        true => json!({
            "requiredUnitKeys": units("requiredUnitKeys")?,
            "selectedUnitKeys": units("selectedUnitKeys")?,
            "excludedUnitKeys": units("excludedUnitKeys")?,
        }),
        false => Value::Null,
    };
    Ok(json!({
        "scopeVersion": "catalog-sync-scope-v2",
        "productDomain": domain,
        "productForm": sent["productForm"].as_str(),
        "languageCode": language.or_else(|| sent["language"].as_str()),
        "reference": { "kind": kind, "scopeRecordId": record },
        "providerParticipation": participation,
    }))
}

fn told() -> String {
    let time = |column: &str, name: &str| iso_utc(column, &format!("\"{name}\""));
    let (started, completed, updated) = (
        time("last_started_at", "lastStartedAt"),
        time("last_completed_at", "lastCompletedAt"),
        time("updated_at", "updatedAt"),
    );
    format!(
        r#"SELECT provider_key AS "providerKey", unit_key AS "unitKey", display_name AS "displayName", role, requirement, state, last_sync_run_id AS "lastSyncRunId", last_job_id AS "lastJobId", last_operator_status AS "lastOperatorStatus", observed_count AS "observedCount", changed_count AS "changedCount", requested_count AS "requestedCount", failed_count AS "failedCount", error_message AS "errorMessage", {started}, {completed}, {updated} FROM catalog_scope_sync_state WHERE scope_key = $1 ORDER BY provider_key ASC, unit_key ASC"#
    )
}

pub async fn list(db: &Pool, body: Body) -> Result<Answer, Stop> {
    let bytes = body.read().await.map_err(Stop::Told)?;
    let sent = coerce::parse(&bytes).unwrap_or_default();
    let scope = read(sent.get("scope")).map_err(|told| {
        let refused = Answer::error(StatusCode::BAD_REQUEST, "invalid_scope", told);
        Stop::Told(refused)
    })?;
    let items = rows::all(db, &told(), &[Bind::Text(&key(&scope))]).await?;
    let body = json!({ "items": items, "total": items.len(), "count": items.len() });
    Ok(Answer::ok(body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_scope_is_refused_for_the_first_thing_it_lacks() {
        let mut sent = json!({});
        for (told, member, value) in [
            ("reference.kind must be", "kind", json!("set")),
            (
                "reference.scopeRecordId is",
                "scopeRecordId",
                json!(" csr_1 "),
            ),
            ("productDomain is", "productDomain", json!(" Pokemon ")),
        ] {
            assert!(read(Some(&sent)).unwrap_err().contains(told));
            if member == "productDomain" {
                sent[member] = value;
            } else {
                sent["reference"][member] = value;
            }
        }
        for none in [None, Some(&json!([])), Some(&json!("set"))] {
            assert_eq!(read(none), Err("Catalog sync scope is required."));
        }
        sent["language"] = json!("EN");
        let of_language = read(Some(&sent)).unwrap();
        assert_eq!(of_language["languageCode"], "EN");
        sent["languageCode"] = json!("");
        let of_none = read(Some(&sent)).unwrap();
        assert_eq!(of_none["languageCode"], "");
        assert_ne!(key(&of_language), key(&of_none));

        assert_eq!(of_none["providerParticipation"], Value::Null);
        sent["providerParticipation"] =
            json!({ "selectedUnitKeys": ["a", 7], "excludedUnitKeys": "b" });
        assert_eq!(
            read(Some(&sent)).unwrap()["providerParticipation"],
            json!({ "requiredUnitKeys": [], "selectedUnitKeys": ["a", "7"], "excludedUnitKeys": [] })
        );
        sent["providerParticipation"]["requiredUnitKeys"] = json!([{ "toString": 1 }]);
        assert!(read(Some(&sent)).is_err());
    }
}
