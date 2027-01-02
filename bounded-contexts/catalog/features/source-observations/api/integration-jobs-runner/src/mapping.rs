//! What a provider's record says, as the contract of its profile reads it.
//! `providers/provider-mapping-interpreter.ts`, run without selectors, transforms or tables of its
//! own, as an import runs it.
use chase_sets_projection_runner::js;
use serde_json::{Map, Number, Value};

#[cfg(test)]
mod tests;

/// Why a part of a record could not be read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Diagnostic {
    pub path: String,
    pub text: String,
    /// Whether the text may be told: it is about nothing that is kept secret.
    pub is_open: bool,
}

impl Diagnostic {
    pub fn open(path: String, text: impl Into<String>) -> Self {
        Self {
            path,
            text: text.into(),
            is_open: true,
        }
    }
}

/// `CatalogProviderMappingValueExpression`
#[derive(Debug, Clone, PartialEq)]
pub struct Expression {
    selector: Selector,
    transforms: Vec<Transform>,
    is_open: bool,
}

type Named = Vec<(String, Expression)>;

#[derive(Debug, Clone, PartialEq)]
enum Selector {
    Path {
        path: String,
        steps: Vec<Step>,
        is_required: bool,
        nulls: Nulls,
    },
    Constant(Value),
    Coalesce {
        selectors: Vec<Selector>,
        is_required: bool,
    },
    Template {
        template: String,
        values: Named,
        is_required: bool,
    },
    Array(Vec<Expression>),
    Object {
        fields: Named,
        needs: Vec<String>,
    },
    ArrayMap {
        path: String,
        steps: Vec<Step>,
        item: Box<Expression>,
        /// Whether an empty list is told.
        tells_empty: bool,
    },
    /// One the import knows no function for.
    Function(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Nulls {
    Allow,
    Omit,
    Tell,
}

#[derive(Debug, Clone, PartialEq)]
enum Step {
    Member(String),
    Place(usize),
}

#[derive(Debug, Clone, PartialEq)]
enum Transform {
    Text,
    Number,
    Boolean,
    Object,
    List,
    Trim,
    Lower,
    Upper,
    Slug,
    Lookup { table: String, unknown: Unknown },
    Function(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Unknown {
    Omit,
    /// Told, and the value is kept.
    Review,
    Tell,
}

/// What reads one value: the record, where its expression is, and what it has to tell.
struct Reading<'a> {
    payload: &'a Value,
    is_open: bool,
    /// Whether a required member that is not there is no news: another may be.
    is_quiet: bool,
    told: &'a mut Vec<Diagnostic>,
}

impl Expression {
    /// None for what is no expression.
    pub fn read(of: &Value) -> Option<Self> {
        let transforms = match of.get("transforms") {
            None => Vec::new(),
            Some(transforms) => {
                let transforms = transforms.as_array()?.iter();
                transforms.map(Transform::read).collect::<Option<_>>()?
            }
        };
        Some(Self {
            selector: Selector::read(&of["selector"])?,
            transforms,
            is_open: of["redaction"] == "none",
        })
    }

    /// `evaluateCatalogProviderMappingExpression`: None where the value is left out.
    pub fn value(&self, payload: &Value, path: &str, told: &mut Vec<Diagnostic>) -> Option<Value> {
        let mut reading = Reading {
            payload,
            is_open: self.is_open,
            is_quiet: false,
            told,
        };
        let mut value = self
            .selector
            .value(&mut reading, &format!("{path}.selector"))?;
        for (at, transform) in self.transforms.iter().enumerate() {
            value = transform.apply(value, &mut reading, || format!("{path}.transforms.{at}"))?;
        }
        Some(value)
    }
}

impl Reading<'_> {
    /// Says why there is no value.
    fn tells<T>(&mut self, path: String, text: impl Into<String>) -> Option<T> {
        self.told.push(Diagnostic {
            path,
            text: text.into(),
            is_open: self.is_open,
        });
        None
    }
}

/// The expressions an object names, in its order.
pub fn named(of: &Value) -> Option<Named> {
    let members = of.as_object()?.iter();
    let read = |(name, of): (&String, &Value)| Some((name.clone(), Expression::read(of)?));
    members.map(read).collect()
}

pub fn listed(of: &Value) -> Option<Vec<Expression>> {
    of.as_array()?.iter().map(Expression::read).collect()
}

impl Selector {
    fn read(of: &Value) -> Option<Self> {
        let said = |member: &str| of.get(member)?.as_str().map(str::to_owned);
        let is_required = of["required"] == true;
        Some(match of.get("kind")?.as_str()? {
            "path" => Self::Path {
                path: said("path")?,
                steps: steps(&said("path")?),
                is_required,
                nulls: match said("nullPolicy")?.as_str() {
                    "allow-null" => Nulls::Allow,
                    "omit" => Nulls::Omit,
                    "diagnostic" => Nulls::Tell,
                    _ => return None,
                },
            },
            "constant" => Self::Constant(of.get("value")?.clone()),
            "coalesce" => Self::Coalesce {
                selectors: {
                    let selectors = of.get("selectors")?.as_array()?.iter();
                    selectors.map(Self::read).collect::<Option<_>>()?
                },
                is_required,
            },
            "template" => Self::Template {
                template: said("template")?,
                values: named(of.get("values")?)?,
                is_required,
            },
            "array" => Self::Array(listed(of.get("items")?)?),
            "object" => Self::Object {
                fields: named(of.get("fields")?)?,
                needs: match of.get("omitIfMissing") {
                    None => Vec::new(),
                    Some(needs) => {
                        let needs = needs.as_array()?.iter();
                        let needs = needs.map(|need| need.as_str().map(str::to_owned));
                        needs.collect::<Option<_>>()?
                    }
                },
            },
            "array-map" => Self::ArrayMap {
                path: said("path")?,
                steps: steps(&said("path")?),
                item: Box::new(Expression::read(of.get("item")?)?),
                tells_empty: of["emptyPolicy"] == "diagnostic",
            },
            "named-runtime-selector" => Self::Function(said("functionKey")?),
            _ => return None,
        })
    }

    /// `evaluateSelector`
    fn value(&self, reading: &mut Reading, at: &str) -> Option<Value> {
        match self {
            Self::Path {
                path,
                steps,
                is_required,
                nulls,
            } => {
                let found = resolve(reading.payload, steps);
                if let Some(value) = found.filter(|value| !value.is_null()) {
                    return Some(value.clone());
                }
                let is_there = found.is_some();
                if is_there && *nulls == Nulls::Allow {
                    return Some(Value::Null);
                }
                let is_left_out = !is_required && *nulls == Nulls::Omit;
                if is_left_out || (reading.is_quiet && !is_there) {
                    return None;
                }
                if is_there {
                    let words = format!("Provider field '{path}' resolved to null.");
                    return reading.tells(format!("{at}.nullPolicy"), words);
                }
                let words = format!("Required provider field '{path}' was not present.");
                reading.tells(format!("{at}.path"), words)
            }
            Self::Constant(value) => Some(value.clone()),
            Self::Coalesce {
                selectors,
                is_required,
            } => {
                let was_quiet = std::mem::replace(&mut reading.is_quiet, true);
                let mut found = None;
                for (place, selector) in selectors.iter().enumerate() {
                    let known = reading.told.len();
                    let value = selector.value(reading, &format!("{at}.selectors.{place}"));
                    if let Some(value) = value.filter(|value| !value.is_null()) {
                        // What the one that is taken told is dropped.
                        reading.told.truncate(known);
                        found = Some(value);
                        break;
                    }
                }
                reading.is_quiet = was_quiet;
                if found.is_none() && *is_required {
                    let words = "Required coalesce selector did not resolve any provider field.";
                    return reading.tells(at.to_owned(), words);
                }
                found
            }
            Self::Template {
                template,
                values,
                is_required,
            } => {
                let mut texts = Vec::new();
                for (name, expression) in values {
                    let path = format!("{at}.values.{name}");
                    let value = expression.value(reading.payload, &path, reading.told);
                    match value {
                        None => {}
                        Some(value) => match plain(&value) {
                            Some(text) => texts.push((name, text)),
                            None => reading.told.push(Diagnostic {
                                path,
                                text: "Template selector values must resolve to string-compatible provider evidence.".into(),
                                is_open: expression.is_open,
                            }),
                        },
                    }
                }
                let is_missing =
                    |name: &&str| !texts.iter().any(|(known, _)| known.as_str() == *name);
                let missing: Vec<&str> = holes(template).into_iter().filter(is_missing).collect();
                if missing.is_empty() {
                    let fill = |text: String, (name, value): &(&String, String)| {
                        replaced(&text, &format!("{{{name}}}"), value)
                    };
                    return Some(texts.iter().fold(template.clone(), fill).into());
                }
                if !is_required {
                    return None;
                }
                let missing = missing.join(", ");
                let words = format!("Template selector could not resolve value(s): {missing}.");
                reading.tells(at.to_owned(), words)
            }
            Self::Array(items) => {
                let mut values = Vec::new();
                for (place, item) in items.iter().enumerate() {
                    let path = format!("{at}.items.{place}");
                    values.extend(item.value(reading.payload, &path, reading.told));
                }
                Some(values.into())
            }
            Self::Object { fields, needs } => {
                let mut value = Map::new();
                for (name, field) in fields {
                    let path = format!("{at}.fields.{name}");
                    if let Some(found) = field.value(reading.payload, &path, reading.told) {
                        value.insert(name.clone(), found);
                    }
                }
                let is_whole = needs.iter().all(|need| value.contains_key(need));
                is_whole.then(|| value.into())
            }
            Self::ArrayMap {
                path,
                steps,
                item,
                tells_empty,
            } => {
                let found = resolve(reading.payload, steps).filter(|value| !value.is_null());
                let Some(found) = found else {
                    let words = format!("Provider array '{path}' was not present.");
                    return reading.tells(format!("{at}.path"), words);
                };
                let Some(entries) = found.as_array() else {
                    let words = format!(
                        "Provider field '{path}' must be an array for array-map selectors."
                    );
                    return reading.tells(format!("{at}.path"), words);
                };
                if entries.is_empty() && *tells_empty {
                    let words = format!("Provider array '{path}' was empty.");
                    reading.tells::<()>(format!("{at}.emptyPolicy"), words);
                }
                let mut values = Vec::new();
                for (place, entry) in entries.iter().enumerate() {
                    values.extend(item.value(entry, &format!("{at}.item.{place}"), reading.told));
                }
                Some(values.into())
            }
            Self::Function(name) => {
                let words =
                    format!("Named selector '{name}' is not registered for this interpreter run.");
                reading.tells(format!("{at}.functionKey"), words)
            }
        }
    }
}

impl Transform {
    fn read(of: &Value) -> Option<Self> {
        let said = |member: &str| of.get(member)?.as_str();
        Some(match said("kind")? {
            "coerce" => match said("to")? {
                "string" => Self::Text,
                "number" => Self::Number,
                "boolean" => Self::Boolean,
                "json-object" => Self::Object,
                "json-array" => Self::List,
                _ => return None,
            },
            "string" => match said("operation")? {
                "trim" => Self::Trim,
                "lowercase" => Self::Lower,
                "uppercase" => Self::Upper,
                "slug" | "normalize-provider-option" => Self::Slug,
                _ => return None,
            },
            "lookup" => Self::Lookup {
                table: said("tableKey")?.to_owned(),
                unknown: match said("unknownPolicy")? {
                    "omit" => Unknown::Omit,
                    "review-evidence" => Unknown::Review,
                    "diagnostic" => Unknown::Tell,
                    _ => return None,
                },
            },
            "named-transform" => Self::Function(said("functionKey")?.to_owned()),
            _ => return None,
        })
    }

    /// `applyTransform`
    fn apply(&self, value: Value, reading: &mut Reading, at: impl Fn() -> String) -> Option<Value> {
        let coerced = |found: Option<Value>, reading: &mut Reading, what: &str| {
            let words = format!("Provider evidence could not be coerced to {what}.");
            found.or_else(|| reading.tells(at(), words))
        };
        let changed = |reading: &mut Reading, change: fn(&str) -> String| {
            let words = "String transforms require string provider evidence.";
            let changed = value.as_str().map(|text| change(text).into());
            changed.or_else(|| reading.tells(at(), words))
        };
        match self {
            Self::Object => coerced(
                Some(value).filter(Value::is_object),
                reading,
                "a JSON object",
            ),
            Self::List => coerced(Some(value).filter(Value::is_array), reading, "a JSON array"),
            Self::Text => coerced(plain(&value).map(Value::from), reading, "string"),
            Self::Number => {
                let number = match &value {
                    Value::Number(number) => number.as_f64(),
                    Value::String(text) => number(js::trim(text)),
                    _ => None,
                };
                let number = number.and_then(Number::from_f64).map(Value::from);
                coerced(number, reading, "a number")
            }
            Self::Boolean => {
                let is = match &value {
                    Value::Bool(is) => Some(*is),
                    Value::String(text) => match js::trim(text).to_lowercase().as_str() {
                        "true" | "yes" | "1" => Some(true),
                        "false" | "no" | "0" => Some(false),
                        _ => None,
                    },
                    _ => None,
                };
                coerced(is.map(Value::from), reading, "boolean")
            }
            Self::Trim => changed(reading, |text| js::trim(text).to_owned()),
            Self::Lower => changed(reading, str::to_lowercase),
            Self::Upper => changed(reading, str::to_uppercase),
            Self::Slug => changed(reading, slug),
            Self::Lookup { table, unknown } => {
                if *unknown != Unknown::Omit {
                    let words = format!("Provider evidence did not match lookup table '{table}'.");
                    reading.tells::<()>(format!("{}.tableKey", at()), words);
                }
                (*unknown == Unknown::Review).then_some(value)
            }
            Self::Function(name) => {
                let words =
                    format!("Named transform '{name}' is not registered for this interpreter run.");
                reading.tells(format!("{}.functionKey", at()), words)
            }
        }
    }
}

/// `String(value)` of a text, a number or a boolean.
pub fn plain(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(_) | Value::Bool(_) => Some(js::stringify(value)),
        _ => None,
    }
}

/// `stringValue`: the same without the space around it, if anything is left.
pub fn said(value: Option<&Value>) -> Option<String> {
    let text = plain(value?)?;
    let text = js::trim(&text);
    (!text.is_empty()).then(|| text.to_owned())
}

fn slug(text: &str) -> String {
    let text = js::trim(text).to_lowercase();
    let is_kept = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    let words = text.split(|c| !is_kept(c)).filter(|word| !word.is_empty());
    words.collect::<Vec<_>>().join("-")
}

/// `Number(text)` of a trimmed text. None where it is no number, or not a finite one.
fn number(text: &str) -> Option<f64> {
    if text.is_empty() {
        return Some(0.0);
    }
    let lower = text.to_ascii_lowercase();
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(digits) = lower.strip_prefix(prefix) {
            let digits: Option<Vec<u32>> = digits.chars().map(|c| c.to_digit(radix)).collect();
            let digits = digits.filter(|digits| !digits.is_empty())?;
            let sum = |sum: f64, digit| sum * f64::from(radix) + f64::from(digit);
            return Some(digits.into_iter().fold(0.0, sum)).filter(|number| number.is_finite());
        }
    }
    let is_decimal = |c: char| c.is_ascii_digit() || "+-.e".contains(c);
    let number = lower.chars().all(is_decimal).then(|| lower.parse().ok())?;
    number.filter(|number: &f64| number.is_finite())
}

/// `parsePathSegments`
fn steps(path: &str) -> Vec<Step> {
    let mut steps = Vec::new();
    for part in path.split('.') {
        let (mut name, mut places) = (String::new(), Vec::new());
        let mut rest = part;
        while let Some(open) = rest.find('[') {
            let place = rest[open + 1..].split_once(']');
            let place = place.filter(|(digits, _)| {
                !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
            });
            match place {
                Some((digits, after)) => {
                    name.push_str(&rest[..open]);
                    places.push(Step::Place(digits.parse().unwrap_or(usize::MAX)));
                    rest = after;
                }
                None => {
                    name.push_str(&rest[..=open]);
                    rest = &rest[open + 1..];
                }
            }
        }
        name.push_str(rest);
        steps.extend((!name.is_empty()).then_some(Step::Member(name)));
        steps.append(&mut places);
    }
    steps
}

/// `resolvePath`
fn resolve<'a>(payload: &'a Value, steps: &[Step]) -> Option<&'a Value> {
    steps.iter().try_fold(payload, |value, step| match step {
        Step::Member(name) => value.as_object()?.get(name),
        Step::Place(place) => value.as_array()?.get(*place),
    })
}

/// What `/\{([^}]+)\}/g` finds in a template.
fn holes(template: &str) -> Vec<&str> {
    let mut holes = Vec::new();
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        let after = &rest[open + 1..];
        let Some(close) = after.find('}') else {
            break;
        };
        if close > 0 {
            holes.push(&after[..close]);
        }
        rest = &after[if close > 0 { close + 1 } else { 0 }..];
    }
    holes
}

/// `text.replaceAll(hole, value)`, where a `$` in the value may stand for a part of the text.
fn replaced(text: &str, hole: &str, value: &str) -> String {
    let mut out = String::new();
    let mut from = 0;
    for (at, _) in text.match_indices(hole) {
        out.push_str(&text[from..at]);
        from = at + hole.len();
        let mut rest = value;
        while let Some(sign) = rest.find('$') {
            out.push_str(&rest[..sign]);
            let stands = match rest[sign + 1..].chars().next() {
                Some('$') => "$",
                Some('&') => hole,
                Some('`') => &text[..at],
                Some('\'') => &text[from..],
                _ => {
                    out.push('$');
                    rest = &rest[sign + 1..];
                    continue;
                }
            };
            out.push_str(stands);
            rest = &rest[sign + 2..];
        }
        out.push_str(rest);
    }
    out + &text[from..]
}
