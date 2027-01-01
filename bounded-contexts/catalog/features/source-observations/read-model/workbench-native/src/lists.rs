//! One list that an operator chooses a provider's scope from, with what came of it
//! (`sourceOptionPageReadModel` of `primary-workbench-source-options.ts`), and how an option is
//! called (`primary-workbench-source-option-labels.ts`, `providers/provider-option-aliases.ts`).

use chase_sets_projection_runner::js;
use serde_json::{Value, json};

use crate::{
    options::{LANGUAGE, LINE, LISTED, Request, SET_NAME},
    scope::Row,
    support::{Names, action_state, is, list, plain, text},
};

/// What stands in the way where an older list is told.
pub(crate) const STALE: &str = "provider-transport-stale-cache";

/// A list, as it came back.
#[derive(Clone, Debug)]
pub enum List {
    /// `SourceObservationIntegrationOptionResponse` of a kept list, with all of its options.
    Read(Value),
    Unread {
        code: String,
        message: String,
    },
}

/// The TypeScript reads a list in a page of 25 options and at most a hundred of 200 after it.
const AT_MOST: usize = LISTED + 100 * 200;

impl List {
    /// Of a kept list of this kind, told with all of its options.
    pub fn of(kind: &str, told: Value) -> Self {
        if list(&told, "items").len() <= AT_MOST {
            return Self::Read(told);
        }
        let message = format!(
            "Provider source option query '{kind}' could not load every option because the response exceeded 100 continuation pages."
        );
        Self::Unread {
            code: "catalog_provider_option_pagination_invalid".into(),
            message,
        }
    }
}

/// What a page says of a list.
struct Shown {
    state: &'static str,
    blocker: Option<&'static str>,
    is_degraded: bool,
    limit: usize,
    cache: Value,
    items: Vec<Value>,
}

impl Shown {
    fn nothing(state: &'static str, blocker: &'static str, cache: Value) -> Self {
        Self {
            state,
            blocker: Some(blocker),
            is_degraded: state != "not-requested",
            limit: LISTED,
            cache,
            items: Vec::new(),
        }
    }

    fn of(request: &Request<'_>, list: Option<&List>, rows: &[Row]) -> Self {
        if request.is_missing_parent() {
            let message = request.kind.diagnostic.as_deref().unwrap_or_default();
            let cache = no_cache("provider-source-option-parent-required", "warning", message);
            return Self::nothing("not-requested", "selection-empty", cache);
        }
        match list {
            None => {
                let message = "The provider source option page was not loaded by this surface.";
                let cache = no_cache("provider-source-option-page-not-loaded", "warning", message);
                Self::nothing("unavailable", "read-model-partial", cache)
            }
            Some(List::Read(told)) => Self::read(request, told, rows),
            Some(List::Unread { code, message }) => Self::unread(request, code, message, rows),
        }
    }

    fn read(request: &Request<'_>, told: &Value, rows: &[Row]) -> Self {
        let cache = &told["cache"];
        let is_old = is(cache, "degraded");
        let items = list(told, "items").iter();
        let mut items: Vec<Value> = items.map(|item| option(request, item)).collect();
        let limit = items.len().max(LISTED);
        if items.is_empty() && is_old {
            items = of_rows(request, rows);
        }
        Self {
            state: if is_old { "stale" } else { "cached" },
            blocker: is_old.then_some(STALE),
            is_degraded: is_old,
            limit,
            cache: cache.clone(),
            items,
        }
    }

    /// `sourceOptionScopeFallbackPage`: the scopes that were imported stand in for a list of sets.
    fn unread(request: &Request<'_>, code: &str, message: &str, rows: &[Row]) -> Self {
        let items = of_rows(request, rows);
        if items.is_empty() {
            let cache = no_cache(code, "error", message);
            return Self::nothing("unavailable", "read-model-unavailable", cache);
        }
        let mut cache = no_cache(code, "warning", message);
        cache["status"] = json!("stale");
        cache["source"] = json!("cache");
        let key = [
            "scope-fallback",
            request.provider,
            text(request.profile, "ingestionUnitKey").unwrap_or("unit"),
            request.kind.query,
            request.parent_value.as_deref().unwrap_or("root"),
        ];
        cache["cacheKey"] = json!(key.join(":"));
        Self {
            items,
            ..Self::nothing("stale", STALE, cache)
        }
    }
}

/// `unavailableCache`
fn no_cache(code: &str, severity: &str, message: &str) -> Value {
    json!({
        "status": "unavailable",
        "source": "none",
        "cacheKey": null,
        "fetchedAt": null,
        "expiresAt": null,
        "staleUntil": null,
        "cacheOnly": true,
        "forceRefresh": false,
        "degraded": true,
        "diagnostics": [{
            "code": code,
            "severity": severity,
            "message": message,
            "retryAfterSeconds": null,
        }],
    })
}

/// `sourceOptionPageReadModel`. None is a list that was not read.
pub(crate) fn page(request: &Request<'_>, list: Option<&List>, rows: &[Row]) -> Value {
    let shown = Shown::of(request, list, rows);
    let blockers: Names = shown.blocker.into_iter().collect();
    json!({
        "queryKind": request.kind.query,
        "displayName": request.kind.name,
        "scope": request.kind.scope,
        "state": shown.state,
        "actionState": action_state(&blockers, "available"),
        "blockers": blockers.clone().told(),
        "degraded": shown.is_degraded,
        "request": {
            "providerKey": request.provider,
            "languageCode": request.language,
            "parentValue": request.parent_value,
            "cursor": null,
            "limit": LISTED,
            "cacheOnly": true,
        },
        "page": {
            "cursor": null,
            "nextCursor": null,
            "limit": shown.limit,
            "hasMore": false,
            "total": shown.items.len(),
            "count": shown.items.len(),
        },
        "cache": shown.cache,
        "items": shown.items,
        "queryHref": request.query,
        "refreshHref": request.refresh,
        "nextPageHref": null,
    })
}

/// An option as a page tells it: what else a provider says of it is left out.
fn option(request: &Request<'_>, item: &Value) -> Value {
    let own = plain(item, "queryKind");
    let kind = if own.is_empty() {
        request.kind.query
    } else {
        own
    };
    let (value, name) = (plain(item, "value"), plain(item, "label"));
    let aliases = list(item, "aliases");
    json!({
        "providerKey": item["providerKey"],
        "queryKind": item["queryKind"],
        "value": item["value"],
        "label": label(kind, request.kind.scope, value, name, aliases),
        "description": item["description"],
        "parentValue": item["parentValue"],
        "imageUrl": item["imageUrl"],
        "aliases": aliases,
        "metadata": {},
    })
}

/// `sourceOptionItemsFromScopes`
fn of_rows(request: &Request<'_>, rows: &[Row]) -> Vec<Value> {
    if !matches!(request.kind.scope, "expansion" | SET_NAME) {
        return Vec::new();
    }
    fn either<'a>(one: &'a str, other: &'a str) -> &'a str {
        if one.is_empty() { other } else { one }
    }
    let mut seen: Vec<(&str, &str)> = Vec::new();
    let mut items = Vec::new();
    for row in rows
        .iter()
        .filter(|row| row.provider_key == request.provider)
    {
        let value = js::trim(either(&row.expansion_id, &row.expansion_name));
        let name = js::trim(either(&row.expansion_name, &row.expansion_id));
        let parent = match request.kind.parent {
            Some(LANGUAGE) => &row.language_code,
            Some(LINE) => either(&row.product_line_id, &row.product_line_name),
            Some("series") => either(&row.series_id, &row.series_name),
            Some("expansion" | SET_NAME) => either(&row.expansion_name, &row.expansion_id),
            _ => "",
        };
        if value.is_empty() || seen.contains(&(parent, value)) {
            continue;
        }
        seen.push((parent, value));
        items.push(json!({
            "providerKey": request.provider,
            "queryKind": request.kind.query,
            "value": value,
            "label": label(request.kind.query, request.kind.scope, value, name, &[]),
            "description": null,
            "parentValue": (!parent.is_empty()).then_some(parent),
            "imageUrl": null,
            "aliases": [],
            "metadata": {},
        }));
        if items.len() == LISTED {
            break;
        }
    }
    items
}

/// `sourceOptionDisplayLabel`: a language by its English name, and anything else by a name in English
/// that can be trusted, before the provider's own.
pub(crate) fn label(
    kind: &str,
    scope: &str,
    value: &str,
    label: &str,
    aliases: &[Value],
) -> String {
    let value = js::trim(value);
    let label = js::trim(label);
    let label = if label.is_empty() { value } else { label };
    if matches!(code(kind).as_str(), "language" | "languages") || code(scope) == LANGUAGE {
        return language(value, label).to_owned();
    }
    let folded = |text: &str| js::trim(text).to_lowercase();
    match english(aliases) {
        Some(english) if folded(english) != folded(label) => format!("{english} ({label})"),
        _ => label.to_owned(),
    }
}

/// `selectDisplayEnglishAlias`: one that was accepted, or else one there is good reason for.
fn english(aliases: &[Value]) -> Option<&str> {
    let is_one_of = |alias: &Value, name: &str, wanted: &[&str]| {
        wanted.contains(&js::trim(plain(alias, name)).to_lowercase().as_str())
    };
    let name = |alias: &&'_ Value| !js::trim(plain(alias, "aliasText")).is_empty();
    let is_english = |alias: &&Value| is_one_of(alias, "aliasLanguageCode", &["en"]);
    let known = || aliases.iter().filter(name).filter(is_english);
    let accepted =
        known().find(|alias| is_one_of(alias, "reviewStatus", &["accepted", "auto-accepted"]));
    let trusted = || {
        known().find(|alias| matches!(text(alias, "confidence"), Some("exact" | "high" | "manual")))
    };
    accepted
        .or_else(trusted)
        .map(|alias| js::trim(plain(alias, "aliasText")))
}

/// `normalizeLanguageCode`
fn code(text: &str) -> String {
    js::trim(text).replace('_', "-").to_lowercase()
}

/// The English name of a language whose label is its code.
pub(crate) fn language<'a>(value: &str, label: &'a str) -> &'a str {
    let code_of = code(value);
    let name = match code_of.as_str() {
        "de" => "German",
        "en" => "English",
        "es" => "Spanish",
        "fr" => "French",
        "id" => "Indonesian",
        "it" => "Italian",
        "ja" => "Japanese",
        "ko" => "Korean",
        "nl" => "Dutch",
        "pl" => "Polish",
        "pt" => "Portuguese",
        "pt-br" => "Portuguese (Brazil)",
        "pt-pt" => "Portuguese (Portugal)",
        "ru" => "Russian",
        "th" => "Thai",
        "zh" => "Chinese",
        "zh-cn" => "Chinese (Simplified)",
        "zh-tw" => "Chinese (Traditional)",
        _ => return label,
    };
    if code(label) == code_of { name } else { label }
}
