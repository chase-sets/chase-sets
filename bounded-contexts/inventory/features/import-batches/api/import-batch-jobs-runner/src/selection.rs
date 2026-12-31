//! A Catalog Item's product schema, the options a row names in the words of its
//! source, and the Product they come to (`normalizeSelectedOptionsForSchema` of
//! api/runtime.ts, domain/product-validation.ts and contracts/product-selection).
use crate::snapshot::SourceRow;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashSet;

pub const SCHEMA: &str = "Selected options schema is invalid.";

/// One dimension's chosen option.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Choice {
    pub dimension: String,
    pub option: String,
}

pub fn choices_json(choices: &[Choice]) -> Value {
    choices
        .iter()
        .map(|choice| json!({ "dimensionId": choice.dimension, "optionId": choice.option }))
        .collect()
}

/// The choices a reference is stored with. Anything but a list is none.
pub fn read_choices(stored: &Value) -> Vec<Choice> {
    let stored = stored.as_array().map(Vec::as_slice).unwrap_or_default();
    let choice = |entry: &Value| Choice {
        dimension: text(entry, "dimensionId"),
        option: text(entry, "optionId"),
    };
    stored.iter().map(choice).collect()
}

/// The options of other dimensions that something depends on, one of each needed.
type Clauses = Vec<(String, Vec<String>)>;

#[derive(Debug, Clone, PartialEq, Eq)]
struct Opt {
    id: String,
    code: String,
    label: String,
    applies: Option<Clauses>,
}

/// None in a dimension is what its schema left out, and refuses the schema.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Dimension {
    id: String,
    name: String,
    required: Option<bool>,
    applies: Option<Clauses>,
    allowed: Option<Vec<Opt>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Schema {
    order: Option<Vec<String>>,
    dimensions: Option<Vec<Dimension>>,
}

/// A schema in a shape that Catalog does not write.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Malformed;

/// A Product id and its options in the schema's order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Product {
    pub id: String,
    pub choices: Vec<Choice>,
}

/// Who graded a card, and what they gave it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Grade {
    pub company: String,
    pub grade: String,
}

fn text(of: &Value, key: &str) -> String {
    let text = of.get(key).and_then(Value::as_str);
    text.unwrap_or_default().to_owned()
}

fn list<T>(of: &Value, key: &str, read: impl Fn(&Value) -> T) -> Option<Vec<T>> {
    Some(of.get(key)?.as_array()?.iter().map(read).collect())
}

/// `normalizeChoiceText`.
pub(crate) fn plain(text: &str) -> String {
    letters(text).collect()
}

/// Whether two texts have the same plain one.
pub(crate) fn is_alike(a: &str, b: &str) -> bool {
    letters(a).eq(letters(b))
}

fn letters(text: &str) -> impl Iterator<Item = char> {
    let kept = |c: &char| c.is_ascii_lowercase() || c.is_ascii_digit();
    text.chars().flat_map(char::to_lowercase).filter(kept)
}

/// Whether one of the texts, blank ones aside, says what a plain one does.
fn says<const N: usize>(texts: [&str; N], said: &str) -> bool {
    let mut texts = texts.into_iter();
    texts.any(|text| !js::trim(text).is_empty() && plain(text) == said)
}

/// `rowValueForKey`: the first of a row's values, blank ones aside, whose column
/// says one of the names.
fn value_called<'a>(row: &'a SourceRow, names: &[&str]) -> Option<&'a str> {
    let names: Vec<_> = names.iter().map(|name| plain(name)).collect();
    let mut values = row.values.iter();
    let (_, value) = values
        .find(|(column, value)| names.contains(&plain(column)) && !js::trim(value).is_empty())?;
    Some(value)
}

fn chosen<'a>(choices: &'a [Choice], dimension: &str) -> Option<&'a str> {
    let mut choices = choices.iter();
    let choice = choices.find(|choice| choice.dimension == dimension)?;
    Some(&choice.option)
}

fn distinct<'a>(mut ids: impl Iterator<Item = &'a String>) -> bool {
    let mut seen = HashSet::new();
    ids.all(|id| seen.insert(id))
}

fn clauses(stored: &Value) -> Option<Clauses> {
    list(stored, "appliesWhen", |clause| {
        let options = list(clause, "optionIds", |id| id.as_str().map(str::to_owned));
        let options = options.unwrap_or_default().into_iter().flatten().collect();
        (text(clause, "dimensionId"), options)
    })
}

fn hold(clauses: Option<&Clauses>, choices: &[Choice]) -> bool {
    let mut clauses = clauses.into_iter().flatten();
    clauses.all(|(dimension, options)| {
        chosen(choices, dimension).is_some_and(|option| options.iter().any(|of| of == option))
    })
}

impl Dimension {
    fn read(stored: &Value) -> Self {
        let option = |option: &Value| Opt {
            id: text(option, "optionId"),
            code: text(option, "code"),
            label: text(option, "label"),
            applies: clauses(option),
        };
        Self {
            id: text(stored, "dimensionId"),
            name: text(stored, "dimensionName"),
            required: stored.get("required").and_then(Value::as_bool),
            applies: clauses(stored),
            allowed: list(stored, "allowedOptions", option),
        }
    }

    fn called(&self, said: &str) -> bool {
        says([&self.id, &self.name], said)
    }

    /// `resolveOptionId`.
    fn option(&self, value: &str) -> Result<Option<&str>, Malformed> {
        let said = plain(value);
        if said.is_empty() {
            return Ok(None);
        }
        let mut allowed = self.allowed.as_ref().ok_or(Malformed)?.iter();
        let option = allowed.find(|of| says([&of.id, &of.code, &of.label], &said));
        Ok(option.map(|option| option.id.as_str()))
    }

    /// `optionCandidateValue`: what the row says of this dimension.
    fn offered<'a>(&self, row: &'a SourceRow) -> Option<&'a str> {
        let mut options = row.options.iter();
        let option = options.find(|(dimension, _)| self.called(&plain(dimension)));
        let option = option.map(|(_, value)| value.as_str());
        let (id, name) = (&self.id, &self.name);
        let columns = [&format!("option:{id}"), &format!("option:{name}"), id, name];
        option
            .filter(|value| !js::trim(value).is_empty())
            .or_else(|| value_called(row, &columns.map(String::as_str)))
    }

    /// `isProductSelectionDimensionActive`.
    fn active(&self, choices: &[Choice]) -> bool {
        hold(self.applies.as_ref(), choices)
    }

    fn allowed(&self, option: &str) -> Option<&Opt> {
        let mut allowed = self.allowed.iter().flatten();
        allowed.find(|allowed| allowed.id == option)
    }

    /// `getProductSelectionOptionLabel` of the option that is chosen here.
    fn label(&self, choices: &[Choice]) -> Option<&str> {
        let option = self.allowed(chosen(choices, &self.id)?)?;
        let mut texts = [&option.label, &option.code, &option.id].into_iter();
        Some(texts.find(|text| !text.is_empty()).map_or("", |text| text))
    }

    fn well_formed(&self, dimensions: &[Dimension]) -> bool {
        let known = |id: &String| dimensions.iter().any(|dimension| dimension.id == *id);
        let (Some(applies), Some(allowed)) = (&self.applies, &self.allowed) else {
            return false;
        };
        !self.id.is_empty()
            && self.required.is_some()
            && distinct(allowed.iter().map(|option| &option.id))
            && applies.iter().all(|(dimension, _)| known(dimension))
    }
}

impl Schema {
    /// None for an item that has none.
    pub fn read(stored: &Value) -> Option<Self> {
        (stored.is_object() || stored.is_array()).then(|| Self {
            order: list(stored, "canonicalDimensionOrder", |entry| {
                text(entry, "dimensionId")
            }),
            dimensions: list(stored, "dimensions", Dimension::read),
        })
    }

    fn dimensions(&self) -> Result<&[Dimension], Malformed> {
        self.dimensions.as_deref().ok_or(Malformed)
    }

    /// `normalizeSelectedOptionsForSchema`: the choices in the schema's words, then
    /// what the row's other columns choose for dimensions that have none.
    pub fn recognize(&self, choices: &[Choice], row: &SourceRow) -> Result<Vec<Choice>, Malformed> {
        let canonical = choices.iter().map(|choice| self.canonical(choice));
        let mut found = canonical.collect::<Result<Vec<_>, _>>()?;
        let given: HashSet<_> = found
            .iter()
            .map(|choice| choice.dimension.clone())
            .collect();
        for dimension in self.dimensions()? {
            if given.contains(&dimension.id) {
                continue;
            }
            let Some(value) = dimension.offered(row) else {
                continue;
            };
            if let Some(option) = dimension.option(value)?.filter(|option| !option.is_empty()) {
                found.push(Choice {
                    dimension: dimension.id.clone(),
                    option: option.to_owned(),
                });
            }
        }
        Ok(found)
    }

    /// `canonicalizeSelectedOptionEntry`.
    fn canonical(&self, choice: &Choice) -> Result<Choice, Malformed> {
        let said = plain(&choice.dimension);
        if said.is_empty() {
            return Ok(choice.clone());
        }
        let mut dimensions = self.dimensions()?.iter();
        let Some(dimension) = dimensions.find(|dimension| dimension.called(&said)) else {
            return Ok(choice.clone());
        };
        let option = dimension.option(&choice.option)?;
        Ok(Choice {
            dimension: dimension.id.clone(),
            option: option.unwrap_or(&choice.option).to_owned(),
        })
    }

    /// The dimensions in canonical order, or nothing for a schema that is refused.
    fn ordered(&self) -> Option<Vec<&Dimension>> {
        let (order, dimensions) = (self.order.as_ref()?, self.dimensions.as_deref()?);
        let named = |id: &String| dimensions.iter().find(|dimension| dimension.id == *id);
        let ordered: Vec<_> = order.iter().map(named).collect::<Option<_>>()?;
        let well_formed = ordered.len() == dimensions.len()
            && distinct(order.iter())
            && distinct(dimensions.iter().map(|dimension| &dimension.id))
            && ordered.iter().all(|of| of.well_formed(dimensions));
        well_formed.then_some(ordered)
    }

    /// The options chosen in the dimensions of a name that are in play.
    fn said<'a>(
        dimensions: &'a [Dimension],
        choices: &'a [Choice],
        name: &'static str,
    ) -> impl Iterator<Item = &'a str> {
        let called = dimensions.iter().filter(move |of| of.name == name);
        let active = called.filter(|of| of.active(choices));
        active.filter_map(|of| of.label(choices))
    }

    /// Whether the choices are those of a graded card, by a schema that can be read.
    pub fn names_graded(&self, choices: &[Choice]) -> bool {
        let dimensions = self.dimensions().unwrap_or_default();
        !choices.is_empty()
            && Self::said(dimensions, choices, "Form").any(|label| label == "Graded")
    }

    /// `classifyInventoryGradedSelection` and `createItemGradedCard` of a Product's
    /// own choices: the grade of a graded card, or nothing for a raw one. A graded
    /// card without its company or grade is refused, and so is one that only reads
    /// as graded.
    pub fn graded(&self, choices: &[Choice]) -> Result<Option<Grade>, Malformed> {
        if choices.is_empty() {
            return Ok(None);
        }
        let dimensions = self.dimensions()?;
        if self.names_graded(choices) {
            let label = |name| Self::said(dimensions, choices, name).next().map(js::trim);
            let label = |name| label(name).filter(|label| !label.is_empty());
            let grade = label("Grading Company").zip(label("Grade"));
            let (company, grade) = grade.ok_or(Malformed)?;
            return Ok(Some(Grade {
                company: company.into(),
                grade: grade.into(),
            }));
        }
        // `summarizeSelectedOptions`.
        let ordered = self.ordered().ok_or(Malformed)?.into_iter();
        let summary = ordered.filter_map(|of| Some(format!("{}: {}", of.name, of.label(choices)?)));
        let summary = summary.collect::<Vec<_>>().join(" | ");
        if summary.contains("Form: Graded") {
            return Err(Malformed);
        }
        Ok(None)
    }
}

/// `validateImportProduct` of an active Catalog Item: the Product a selection
/// names, or why it names none.
pub fn product(item: &str, schema: Option<&Schema>, choices: &[Choice]) -> Result<Product, String> {
    let item = js::trim(item);
    let dimensions = schema.map_or(Some(Vec::new()), Schema::ordered);
    let dimensions = dimensions.filter(|_| !item.is_empty()).ok_or(SCHEMA)?;
    if dimensions.is_empty() {
        if !choices.is_empty() {
            return Err("Selected options are not allowed for this catalog item.".into());
        }
        return Ok(Product {
            id: format!("{item}::"),
            choices: Vec::new(),
        });
    }
    if !distinct(choices.iter().map(|choice| &choice.dimension)) {
        return Err("Selected options may include each dimension at most once.".into());
    }
    for dimension in &dimensions {
        let name = &dimension.name;
        match (dimension.active(choices), chosen(choices, &dimension.id)) {
            (false, Some(_)) => {
                return Err("Selected options cannot include inactive dimensions.".into());
            }
            (true, None) if dimension.required == Some(true) => {
                return Err(format!("Selected options must include {name}."));
            }
            (true, Some(option)) => match dimension.allowed(option) {
                None => {
                    return Err(format!(
                        "Selected options must use an allowed option for {name}."
                    ));
                }
                Some(option) if !hold(option.applies.as_ref(), choices) => {
                    return Err(format!(
                        "Selected options must use an option for {name} that applies to the other options."
                    ));
                }
                Some(_) => {}
            },
            _ => {}
        }
    }
    let known = |choice: &Choice| dimensions.iter().any(|of| of.id == choice.dimension);
    if !choices.iter().all(known) {
        return Err("Selected options cannot include unknown dimensions.".into());
    }
    let (mut parts, mut kept) = (Vec::new(), Vec::new());
    for Dimension { id, .. } in dimensions {
        let option = chosen(choices, id).filter(|option| !option.is_empty());
        parts.push(format!("{id}:{}", option.unwrap_or("-")));
        kept.extend(option.map(|option| Choice {
            dimension: id.clone(),
            option: option.to_owned(),
        }));
    }
    Ok(Product {
        id: format!("{item}::{}", parts.join("|")),
        choices: kept,
    })
}
