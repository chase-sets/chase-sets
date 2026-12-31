//! The observations a daily page lists (`sourceObservationReviewRowFor` of
//! `primary-workbench-source-observation-review.ts`): what each says, whether it can be promoted, and
//! what an operator can do to it. What a provider sent is not told, only how much of it there is.

use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

use crate::{
    context::Context,
    review::LISTED,
    support::{Names, action_state, list, plain, text},
};

/// The part of a daily page an observation is told in.
pub(crate) const REVIEW: &str = "source-observation-review";
const NONE_LEFT: &str = "no-promotion-eligible-observations";

/// One page of observations, as the address asks for it.
#[derive(Debug, Default)]
pub(crate) struct Page {
    pub rows: Vec<Seen>,
    pub total: i64,
    pub limit: i64,
    pub offset: i64,
    /// Whether they were read at all.
    pub is_read: bool,
    /// Whether reading them failed.
    pub is_unread: bool,
}

/// An observation, by what the counts go by.
#[derive(Debug)]
pub(crate) struct Seen {
    pub id: String,
    pub state: &'static str,
    pub blocker: Option<&'static str>,
    pub duplicates: usize,
    pub has_conflict: bool,
    pub told: Value,
}

impl Page {
    /// A page that lists none, because they were not asked for.
    pub fn none() -> Self {
        Self {
            limit: LISTED,
            ..Self::default()
        }
    }

    pub fn of(items: &[Value], context: &Context, can_manage: bool) -> Vec<Seen> {
        let items = items.iter();
        items
            .map(|item| Seen::of(item, context, can_manage))
            .collect()
    }

    /// How many of the listed ones can be promoted.
    pub fn ready(&self) -> i64 {
        let ready = self.rows.iter().filter(|row| row.state == "eligible");
        i64::try_from(ready.count()).unwrap_or(i64::MAX)
    }
}

impl Seen {
    fn of(item: &Value, context: &Context, can_manage: bool) -> Self {
        let status = plain(item, "status");
        let id = plain(item, "observation_id");
        let normalized = &item["normalized"];
        let is_linked = !plain(item, "promoted_catalog_item_id").is_empty();
        let (state, blocker) = match status {
            "promoted" => ("already-promoted", Some(NONE_LEFT)),
            "rejected" => ("rejected", Some(NONE_LEFT)),
            _ if is_linked => ("blocked", Some("promotion-conflict")),
            _ if !can_manage => ("blocked", Some("permission-denied")),
            _ => ("eligible", None),
        };
        let disposition = match state {
            "eligible" => "eligible",
            "already-promoted" | "rejected" => "skipped",
            _ => "blocked",
        };
        let mut filters = context.source_observation_filters.clone();
        for (name, value) in [
            ("providerKey", plain(item, "provider_key")),
            ("status", status),
        ] {
            match filters.iter_mut().find(|(known, _)| known == name) {
                Some((_, known)) => value.clone_into(known),
                None => filters.push((name.to_owned(), value.to_owned())),
            }
        }
        let alone = Context {
            selected_observation_ids: vec![id.to_owned()],
            source_observation_filters: filters,
            ..context.clone()
        };
        let link = alone.href(REVIEW);
        let duplicates = duplicates(normalized);

        let mut told = Map::new();
        let mut tell = |name: &str, value: Value| told.insert(name.to_owned(), value);
        tell("observationId", json!(id));
        tell("providerKey", item["provider_key"].clone());
        tell("externalKey", item["external_key"].clone());
        if let Some(name) = normalized.get("name") {
            tell("displayName", name.clone());
        }
        tell("status", json!(status));
        tell("statusReason", item["status_reason"].clone());
        tell("sourceUpdatedAt", item["source_updated_at"].clone());
        tell("changedAt", item["updated_at"].clone());
        let facts = facts(normalized).told();
        tell("factSummaryPreview", facts.into_iter().take(3).collect());
        tell("payloadSummary", json!(payload(normalized)));
        let withheld =
            "Provider payload withheld; normalized facts and provenance are redaction-safe.";
        tell("redactionSummary", json!(withheld));
        tell("duplicateCount", json!(duplicates));
        let blockers: Vec<&str> = blocker.into_iter().collect();
        tell(
            "promotionReadiness",
            json!({ "state": state, "blockers": blockers }),
        );
        tell(
            "commandPreview",
            json!({
                "promotionPlanHash": item["promotion_plan_fingerprint"],
                "disposition": disposition,
                "confirmationRequired": state == "eligible",
            }),
        );
        tell("detailHref", json!(link));
        tell("actions", actions(item, can_manage, &link, state, blocker));
        Self {
            id: id.to_owned(),
            state,
            blocker,
            duplicates,
            has_conflict: status == "changed"
                || !plain(item, "status_reason").is_empty()
                || is_linked && status != "promoted",
            told: Value::Object(told),
        }
    }
}

/// `normalizedFactSummariesFor`
fn facts(normalized: &Value) -> Names {
    let set = &normalized["expansionName"];
    let set = if set.is_null() {
        &normalized["setName"]
    } else {
        set
    };
    let facts = [
        &normalized["kind"],
        &normalized["name"],
        set,
        &normalized["cardNumber"],
        &normalized["providerProductId"],
        &normalized["productLineName"],
        &normalized["productCategoryName"],
    ];
    let facts = facts.into_iter().filter_map(Value::as_str);
    facts.filter(|fact| !js::trim(fact).is_empty()).collect()
}

/// `payloadSummaryFor`
fn payload(normalized: &Value) -> String {
    let count = |name: &str| list(normalized, name).len();
    let kind = plain(normalized, "kind");
    let of_product = if kind == "provider-product" {
        count("skuReferences")
    } else {
        0
    };
    let references =
        count("externalCatalogItemReferences") + count("externalProductReferences") + of_product;
    format!(
        "{kind}. Image URLs: {}. External references: {references}.",
        count("imageUrls")
    )
}

/// `duplicateEvidenceFor`, how much of it there is.
fn duplicates(normalized: &Value) -> usize {
    let mut evidence = Names::default();
    let identity = &normalized["mergeIdentity"];
    if identity.is_object() {
        let parts = [
            "tcg",
            "productLineName",
            "setName",
            "printedProductName",
            "collectorNumber",
            "languageCode",
            "productForm",
            "barcode",
        ];
        let parts = parts.into_iter().filter_map(|name| text(identity, name));
        let parts: Vec<&str> = parts.filter(|part| !part.is_empty()).collect();
        if !parts.is_empty() {
            evidence.add(&parts.join(" / "));
        }
    }
    for (kind, name) in [
        ("Catalog", "externalCatalogItemReferences"),
        ("Product", "externalProductReferences"),
    ] {
        for of in list(normalized, name) {
            let (provider, key) = (plain(of, "providerKey"), plain(of, "externalKey"));
            evidence.add(&format!("{kind} reference {provider}:{key}"));
        }
    }
    evidence.len().min(4)
}

/// `rowActionsFor`
fn actions(
    item: &Value,
    can_manage: bool,
    link: &str,
    state: &str,
    blocker: Option<&str>,
) -> Value {
    let status = plain(item, "status");
    let open = if can_manage { "available" } else { "denied" };
    let own = (!can_manage).then_some("permission-denied");
    let promotion = match (blocker, state) {
        (None, _) => open,
        (Some(_), "blocked") => "blocked",
        (Some(_), _) => "disabled",
    };
    let only = |is_so: bool| {
        if is_so {
            (open, own)
        } else {
            ("disabled", Some(NONE_LEFT))
        }
    };
    let decided = only(matches!(status, "observed" | "changed"));
    let has_source = ["source_profile_key", "source_profile_version"]
        .iter()
        .all(|name| !js::trim(plain(item, name)).is_empty());
    let replay = match status {
        "promoted" if has_source => own,
        "promoted" => Some("profile-version-missing"),
        _ => Some(NONE_LEFT),
    };
    let replay = (action_state(&replay.into_iter().collect(), open), replay);
    let actions = [
        ("view-source-observation", ("available", None)),
        ("observation.promote", (promotion, blocker)),
        ("observation.reject", decided),
        ("observation.defer", decided),
        ("observation.reapply", only(status == "promoted")),
        ("observation.replay", replay),
    ];
    let actions = actions.into_iter().map(|(key, (state, blocker))| {
        let blockers: Vec<&str> = blocker.into_iter().collect();
        json!({ "key": key, "state": state, "blockers": blockers, "href": link })
    });
    actions.collect()
}
