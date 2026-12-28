//! The items a seller's SKU stands for (`resolveAccountSellerSkusToInventoryItems`).
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Found {
    Missing,
    Ambiguous,
    /// It is mapped to a product the seller has no item of.
    Unmapped,
    /// Every item the seller has of it, as stock of one product can be kept as several.
    Items(Vec<String>),
}

/// A product's selected options as they are compared, which are none where nothing
/// is stored.
type Product = (String, String);

pub fn product(catalog_item: String, options: Option<Value>) -> Product {
    let options = options.unwrap_or_else(|| json!([]));
    (catalog_item, js::stringify(&options))
}

/// `normalizeMapping` for the product of a mapping.
pub fn mapped(catalog_item: String, options: Option<Value>) -> Product {
    product(catalog_item, options.filter(Value::is_array))
}

/// `normalizeInventoryImportSellerSku`.
pub fn normalized(sku: &str) -> String {
    js::trim(sku).to_lowercase()
}

/// What each SKU stands for, by the products its normalized form is mapped to and the
/// items the seller has, which stay in their order.
pub fn resolve(
    skus: &[&str],
    mappings: &HashMap<String, Vec<Product>>,
    items: impl IntoIterator<Item = (Product, String)>,
) -> HashMap<String, Found> {
    let mut of: HashMap<_, Vec<_>> = HashMap::new();
    for (product, item) in items {
        of.entry(product).or_default().push(item);
    }
    let found = |sku: &str| match mappings.get(&normalized(sku)).map(Vec::as_slice) {
        None | Some([]) => Found::Missing,
        Some([product]) => match of.get(product) {
            Some(items) => Found::Items(items.clone()),
            None => Found::Unmapped,
        },
        Some(_) => Found::Ambiguous,
    };
    skus.iter()
        .map(|sku| ((*sku).to_owned(), found(sku)))
        .collect()
}
