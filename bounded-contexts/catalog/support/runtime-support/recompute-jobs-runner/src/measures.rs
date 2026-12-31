//! What `catalog.product-measure-sweep` decides: which Blueprint's items to check next,
//! and whether an item's last publication still says what its rows give.
use crate::cut;
use chase_sets_catalog_measure_resolution_runner::{Item, Profile, Stop, is_current, resolve};
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// `sweepVersion`.
const VERSION: u32 = 1;
/// `publicationPayloadBudgetBytes`, for its message.
const BUDGET: usize = 64_512;
const ERROR_UNITS: usize = 500;

/// A Product Measure Profile as `listProductMeasureProfiles` returns it.
#[derive(Debug, Clone)]
pub struct ProfileRow {
    pub status: String,
    pub blueprint: Option<String>,
    pub categories: Value,
    pub options: Value,
    pub fields: Value,
    pub snapshot: Value,
}

impl ProfileRow {
    /// None for a Category id that is a list or an object, which nothing writes.
    pub fn new(
        status: String,
        blueprint: Option<String>,
        categories: &Value,
        options: &Value,
        fields: &Value,
        snapshot: Value,
    ) -> Option<Self> {
        let list = |value: &Value| value.as_array().cloned().unwrap_or_default();
        let categories = list(categories).into_iter().map(|id| match id {
            Value::String(_) => Some(id),
            Value::Array(_) | Value::Object(_) => None,
            scalar => Some(js::stringify(&scalar).into()),
        });
        let pairs = |entries: &Value, first: &str, second: &str| -> Value {
            let pairs = list(entries).into_iter().filter_map(|entry| {
                let text = |name: &str| entry.get(name).and_then(Value::as_str);
                Some(json!({ first: text(first)?, second: text(second)? }))
            });
            pairs.collect()
        };
        Some(Self {
            status,
            blueprint,
            categories: categories.collect::<Option<_>>()?,
            options: pairs(options, "dimensionId", "optionId"),
            fields: pairs(fields, "fieldId", "value"),
            snapshot,
        })
    }

    /// As the resolver reads it.
    pub fn matched(self) -> Profile {
        Profile {
            active: matches!(self.status.as_str(), "active" | "active-by-field"),
            blueprint: self.blueprint,
            categories: self.categories,
            options: self.options,
            fields: self.fields,
            snapshot: self.snapshot,
        }
    }
}

/// A Blueprint past its draft, with how far the check of its items has come.
#[derive(Debug, Clone)]
pub struct Blueprint {
    pub id: String,
    pub rules: Value,
    pub order: Value,
    /// The Options of its Dimensions that apply only with certain others.
    pub applicability: Value,
    pub blueprints_rebuild: Option<String>,
    pub options_rebuild: Option<String>,
    /// None before the first page of its items was checked.
    pub stored: Option<Stored>,
}

#[derive(Debug, Clone)]
pub struct Stored {
    pub fingerprint: String,
    pub after: String,
    pub failed: i32,
    pub error: Option<String>,
    pub is_completed: bool,
    pub is_retry_due: bool,
}

/// `ProductMeasureSweep`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Position {
    pub blueprint: String,
    pub fingerprint: String,
    /// The last item that was checked, or empty.
    pub after: String,
    pub failed: i32,
    pub error: Option<String>,
}

impl Position {
    /// Counts an item that could not be published.
    pub fn fail(&mut self, item: &str, why: &str) {
        self.failed += 1;
        self.error = Some(cut(&format!("{item}: {why}"), ERROR_UNITS).to_owned());
    }
}

/// `nextProductMeasureSweep` over the Blueprints in their order.
pub fn next(blueprints: Vec<Blueprint>, profiles: &[ProfileRow]) -> Option<Position> {
    blueprints.into_iter().find_map(|blueprint| {
        let fingerprint = fingerprint(&blueprint, profiles);
        let stored = blueprint
            .stored
            .filter(|stored| stored.fingerprint == fingerprint && !stored.is_retry_due);
        let (after, failed, error) = match stored {
            None => (String::new(), 0, None),
            Some(stored) if stored.is_completed => return None,
            Some(stored) => (stored.after, stored.failed, stored.error),
        };
        Some(Position {
            blueprint: blueprint.id,
            fingerprint,
            after,
            failed,
            error,
        })
    })
}

fn fingerprint(blueprint: &Blueprint, profiles: &[ProfileRow]) -> String {
    let own = profiles.iter().filter(|profile| {
        let only = profile.blueprint.as_ref();
        only.is_none_or(|only| *only == blueprint.id)
    });
    let own: Vec<Value> = own
        .map(|profile| {
            json!([
                profile.status,
                profile.categories,
                profile.options,
                profile.fields,
                profile.snapshot,
            ])
        })
        .collect();
    let mut inputs = vec![
        json!(VERSION),
        blueprint.rules.clone(),
        blueprint.order.clone(),
        Value::Array(own),
    ];
    let options = &blueprint.applicability;
    inputs.extend((*options != json!([])).then(|| options.clone()));
    let rebuild =
        |name: &str, last: &Option<String>| last.as_ref().map(|last| json!({ name: last }));
    inputs.extend(rebuild("blueprintsRebuild", &blueprint.blueprints_rebuild));
    inputs.extend(rebuild("optionsRebuild", &blueprint.options_rebuild));
    let digest = Sha256::digest(js::stringify(&Value::Array(inputs)));
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Whether `newest`, the events of the item's last publication, says what its rows give.
pub fn is_settled(item: &Item, newest: &[Fact], profiles: &[Profile]) -> Result<bool, Stop> {
    let products = resolve(item, profiles)?;
    Ok(is_current(&item.id, newest, &products))
}

/// Why an item could not be published.
pub fn words(stop: Stop) -> String {
    match stop {
        Stop::TooLarge(product) => {
            let of = product.map_or_else(String::new, |id| format!(" for Product {id}"));
            format!("Product Measure Publication exceeds {BUDGET} bytes{of}.")
        }
        Stop::Data | Stop::Poison | Stop::Shape => {
            "Its Blueprint, Options or Product Measure Profiles cannot be read.".into()
        }
    }
}
