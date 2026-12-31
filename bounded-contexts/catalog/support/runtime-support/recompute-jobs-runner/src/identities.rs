//! What `catalog.display-identity-recompute` publishes as an item's display identity.
use crate::language;
use chase_sets_catalog_admin_item_runner::{
    Collation,
    identity::{Identity, RESOLVER_VERSION},
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

pub const RESOLVED: &str = "catalog.catalog-item.display-identity-resolved";
pub(crate) const CREATED: &str = "catalog.catalog-item.created";
/// `DISPLAY_IDENTITY_ITEM_INPUT_EVENT_TYPES`.
pub const INPUTS: [&str; 7] = [
    CREATED,
    "catalog.catalog-item.metadata-revised",
    "catalog.catalog-item.blueprint-assigned",
    "catalog.catalog-item.field-value-set",
    "catalog.catalog-item.field-value-cleared",
    "catalog.catalog-item.category-assigned",
    "catalog.catalog-item.category-removed",
];

/// What an item's stream last published: its language, title and subtitle.
pub type Published = (Option<String>, Option<String>, Option<String>);

/// `text?.trim() || null`.
fn trimmed(text: Option<&str>) -> Option<&str> {
    text.map(js::trim).filter(|text| !text.is_empty())
}

/// `lastPublishedCopyMatches`.
pub fn matches(last: Option<&Published>, identity: &Identity) -> bool {
    last.is_some_and(|(language, title, subtitle)| {
        language.as_deref() == Some(&identity.language)
            && title.as_deref() == Some(js::trim(&identity.title))
            && subtitle.as_deref() == trimmed(identity.subtitle.as_deref())
    })
}

/// `normalizeDisplayIdentityResolvedData`, or why it refuses.
pub fn payload(
    item: &str,
    identity: &Identity,
    resolved_at: &str,
    collation: Collation,
) -> Result<Value, &'static str> {
    let title = js::trim(&identity.title);
    if title.is_empty() {
        return Err("Resolved display identity requires a title.");
    }
    let template = identity.template.as_ref();
    let mut missing: Vec<&str> = Vec::new();
    for token in &identity.missing {
        let token = js::trim(token);
        if !token.is_empty() && !missing.contains(&token) {
            missing.push(token);
        }
    }
    missing.sort_by(|left, right| collation.compare(left, right));
    Ok(json!({
        "catalogItemId": item,
        "languageCode": language(&identity.language)?,
        "title": title,
        "subtitle": trimmed(identity.subtitle.as_deref()),
        "displayTemplateKey": template.and_then(|(key, ..)| trimmed(Some(key))),
        "displayTemplateTargetKind": template.and_then(|(_, kind, _)| trimmed(Some(kind))),
        "displayTemplateTargetId": template.and_then(|(.., id)| trimmed(id.as_deref())),
        "displayIdentityHash": identity.hash,
        "resolverVersion": RESOLVER_VERSION,
        "resolvedAt": resolved_at,
        "resolutionStatus": identity.status,
        "missingTokens": missing,
    }))
}
