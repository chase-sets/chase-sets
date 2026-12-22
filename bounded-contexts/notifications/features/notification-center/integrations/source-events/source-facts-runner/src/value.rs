//! The JavaScript values the incumbent's mappers read and render.
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Map, Number, Value};

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream.
    Poison(&'static str),
    /// A value the incumbent renders or reads in a way this port does not
    /// evaluate. The group stalls until an operator hands it back.
    Unported(&'static str),
}

pub fn data(row: &Fact) -> Result<&Map<String, Value>, Stop> {
    row.payload.as_object().ok_or(Stop::Data)
}

/// Undefined, NaN or a JSON value that is no array or object: what a message
/// renders of a fact.
#[derive(Clone, Debug, PartialEq)]
pub enum Js {
    Undefined,
    NaN,
    Json(Value),
}

impl Js {
    /// A member as it is rendered. An array or object stalls: its text keeps
    /// JavaScript's member order, which a parsed value does not carry.
    pub fn read(value: Option<&Value>, name: &'static str) -> Result<Self, Stop> {
        match value {
            None => Ok(Self::Undefined),
            Some(Value::Array(_) | Value::Object(_)) => Err(Stop::Unported(name)),
            Some(value) => Ok(Self::Json(value.clone())),
        }
    }

    pub fn text(text: impl Into<String>) -> Self {
        Self::Json(Value::String(text.into()))
    }

    pub const NULL: Self = Self::Json(Value::Null);

    pub fn bool(value: bool) -> Self {
        Self::Json(Value::Bool(value))
    }

    pub fn count(value: usize) -> Self {
        Self::Json(Value::from(value))
    }

    /// A sum of quantities, which an absent one makes NaN.
    pub fn sum(value: f64, name: &'static str) -> Result<Self, Stop> {
        if value.is_nan() {
            return Ok(Self::NaN);
        }
        // A sum past the largest double is Infinity, which no quantity reaches.
        Number::from_f64(value)
            .map(|n| Self::Json(Value::Number(n)))
            .ok_or(Stop::Unported(name))
    }

    /// `value === undefined || value === null`.
    pub fn nullish(&self) -> bool {
        matches!(self, Self::Undefined | Self::Json(Value::Null))
    }

    /// `value ?? other`.
    pub fn or(self, other: Self) -> Self {
        if self.nullish() { other } else { self }
    }

    pub fn truthy(&self) -> bool {
        match self {
            Self::Undefined | Self::NaN => false,
            Self::Json(value) => truthy(Some(value)),
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::Json(Value::String(text)) => Some(text),
            _ => None,
        }
    }

    /// `String(value)`, which is also a template literal's substitution.
    pub fn render(&self) -> String {
        match self {
            Self::Undefined => "undefined".to_owned(),
            Self::NaN => "NaN".to_owned(),
            Self::Json(Value::String(text)) => text.clone(),
            Self::Json(value) => js::stringify(value),
        }
    }

    /// `JSON.stringify` of the value as an object's member: none for an
    /// undefined one, which the object leaves out.
    pub fn json(&self) -> Option<String> {
        match self {
            Self::Undefined => None,
            Self::NaN => Some("null".to_owned()),
            Self::Json(value) => Some(js::stringify(value)),
        }
    }

    /// The text node-postgres binds, or none for NULL.
    pub fn bind(&self) -> Option<String> {
        (!self.nullish()).then(|| self.render())
    }
}

pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null | Value::Bool(false)) => false,
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(_) => true,
    }
}

/// `value.name` where the fact may hold anything: null and undefined have no
/// members to read, and a value that is no object lacks these.
pub fn member<'a>(
    value: Option<&'a Value>,
    name: &str,
    owner: &'static str,
) -> Result<Option<&'a Value>, Stop> {
    match value {
        None | Some(Value::Null) => Err(Stop::Poison(owner)),
        Some(value) => Ok(value.get(name)),
    }
}

/// `value?.trim()` where an empty text and none are alike to the caller.
/// Nothing but a string has a `trim` to call.
pub fn trimmed<'a>(value: Option<&'a Value>, name: &'static str) -> Result<Option<&'a str>, Stop> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(js::trim(text)).filter(|text| !text.is_empty())),
        Some(_) => Err(Stop::Poison(name)),
    }
}

/// `safeValue`: what the link builder takes for a path or query parameter.
pub fn safe(value: &str) -> bool {
    !value.is_empty()
        && js::length(value) <= 256
        && !value
            .chars()
            .any(|c| c <= '\u{20}' || c == '\u{7f}' || "\\/%?#".contains(c))
        && value != "."
        && value != ".."
}

/// The path of an owner's page for an id, which throws on an unsafe one.
pub fn link(path: &str, id: &Js, name: &'static str) -> Result<String, Stop> {
    match id.as_str() {
        Some(id) if safe(id) => Ok(format!("{path}{}", encode_component(id))),
        _ => Err(Stop::Poison(name)),
    }
}

/// `encodeURIComponent` of well-formed text.
pub fn encode_component(text: &str) -> String {
    percent(text, b"-_.!~*'()")
}

/// `URLSearchParams.prototype.toString` of a value with no space.
pub fn encode_query(text: &str) -> String {
    percent(text, b"*-._")
}

fn percent(text: &str, kept: &[u8]) -> String {
    let mut out = String::new();
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || kept.contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `DISPLAY_REFERENCE_PREFIX_BY_TYPED_ID_PREFIX`.
pub const DISPLAY_PREFIXES: [(&str, &str); 5] = [
    ("ord", "ORD"),
    ("shp", "SHP"),
    ("pyo", "PYO"),
    ("sup", "SUP"),
    ("wad", "WAD"),
];

/// `deriveDisplayReferenceOrRaw`: the value itself where it is no typed ULID,
/// whatever it is.
pub fn reference(id: &Js) -> Js {
    id.as_str()
        .and_then(display)
        .map_or_else(|| id.clone(), Js::text)
}

fn display(id: &str) -> Option<String> {
    let (prefix, ulid) = id.split_once('_')?;
    let (_, display) = DISPLAY_PREFIXES.iter().find(|(p, _)| *p == prefix)?;
    let upper = ulid.to_uppercase();
    let crockford = |b: u8| b.is_ascii_digit() || (b.is_ascii_uppercase() && !b"ILOU".contains(&b));
    (upper.len() == 26 && upper.bytes().all(crockford))
        .then(|| format!("{display}-{}", &upper[18..]))
}
