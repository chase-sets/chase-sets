//! What `catalog.display-identity-recompute` publishes as the aliases of an item or a
//! Reference Record: one fact for each language, empty where none is left.
use crate::language;
use chase_sets_catalog_admin_item_runner::Collation;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{cmp::Ordering, collections::HashSet};

/// `ALIAS_RESOLVER_VERSION`.
pub const RESOLVER_VERSION: i32 = 1;

/// What carries aliases.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    Item,
    Record,
}

/// An alias that may be published.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Alias {
    pub hash: String,
    pub text: String,
    pub normalized: String,
    pub language: String,
    pub kind: String,
    pub confidence: String,
    pub provider: String,
    pub source: String,
    /// Whether two items or more have it.
    pub is_broad: bool,
}

/// `ResolvedAliases`.
#[derive(Debug, PartialEq)]
pub struct Resolved {
    pub language: String,
    pub aliases: Vec<Alias>,
    pub hash: String,
}

/// `normalizeLanguageCode` of `resolved-aliases.ts`.
pub fn group(language: &str) -> String {
    let language = js::trim(language).to_lowercase();
    if language.is_empty() {
        "en".into()
    } else {
        language
    }
}

/// `resolveAliases` over the aliases in the order they were read, and the languages with
/// a published fact.
pub fn resolve<'a>(
    target: Target,
    id: &str,
    aliases: Vec<Alias>,
    published: impl IntoIterator<Item = &'a String>,
    collation: Collation,
) -> Vec<Resolved> {
    let mut found: Vec<(String, Vec<Alias>)> = Vec::new();
    for alias in aliases {
        let language = group(&alias.language);
        match found.iter_mut().find(|(own, _)| *own == language) {
            Some((_, aliases)) => aliases.push(alias),
            None => found.push((language, vec![alias])),
        }
    }
    for language in published {
        if !found.iter().any(|(own, _)| own == language) {
            found.push((language.clone(), Vec::new()));
        }
    }
    let resolved = found.into_iter().map(|(language, mut aliases)| {
        aliases.sort_by(|left, right| ordered(collation, left, right));
        let hash = hash(target, id, &language, &aliases);
        Resolved {
            language,
            aliases,
            hash,
        }
    });
    resolved.collect()
}

fn ordered(collation: Collation, left: &Alias, right: &Alias) -> Ordering {
    if left.normalized == right.normalized {
        collation.compare(&left.hash, &right.hash)
    } else {
        collation.compare(&left.normalized, &right.normalized)
    }
}

/// `toResolvedAliasEntry`.
fn entry(alias: &Alias) -> Value {
    json!({
        "aliasHash": alias.hash,
        "aliasText": alias.text,
        "normalizedAliasText": alias.normalized,
        "aliasType": alias.kind,
        "confidence": alias.confidence,
        "broad": alias.is_broad,
        "providerKey": alias.provider,
        "sourceCategory": alias.source,
    })
}

/// The entries as `storeResolvedAliases` keeps them.
pub fn entries(aliases: &[Alias]) -> Value {
    aliases.iter().map(entry).collect()
}

/// `resolvedAliasHash`.
fn hash(target: Target, id: &str, language: &str, aliases: &[Alias]) -> String {
    let kind = match target {
        Target::Item => "catalog-item",
        Target::Record => "reference-record",
    };
    let text = js::stringify(&json!({
        "targetKind": kind,
        "targetId": id,
        "aliasLanguageCode": language,
        "resolverVersion": RESOLVER_VERSION,
        "aliases": entries(aliases),
    }));
    let digest = Sha256::digest(text);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `normalizeItemAliasesResolvedData` or `normalizeReferenceRecordAliasesResolvedData`, or
/// why it refuses.
pub fn payload(
    target: Target,
    id: &str,
    resolved: &Resolved,
    resolved_at: &str,
    collation: Collation,
) -> Result<Value, &'static str> {
    let (name, language) = match target {
        Target::Item => ("catalogItemId", language(&resolved.language)?),
        Target::Record => ("referenceRecordId", resolved.language.clone()),
    };
    let trim = |text: &str| js::trim(text).to_owned();
    let trimmed = resolved.aliases.iter().map(|alias| Alias {
        hash: trim(&alias.hash),
        text: trim(&alias.text),
        normalized: trim(&alias.normalized),
        language: String::new(),
        kind: trim(&alias.kind),
        confidence: trim(&alias.confidence),
        provider: trim(&alias.provider),
        source: trim(&alias.source),
        is_broad: alias.is_broad,
    });
    let mut aliases: Vec<Alias> = trimmed.collect();
    let mut hashes = HashSet::new();
    for alias in &aliases {
        if alias.hash.is_empty() {
            return Err("Resolved alias entries require an alias hash.");
        }
        if alias.text.is_empty() {
            return Err("Resolved alias entries require alias text.");
        }
    }
    if !aliases.iter().all(|alias| hashes.insert(&alias.hash)) {
        return Err("Resolved aliases must be unique per alias hash.");
    }
    aliases.sort_by(|left, right| ordered(collation, left, right));
    let mut payload = Map::new();
    payload.insert(name.into(), id.into());
    payload.insert("aliasLanguageCode".into(), language.into());
    payload.insert("aliases".into(), entries(&aliases));
    payload.insert("resolvedAliasHash".into(), resolved.hash.clone().into());
    payload.insert("resolverVersion".into(), RESOLVER_VERSION.into());
    payload.insert("resolvedAt".into(), resolved_at.into());
    Ok(Value::Object(payload))
}
