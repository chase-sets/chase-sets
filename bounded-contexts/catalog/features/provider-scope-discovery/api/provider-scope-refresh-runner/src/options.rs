//! The options a profile makes of a provider's records, and the row
//! `catalog_provider_option_query_cache` keeps them in (`mapOptionRecords`,
//! `provider-option-query-cache.ts`).
use crate::{
    observation::Listed,
    profile::{Description, Output, Question},
    sources, text,
};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

/// As many options as a refresh takes of one target: 25 pages of 50. The cache keeps
/// them all.
const TAKEN: usize = 1_250;

/// What the options of a query have in common.
pub struct Mapping<'a> {
    /// The profile's own name for the provider.
    pub provider: &'a str,
    /// The kind of the query that answers.
    pub kind: &'a str,
    pub language: &'a str,
    /// What they are listed under.
    pub parent: Option<&'a str>,
    pub output: &'a Output,
}

/// The options of a target's question. No target of a refresh has a parent.
pub fn options(question: &Question, records: &[Value]) -> Vec<Value> {
    let mapping = Mapping {
        provider: &question.provider,
        kind: &question.answers,
        language: question.target.language_code,
        parent: None,
        output: &question.output,
    };
    mapping.options(records)
}

impl Mapping<'_> {
    /// `mapOptionRecords`. A record without a value or a label gives none.
    pub fn options(&self, records: &[Value]) -> Vec<Value> {
        let output = self.output;
        let option = |record: &Value| {
            let valued = |path: &str| match path {
                "$languageCode" => self.language.into(),
                "$parentValue" => self.parent.into(),
                // Only the marketplace's own profiles, which nobody asks here, have a number for a parent.
                "$parentValueNumber" => Value::Null,
                path => at(record, path).cloned().unwrap_or_default(),
            };
            let text = |path: &str| sources::text(&valued(path));
            let images = output.image_url_coalesce_paths.iter().flatten();
            let metadata = output.metadata_paths.iter();
            let metadata: Map<_, _> = metadata
                .map(|(name, path)| (name.clone(), valued(path)))
                .collect();
            // Only these are aliases, and only TCGdex's records have them.
            let aliases = output
                .aliases_path
                .as_deref()
                .filter(|path| *path == "aliases");
            Some(json!({
                "providerKey": self.provider,
                "queryKind": self.kind,
                "value": text(&output.value_path)?,
                "label": text(&output.label_path)?,
                "description": output.description.as_ref().and_then(|of| description(record, of)),
                "parentValue": output.parent_value_path.as_deref().and_then(text),
                "imageUrl": images.chain(&output.image_url_path).find_map(|path| text(path)),
                "aliases": aliases.and_then(|path| at(record, path)).unwrap_or(&json!([])),
                "metadata": metadata,
            }))
        };
        records.iter().filter_map(option).collect()
    }
}

/// `descriptionForMapping`.
fn description(record: &Value, of: &Description) -> Option<String> {
    let text = |path: &str| match at(record, path)? {
        Value::Array(items) => {
            let items: Vec<_> = items.iter().map(sources::string).collect();
            Some(items.join(", "))
        }
        value => sources::text(value),
    };
    match of {
        Description::Path { path } => text(path),
        Description::TcgplayerSetName => {
            let parts = ["abbreviation", "releaseDate"].into_iter().filter_map(text);
            let parts: Vec<_> = parts.filter(|part| !part.is_empty()).collect();
            (!parts.is_empty()).then(|| parts.join(" - "))
        }
        Description::TcgdexExpansionCardCount => {
            let count = |path: &str, of: &str| {
                let count = at(record, path).filter(|count| count.is_number())?;
                Some(format!("{} {of}", js::stringify(count)))
            };
            let series = text("seriesName");
            let cards = count("officialCardCount", "official cards")
                .or_else(|| count("cardCount", "cards"));
            match (series, cards) {
                (Some(series), Some(cards)) if !series.is_empty() => {
                    Some(format!("{series} - {cards}"))
                }
                (_, Some(cards)) => Some(cards),
                (series, None) => series,
            }
        }
    }
}

/// `valueAtPath`.
fn at<'a>(record: &'a Value, path: &str) -> Option<&'a Value> {
    let mut segments = path.split('.').filter(|segment| !segment.is_empty());
    segments.try_fold(record, |value, segment| value.as_object()?.get(segment))
}

/// What a refresh reads of a target's options, just made or stored. None where one of
/// them is no option (`isProviderOption`): the incumbent takes such a row for none.
pub fn listed(options: &[Value]) -> Option<Vec<Listed>> {
    let read = |option: &Value| {
        let text = |name: &str| option.get(name)?.as_str().map(str::to_owned);
        let text_or_null = |name: &str| match option.get(name)? {
            Value::Null => Some(None),
            text => text.as_str().map(|text| Some(text.to_owned())),
        };
        text("providerKey")?;
        text("queryKind")?;
        text_or_null("description")?;
        option
            .get("aliases")
            .is_none_or(Value::is_array)
            .then_some(())?;
        Some(Listed {
            value: text("value")?,
            label: text("label")?,
            parent_value: text_or_null("parentValue")?,
            image_url: text_or_null("imageUrl")?,
            metadata: option.get("metadata").filter(|of| of.is_object())?.clone(),
        })
    };
    let mut listed: Vec<_> = options.iter().map(read).collect::<Option<_>>()?;
    listed.truncate(TAKEN);
    Some(listed)
}

/// What a target's options are stored under.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Key {
    pub provider_key: String,
    pub profile_key: String,
    pub profile_version: String,
    pub unit_key: String,
    pub query_kind: String,
    pub language_code: String,
}

impl Key {
    pub fn of(question: &Question) -> Self {
        let target = &question.target;
        Self {
            provider_key: text::key(&target.provider_key),
            profile_key: text::key(&target.profile_key),
            profile_version: js::trim(&question.profile_version).to_owned(),
            unit_key: text::key(&target.unit_key),
            query_kind: text::key(&target.query_kind),
            language_code: text::key(target.language_code),
        }
    }

    /// `cacheKeyForProviderOptionQuery`.
    pub fn hash(&self) -> String {
        let identity = text::object([
            ("providerKey", text::quoted(&self.provider_key)),
            ("profileKey", text::quoted(&self.profile_key)),
            ("profileVersion", text::quoted(&self.profile_version)),
            ("ingestionUnitKey", text::quoted(&self.unit_key)),
            ("queryKind", text::quoted(&self.query_kind)),
            ("languageCode", text::quoted(&self.language_code)),
            ("parentValue", text::quoted("")),
        ]);
        format!("sha256:{}", text::sha256(&identity))
    }
}
