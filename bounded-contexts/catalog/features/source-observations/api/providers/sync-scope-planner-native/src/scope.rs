//! The scope of a Catalog sync, with its texts made regular.
use chase_sets_projection_runner::js;
use serde::Deserialize;
use serde_json::{Map, Value, json};

/// What kind of record a scope names.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum ReferenceKind {
    ProductLine,
    Series,
    Expansion,
    Set,
    CatalogItem,
}

impl ReferenceKind {
    pub fn names_a_set(self) -> bool {
        matches!(self, Self::Set | Self::Expansion)
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::ProductLine => "product-line",
            Self::Series => "series",
            Self::Expansion => "expansion",
            Self::Set => "set",
            Self::CatalogItem => "catalog-item",
        }
    }
}

/// The units an operator asked for or left out.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Participation {
    pub required: Vec<String>,
    pub selected: Vec<String>,
    pub excluded: Vec<String>,
}

/// A scope as planning reads it. `value` is the same scope as it is kept.
#[derive(Clone, Debug)]
pub struct Scope {
    pub domain: String,
    pub form: Option<String>,
    pub language: Option<String>,
    pub kind: ReferenceKind,
    pub record: String,
    pub participation: Participation,
    pub value: Value,
}

/// A text without the blanks around it, or none.
pub(crate) fn trimmed(value: Option<&str>) -> Option<String> {
    let value = js::trim(value?);
    (!value.is_empty()).then(|| value.to_owned())
}

/// The keys that say something, each once, in the order they were given.
fn keys(value: &Value) -> Vec<String> {
    let mut kept = Vec::new();
    for key in value.as_array().into_iter().flatten() {
        if let Some(key) = trimmed(key.as_str())
            && !kept.contains(&key)
        {
            kept.push(key);
        }
    }
    kept
}

impl Scope {
    /// Reads a stored scope. The error is what the caller is told.
    pub fn read(stored: &Value) -> Result<Self, &'static str> {
        const UNREADABLE: &str = "Catalog sync scope could not be read.";
        let text = |name: &str| stored[name].as_str();
        let domain = trimmed(text("productDomain"))
            .ok_or("Catalog sync scope productDomain is required.")?
            .to_lowercase();
        let record = trimmed(stored["reference"]["scopeRecordId"].as_str())
            .ok_or("Catalog sync scope reference.scopeRecordId is required.")?;
        let kind =
            ReferenceKind::deserialize(&stored["reference"]["kind"]).map_err(|_| UNREADABLE)?;
        let (form, language) = (trimmed(text("productForm")), trimmed(text("languageCode")));
        let asked = &stored["providerParticipation"];
        let participation = Participation {
            required: keys(&asked["requiredUnitKeys"]),
            selected: keys(&asked["selectedUnitKeys"]),
            excluded: keys(&asked["excludedUnitKeys"]),
        };
        let mut value: Map<String, Value> = stored.as_object().ok_or(UNREADABLE)?.clone();
        value.insert("productDomain".into(), json!(domain));
        value.insert("productForm".into(), json!(form));
        value.insert("languageCode".into(), json!(language));
        value.insert(
            "reference".into(),
            json!({ "kind": kind.name(), "scopeRecordId": record }),
        );
        let kept = if asked.is_object() {
            json!({
                "requiredUnitKeys": participation.required,
                "selectedUnitKeys": participation.selected,
                "excludedUnitKeys": participation.excluded,
            })
        } else {
            Value::Null
        };
        value.insert("providerParticipation".into(), kept);
        Ok(Self {
            domain,
            form,
            language,
            kind,
            record,
            participation,
            value: Value::Object(value),
        })
    }
}
