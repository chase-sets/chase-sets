//! A Catalog Item's product schema, and the Product a selection of its options
//! names (contracts/product-selection and `createInventoryProductDescriptor`).
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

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

/// The options of other dimensions that something depends on, one of each needed.
pub type Clauses = Vec<(String, Vec<String>)>;

fn hold(clauses: &Clauses, choices: &[Choice]) -> bool {
    clauses.iter().all(|(dimension, options)| {
        chosen(choices, dimension).is_some_and(|option| options.iter().any(|of| of == option))
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Opt {
    pub id: String,
    pub code: String,
    pub applies: Clauses,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Dimension {
    pub id: String,
    pub name: String,
    pub required: bool,
    pub applies: Clauses,
    pub allowed: Vec<Opt>,
}

impl Dimension {
    /// `isProductSelectionDimensionActive`.
    pub fn active(&self, choices: &[Choice]) -> bool {
        hold(&self.applies, choices)
    }

    fn allows(&self, option: &str, choices: &[Choice]) -> bool {
        let mut allowed = self.allowed.iter();
        allowed.any(|allowed| allowed.id == option && hold(&allowed.applies, choices))
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Schema {
    /// The canonical order, which may name dimensions the schema no longer has.
    pub order: Vec<String>,
    pub dimensions: Vec<Dimension>,
}

/// A stored value in none of the shapes Inventory's Catalog mirror writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unreadable;

fn text(value: &Value, key: &str) -> Result<String, Unreadable> {
    let text = value.get(key).and_then(Value::as_str);
    text.map(str::to_owned).ok_or(Unreadable)
}

fn list<'a>(value: &'a Value, key: &str) -> Result<&'a [Value], Unreadable> {
    let list = value.get(key).and_then(Value::as_array);
    list.map(Vec::as_slice).ok_or(Unreadable)
}

/// An option by dimension, the last where a dimension is chosen twice.
pub fn chosen<'a>(choices: &'a [Choice], dimension: &str) -> Option<&'a str> {
    let mut choices = choices.iter().rev();
    let choice = choices.find(|choice| choice.dimension == dimension)?;
    Some(&choice.option)
}

/// A Catalog Product reference's selected options. Anything but a list is none.
pub fn read_choices(stored: &Value) -> Result<Vec<Choice>, Unreadable> {
    let Some(entries) = stored.as_array() else {
        return Ok(Vec::new());
    };
    entries
        .iter()
        .map(|entry| {
            Ok(Choice {
                dimension: text(entry, "dimensionId")?,
                option: text(entry, "optionId")?,
            })
        })
        .collect()
}

impl Schema {
    /// None for an item that has no schema.
    pub fn read(stored: Option<&Value>) -> Result<Option<Self>, Unreadable> {
        let stored = match stored {
            Some(stored @ Value::Object(_)) => stored,
            Some(Value::Array(_)) => return Err(Unreadable),
            _ => return Ok(None),
        };
        let order = list(stored, "canonicalDimensionOrder")?.iter();
        let dimensions = list(stored, "dimensions")?.iter();
        Ok(Some(Self {
            order: order
                .map(|entry| text(entry, "dimensionId"))
                .collect::<Result<_, _>>()?,
            dimensions: dimensions.map(dimension).collect::<Result<_, _>>()?,
        }))
    }

    /// The dimensions in canonical order, without those the order leaves out.
    fn ordered(&self) -> impl Iterator<Item = &Dimension> {
        self.order.iter().filter_map(|id| self.dimension(id))
    }

    pub fn dimension(&self, id: &str) -> Option<&Dimension> {
        self.dimensions.iter().find(|dimension| dimension.id == id)
    }

    /// The options of a dimension that the choices made so far do not keep from
    /// applying (`ruledOut`).
    pub fn possible<'a>(
        &'a self,
        dimension: &'a Dimension,
        choices: &'a [Choice],
    ) -> impl Iterator<Item = &'a Opt> {
        dimension.allowed.iter().filter(|option| {
            let mut clauses = option.applies.iter();
            clauses.all(|(dimension, options)| match chosen(choices, dimension) {
                Some(option) => options.iter().any(|of| of == option),
                None => self.dimension(dimension).is_some(),
            })
        })
    }

    /// The first dimension in play that must be chosen and is not.
    pub fn missing(&self, choices: &[Choice]) -> Option<&Dimension> {
        self.ordered().find(|dimension| {
            dimension.required
                && dimension.active(choices)
                && chosen(choices, &dimension.id).is_none_or(str::is_empty)
        })
    }
}

fn clauses(stored: &Value) -> Result<Clauses, Unreadable> {
    let clause = |clause: &Value| {
        let options = list(clause, "optionIds")?.iter();
        let options = options.map(|id| id.as_str().map(str::to_owned).ok_or(Unreadable));
        Ok((
            text(clause, "dimensionId")?,
            options.collect::<Result<_, _>>()?,
        ))
    };
    let stored = match stored.get("appliesWhen") {
        None | Some(Value::Null) => &[],
        Some(_) => list(stored, "appliesWhen")?,
    };
    stored.iter().map(clause).collect()
}

fn dimension(stored: &Value) -> Result<Dimension, Unreadable> {
    let option = |option: &Value| {
        Ok(Opt {
            id: text(option, "optionId")?,
            code: text(option, "code")?,
            applies: clauses(option)?,
        })
    };
    Ok(Dimension {
        id: text(stored, "dimensionId")?,
        name: text(stored, "dimensionName")?,
        required: match stored.get("required") {
            None | Some(Value::Null | Value::Bool(false)) => false,
            Some(Value::Bool(true)) => true,
            Some(_) => return Err(Unreadable),
        },
        applies: clauses(stored)?,
        allowed: list(stored, "allowedOptions")?
            .iter()
            .map(option)
            .collect::<Result<_, _>>()?,
    })
}

/// A Product id and its options in canonical order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Product {
    pub id: String,
    pub choices: Vec<Choice>,
}

/// `createInventoryProductDescriptor`: None where that refuses the selection.
pub fn product(item: &str, schema: Option<&Schema>, choices: &[Choice]) -> Option<Product> {
    let item = js::trim(item);
    if item.is_empty() {
        return None;
    }
    let Some(schema) = schema.filter(|schema| !schema.dimensions.is_empty()) else {
        return choices.is_empty().then(|| Product {
            id: format!("{item}::"),
            choices: Vec::new(),
        });
    };
    let once = |(at, choice): (usize, &Choice)| {
        schema.dimension(&choice.dimension).is_some()
            && !choices[..at]
                .iter()
                .any(|before| before.dimension == choice.dimension)
    };
    let fits = schema.ordered().all(|dimension| {
        match (dimension.active(choices), chosen(choices, &dimension.id)) {
            (false, option) => option.is_none(),
            (true, None) => !dimension.required,
            (true, Some(option)) => dimension.allows(option, choices),
        }
    });
    if !fits || !choices.iter().enumerate().all(once) {
        return None;
    }
    let parts: Vec<_> = schema
        .order
        .iter()
        .map(|id| format!("{id}:{}", chosen(choices, id).unwrap_or("-")))
        .collect();
    let choices = schema.ordered().filter_map(|dimension| {
        let option = chosen(choices, &dimension.id).filter(|option| !option.is_empty())?;
        Some(Choice {
            dimension: dimension.id.clone(),
            option: option.to_owned(),
        })
    });
    Some(Product {
        id: format!("{item}::{}", parts.join("|")),
        choices: choices.collect(),
    })
}
