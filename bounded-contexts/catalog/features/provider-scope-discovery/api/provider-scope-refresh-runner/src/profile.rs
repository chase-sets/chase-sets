//! What a provider's active profiles let discovery ask it for (`discovery-targets.ts`,
//! `profileVersionForProviderOptionQuery`).
use crate::{
    observation::{ProviderScope, Target},
    rollout::{Access, Rollout},
    scope::{Domain, UNQUALIFIED},
    sources::Source,
    text,
};
use serde::Deserialize;
use serde_json::Value;
use std::{collections::BTreeMap, fmt::Write};

const OPTION_QUERIES: &str = "provider-option-query";
const IMPORTS: &str = "source-observation-import";

/// An active version of a provider's profile, as
/// `catalog_provider_integration_profile_versions` keeps it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub profile_key: String,
    pub version: String,
    pub unit_key: String,
    /// `profile_json`.
    pub profile: String,
}

/// A target with what its profile says about asking for it.
#[derive(Debug, Clone, PartialEq)]
pub struct Question {
    pub target: Target,
    pub profile_version: String,
    /// The kind of the query that answers, which its options carry. A target may ask by
    /// a synonym of it.
    pub answers: String,
    pub source: Source,
    pub output: Output,
    /// The profile's own name for the provider.
    pub provider: String,
    /// `languageOptions`.
    pub languages: Vec<String>,
    /// How TCGdex is reached. None for any other provider.
    pub tcgdex: Option<Tcgdex>,
}

/// `TcgdexJsonConnectorProfile`, as far as options are read through it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tcgdex {
    pub base_url: String,
    pub endpoints: Endpoints,
}

impl Tcgdex {
    /// `tcgdexUrl`: the page at a path, with what stands for each `{name}` in it.
    pub fn url(&self, path: &str, values: &[(&str, &str)]) -> String {
        let mut url = path.to_owned();
        for (name, value) in values {
            url = url.replacen(&format!("{{{name}}}"), &encoded(value), 1);
        }
        url.insert_str(0, &self.base_url);
        url
    }
}

/// `encodeURIComponent`.
fn encoded(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte.into());
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

/// The paths of what is read, with `{language}` and an id to fill in.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Endpoints {
    pub series_list: String,
    pub series_detail: String,
    pub expansion_list: String,
    pub expansion_detail: String,
}

/// `CatalogProviderOptionQueryOutputMapping`: where in a record each part of an
/// option is.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Output {
    pub value_path: String,
    pub label_path: String,
    pub description: Option<Description>,
    pub parent_value_path: Option<String>,
    pub image_url_path: Option<String>,
    pub image_url_coalesce_paths: Option<Vec<String>>,
    pub aliases_path: Option<String>,
    pub metadata_paths: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Description {
    Path { path: String },
    TcgdexExpansionCardCount,
    TcgplayerSetName,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Profile {
    provider_key: String,
    status: String,
    capabilities: Vec<String>,
    #[serde(default)]
    language_options: Vec<String>,
    option_queries: Vec<Query>,
    connector: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Query {
    query_kind: String,
    query_key_synonyms: Option<Vec<String>>,
    scope: String,
    parent_scope: Option<String>,
    parent_value: Option<ParentValue>,
    operation: String,
    output: Value,
}

#[derive(Deserialize)]
struct ParentValue {
    required: Option<bool>,
}

impl Query {
    /// `matchesOptionQuery`.
    fn answers(&self, kind: &str) -> bool {
        let mut synonyms = self.query_key_synonyms.iter().flatten();
        self.query_kind == kind || synonyms.any(|synonym| synonym == kind)
    }

    fn under_a_parent(&self) -> bool {
        let parent = self.parent_value.as_ref();
        parent.is_some_and(|parent| parent.required == Some(true))
    }
}

/// What a provider's turn asks it for.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Asking {
    pub questions: Vec<Question>,
    /// The units an operator stopped and why, in the order their lists come up.
    pub stopped: Vec<(String, &'static str)>,
}

impl Asking {
    /// Whether the provider's profiles list no scopes at all.
    pub fn is_empty(&self) -> bool {
        self.questions.is_empty() && self.stopped.is_empty()
    }

    /// What the run records of the units it left out.
    pub fn left_out(&self) -> Option<String> {
        let mut reasons: Vec<&str> = Vec::new();
        for (_, says) in &self.stopped {
            if !reasons.contains(says) {
                reasons.push(says);
            }
        }
        let units: Vec<_> = self.stopped.iter().map(|(unit, _)| &**unit).collect();
        let (reasons, units) = (reasons.join(" "), units.join(", "));
        (!self.stopped.is_empty()).then(|| format!("{reasons} Not refreshed: {units}."))
    }
}

/// `listProviderScopeDiscoveryTargets` of one provider, without the units an operator
/// stopped. `rows` are its active versions, newest first and then by profile key.
///
/// An error says why the provider cannot be asked, as its run then records.
pub fn questions(provider_key: &str, rows: &[Row], rollout: &Rollout) -> Result<Asking, String> {
    // Every profile is read before the first is asked by.
    let listed = rows.iter().map(|row| {
        let profile = read(&row.profile).ok_or_else(|| malformed(provider_key, row))?;
        let discovers = profile.capabilities.iter().any(|has| has == OPTION_QUERIES);
        let domain = if discovers {
            domain(&row.unit_key)?
        } else {
            None
        };
        Ok((row, profile, domain))
    });
    let listed = listed
        .collect::<Result<Vec<_>, String>>()
        .map_err(|says| format!("An active provider profile could not be read: {says}"))?;

    let mut asking = Asking::default();
    for (row, profile, domain) in &listed {
        let Some(domain) = *domain else {
            continue;
        };
        for asked in &profile.option_queries {
            let Some(scope) = ProviderScope::named(&asked.scope) else {
                continue;
            };
            let offered = |code: &str| profile.language_options.iter().any(|at| at == code);
            let languages = domain.languages().iter().copied();
            let languages: Vec<_> = languages
                .filter(|code| *code == UNQUALIFIED || offered(code))
                .collect();
            if languages.is_empty() || asking.stopped.iter().any(|(unit, _)| *unit == row.unit_key)
            {
                continue;
            }
            if let Access::Closed(says) = rollout.access(provider_key, &row.unit_key) {
                asking.stopped.push((row.unit_key.clone(), says));
                continue;
            }
            // The incumbent keys its targets by unit and query, and the first stands.
            let kind = text::key(&asked.query_kind);
            let same = |question: &Question| {
                question.target.unit_key == row.unit_key && question.target.query_kind == kind
            };
            if asking.questions.iter().any(same) {
                continue;
            }
            if profile.status != "active" || text::key(&profile.provider_key) != provider_key {
                return Err(format!(
                    "Unsupported Catalog integration provider: {provider_key}."
                ));
            }
            // Under these names the incumbent lists Catalog's own profiles.
            if matches!(kind.as_str(), "providers" | "provider") {
                return Err(format!(
                    "Catalog provider '{provider_key}' lists '{kind}', which is not a query of its own."
                ));
            }
            // A synonym of an earlier query is answered by that one.
            let mut queries = profile.option_queries.iter();
            let query = queries.find(|query| query.answers(&kind)).ok_or_else(|| {
                let kinds = profile.option_queries.iter().map(|query| &*query.query_kind);
                format!(
                    "Unsupported Catalog integration query '{kind}' for provider '{}'. Supported queries: {}.",
                    profile.provider_key,
                    kinds.collect::<Vec<_>>().join(", ")
                )
            })?;
            if asked.under_a_parent()
                || query.under_a_parent()
                || scope == ProviderScope::ProductLine
            {
                return Err(format!(
                    "Catalog provider '{provider_key}' lists '{kind}' under a parent, which this refresh does not ask for."
                ));
            }
            let source = Source::named(&query.operation).ok_or_else(|| {
                format!(
                    "Catalog integration option query operation '{}' is not available in this runtime.",
                    query.operation
                )
            })?;
            let tcgdex = tcgdex(provider_key, rows, profile, source)?;
            let output =
                Output::deserialize(&query.output).map_err(|_| malformed(provider_key, row))?;
            for language_code in languages {
                asking.questions.push(Question {
                    target: Target {
                        provider_key: provider_key.to_owned(),
                        profile_key: row.profile_key.clone(),
                        unit_key: row.unit_key.clone(),
                        domain,
                        query_kind: kind.clone(),
                        scope,
                        parent_scope: asked.parent_scope.as_deref().and_then(ProviderScope::named),
                        language_code,
                    },
                    profile_version: row.version.clone(),
                    answers: query.query_kind.clone(),
                    source,
                    output: output.clone(),
                    provider: profile.provider_key.clone(),
                    languages: profile.language_options.clone(),
                    tcgdex: tcgdex.clone(),
                });
            }
        }
    }
    Ok(asking)
}

fn malformed(provider_key: &str, row: &Row) -> String {
    let profile_key = &row.profile_key;
    format!("Catalog provider profile {provider_key}/{profile_key} is malformed.")
}

/// How the profile reaches TCGdex, where the source is TCGdex
/// (`requireCatalogImportProfileVersion`, `requireTcgdexConnector`).
fn tcgdex(
    provider_key: &str,
    rows: &[Row],
    profile: &Profile,
    source: Source,
) -> Result<Option<Tcgdex>, String> {
    if !source.tcgdex() {
        return Ok(None);
    }
    // Its adapter loads the one active profile without saying which.
    if rows.len() > 1 {
        return Err(format!(
            "Catalog provider '{provider_key}' has multiple active profile units for no profileKey or ingestionUnitKey."
        ));
    }
    if !profile.capabilities.iter().any(|has| has == IMPORTS) {
        return Err(format!(
            "Provider '{provider_key}' does not support background import."
        ));
    }
    let connector = (profile.connector["kind"] == "tcgdex-json")
        .then(|| Tcgdex::deserialize(&profile.connector).ok())
        .flatten();
    connector.map(Some).ok_or_else(|| {
        format!("Catalog provider '{provider_key}' does not use the TCGdex JSON connector.")
    })
}

/// A JSON column, which older rows keep as a JSON string.
fn read(json: &str) -> Option<Profile> {
    match serde_json::from_str(json).ok()? {
        Value::String(json) => serde_json::from_str(&json).ok(),
        profile => Profile::deserialize(profile).ok(),
    }
}

/// `parseCatalogIntegrationUnitKey`, as far as the product domain. None for one with no
/// scope records.
pub fn domain(unit_key: &str) -> Result<Option<Domain>, String> {
    let segments: Vec<_> = unit_key.split(':').collect();
    let (3 | 4) = segments.len() else {
        return Err(format!(
            "Catalog integration unit key '{unit_key}' must have 3 or 4 segments."
        ));
    };
    let plain = |segment: &str| {
        segment.split('-').all(|part| {
            let mut bytes = part.bytes();
            !part.is_empty() && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
    };
    // The incumbent takes an empty purpose for none.
    let valid = |(at, segment): (usize, &&str)| plain(segment) || (at == 3 && segment.is_empty());
    if !segments.iter().enumerate().all(valid) {
        return Err(format!(
            "Catalog integration unit key '{unit_key}' contains an invalid segment."
        ));
    }
    Ok(Domain::named(segments[1]))
}
