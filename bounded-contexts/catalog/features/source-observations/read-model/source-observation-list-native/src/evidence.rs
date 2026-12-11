//! Catalog's Source Observation evidence sheet. The host authorizes the
//! read, supplies its actor's manage decision and resolves Catalog labels.

use crate::{product_contents, query_text};
use serde_json::{Value, json};
use std::collections::HashSet;

const REVIEW: &str = "catalog.features.sourceObservations.ui.primaryWorkbench.review.";

#[derive(Debug, PartialEq, Eq)]
pub enum EvidenceError {
    InvalidObservation,
    InvalidProductContents,
}

fn string<'a>(row: &'a Value, key: &str) -> Result<&'a str, EvidenceError> {
    row[key].as_str().ok_or(EvidenceError::InvalidObservation)
}

fn present<'a>(row: &'a Value, key: &str) -> Option<&'a str> {
    row[key].as_str().filter(|s| !s.is_empty())
}

fn references<'a>(normalized: &'a Value, key: &str) -> Result<&'a [Value], EvidenceError> {
    match &normalized[key] {
        Value::Null => Ok(&[]),
        Value::Array(rows) => Ok(rows),
        _ => Err(EvidenceError::InvalidObservation),
    }
}

fn facts(normalized: &Value) -> Vec<&str> {
    let mut seen = HashSet::new();
    let scope = if normalized["expansionName"].is_null() {
        &normalized["setName"]
    } else {
        &normalized["expansionName"]
    };
    [
        &normalized["kind"],
        &normalized["name"],
        scope,
        &normalized["cardNumber"],
        &normalized["providerProductId"],
        &normalized["productLineName"],
        &normalized["productCategoryName"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .filter(|fact| query_text(Some(fact)).is_some() && seen.insert(*fact))
    .take(5)
    .collect()
}

fn ordered_duplicates(
    normalized: &Value,
    catalog_refs: &[Value],
    product_refs: &[Value],
    copy: &impl Fn(&str, Value) -> String,
) -> Result<Vec<String>, EvidenceError> {
    let identity = &normalized["mergeIdentity"];
    let joined = [
        "tcg",
        "productLineName",
        "setName",
        "printedProductName",
        "collectorNumber",
        "languageCode",
        "productForm",
        "barcode",
    ]
    .into_iter()
    .filter_map(|key| present(identity, key))
    .collect::<Vec<_>>()
    .join(" / ");

    let mut evidence = vec![joined];
    for (key, refs) in [
        ("duplicate.catalog.reference", catalog_refs),
        ("duplicate.product.reference", product_refs),
    ] {
        for row in refs {
            evidence.push(copy(
                key,
                json!({
                    "provider": string(row, "providerKey")?,
                    "external": string(row, "externalKey")?,
                }),
            ));
        }
    }
    // Incumbent deduplicates the final localized strings, not (provider, key)
    // pairs. A provider or external name can itself contain a colon.
    let mut seen = HashSet::new();
    evidence.retain(|value| !value.is_empty() && seen.insert(value.clone()));
    evidence.truncate(4);
    Ok(evidence)
}

fn audit(row: &Value, copy: &impl Fn(&str, Value) -> String) -> Result<Vec<String>, EvidenceError> {
    let mut entries = vec![copy(
        "audit.observed",
        json!({ "observedAt": string(row, "observed_at")? }),
    )];
    if let Some(changed) = present(row, "source_updated_at") {
        entries.push(copy(
            "audit.provider.changed",
            json!({ "changedAt": changed }),
        ));
    }
    entries.push(copy(
        "audit.source.profile",
        json!({
            "profileKey": string(row, "source_profile_key")?,
            "profileVersion": string(row, "source_profile_version")?,
        }),
    ));
    if let Some(version) = present(row, "promotion_profile_version") {
        let unknown;
        let profile = if let Some(key) = row["promotion_profile_key"].as_str() {
            key
        } else {
            unknown = copy("audit.unknown", json!({}));
            &unknown
        };
        entries.push(copy(
            "audit.promotion.profile",
            json!({ "profileKey": profile, "profileVersion": version }),
        ));
    }
    if let Some(promoted) = present(row, "promoted_at") {
        entries.push(copy("audit.promoted", json!({ "promotedAt": promoted })));
    }
    entries.retain(|entry| !entry.is_empty());
    Ok(entries)
}

/// Compose the successful HTTP body from the stored observation. Only named
/// evidence fields are emitted; the raw provider payload is never read.
/// The translator receives Catalog-owned keys, not user-selected templates.
pub fn body(
    requested_id: &str,
    row: &Value,
    can_manage: bool,
    labels: &product_contents::Labels,
    translate: impl Fn(&str, &Value) -> String,
) -> Result<Value, EvidenceError> {
    let copy = |key: &str, params: Value| translate(&format!("{REVIEW}{key}"), &params);
    let normalized = &row["normalized"];
    let status = string(row, "status")?;
    let kind = string(normalized, "kind")?;
    let linked = present(row, "promoted_catalog_item_id");
    let (state, blocker, disposition) = match status {
        "promoted" => (
            "already-promoted",
            Some("no-promotion-eligible-observations"),
            "skipped",
        ),
        "rejected" => (
            "rejected",
            Some("no-promotion-eligible-observations"),
            "skipped",
        ),
        _ if linked.is_some() => ("blocked", Some("promotion-conflict"), "blocked"),
        _ if !can_manage => ("blocked", Some("permission-denied"), "blocked"),
        _ => ("eligible", None, "eligible"),
    };
    let catalog_refs = references(normalized, "externalCatalogItemReferences")?;
    let product_refs = references(normalized, "externalProductReferences")?;
    let payload = copy(
        "payload.summary",
        json!({
            "kind": kind,
            "imageCount": normalized["imageUrls"].as_array().map_or(0, Vec::len),
            "externalReferenceCount": catalog_refs.len() + product_refs.len() +
                if kind == "provider-product" {
                    references(normalized, "skuReferences")?.len()
                } else { 0 },
        }),
    );
    let mut conflicts = vec![];
    if status == "changed" {
        conflicts.push(copy("conflict.changed", json!({})));
    }
    if let Some(reason) = present(row, "status_reason") {
        conflicts.push(reason.to_owned());
    }
    if let Some(item) = linked.filter(|_| status != "promoted") {
        conflicts.push(copy(
            "conflict.linked.catalog.item",
            json!({ "itemId": item }),
        ));
    }
    let contents = product_contents::compose(row, labels, |key, params| {
        copy(&format!("productContents.{key}"), params)
    })
    .map_err(|_| EvidenceError::InvalidProductContents)?;

    Ok(json!({
        "observationId": requested_id,
        "detail": {
            "observationId": string(row, "observation_id")?,
            "providerKey": string(row, "provider_key")?,
            "externalKey": string(row, "external_key")?,
            "displayName": string(normalized, "name")?,
            "languageCode": string(row, "language_code")?,
            "sourceUrl": string(row, "source_url")?,
            "sourceRecordHash": string(row, "source_record_hash")?,
            "sourceUpdatedAt": row["source_updated_at"],
            "observedAt": string(row, "observed_at")?,
            "changedAt": string(row, "updated_at")?,
            "sourceProfileVersion": string(row, "source_profile_version")?,
            "promotionProfileVersion": row["promotion_profile_version"],
            "payloadSummary": payload,
            "redactionSummary": copy("redaction.summary", json!({})),
            "normalizedFactSummaries": facts(normalized),
            "productContentsEvidence": contents,
            "duplicateEvidence": ordered_duplicates(normalized, catalog_refs, product_refs, &copy)?,
            "conflictEvidence": conflicts,
            "auditTrail": audit(row, &copy)?,
            "promotionReadiness": { "state": state, "blockers": blocker.into_iter().collect::<Vec<_>>() },
            "commandPreview": {
                "promotionPlanHash": row["promotion_plan_fingerprint"],
                "disposition": disposition,
                "confirmationRequired": state == "eligible",
            },
        },
    }))
}
