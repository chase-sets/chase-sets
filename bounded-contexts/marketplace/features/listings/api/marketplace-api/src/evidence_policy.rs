//! What a listing must show before it is published, as an operator sets it: `route.ts` and `runtime.ts` of
//! the listing evidence policy.

use crate::{counted, documents, evidence, text};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_marketplace_inventory_supply_runner::policy::{KEY, Policy};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// Every document of the policy, the latest first, and how its window lies to a time. A window is in whole
/// milliseconds, as the TypeScript reads it.
const DOCUMENTS: &str = "SELECT document.document_id, document.status, document.value, \
    document.effective_from::text AS effective_from, \
    document.effective_until::text AS effective_until, document.updated_at::text AS updated_at, \
    COUNT(history.history_id) AS version, \
    date_trunc('milliseconds', document.effective_from) > $2::text::timestamptz AS is_ahead, \
    COALESCE(date_trunc('milliseconds', document.effective_until) <= $2::text::timestamptz, false) \
    AS is_over \
    FROM platform_policy_documents AS document \
    LEFT JOIN platform_policy_document_history AS history \
    ON history.document_id = document.document_id \
    WHERE document.policy_key = $1 GROUP BY document.document_id \
    ORDER BY document.effective_from DESC, document.updated_at DESC, document.document_id DESC";

/// `ListingEvidencePolicyLifecycle`
const LIFECYCLES: [&str; 5] = ["draft", "validated", "active", "superseded", "rejected"];

/// `GET /listing-evidence-policy`
pub async fn overview(db: &Pool) -> Result<Answer, Failed> {
    let now = now();
    let found = documents::in_force(db, KEY, &now).await?;
    let version = match &found {
        Some(found) => Some(documents::versions(db, &found.id).await?),
        None => None,
    };
    let found = found.as_ref();
    let read = match found {
        Some(found) => Read::of(&found.value)?,
        None => Read::of(&evidence::compiled()?)?,
    };
    let current = json!({
        "policyId": found.map(|found| &found.id),
        "version": version,
        "hash": read.hash,
        "lifecycle": read.lifecycle,
        "effectiveFrom": found.map(|found| &found.from),
        "effectiveUntil": found.map(|found| &found.until),
        "value": read.value,
    });
    let documents = rows::all(db, DOCUMENTS, &[Bind::Text(KEY), Bind::Text(&now)]).await?;
    let documents = documents.iter().map(|document| {
        let read = Read::of(document.get("value").ok_or_else(rows::unread)?)?;
        let status = text(document, "status")?;
        let is = |column: &str| document.get(column).and_then(Value::as_bool);
        let is = |column| is(column).ok_or_else(rows::unread);
        let lifecycle = match status {
            "active" if is("is_ahead")? => "scheduled",
            "active" if is("is_over")? => "superseded",
            _ => read.lifecycle,
        };
        Ok(json!({
            "policyId": document.get("document_id"),
            "version": counted(Some(document), "version")?,
            "lifecycle": lifecycle,
            "status": status,
            "hash": read.hash,
            "effectiveFrom": document.get("effective_from"),
            "effectiveUntil": document.get("effective_until"),
            "updatedAt": document.get("updated_at"),
        }))
    });
    Ok(Answer::ok(json!({
        "policyKey": KEY,
        "current": current,
        "documents": documents.collect::<Result<Vec<_>, Failed>>()?,
    })))
}

/// A policy in the one form every command stores.
#[derive(Debug)]
struct Read {
    value: Value,
    hash: String,
    lifecycle: &'static str,
}

impl Read {
    /// `decodeListingEvidencePolicyValue`, with what it tells beside the rules.
    fn of(stored: &Value) -> Result<Self, Failed> {
        let policy = Policy::read(stored).map_err(|_| documents::unread())?;
        let word = |of: &Value, name: &str| {
            let word = of.get(name).and_then(Value::as_str);
            let word = word.filter(|word| !word.is_empty() && js::trim(word) == *word);
            word.map(str::to_owned).ok_or_else(documents::unread)
        };
        let lifecycle = word(stored, "lifecycle")?;
        let lifecycle = LIFECYCLES.into_iter().find(|known| *known == lifecycle);
        let source = match stored.get("sourcePolicyDocumentId") {
            Some(Value::Null) => None,
            _ => Some(word(stored, "sourcePolicyDocumentId")?),
        };
        let validation = match stored.get("validation") {
            Some(Value::Null) => None,
            Some(validation) => Some(json!({
                "validatedAt": word(validation, "validatedAt")?,
                "policyHash": word(validation, "policyHash")?,
                "impactPreviewHash": word(validation, "impactPreviewHash")?,
            })),
            None => return Err(documents::unread()),
        };
        let lifecycle = lifecycle.ok_or_else(documents::unread)?;
        let hashed = policy.hashed();
        Ok(Self {
            value: json!({
                "schemaVersion": hashed["schemaVersion"],
                "policyName": word(stored, "policyName")?,
                "lifecycle": lifecycle,
                "sourcePolicyDocumentId": source,
                "validation": validation,
                "rules": hashed["rules"],
            }),
            hash: policy.hash().map_err(|_| documents::unread())?,
            lifecycle,
        })
    }
}

/// What a rule can be of, each list by the names a reader knows.
const ITEMS: &str = "SELECT catalog_item_id AS id, title AS label FROM marketplace_catalog_items \
    ORDER BY title, catalog_item_id";
const PRODUCTS: &str = "SELECT DISTINCT product_id AS id, product_id AS label \
    FROM marketplace_supply_items ORDER BY product_id";
const BLUEPRINTS: &str = "SELECT blueprint_id AS id, name AS label FROM marketplace_catalog_blueprints \
    ORDER BY name, blueprint_id";
const CATEGORIES: &str = "SELECT category_id AS id, name AS label FROM marketplace_catalog_categories \
    ORDER BY name, category_id";
const DIMENSIONS: &str = "SELECT dimension_id AS id, name AS label FROM marketplace_catalog_dimensions \
    ORDER BY name, dimension_id";
const OPTIONS: &str = "SELECT option_id AS id, COALESCE(NULLIF(label, ''), code, option_id) AS label, \
    dimension_id AS \"parentId\" FROM marketplace_catalog_dimension_options \
    ORDER BY dimension_id, label, option_id";

/// `GET /listing-evidence-policy/selectors`
pub async fn selectors(db: &Pool) -> Result<Answer, Failed> {
    Ok(Answer::ok(json!({
        "catalogItems": rows::all(db, ITEMS, &[]).await?,
        "products": rows::all(db, PRODUCTS, &[]).await?,
        "blueprints": rows::all(db, BLUEPRINTS, &[]).await?,
        "categories": rows::all(db, CATEGORIES, &[]).await?,
        "dimensions": rows::all(db, DIMENSIONS, &[]).await?,
        "options": rows::all(db, OPTIONS, &[]).await?,
        "gradedTraits": [{ "id": "graded-item", "label": "Graded item present" }],
        "sellerRiskLevels": [
            { "id": "low", "label": "Low risk" },
            { "id": "medium", "label": "Medium risk" },
            { "id": "high", "label": "High risk" },
        ],
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn compiled() -> Value {
        evidence::compiled().unwrap()
    }

    #[test]
    fn a_policy_is_told_as_every_command_stores_it() {
        let mut stored = compiled();
        assert_eq!(
            js::stringify(&Read::of(&stored).unwrap().value),
            js::stringify(&stored)
        );
        stored["lifecycle"] = "validated".into();
        stored["sourcePolicyDocumentId"] = "pol_1".into();
        stored["validation"] = json!({
            "validatedAt": "2026-12-01T00:00:00.000Z",
            "policyHash": "sha256:1",
            "impactPreviewHash": "sha256:2",
        });
        let read = Read::of(&stored).unwrap();
        assert_eq!(js::stringify(&read.value), js::stringify(&stored));
        assert_eq!(read.lifecycle, "validated");
        assert_eq!(read.hash, Read::of(&compiled()).unwrap().hash);
        stored["note"] = "is left out".into();
        assert_eq!(Read::of(&stored).unwrap().value.get("note"), None);
    }

    #[test]
    fn a_policy_in_another_form_is_none() {
        let half = json!({ "validatedAt": "2026-12-01T00:00:00.000Z", "policyHash": "sha256:1" });
        for (name, value) in [
            ("schemaVersion", json!(2)),
            ("policyName", json!("")),
            ("policyName", json!(" Evidence")),
            ("lifecycle", json!("scheduled")),
            ("lifecycle", Value::Null),
            ("sourcePolicyDocumentId", json!("")),
            ("sourcePolicyDocumentId", json!(1)),
            ("validation", json!({})),
            ("validation", half),
            ("rules", Value::Null),
        ] {
            let mut stored = compiled();
            stored[name] = value;
            assert!(Read::of(&stored).is_err(), "{name}");
        }
        for name in [
            "policyName",
            "lifecycle",
            "sourcePolicyDocumentId",
            "validation",
        ] {
            let mut stored = compiled();
            stored.as_object_mut().unwrap().remove(name);
            assert!(Read::of(&stored).is_err(), "{name}");
        }
    }
}
