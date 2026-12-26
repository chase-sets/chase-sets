//! A Product as a Saved List names it.

use chase_sets_catalog_product_selection::Selected;
use chase_sets_projection_runner::js;
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use serde_json::{Value, json};
use std::{collections::HashSet, sync::LazyLock};

/// `maximumSelectedOptions`
const MOST_OPTIONS: usize = 64;

/// `localeCompare` in the API's default locale.
static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
    Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
        .expect("the collation of en-US is compiled in")
});

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Product {
    pub item: String,
    pub id: String,
    pub options: Vec<Selected>,
}

/// Whether `savedListCanonicalIdentifier` takes this: a text with nothing around it. PostgreSQL keeps
/// no NUL, so one is refused here rather than by a statement.
pub fn is_plain(text: &str) -> bool {
    !text.is_empty() && js::trim(text) == text && !text.contains('\0')
}

pub fn identifier(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|text| is_plain(text))
        .map(str::to_owned)
}

/// In the order of the Dimensions' UTF-16 units, as a caller's Options are compared.
pub fn by_dimension(options: &mut [Selected]) {
    options.sort_by(|a, b| {
        let (a, b) = (&a.dimension_id, &b.dimension_id);
        a.encode_utf16().cmp(b.encode_utf16())
    });
}

/// The values of an object that has these keys and no others.
fn exactly<'a, const N: usize>(value: &'a Value, keys: [&str; N]) -> Option<[&'a Value; N]> {
    let fields = value.as_object().filter(|fields| fields.len() == N)?;
    let mut values = [&Value::Null; N];
    for (value, key) in values.iter_mut().zip(keys) {
        *value = fields.get(key)?;
    }
    Some(values)
}

/// `normalizeRequiredText`, without its message.
pub fn required(text: &str, longest: usize) -> Option<String> {
    let text = js::trim(text);
    (!text.is_empty() && js::length(text) <= longest).then(|| text.to_owned())
}

impl Product {
    /// `savedListCanonicalProduct` of what a caller sent: these keys only, and one Option for each
    /// Dimension, in the order of the Dimensions' UTF-16 units.
    pub fn given(value: &Value) -> Option<Self> {
        let [item, id, options] =
            exactly(value, ["catalogItemId", "productId", "selectedOptions"])?;
        let options = options
            .as_array()
            .filter(|options| options.len() <= MOST_OPTIONS)?;
        let mut options = options
            .iter()
            .map(|option| {
                let [dimension, option] = exactly(option, ["dimensionId", "optionId"])?;
                Some(Selected {
                    dimension_id: identifier(dimension)?,
                    option_id: identifier(option)?,
                })
            })
            .collect::<Option<Vec<_>>>()?;
        by_dimension(&mut options);
        let repeated = options
            .windows(2)
            .any(|two| two[0].dimension_id == two[1].dimension_id);
        (!repeated).then_some(Self {
            item: identifier(item)?,
            id: identifier(id)?,
            options,
        })
    }

    /// A Product an event or a row holds, as it is written there.
    pub fn stored(value: &Value) -> Option<Self> {
        let text = |value: &Value, key: &str| Some(value.get(key)?.as_str()?.to_owned());
        let options = value.get("selectedOptions")?.as_array()?;
        Some(Self {
            item: text(value, "catalogItemId")?,
            id: text(value, "productId")?,
            options: options
                .iter()
                .map(|option| {
                    Some(Selected {
                        dimension_id: text(option, "dimensionId")?,
                        option_id: text(option, "optionId")?,
                    })
                })
                .collect::<Option<_>>()?,
        })
    }

    /// `normalizeProduct` of the domain, which an event keeps: the Options in the order of the
    /// Dimensions' names. None for what the domain refuses.
    pub fn kept(&self) -> Option<Self> {
        let item = required(&self.item, 200)?;
        let id = required(&self.id, 1_000)?;
        if !id.strip_prefix(&item)?.starts_with("::") || self.options.len() > MOST_OPTIONS {
            return None;
        }
        let mut options = self
            .options
            .iter()
            .map(|option| {
                Some(Selected {
                    dimension_id: required(&option.dimension_id, 200)?,
                    option_id: required(&option.option_id, 200)?,
                })
            })
            .collect::<Option<Vec<_>>>()?;
        options.sort_by(|a, b| {
            if a.dimension_id == b.dimension_id {
                COLLATOR.compare(&a.option_id, &b.option_id)
            } else {
                COLLATOR.compare(&a.dimension_id, &b.dimension_id)
            }
        });
        let dimensions: HashSet<&str> = options
            .iter()
            .map(|option| option.dimension_id.as_str())
            .collect();
        (dimensions.len() == options.len()).then_some(Self { item, id, options })
    }

    pub fn json(&self) -> Value {
        let option = |option: &Selected| json!({ "dimensionId": option.dimension_id, "optionId": option.option_id });
        json!({
            "catalogItemId": self.item,
            "productId": self.id,
            "selectedOptions": self.options.iter().map(option).collect::<Vec<_>>(),
        })
    }

    /// The tuple a fingerprint covers.
    pub fn tuple(&self) -> Value {
        let option = |option: &Selected| json!([option.dimension_id, option.option_id]);
        let options: Vec<_> = self.options.iter().map(option).collect();
        json!([self.item, self.id, options])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn product(options: Value) -> Value {
        json!({ "catalogItemId": "itm_1", "productId": "itm_1::a:1", "selectedOptions": options })
    }

    #[test]
    fn a_given_product_has_these_keys_and_plain_ids() {
        let given = product(json!([
            { "optionId": "2", "dimensionId": "b" },
            { "dimensionId": "B", "optionId": "3" },
            { "dimensionId": "a", "optionId": "1" },
        ]));
        let read = Product::given(&given).unwrap();
        assert_eq!(
            read.tuple(),
            json!(["itm_1", "itm_1::a:1", [["B", "3"], ["a", "1"], ["b", "2"]]])
        );
        assert_eq!(Product::given(&read.json()), Some(read));
        let changed = |key: &str, value: Value| {
            let mut changed = product(json!([]));
            changed[key] = value;
            changed
        };
        assert!(Product::given(&changed("selectedOptions", json!([]))).is_some());
        for refused in [
            Value::Null,
            json!([]),
            json!("itm_1"),
            json!({ "catalogItemId": "itm_1", "productId": "itm_1::" }),
            changed("more", json!(1)),
            changed("catalogItemId", json!(" itm_1")),
            changed("catalogItemId", json!("")),
            changed("catalogItemId", json!("itm\u{0}")),
            changed("productId", json!(7)),
            changed("selectedOptions", json!({})),
            changed("selectedOptions", json!([null])),
            changed("selectedOptions", json!([{ "dimensionId": "a" }])),
            changed(
                "selectedOptions",
                json!([{ "dimensionId": "a", "optionId": "1", "x": 1 }]),
            ),
            product(json!([
                { "dimensionId": "a", "optionId": "1" },
                { "dimensionId": "a", "optionId": "2" },
            ])),
            product(Value::Array(vec![
                json!({ "dimensionId": "a", "optionId": "1" });
                MOST_OPTIONS + 1
            ])),
        ] {
            assert_eq!(Product::given(&refused), None, "{refused}");
        }
    }

    /// The order is that of `["b", "B", "a", "_", "10", "9"].sort((l, r) => l.localeCompare(r))`.
    #[test]
    fn an_event_keeps_the_options_in_the_order_of_their_names() {
        let option = |dimension: &str| json!({ "dimensionId": dimension, "optionId": "1" });
        let options = ["b", "B", "a", "_", "10", "9"].map(option);
        let kept = Product::stored(&product(json!(options)))
            .unwrap()
            .kept()
            .unwrap();
        let names: Vec<_> = kept
            .options
            .iter()
            .map(|one| one.dimension_id.as_str())
            .collect();
        assert_eq!(names, ["_", "10", "9", "a", "b", "B"]);
    }

    #[test]
    fn the_domain_refuses_a_product_of_another_item_and_ids_that_are_too_long() {
        let of = |item: &str, id: &str| Product {
            item: item.to_owned(),
            id: id.to_owned(),
            options: Vec::new(),
        };
        assert_eq!(
            of(" itm_1 ", "itm_1::a:1 ").kept(),
            Some(of("itm_1", "itm_1::a:1"))
        );
        let long = "x".repeat(200);
        assert!(of(&long, &format!("{long}::")).kept().is_some());
        let longer = "x".repeat(201);
        for (item, id) in [
            ("itm_1", "itm_2::"),
            ("itm_1", "itm_1:a"),
            ("itm_1", "itm_11::"),
            ("", "::"),
            (&longer, &format!("{longer}::")),
            ("itm_1", &format!("itm_1::{}", "x".repeat(1_000))),
        ] {
            assert_eq!(of(item, id).kept(), None, "{item} {id}");
        }
    }
}
