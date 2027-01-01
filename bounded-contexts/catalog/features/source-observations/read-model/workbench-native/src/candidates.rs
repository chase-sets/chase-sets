//! The merge candidates a daily page lists, with what an operator can do to each
//! (`primary-workbench-merge-candidate-review.ts`, and the previews of a command and of an edit in
//! `api/promotion/catalog-merge-candidate-review-command-payloads.ts` and `...-edit.ts`).

use chase_sets_projection_runner::js;
use icu_normalizer::DecomposingNormalizerBorrowed;
use serde_json::{Map, Value, json};

use crate::{
    context::Context,
    daily::Listed,
    scope::Scope,
    support::{Names, action_state, list, plain, text},
    truthy,
};

/// `mergeCandidateReviewPageSize`
const LISTED: usize = 25;
const COMMANDS: &str = "/api/catalog/source-observations/admin/merge-candidates/:candidateId/";

/// `mergeCandidateReviewFor`. None where a candidate cannot be told.
pub(crate) fn told(known: Listed<'_>, context: &Context, can_manage: bool) -> Option<Value> {
    let (freshness, candidates) = match known {
        Listed::Read { items, .. } => ("fresh", items),
        Listed::Unread => ("unavailable", &[][..]),
        Listed::NotAsked if truthy(&context.provider_key).is_some() => ("partial", &[][..]),
        Listed::NotAsked => ("stale", &[][..]),
    };
    let mut rows = Vec::new();
    for candidate in candidates {
        if is_of(candidate, context)? {
            rows.push(row(candidate, can_manage)?);
        }
    }
    let count = |states: &[&str]| {
        let states = |row: &&Value| states.contains(&plain(row, "status"));
        rows.iter().filter(states).count()
    };
    let blocked = |row: &&Value| text(&row["promoteReadiness"], "state") == Some("blocked");
    let counts = json!({
        "total": rows.len(),
        "ready": count(&["ready"]),
        "conflict": count(&["has-conflicts"]),
        "stale": count(&["stale"]),
        "deferred": count(&["deferred"]),
        "terminal": count(&["promoted", "rejected"]),
        "blocked": rows.iter().filter(blocked).count(),
    });
    let filter = |key: &str, label: &str, value: Value, applied: bool| json!({ "key": key, "label": label, "value": value, "serverApplied": applied });
    let scope = context.scope.as_ref().map(Scope::label);
    let has_job = truthy(&context.job_id).is_some();
    Some(json!({
        "freshness": freshness,
        "counts": counts,
        "filters": [
            filter("scope", "Catalog scope", json!(scope), false),
            filter("status", "Candidate status", json!(context.filter("status")), false),
            filter("search", "Search", json!(context.filter("search")), false),
            filter("syncRun", "Sync run", json!(context.job_id), has_job),
        ],
        "pagination": { "mode": "offset", "limit": LISTED, "offset": 0, "total": rows.len() },
        "rows": rows,
    }))
}

/// Members by the names they are told under, without those that are missing.
fn picked(of: &Value, names: &[(&str, &str)]) -> Map<String, Value> {
    let names = names.iter();
    names
        .filter_map(|(told, name)| Some(((*told).to_owned(), of.get(name)?.clone())))
        .collect()
}

/// `jsonSummary`
fn summary(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => js::stringify(other),
    }
}

fn is_final(candidate: &Value) -> bool {
    matches!(plain(candidate, "status"), "promoted" | "rejected")
}

/// `mergeCandidateReviewRowFor`
fn row(candidate: &Value, can_manage: bool) -> Option<Value> {
    let status = plain(candidate, "status");
    let provenance = list(candidate, "field_provenance_json");
    let items = list(candidate, "proposed_external_catalog_item_references_json");
    let products = list(candidate, "proposed_external_product_references_json");
    let conflicts = list(candidate, "conflicts_json");
    let warnings = list(candidate, "warnings_json");
    let sources = sources(provenance, items);
    let label = label(&candidate["identity_json"]);
    let named = [
        plain(candidate, "candidate_id"),
        plain(candidate, "identity_fingerprint"),
        &label,
        plain(candidate, "promotion_intent"),
    ];
    // `assertPrimaryWorkbenchMergeCandidateReview`
    if named.contains(&"") || sources.is_empty() || provenance.is_empty() {
        return None;
    }

    let blockers = blockers(status, can_manage);
    let readiness = match status {
        "promoted" | "rejected" => "terminal",
        "deferred" => "deferred",
        "stale" => "stale",
        _ if blockers.is_empty() => "ready",
        _ => "blocked",
    };
    let compared = provenance.iter().take(8).map(|entry| {
        let mut told = picked(entry, &[("fieldPath", "fieldPath")]);
        told.insert("value".into(), json!(summary(&entry["value"])));
        told.extend(picked(
            entry,
            &[
                ("providerKey", "providerKey"),
                ("observationId", "observationId"),
                ("confidence", "confidence"),
            ],
        ));
        Value::Object(told)
    });
    let proven = provenance.iter().take(12).map(|entry| {
        let names = [
            ("fieldPath", "fieldPath"),
            ("providerKey", "providerKey"),
            ("sourceProfileVersion", "sourceProfileVersion"),
            ("confidence", "confidence"),
        ];
        let mut told = picked(entry, &names);
        let evidence = json!(summary(&entry["evidence"]));
        told.insert("evidenceSummary".into(), evidence);
        Value::Object(told)
    });
    let is_blocking = |conflict: &&Value| text(conflict, "severity") == Some("blocking");
    let messages = conflicts.iter().chain(warnings);
    let count = candidate["observation_count"].as_i64().unwrap_or_default();
    let count = count.max(i64::try_from(sources.len()).unwrap_or(i64::MAX));
    let facts = candidate["proposed_catalog_item_facts_json"].as_object();
    let facts = facts.into_iter().flatten().take(12);
    Some(json!({
        "candidateId": candidate["candidate_id"],
        "identityFingerprint": candidate["identity_fingerprint"],
        "identityLabel": label,
        "sourceCount": count,
        "sources": sources,
        "status": status,
        "statusReason": candidate["status_reason"],
        "conflicts": {
            "blocking": conflicts.iter().filter(is_blocking).count(),
            "warnings": warnings.len(),
            "messages": messages.map(|of| of["message"].clone()).collect::<Vec<_>>(),
            "blockingConflicts":
                conflicts.iter().filter(is_blocking).map(conflict).collect::<Vec<_>>(),
        },
        "promoteReadiness": { "state": readiness, "blockers": blockers.clone().told() },
        "proposedMapping": {
            "promotionIntent": candidate["promotion_intent"],
            "catalogItemId": candidate["matched_catalog_item_id"],
            "productIds": candidate["matched_product_ids_json"],
            "externalCatalogItemReferences": items.iter().map(external).collect::<Vec<_>>(),
            "externalProductReferences": products
                .iter()
                .map(|of| format!("{} -> {}", external(of), options(of)))
                .collect::<Vec<_>>(),
        },
        "sourceComparison": compared.collect::<Vec<_>>(),
        "fieldProvenance": proven.collect::<Vec<_>>(),
        "proposedFacts": facts
            .map(|(key, value)| json!({ "key": key, "value": summary(value) }))
            .collect::<Vec<_>>(),
        "actions": actions(candidate, can_manage, &blockers),
        "editForm": edit_form(candidate, can_manage),
    }))
}

fn external(reference: &Value) -> String {
    format!(
        "{}:{}",
        plain(reference, "providerKey"),
        plain(reference, "externalKey")
    )
}

fn options(reference: &Value) -> String {
    let options = list(reference, "selectedOptions").iter();
    let options =
        options.map(|of| format!("{}:{}", plain(of, "dimensionId"), plain(of, "optionId")));
    options.collect::<Vec<_>>().join(", ")
}

/// A conflict that has to be settled, with both values as they would be sent back.
fn conflict(of: &Value) -> Value {
    let mut told = picked(
        of,
        &[
            ("code", "code"),
            ("message", "message"),
            ("fieldPath", "fieldPath"),
        ],
    );
    for (told_as, name) in [
        ("existingValueDisplay", "existingValue"),
        ("proposedValueDisplay", "proposedValue"),
    ] {
        if let Some(value) = of.get(name) {
            told.insert(told_as.into(), json!(summary(value)));
        }
    }
    for (told_as, name) in [
        ("existingValueJson", "existingValue"),
        ("proposedValueJson", "proposedValue"),
    ] {
        told.insert(told_as.into(), json!(js::stringify(&of[name])));
    }
    told.extend(picked(of, &[("observationIds", "observationIds")]));
    Value::Object(told)
}

/// `sourceRowsFor`: whose observations a candidate comes from, and then whom it only names.
fn sources(provenance: &[Value], references: &[Value]) -> Vec<Value> {
    let mut sources: Vec<(String, Value)> = Vec::new();
    for entry in provenance {
        let key = format!(
            "{}:{}",
            plain(entry, "providerKey"),
            plain(entry, "observationId")
        );
        let source = json!({
            "providerKey": entry["providerKey"],
            "observationId": entry["observationId"],
            "externalKey": null,
            "sourceProfileVersion": entry["sourceProfileVersion"],
        });
        match sources.iter_mut().find(|(known, _)| *known == key) {
            Some((_, known)) => *known = source,
            None => sources.push((key, source)),
        }
    }
    for reference in references {
        let key = external(reference);
        if !sources.iter().any(|(known, _)| *known == key) {
            let source = json!({
                "providerKey": reference["providerKey"],
                "observationId": null,
                "externalKey": reference["externalKey"],
                "sourceProfileVersion": null,
            });
            sources.push((key, source));
        }
    }
    sources.truncate(6);
    sources.into_iter().map(|(_, source)| source).collect()
}

/// `identityLabel`
fn label(identity: &Value) -> String {
    let number = plain(identity, "collectorNumber");
    let number = if number.is_empty() {
        String::new()
    } else {
        format!("#{number}")
    };
    let parts = [
        plain(identity, "printedProductName"),
        plain(identity, "setName"),
        &number,
        plain(identity, "languageCode"),
        plain(identity, "variantKey"),
    ];
    let parts = parts.into_iter().filter(|part| !part.is_empty());
    parts.collect::<Vec<_>>().join(" / ")
}

/// `mergeCandidateBlockersFor`
fn blockers(status: &str, can_manage: bool) -> Names {
    let mut blockers = Names::default();
    if !can_manage {
        blockers.add("permission-denied");
    }
    match status {
        "has-conflicts" => blockers.add("promotion-conflict"),
        "stale" => blockers.add("source-projection-stale"),
        "promoted" | "rejected" | "deferred" => {
            blockers.add("no-promotion-eligible-observations");
        }
        _ => {}
    }
    blockers
}

/// `mergeCandidateActionsFor`
fn actions(candidate: &Value, can_manage: bool, promotion: &Names) -> Vec<Value> {
    let open = if can_manage { "available" } else { "denied" };
    let own = || {
        let own = (!can_manage).then_some("permission-denied");
        own.into_iter().collect::<Names>()
    };
    let action = |key: &str, blockers: &Names, preview: Value| {
        json!({
            "key": key,
            "state": action_state(blockers, open),
            "blockers": blockers.clone().told(),
            "reasonRequired": true,
            "commandPreview": preview,
        })
    };
    let with = |preview: Result<Value, &'static str>| match preview {
        Ok(preview) => (own(), preview),
        Err(blocker) => {
            let mut blockers = own();
            blockers.add(blocker);
            (blockers, Value::Null)
        }
    };
    let (split_blockers, split) = with(split(candidate));
    let (edit_blockers, edit) = with(edit(candidate));
    let last = if is_final(candidate) {
        ["no-promotion-eligible-observations"].into_iter().collect()
    } else {
        own()
    };
    vec![
        action(
            "candidate.promote",
            promotion,
            promote(candidate).unwrap_or_default(),
        ),
        action("candidate.split", &split_blockers, split),
        action("candidate.edit", &edit_blockers, edit),
        action("candidate.ignore", &last, Value::Null),
        action("candidate.defer", &last, Value::Null),
    ]
}

/// `actionableBlockers`, as the page names them.
fn is_actionable(candidate: &Value) -> Result<(), &'static str> {
    match plain(candidate, "status") {
        "promoted" | "rejected" | "deferred" => Err("no-promotion-eligible-observations"),
        "stale" => Err("source-projection-stale"),
        _ => Ok(()),
    }
}

/// What a command would post, with the evidence it goes by.
fn command(
    candidate: &Value,
    (kind, key, last): (&str, &str, &str),
    body: Value,
    preview: Option<Value>,
) -> Value {
    let mut told = Map::new();
    told.insert("commandKind".into(), json!(kind));
    told.insert("commandKey".into(), json!(key));
    let route = json!({
        "method": "POST",
        "path": format!("{COMMANDS}{last}"),
        "candidateId": candidate["candidate_id"],
    });
    told.insert("route".into(), route);
    told.insert("body".into(), body);
    if let Some(preview) = preview {
        told.insert("preview".into(), preview);
    }
    let provenance = json!({
        "source": "catalog-merge-candidate-review-row",
        "candidateId": candidate["candidate_id"],
        "identityFingerprint": candidate["identity_fingerprint"],
        "membership": candidate["membership_json"],
        "fieldProvenance": candidate["field_provenance_json"],
        "externalCatalogItemReferences":
            candidate["proposed_external_catalog_item_references_json"],
        "externalProductReferences": candidate["proposed_external_product_references_json"],
    });
    told.insert("provenance".into(), provenance);
    Value::Object(told)
}

fn promote(candidate: &Value) -> Option<Value> {
    is_actionable(candidate).ok()?;
    let body = json!({
        "reason": "Promote from the scope-first Catalog sync workbench.",
        "expectedVersion": candidate["last_stream_version"],
    });
    let names = (
        "promote-catalog-merge-candidate",
        "candidate.promote",
        "promote",
    );
    Some(command(candidate, names, body, None))
}

const NOT_SO: &str = "unsupported-command";

fn edit(candidate: &Value) -> Result<Value, &'static str> {
    is_actionable(candidate)?;
    let products = list(candidate, "proposed_external_product_references_json");
    if list(candidate, "membership_json").is_empty() || products.is_empty() {
        return Err(NOT_SO);
    }
    let body = json!({
        "reason": "Update Product mapping from the scope-first Catalog sync workbench.",
        "expectedVersion": candidate["last_stream_version"],
        "edit": {},
    });
    let options = products.iter().map(|of| list(of, "selectedOptions").len());
    let preview = json!({
        "productReferenceCount": products.len(),
        "selectedOptionCount": options.sum::<usize>(),
        "matchedProductIds": candidate["matched_product_ids_json"],
    });
    let names = (
        "update-catalog-merge-candidate-product-mapping",
        "candidate.edit",
        "update",
    );
    Ok(command(candidate, names, body, Some(preview)))
}

/// `previewSplitCommand`: of two members the second is split off, where each keeps a reference of
/// its own.
fn split(candidate: &Value) -> Result<Value, &'static str> {
    is_actionable(candidate)?;
    let members = list(candidate, "membership_json");
    let [_, off] = members else {
        return Err(NOT_SO);
    };
    let off = plain(off, "observationId");
    if js::trim(off).is_empty()
        || !members
            .iter()
            .any(|of| plain(of, "observationId") == js::trim(off))
    {
        return Err(NOT_SO);
    }
    let (split, rest): (Vec<&Value>, Vec<&Value>) = members
        .iter()
        .partition(|member| plain(member, "observationId") == js::trim(off));
    if rest.is_empty() {
        return Err(NOT_SO);
    }
    let key = |of: &Value| {
        ["providerKey", "externalKey"].map(|name| js::trim(plain(of, name)).to_lowercase())
    };
    let own = |name: &str, members: &[&Value]| {
        let references = list(candidate, name).iter();
        references
            .filter(|of| members.iter().any(|member| key(member) == key(of)))
            .count()
    };
    let items = "proposed_external_catalog_item_references_json";
    let products = "proposed_external_product_references_json";
    let [of_rest, of_split] =
        [&rest, &split].map(|members| (own(items, members), own(products, members)));
    if of_rest == (0, 0) || of_split == (0, 0) {
        return Err(NOT_SO);
    }
    let ids = |members: &[&Value]| -> Vec<Value> {
        members
            .iter()
            .map(|member| member["observationId"].clone())
            .collect()
    };
    let body = json!({
        "reason": "Split candidate from the scope-first Catalog sync workbench.",
        "expectedVersion": candidate["last_stream_version"],
        "splitObservationIds": [off],
    });
    let preview = json!({
        "remainingObservationIds": ids(&rest),
        "splitObservationIds": ids(&split),
        "remainingProductReferenceCount": of_rest.1,
        "splitProductReferenceCount": of_split.1,
    });
    let names = (
        "split-catalog-merge-candidate-by-source-membership",
        "candidate.split",
        "split",
    );
    Ok(command(candidate, names, body, Some(preview)))
}

/// `mergeCandidateEditFormFor`
fn edit_form(candidate: &Value, can_manage: bool) -> Value {
    let has_members = !list(candidate, "membership_json").is_empty();
    let is_open = can_manage && !is_final(candidate) && has_members;
    let reasons = [
        (!can_manage, "permission-denied"),
        (is_final(candidate), "no-promotion-eligible-observations"),
        (!has_members, NOT_SO),
    ];
    let reasons = reasons.into_iter().filter(|(is_so, _)| *is_so);
    let state = match (is_open, can_manage) {
        (true, _) => "available",
        (false, true) => "blocked",
        (false, false) => "denied",
    };
    let facts = candidate["proposed_catalog_item_facts_json"].as_object();
    let facts = facts.filter(|_| has_members).into_iter().flatten();
    let mut facts: Vec<(&String, &str)> = facts
        .filter_map(|(key, value)| Some((key, value.as_str()?)))
        .collect();
    facts.sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
    let facts = facts.into_iter().map(|(key, value)| {
        json!({
            "key": key,
            "fieldPath": format!("catalogItem.{key}"),
            "label": key,
            "value": value,
        })
    });
    let references = |name: &str| -> Vec<Value> {
        let references = list(candidate, name)
            .iter()
            .filter(|_| has_members)
            .enumerate();
        references
            .map(|(index, of)| {
                let options = options(of);
                let label = if options.is_empty() {
                    external(of)
                } else {
                    format!("{} -> {options}", external(of))
                };
                json!({ "index": index, "label": label })
            })
            .collect()
    };
    let version = &candidate["last_stream_version"];
    json!({
        "state": state,
        "blockers": reasons.map(|(_, reason)| reason).collect::<Vec<_>>(),
        "candidateVersion": if is_open { version.clone() } else { Value::Null },
        "promotionIntent": candidate["promotion_intent"],
        "catalogItemId": candidate["matched_catalog_item_id"],
        "productIds": candidate["matched_product_ids_json"],
        "editableFacts": facts.collect::<Vec<_>>(),
        "externalCatalogItemReferences":
            references("proposed_external_catalog_item_references_json"),
        "externalProductReferences": references("proposed_external_product_references_json"),
    })
}

/// `candidateMatchesScope`. None where the candidate does not say what it is asked for.
fn is_of(candidate: &Value, context: &Context) -> Option<bool> {
    let Some(scope) = &context.scope else {
        return Some(true);
    };
    let identity = &candidate["identity_json"];
    if let Some(language) = truthy(&scope.language_code)
        && words(text(identity, "languageCode")?) != words(language)
    {
        return Some(false);
    }
    if let Some(set) = truthy(&scope.expansion_name)
        && let Some(own) = text(identity, "setName").filter(|name| !name.is_empty())
        && words(own) != words(set)
    {
        return Some(false);
    }
    if let Some(line) = truthy(&scope.product_line_name) {
        return Some(game(text(identity, "productLineName")?) == game(line));
    }
    Some(true)
}

/// `canonicalProductLineName`
fn game(name: &str) -> String {
    let name = words(name);
    let known = match name.as_str() {
        "pokemon tcg" | "pokemon trading card game" => "pokemon",
        "magic the gathering" | "mtg" => "magic",
        "one piece card game" => "one piece",
        "disney lorcana" => "lorcana",
        _ => return name,
    };
    known.to_owned()
}

/// `normalizedScopeText`: a text's words in small letters without accents, one blank between them.
fn words(text: &str) -> String {
    const NFKD: DecomposingNormalizerBorrowed<'static> = DecomposingNormalizerBorrowed::new_nfkd();
    let text = NFKD.normalize(&js::trim(text).to_lowercase()).into_owned();
    let text: String = text
        .chars()
        .filter(|c| !('\u{300}'..='\u{36f}').contains(c))
        .collect();
    let words = text.split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit()));
    words
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}
