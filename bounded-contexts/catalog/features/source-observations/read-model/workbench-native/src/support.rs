//! What the parts of the workbench's document share (`primary-workbench-read-model-support.ts`,
//! `primary-workbench-rollout-stops.ts`). What the routes hand in is JSON as the API's other
//! documents tell it, so it is read by name, and a missing member counts as null.

use chase_sets_projection_runner::js;
use serde_json::Value;

use crate::{
    context::{Context, Params},
    evidence::encoded,
};

pub(crate) fn text<'a>(value: &'a Value, name: &str) -> Option<&'a str> {
    value[name].as_str()
}

/// A member's text, the empty one where it has none.
pub(crate) fn plain<'a>(value: &'a Value, name: &str) -> &'a str {
    text(value, name).unwrap_or_default()
}

/// A member, or an empty list where there is none.
pub(crate) fn or_none(value: &Value, name: &str) -> Value {
    match &value[name] {
        Value::Null => Value::Array(Vec::new()),
        given => given.clone(),
    }
}

pub(crate) fn list<'a>(value: &'a Value, name: &str) -> &'a [Value] {
    value[name].as_array().map_or(&[], Vec::as_slice)
}

pub(crate) fn texts<'a>(value: &'a Value, name: &str) -> Vec<&'a str> {
    list(value, name).iter().filter_map(Value::as_str).collect()
}

/// Whether a member is `true`.
pub(crate) fn is(value: &Value, name: &str) -> bool {
    value[name] == Value::Bool(true)
}

/// A count, which every document tells as a whole number.
pub(crate) fn whole(value: &Value, name: &str) -> i64 {
    value[name].as_i64().unwrap_or_default()
}

/// A `Set`: each member once, in the order they came.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Names(Vec<String>);

impl Names {
    pub fn add(&mut self, name: &str) {
        if !self.has(name) {
            self.0.push(name.to_owned());
        }
    }

    pub fn has(&self, name: &str) -> bool {
        self.0.iter().any(|known| known == name)
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn iter(&self) -> impl Iterator<Item = &str> {
        self.0.iter().map(String::as_str)
    }

    pub fn told(self) -> Vec<String> {
        self.0
    }
}

impl<'a> FromIterator<&'a str> for Names {
    fn from_iter<I: IntoIterator<Item = &'a str>>(names: I) -> Self {
        let mut set = Self::default();
        names.into_iter().for_each(|name| set.add(name));
        set
    }
}

/// What a job under way keeps from being done.
pub(crate) fn add_jobs(blockers: &mut Names, active_jobs: usize) {
    if active_jobs > 0 {
        blockers.add("active-job-conflict");
    }
    if active_jobs > 1 {
        blockers.add("concurrent-job");
    }
}

/// `catalogProviderDetailHref`: the page of a provider, and of one version of it.
pub(crate) fn provider_href(provider_key: Option<&str>, version: Option<&str>) -> String {
    const PROVIDERS: &str = "/catalog/providers";
    let Some(key) = provider_key.filter(|key| !key.is_empty()) else {
        return PROVIDERS.to_owned();
    };
    let path = format!("{PROVIDERS}/{}", encoded(key));
    match version.filter(|version| !version.is_empty()) {
        Some(version) => {
            let mut params = Params::default();
            params.set("profileVersion", version);
            format!("{path}?{}", params.query())
        }
        None => path,
    }
}

/// Whether a document, in small letters, has one of these words right before "json".
pub(crate) fn says_json_of(told: &str, words: &[&str]) -> bool {
    told.match_indices("json").any(|(at, _)| {
        let before = &told[..at];
        let said = before.trim_end();
        said.len() < before.len() && words.iter().any(|word| said.ends_with(word))
    })
}

/// `providerTransportFor`: what is wrong with reaching a provider, each kind once.
pub(crate) fn transport(overview: &Value, provider_key: Option<&str>) -> Vec<String> {
    let wanted = provider_key.filter(|key| !key.is_empty());
    let is_wanted = |of: &&Value| wanted.is_none_or(|key| text(of, "providerKey") == Some(key));
    let matters = |diagnostic: &&Value| text(diagnostic, "severity") != Some("info");
    let kind = |diagnostic: &Value| {
        transport_kind(
            text(diagnostic, "code").unwrap_or_default(),
            text(diagnostic, "message"),
            !diagnostic["retryAfterSeconds"].is_null(),
        )
    };
    let mut kinds = Names::default();
    let units = list(&overview["readiness"], "units").iter();
    for diagnostic in units
        .filter(is_wanted)
        .flat_map(|unit| list(unit, "diagnostics"))
        .filter(|diagnostic| text(diagnostic, "source") == Some("provider-adapter"))
        .filter(matters)
    {
        kinds.add(kind(diagnostic));
    }
    let providers = list(&overview["providerReadiness"], "providers").iter();
    for provider in providers.filter(is_wanted) {
        for name in [
            "apiReachability",
            "optionQueryHealth",
            "rateLimitStatus",
            "payloadAcquisition",
        ] {
            let capability = &provider[name];
            if matches!(text(capability, "status"), Some("blocked" | "degraded")) {
                for code in texts(capability, "diagnosticCodes") {
                    kinds.add(transport_kind(code, text(capability, "message"), false));
                }
            }
        }
        for diagnostic in list(provider, "diagnostics").iter().filter(matters) {
            kinds.add(kind(diagnostic));
        }
    }
    kinds.told()
}

/// `providerTransportCategoryFor`
fn transport_kind(code: &str, message: Option<&str>, may_retry: bool) -> &'static str {
    let text = format!("{code} {}", message.unwrap_or_default()).to_lowercase();
    let says = |words: &[&str]| words.iter().any(|word| text.contains(word));
    if says(&["quota"]) {
        "quota"
    } else if says(&["timeout"]) {
        "timeout"
    } else if says(&["pagination", "cursor"]) {
        "pagination-failure"
    } else if says(&["partial"]) {
        "partial-data"
    } else if says(&["stale", "cache"]) {
        "stale-cache"
    } else if says(&["rate"]) {
        "rate-limit"
    } else if may_retry || says(&["throttle"]) {
        "throttle"
    } else {
        "degraded-provider"
    }
}

/// `providerTransportBlockerFor`
pub(crate) fn transport_blocker(kind: &str) -> &'static str {
    match kind {
        "rate-limit" => "provider-transport-rate-limited",
        "throttle" => "provider-transport-throttled",
        "quota" => "provider-transport-quota-exceeded",
        "timeout" => "provider-transport-timeout",
        "pagination-failure" => "provider-transport-pagination-failure",
        "partial-data" => "provider-transport-partial-data",
        "stale-cache" => "provider-transport-stale-cache",
        _ => "provider-transport-degraded",
    }
}

/// `credentialBlockerFor`
pub(crate) fn credential_blocker(state: &str) -> &'static str {
    match state {
        "invalid" | "revoked" => "provider-credential-invalid",
        "expired" => "provider-credential-expired",
        _ => "provider-credential-missing",
    }
}

/// What keeps a unit's provider from being asked, by what the overview says of the unit.
pub(crate) fn add_unit(blockers: &mut Names, unit: &Value) {
    let is_blocked = |name: &str| text(unit, name) == Some("blocked");
    if is_blocked("credentialReadiness") {
        let state = text(unit, "credentialReadinessState").unwrap_or_default();
        blockers.add(credential_blocker(state));
    }
    if is_blocked("transportReadiness") {
        blockers.add("provider-transport-degraded");
    }
    if is_blocked("fixtureValidationStatus") {
        blockers.add("missing-fixture-coverage");
    }
}

/// `actionStateForBlockers`
pub(crate) fn action_state<'a>(blockers: &Names, unblocked: &'a str) -> &'a str {
    if blockers.0.is_empty() {
        unblocked
    } else if blockers.has("permission-denied") || blockers.has("authorization-denied") {
        "denied"
    } else if blockers.0.iter().all(|blocker| {
        matches!(
            blocker.as_str(),
            "selection-empty" | "no-promotion-eligible-observations"
        )
    }) {
        "disabled"
    } else if blockers.has("security-privacy-blocked") {
        "unsafe"
    } else {
        "blocked"
    }
}

/// `profilePointerForProfile`
pub(crate) fn pointer(profile: Option<&Value>) -> Value {
    let Some(profile) = profile else {
        return Value::Null;
    };
    serde_json::json!({
        "schemaVersion": "catalog-provider-profile-version-v1",
        "compatibilityPolicy": "provider-profile-version",
        "providerKey": profile["providerKey"],
        "profileKey": profile["profileKey"],
        "profileVersion": profile["profileVersion"],
        "lifecycle": profile["lifecycle"],
        "active": profile["active"],
        "connectorKind": profile["connectorKind"],
        "connectorSourceVersion": null,
        "sourceMappingFingerprint": null,
    })
}

/// The scopes of `sourceOptionKindsForProfile`: what a provider offers to choose from.
pub(crate) fn option_scopes(profile: Option<&Value>) -> Vec<&str> {
    let kinds = profile.map_or(&[][..], |profile| list(profile, "sourceOptionKinds"));
    kinds
        .iter()
        .filter_map(|kind| text(kind, "scope"))
        .collect()
}

/// `normalizeCatalogScopeProductDomain`: a game the Catalog has scopes of.
pub(crate) fn game(name: Option<&str>) -> Option<&'static str> {
    let name = js::trim(name?).to_lowercase();
    let name = if name == "mtg" {
        "magic"
    } else {
        name.as_str()
    };
    ["pokemon", "magic", "yugioh", "one-piece", "lorcana"]
        .into_iter()
        .find(|game| *game == name)
}

/// `scopeRecordProductDomain`: the game of the Scope Record whose page asks.
pub(crate) fn game_of_record(context: &Context) -> Option<&'static str> {
    crate::truthy(&context.scope_record_id)?;
    game(context.scope.as_ref()?.product_line_name.as_deref())
}

/// `integrationUnitProductDomain`
pub(crate) fn game_of_unit(unit_key: Option<&str>) -> Option<&'static str> {
    game(unit_key?.split(':').nth(1))
}

/// `rolloutStopsFor`: the stops that cover one unit of a provider.
pub(crate) fn stops_for<'a>(
    controls: &'a [Value],
    provider_key: Option<&str>,
    unit_key: Option<&str>,
) -> Vec<&'a Value> {
    let controls = controls.iter().filter(|control| is_stop(control));
    controls
        .filter(|control| {
            covers(control, "providerKeys", provider_key) && covers(control, "unitKeys", unit_key)
        })
        .collect()
}

/// `selectionRolloutStops`: the stops a page tells as its own. Without a unit, one that names units
/// counts only where it leaves no unit of the provider that is in force open.
pub(crate) fn selection_stops<'a>(
    overview: &'a Value,
    provider_key: Option<&str>,
    unit_key: Option<&str>,
    profiles: &[Value],
) -> Vec<&'a Value> {
    let controls = list(&overview["readiness"]["rolloutControls"], "controls");
    if unit_key.is_some_and(|key| !key.is_empty()) {
        return stops_for(controls, provider_key, unit_key);
    }
    let provider_key = provider_key.filter(|key| !key.is_empty());
    let units: Vec<Vec<&Value>> = profiles
        .iter()
        .filter(|profile| is(profile, "active"))
        .filter(|profile| provider_key.is_none_or(|key| text(profile, "providerKey") == Some(key)))
        .map(|profile| {
            let unit = text(profile, "ingestionUnitKey");
            stops_for(controls, text(profile, "providerKey"), unit)
        })
        .collect();
    if !units.is_empty() && units.iter().all(|stops| !stops.is_empty()) {
        let covering = |control: &&Value| {
            let mut stops = units.iter().flatten();
            stops.any(|stop| std::ptr::eq(*stop, *control))
        };
        return controls.iter().filter(covering).collect();
    }
    controls
        .iter()
        .filter(|control| is_stop(control) && covers(control, "unitKeys", None))
        .filter(|control| provider_key.is_none() || covers(control, "providerKeys", provider_key))
        .collect()
}

fn is_stop(control: &Value) -> bool {
    text(control, "status") == Some("blocked")
}

/// `scopeMatches`
fn covers(control: &Value, name: &str, key: Option<&str>) -> bool {
    let named = texts(control, name);
    if named.is_empty() || named.contains(&"*") {
        return true;
    }
    let key = key.map(|key| js::trim(key).to_lowercase());
    key.is_some_and(|key| !key.is_empty() && named.contains(&key.as_str()))
}

/// `rolloutStopBlocker`
pub(crate) fn stop_blocker(control: &Value) -> &'static str {
    if text(control, "defaultState") == Some("quarantined") {
        "kill-switch-active"
    } else {
        "rollout-disabled"
    }
}

/// `isRolloutStopBlocker`
pub(crate) fn is_stop_blocker(blocker: &str) -> bool {
    matches!(blocker, "kill-switch-active" | "rollout-disabled")
}
