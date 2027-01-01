//! What an address of the workbench selects, and the addresses the document links to
//! (`primary-workbench-route-context.ts`).

use chase_sets_projection_runner::js;
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use serde::{Serialize, Serializer};
use serde_json::{Map, Value, json};
use std::{cmp::Ordering, sync::LazyLock};
use url::{Url, form_urlencoded};

use crate::{
    evidence::{self, Reference},
    scope::Scope,
    truthy,
};

const ORIGIN: &str = "https://admin.example";
const BASE: &str = "/catalog/integrations";
/// The section of the daily surface.
pub const DAILY: &str = "import-to-promotion";
/// More observations than this are only counted in an address.
const NAMED_AT_MOST: usize = 50;
pub(crate) const FILTER: &str = "filter.";

/// `CATALOG_CONTROL_PLANE_WORKSPACES`: the key, how an address names it, and its surface's path.
const WORKSPACES: [(&str, &str, &str); 4] = [
    (DAILY, "workbench", BASE),
    ("health-triage", "triage", "/catalog/integrations/health"),
    (
        "governance-controls",
        "controls",
        "/catalog/integrations/governance",
    ),
    ("audit-evidence", "evidence", "/catalog/integrations/health"),
];

/// The surfaces' paths, each with the section it opens with.
const SURFACES: [(&str, &str); 3] = [
    (BASE, DAILY),
    ("/catalog/integrations/governance", "governance-controls"),
    ("/catalog/integrations/health", "audit-evidence"),
];

/// `catalogPrimaryWorkbenchSections`: parts of the document that an address may name as well.
const SECTIONS: [&str; 9] = [
    "provider-scope-selection",
    "readiness",
    "import-jobs",
    "source-observation-review",
    "conflict-resolution",
    "promotion-preview",
    "promotion-result",
    "lifecycle-recovery",
    "governance-controls",
];

/// `CatalogPrimaryWorkbenchRouteContext`
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    pub section: String,
    pub provider_key: Option<String>,
    pub unit_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<Scope>,
    pub import_scope: Option<String>,
    pub profile_version: Option<String>,
    pub alias_type: Option<String>,
    pub review_statuses: Vec<String>,
    pub target_kind: Option<String>,
    pub target_id: Option<String>,
    /// By name, in the order the address gives them.
    #[serde(serialize_with = "filters")]
    pub source_observation_filters: Vec<(String, String)>,
    pub selected_observation_ids: Vec<String>,
    pub review_offset: Option<u64>,
    pub review_limit: Option<u64>,
    pub job_id: Option<String>,
    pub promotion_preview_id: Option<String>,
    pub promote_as_draft: bool,
    pub scope_record_id: Option<String>,
    pub evidence_ref: Option<String>,
    pub return_path: Option<String>,
}

fn filters<S: Serializer>(filters: &[(String, String)], to: S) -> Result<S::Ok, S::Error> {
    let told: Map<String, Value> = filters
        .iter()
        .map(|(name, value)| (name.clone(), json!(value)))
        .collect();
    told.serialize(to)
}

/// An address's parameters, as `URLSearchParams` reads and writes them.
#[derive(Clone, Debug, Default)]
pub(crate) struct Params(Vec<(String, String)>);

impl Params {
    pub fn of(query: Option<&str>) -> Self {
        let pairs = form_urlencoded::parse(query.unwrap_or_default().as_bytes());
        Self(pairs.into_owned().collect())
    }

    pub fn get(&self, name: &str) -> Option<&str> {
        let found = self.0.iter().find(|(key, _)| key == name);
        found.map(|(_, value)| value.as_str())
    }

    /// A value without the blanks around it, where that says something.
    pub fn trimmed(&self, name: &str) -> Option<String> {
        let value = js::trim(self.get(name)?);
        (!value.is_empty()).then(|| value.to_owned())
    }

    /// `nullableParam`: a value that says something, as it was sent.
    fn told(&self, name: &str) -> Option<String> {
        let value = self.get(name)?;
        (!js::trim(value).is_empty()).then(|| value.to_owned())
    }

    /// `parseCsvParam`
    fn list(&self, name: &str) -> Vec<String> {
        let parts = self.get(name).unwrap_or_default().split(',').map(js::trim);
        parts
            .filter(|part| !part.is_empty())
            .map(str::to_owned)
            .collect()
    }

    /// `nonNegativeIntParam`
    fn number(&self, name: &str) -> Option<u64> {
        let text = js::trim(self.get(name)?);
        let is_number = !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
        let digits = is_number.then(|| text.trim_start_matches('0'))?;
        let value = if digits.is_empty() {
            0
        } else {
            digits.parse().ok()?
        };
        (value < 1 << 53).then_some(value)
    }

    pub fn set(&mut self, name: &str, value: &str) {
        let Some(at) = self.0.iter().position(|(key, _)| key == name) else {
            self.0.push((name.to_owned(), value.to_owned()));
            return;
        };
        self.0[at].1 = value.to_owned();
        let mut index = 0;
        self.0.retain(|(key, _)| {
            index += 1;
            index <= at + 1 || key != name
        });
    }

    pub fn set_told(&mut self, name: &str, value: Option<&str>) {
        if let Some(value) = value.filter(|value| !value.is_empty()) {
            self.set(name, value);
        }
    }

    pub fn delete(&mut self, name: &str) {
        self.keep(|key| key != name);
    }

    pub fn keep(&mut self, is_kept: impl Fn(&str) -> bool) {
        self.0.retain(|(key, _)| is_kept(key));
    }

    /// By name, as `URLSearchParams.sort` compares them.
    pub fn sort(&mut self) {
        let by_name = |(left, _): &(String, String), (right, _): &(String, String)| {
            left.encode_utf16().cmp(right.encode_utf16())
        };
        self.0.sort_by(by_name);
    }

    pub fn query(&self) -> String {
        form_urlencoded::Serializer::new(String::new())
            .extend_pairs(&self.0)
            .finish()
    }
}

impl Context {
    /// The value of a review filter.
    pub fn filter(&self, name: &str) -> Option<&str> {
        let mut filters = self.source_observation_filters.iter();
        let found = filters.find(|(key, _)| key == name);
        found.map(|(_, value)| value.as_str())
    }

    /// `parseCatalogPrimaryWorkbenchRouteContext`
    pub fn of(url: &Url) -> Self {
        Self::read(&Params::of(url.query()), url.path(), true)
    }

    /// `routeContextFromLocation`
    fn read(params: &Params, path: &str, with_return: bool) -> Self {
        let provider_key = provider_of(path).or_else(|| params.told("providerKey"));
        let import_scope = params.told("importScope");
        let source_observation_filters = review_filters(params);
        let status = source_observation_filters
            .iter()
            .find(|(name, _)| name == "status")
            .map(|(_, value)| value.as_str());
        let scope = Scope::asked(
            |name| params.get(name),
            provider_key.as_deref(),
            import_scope.as_deref(),
            status,
        );
        let of_product = truthy(&scope.product_id).is_some();
        Self {
            section: section_at(params, path).to_owned(),
            unit_key: params.told("unitKey"),
            import_scope: import_scope
                .filter(|_| !of_product)
                .or_else(|| scope.import_scope()),
            provider_key,
            scope: Some(scope),
            profile_version: params.told("profileVersion"),
            alias_type: params.told("aliasType"),
            review_statuses: params.list("reviewStatuses"),
            target_kind: params.told("targetKind"),
            target_id: params.told("targetId"),
            source_observation_filters,
            selected_observation_ids: params.list("selectedObservationIds"),
            review_offset: params.number("reviewOffset"),
            review_limit: params.number("reviewLimit").filter(|limit| *limit > 0),
            job_id: params.told("jobId"),
            promotion_preview_id: params.told("promotionPreviewId"),
            promote_as_draft: params.get("promoteAsDraft") == Some("true"),
            scope_record_id: params.told("scopeRecordId"),
            evidence_ref: params.get("evidenceRef").map(|text| {
                Reference::parse(text).map_or_else(|| "invalid".to_owned(), |found| found.told())
            }),
            return_path: params
                .told("returnPath")
                .filter(|_| with_return)
                .and_then(|path| way_back(&path)),
        }
    }

    /// `serializeCatalogPrimaryWorkbenchRouteContext`, but for the section, which `href` sets first.
    fn write(&self, params: &mut Params) {
        let empty = Scope::default();
        let scope = self.scope.as_ref().unwrap_or(&empty);
        params.set_told("providerKey", self.provider_key.as_deref());
        params.set_told("unitKey", self.unit_key.as_deref());
        let import_scope = self
            .import_scope
            .clone()
            .filter(|_| truthy(&scope.product_id).is_none())
            .or_else(|| scope.import_scope());
        params.set_told("importScope", import_scope.as_deref());
        for (name, value) in [
            ("productId", &scope.product_id),
            ("languageCode", &scope.language_code),
            ("productLineId", &scope.product_line_id),
            ("productLineName", &scope.product_line_name),
            ("seriesId", &scope.series_id),
            ("seriesName", &scope.series_name),
            ("expansionId", &scope.expansion_id),
            ("expansionName", &scope.expansion_name),
            ("profileVersion", &self.profile_version),
            ("aliasType", &self.alias_type),
        ] {
            params.set_told(name, value.as_deref());
        }
        if !self.review_statuses.is_empty() {
            params.set("reviewStatuses", &self.review_statuses.join(","));
        }
        params.set_told("targetKind", self.target_kind.as_deref());
        params.set_told("targetId", self.target_id.as_deref());
        match self.selected_observation_ids.len() {
            0 => {}
            1..=NAMED_AT_MOST => params.set(
                "selectedObservationIds",
                &self.selected_observation_ids.join(","),
            ),
            count => params.set("selectedObservationCount", &count.to_string()),
        }
        for (name, number) in [
            ("reviewOffset", self.review_offset),
            ("reviewLimit", self.review_limit),
        ] {
            if let Some(number) = number.filter(|number| *number > 0) {
                params.set(name, &number.to_string());
            }
        }
        params.set_told("jobId", self.job_id.as_deref());
        params.set_told("promotionPreviewId", self.promotion_preview_id.as_deref());
        params.set_told("promoteAsDraft", self.promote_as_draft.then_some("true"));
        params.set_told("scopeRecordId", self.scope_record_id.as_deref());
        params.set_told("evidenceRef", self.evidence_ref.as_deref());
        let way_back = self.return_path.as_deref().and_then(way_back);
        params.set_told("returnPath", way_back.as_deref());
        let mut filters: Vec<_> = self.source_observation_filters.iter().collect();
        filters.sort_by(|(left, _), (right, _)| compare(left, right));
        for (name, value) in filters {
            params.set_told(&format!("{FILTER}{name}"), Some(value));
        }
    }

    /// `catalogPrimaryWorkbenchHref`: the address of a section with everything that is selected.
    pub fn href(&self, section: &str) -> String {
        let section = section_named(section);
        let path = path_of(section);
        let mut params = Params::default();
        if opens_with(path) != Some(section) {
            params.set("section", segment_of(section));
        }
        self.write(&mut params);
        let query = params.query();
        if query.is_empty() {
            path.to_owned()
        } else {
            format!("{path}?{query}")
        }
    }

    /// The address of the section it names itself.
    pub fn own_href(&self) -> String {
        self.href(&self.section)
    }

    /// `catalogPrimaryWorkbenchReturnPath`
    pub fn back_href(&self) -> String {
        let daily = Self {
            return_path: None,
            ..self.clone()
        };
        daily.href(DAILY)
    }

    /// `catalogPrimaryWorkbenchSupportingHref`
    pub fn supporting_href(&self, section: &str) -> String {
        let from_here = Self {
            return_path: Some(self.back_href()),
            ..self.clone()
        };
        from_here.href(section)
    }

    /// `promotionCommandPreviewFor`: what a promotion of the selection would post.
    pub fn promotion(&self) -> Value {
        let selected = Scope::of_context(self);
        let scope = selected.observations(self);
        let is_named = truthy(&self.provider_key).is_some() && truthy(&self.unit_key).is_some();
        json!({
            "scope": scope,
            "confirmation": {
                "unitKey": self.unit_key,
                "importScope": self.import_scope,
                "profileVersion": self.profile_version,
                "scope": scope,
            },
            "allowScopeSelection": is_named && selected.import_scope().is_some(),
        })
    }
}

/// `localeCompare` in the API's default locale.
pub fn compare(left: &str, right: &str) -> Ordering {
    static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
        Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
            .expect("the collation of en-US is compiled in")
    });
    COLLATOR.compare(left, right)
}

/// `new URL(text, origin)`, for the location a request names and the addresses inside it.
pub fn address(text: &str) -> Option<Url> {
    static ADMIN: LazyLock<Url> = LazyLock::new(|| Url::parse(ORIGIN).expect("an address"));
    ADMIN.join(text).ok()
}

/// Whether an address is the admin's own.
pub fn is_own(url: &Url) -> bool {
    url.origin().ascii_serialization() == ORIGIN
}

/// `retiredRoutePattern`
pub(crate) fn is_retired(text: &str) -> bool {
    let text = text.to_ascii_lowercase();
    ["legacy", "compat", "raw-json"]
        .iter()
        .any(|word| text.contains(word))
}

/// `namesRetiredPrimaryWorkbenchRoute`: whether an address names a retired page by its path, by a
/// parameter's name or by one that chooses a page. Any other value is something of the Catalog's.
pub(crate) fn names_retired(href: &str) -> bool {
    let is_retired =
        |text: &str| is_retired(text) || text.to_ascii_lowercase().contains("god-page");
    let Some(url) = address(href) else {
        return true;
    };
    let params = Params::of(url.query());
    is_retired(url.path())
        || params.0.iter().any(|(name, value)| {
            is_retired(name)
                || matches!(name.as_str(), "section" | "source") && is_retired(value)
                || name == "returnPath" && names_retired(value)
        })
}

/// `normalizeCatalogPrimaryWorkbenchSection`
pub fn section_named(name: &str) -> &'static str {
    let name = js::trim(name);
    if name.is_empty() || is_retired(name) {
        return DAILY;
    }
    let by_key = WORKSPACES.iter().find(|(key, ..)| *key == name);
    let workspace = by_key.or_else(|| WORKSPACES.iter().find(|(_, segment, _)| *segment == name));
    let section = workspace.map(|(key, ..)| *key);
    let section = section.or_else(|| SECTIONS.iter().copied().find(|key| *key == name));
    section.unwrap_or(DAILY)
}

/// `catalogPrimaryWorkbenchSectionRouteValue`
fn segment_of(section: &'static str) -> &'static str {
    let workspace = WORKSPACES.iter().find(|(key, ..)| *key == section);
    workspace.map_or(section, |(_, segment, _)| segment)
}

/// `catalogPrimaryWorkbenchSurfacePathForSection`
fn path_of(section: &str) -> &'static str {
    let workspace = WORKSPACES.iter().find(|(key, ..)| *key == section);
    workspace.map_or(BASE, |(.., path)| path)
}

/// The section a surface opens with; None for a path that is no surface.
fn opens_with(path: &str) -> Option<&'static str> {
    let surface = SURFACES.iter().find(|(surface, _)| *surface == path);
    surface.map(|(_, section)| *section)
}

/// A path without slashes at its end; the daily surface where nothing is left.
fn trimmed_path(path: &str) -> &str {
    match path.trim_end_matches('/') {
        "" => BASE,
        path => path,
    }
}

/// `resolveSectionFromLocation`
fn section_at(params: &Params, path: &str) -> &'static str {
    if path == "/catalog/integrations/settings" {
        return "governance-controls";
    }
    match params.told("section") {
        Some(section) => section_named(&section),
        None => opens_with(trimmed_path(path)).unwrap_or(DAILY),
    }
}

/// `catalogProviderKeyFromPath`
pub fn provider_of(path: &str) -> Option<String> {
    named_in(path, "/catalog/providers/")
}

/// What the only part of a path after `base` names.
pub(crate) fn named_in(path: &str, base: &str) -> Option<String> {
    let rest = path.strip_prefix(base)?;
    let segment = rest.strip_suffix('/').unwrap_or(rest);
    if segment.is_empty() || segment.contains('/') {
        return None;
    }
    evidence::decoded(segment).filter(|key| !js::trim(key).is_empty())
}

/// `parseSourceObservationFilters`, in the order an object keeps its members: whole numbers first.
fn review_filters(params: &Params) -> Vec<(String, String)> {
    let mut filters: Vec<(String, String)> = Vec::new();
    for (key, value) in &params.0 {
        let Some(name) = key.strip_prefix(FILTER) else {
            continue;
        };
        let value = js::trim(value);
        let is_filter = !name.is_empty()
            && !is_retired(name)
            && !name.contains(['=', '&'])
            && !value.is_empty()
            && !value.contains('\n')
            // Set on an object, this one names no member.
            && name != "__proto__";
        if !is_filter {
            continue;
        }
        match filters.iter_mut().find(|(known, _)| known == name) {
            Some((_, known)) => value.clone_into(known),
            None => filters.push((name.to_owned(), value.to_owned())),
        }
    }
    filters.sort_by_key(|(name, _)| index(name).map_or((true, 0), |index| (false, index)));
    filters
}

/// A member's name as an index of an array, which an object lists before its other members.
fn index(name: &str) -> Option<u32> {
    let index = name.parse::<u32>().ok()?;
    (index != u32::MAX && index.to_string() == name).then_some(index)
}

/// `sanitizeReturnPath`: the way back to a surface, written anew.
fn way_back(path: &str) -> Option<String> {
    let path = js::trim(path);
    if path.is_empty() || path.starts_with("//") || names_retired(path) {
        return None;
    }
    let url = address(path).filter(is_own)?;
    let path = trimmed_path(url.path());
    opens_with(path)?;
    Some(Context::read(&Params::of(url.query()), path, false).own_href())
}

/// `catalogEntityEvidenceHref`: an address with the reference to a thing's evidence in it.
pub fn evidence_href(location: &str, reference: &Reference) -> Option<String> {
    let url = address(location)?;
    let mut params = Params::of(url.query());
    params.set("evidenceRef", &reference.told());
    let fragment = url.fragment().filter(|text| !text.is_empty());
    let hash = fragment.map_or_else(String::new, |text| format!("#{text}"));
    Some(format!("{}?{}{hash}", url.path(), params.query()))
}

/// `requestHasStructuredImportScopeSelection`: whether the request itself names a part of a scope.
pub fn names_scope(url: &Url) -> bool {
    let params = Params::of(url.query());
    [
        "productId",
        "language",
        "languageCode",
        "productLineId",
        "productLineName",
        "seriesId",
        "seriesName",
        "expansionId",
        "expansionName",
        "setId",
        "setName",
    ]
    .iter()
    .any(|name| params.told(name).is_some())
}

/// `requestHasExplicitLanguageScopeSelection`
pub fn names_language(url: &Url) -> bool {
    let params = Params::of(url.query());
    params.told("language").is_some() || params.told("languageCode").is_some()
}

/// `requestHasSourceOptionIntent`
pub fn asks_for_options(url: &Url) -> bool {
    Params::of(url.query()).told("sourceOptionAction").is_some()
}
