//! What discovery asks a provider for, and an option it listed as
//! `catalog_provider_scope_observations` keeps it.
use crate::{
    scope::{Domain, Kind},
    text,
};
use chase_sets_projection_runner::js;
use serde_json::Value;

/// `CatalogProviderScope`, as far as discovery asks for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProviderScope {
    Language,
    ProductLine,
    Series,
    Expansion,
    SetName,
}

impl ProviderScope {
    pub fn named(name: &str) -> Option<Self> {
        Some(match name {
            "language" => Self::Language,
            "product-line/category" => Self::ProductLine,
            "series" => Self::Series,
            "expansion" => Self::Expansion,
            "set-name" => Self::SetName,
            _ => return None,
        })
    }

    /// `classifyProviderScopeDiscoveryTarget`.
    pub fn kind(self, domain: Domain) -> Kind {
        match self {
            Self::Language => Kind::Language,
            Self::ProductLine => Kind::ProductLine,
            Self::Series => Kind::Series,
            Self::Expansion => Kind::Expansion,
            Self::SetName => domain.leaf(),
        }
    }
}

/// One option query of one ingestion unit in one language
/// (`ProviderScopeDiscoveryTarget`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub provider_key: String,
    pub profile_key: String,
    pub unit_key: String,
    pub domain: Domain,
    pub query_kind: String,
    pub scope: ProviderScope,
    pub parent_scope: Option<ProviderScope>,
    pub language_code: &'static str,
}

/// One option as its query's profile renders it (`CatalogProviderOptionQueryItem`),
/// as far as an observation keeps it.
#[derive(Debug, Clone, PartialEq)]
pub struct Listed {
    pub value: String,
    pub label: String,
    pub parent_value: Option<String>,
    pub image_url: Option<String>,
    pub metadata: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Observation {
    pub provider_key: String,
    pub unit_key: String,
    pub kind: Kind,
    pub query_kind: String,
    pub language_code: String,
    pub external_id: String,
    pub label: String,
    pub parents: Vec<String>,
    pub image_url: Option<String>,
    pub metadata: Value,
    /// `hashNormalizedProviderScopeObservation`.
    pub hash: String,
}

/// `PROVIDER_FILE_METADATA_KEYS`: what describes the file a provider publishes. A newer
/// file alone changes no option.
const OF_THE_FILE: [&str; 3] = ["mtgjsonVersion", "formatVersion", "generatedOn"];

impl Observation {
    /// What `collectTargetOptions` makes of an option, through
    /// `normalizeProviderScopeObservation`.
    pub fn of(target: &Target, listed: &Listed) -> Self {
        let mut observation = Self {
            provider_key: text::key(&target.provider_key),
            unit_key: text::key(&target.unit_key),
            kind: target.scope.kind(target.domain),
            query_kind: text::key(&target.query_kind),
            language_code: text::key(target.language_code),
            external_id: js::trim(&listed.value).to_owned(),
            label: js::trim(&listed.label).to_owned(),
            parents: text::list(listed.parent_value.as_deref()),
            image_url: listed
                .image_url
                .as_deref()
                .and_then(text::filled)
                .map(str::to_owned),
            metadata: listed.metadata.clone(),
            hash: String::new(),
        };
        observation.hash = observation.hashed();
        observation
    }

    /// An option without a picture whose texts stay as they came, through
    /// `normalizeProviderScopeObservationKeys`.
    pub fn exactly(
        target: &Target,
        (external_id, label): (&str, &str),
        parent: &str,
        metadata: Value,
    ) -> Self {
        let mut observation = Self {
            provider_key: text::key(&target.provider_key),
            unit_key: text::key(&target.unit_key),
            kind: target.scope.kind(target.domain),
            query_kind: text::key(&target.query_kind),
            language_code: text::key(target.language_code),
            external_id: external_id.to_owned(),
            label: label.to_owned(),
            parents: vec![parent.to_owned()],
            image_url: None,
            metadata,
            hash: String::new(),
        };
        observation.hash = observation.hashed();
        observation
    }

    fn hashed(&self) -> String {
        let mut metadata = self.metadata.clone();
        if let Value::Object(members) = &mut metadata {
            members.retain(|name, _| !OF_THE_FILE.contains(&name.as_str()));
        }
        text::sha256(&text::object([
            ("providerKey", text::quoted(&self.provider_key)),
            ("unitKey", text::quoted(&self.unit_key)),
            ("scopeKind", text::quoted(self.kind.as_str())),
            ("externalId", text::quoted(&self.external_id)),
            ("label", text::quoted(&self.label)),
            ("parents", text::array(&self.parents)),
            ("languageCode", text::quoted(&self.language_code)),
            ("imageUrl", text::quoted_or_null(self.image_url.as_deref())),
            ("metadata", text::collated(&metadata)),
        ]))
    }

    /// `durableObservationIdentity`: the key its row is stored under.
    pub fn identity(&self) -> String {
        text::array(&[
            self.provider_key.clone(),
            self.unit_key.clone(),
            self.kind.as_str().to_owned(),
            self.language_code.clone(),
            self.external_id.clone(),
        ])
    }

    /// `observationSetCodes`.
    pub fn codes(&self) -> Vec<&str> {
        let mut codes = Vec::new();
        for name in [
            "abbreviation",
            "officialCode",
            "officialSetCode",
            "setCode",
            "code",
        ] {
            if let Some(code) = self.text(name).and_then(text::filled)
                && !codes.contains(&code)
            {
                codes.push(code);
            }
        }
        codes
    }

    /// `observationReleaseDate`.
    pub fn released(&self) -> Option<&str> {
        [
            "releaseDate",
            "release-date",
            "release_date",
            "releasedAt",
            "released_at",
        ]
        .into_iter()
        .find_map(|name| self.text(name).and_then(text::date))
    }

    /// Whether the provider's id is only a name of the option.
    pub fn is_known_by_name(&self) -> bool {
        let id = text::match_key(&self.external_id);
        let names = ["cleanSetName", "setName"].map(|name| self.text(name));
        let mut names = names.into_iter().flatten().chain([self.label.as_str()]);
        names.any(|name| text::match_key(name) == id)
    }

    fn text(&self, name: &str) -> Option<&str> {
        self.metadata.get(name)?.as_str()
    }
}
