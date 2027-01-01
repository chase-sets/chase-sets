//! Product Measure Publications as `@chase-sets/product-measures` reads them
//! (`contracts/product-measures/publication.ts`): the part and completion
//! payload checks, the stream identity check and the assembly of staged
//! parts, digest included. Every refusal is that module's
//! `ProductMeasurePublicationError`, which quarantines the stream. The
//! staging around them is `postgres::measures`.
use crate::js;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::borrow::Borrow;

/// `ProductMeasurePublicationError`.
#[derive(Debug, PartialEq, Eq)]
pub struct Invalid;

pub const STREAM_PREFIX: &str = "catalog.product-measures-";
/// Physical Flags, then the stored product kind flags that stay readable.
const PHYSICAL_FLAGS: [&str; 8] = [
    "rigid",
    "bendable",
    "metal",
    "jumbo",
    "irregular",
    "raw-card",
    "slab",
    "sealed",
];
const STACK_BEHAVIORS: [&str; 3] = ["stackable-thickness", "stackable-height", "non-stackable"];
const SOURCES: [&str; 3] = ["profile", "catalog-item-override", "product-override"];
const CONFIDENCES: [&str; 3] = ["measured", "provider", "conservative-estimate"];
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

pub struct Part<'v> {
    pub catalog_item_id: &'v str,
    pub part_index: i64,
    pub products: &'v [Value],
}

pub struct Completion<'v> {
    pub catalog_item_id: &'v str,
    pub part_count: i64,
    pub product_count: i64,
    pub digest: &'v str,
}

fn record(value: &Value) -> Result<&Map<String, Value>, Invalid> {
    value.as_object().ok_or(Invalid)
}

fn nonempty(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// `Number.isSafeInteger(value) && value >= minimum`, over the double
/// `JSON.parse` reads.
fn integer(value: Option<&Value>, minimum: i64) -> Option<i64> {
    let f = value?.as_f64()?;
    (f.is_finite() && f.fract() == 0.0 && f.abs() <= MAX_SAFE_INTEGER && f >= minimum as f64)
        .then_some(f as i64)
}

fn one_of(value: Option<&Value>, allowed: &[&str]) -> bool {
    value
        .and_then(Value::as_str)
        .is_some_and(|s| allowed.contains(&s))
}

/// `validateSnapshot`.
fn snapshot(value: &Value, catalog_item_id: &str) -> Result<(), Invalid> {
    let product = record(value)?;
    if product.get("catalogItemId").and_then(Value::as_str) != Some(catalog_item_id)
        || nonempty(product.get("productId")).is_none()
        || nonempty(product.get("measureVersion")).is_none()
    {
        return Err(Invalid);
    }
    for key in [
        "unitLengthInches",
        "unitWidthInches",
        "unitHeightInches",
        "unitWeightOunces",
    ] {
        match product.get(key).and_then(Value::as_f64) {
            Some(f) if f.is_finite() && f >= 0.0 => {}
            _ => return Err(Invalid),
        }
    }
    for option in product
        .get("selectedOptions")
        .and_then(Value::as_array)
        .ok_or(Invalid)?
    {
        let selected = record(option)?;
        if nonempty(selected.get("dimensionId")).is_none()
            || nonempty(selected.get("optionId")).is_none()
        {
            return Err(Invalid);
        }
    }
    let flags = product
        .get("physicalFlags")
        .and_then(Value::as_array)
        .ok_or(Invalid)?;
    if !flags.iter().all(|flag| one_of(Some(flag), &PHYSICAL_FLAGS))
        || !one_of(product.get("stackBehavior"), &STACK_BEHAVIORS)
        || !one_of(product.get("source"), &SOURCES)
        || !one_of(product.get("confidence"), &CONFIDENCES)
    {
        return Err(Invalid);
    }
    Ok(())
}

/// `parseProductMeasurePublicationPart`.
pub fn part(data: &Value) -> Result<Part<'_>, Invalid> {
    let data = record(data)?;
    let catalog_item_id = nonempty(data.get("catalogItemId")).ok_or(Invalid)?;
    let part_index = integer(data.get("partIndex"), 0).ok_or(Invalid)?;
    let products = data
        .get("products")
        .and_then(Value::as_array)
        .ok_or(Invalid)?;
    for product in products {
        snapshot(product, catalog_item_id)?;
    }
    Ok(Part {
        catalog_item_id,
        part_index,
        products,
    })
}

/// `parseProductMeasurePublicationCompletion`.
pub fn completion(data: &Value) -> Result<Completion<'_>, Invalid> {
    let data = record(data)?;
    let catalog_item_id = nonempty(data.get("catalogItemId")).ok_or(Invalid)?;
    let part_count = integer(data.get("partCount"), 1).ok_or(Invalid)?;
    let product_count = integer(data.get("productCount"), 0).ok_or(Invalid)?;
    let digest = data
        .get("productsDigest")
        .and_then(Value::as_str)
        .ok_or(Invalid)?;
    if digest.len() != 64
        || !digest
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(Invalid);
    }
    Ok(Completion {
        catalog_item_id,
        part_count,
        product_count,
        digest,
    })
}

/// `assertProductMeasurePublicationIdentity`.
pub fn identity(stream: &str, version: i64, catalog_item_id: &str) -> Result<(), Invalid> {
    let matches = stream.strip_prefix(STREAM_PREFIX) == Some(catalog_item_id);
    if !matches || version < 1 || version as f64 > MAX_SAFE_INTEGER {
        return Err(Invalid);
    }
    Ok(())
}

/// `assembleProductMeasurePublication` over the staged `(version, payload)`
/// parts.
pub fn assemble<V: Borrow<Value>>(
    stream: &str,
    version: i64,
    data: &Value,
    parts: &[(i64, V)],
) -> Result<Vec<Value>, Invalid> {
    let completion = completion(data)?;
    identity(stream, version, completion.catalog_item_id)?;
    if parts.len() as i64 != completion.part_count || version <= completion.part_count {
        return Err(Invalid);
    }
    let mut ordered: Vec<&(i64, V)> = parts.iter().collect();
    ordered.sort_by_key(|(part_version, _)| *part_version);
    let mut products = Vec::new();
    let mut ids = std::collections::HashSet::new();
    for (index, (part_version, payload)) in ordered.into_iter().enumerate() {
        identity(stream, *part_version, completion.catalog_item_id)?;
        let part = part(payload.borrow())?;
        if part.catalog_item_id != completion.catalog_item_id {
            return Err(Invalid);
        }
        let index = index as i64;
        if part.part_index != index || *part_version != version - completion.part_count + index {
            return Err(Invalid);
        }
        for product in part.products {
            let id = product["productId"].as_str().ok_or(Invalid)?;
            if !ids.insert(id.to_owned()) {
                return Err(Invalid);
            }
            products.push(product.clone());
        }
    }
    if products.len() as i64 != completion.product_count || digest(&products) != completion.digest {
        return Err(Invalid);
    }
    Ok(products)
}

/// `digestProductMeasures`: SHA-256 of the canonical JSON of the products in
/// code point order of their ids.
pub fn digest(products: &[Value]) -> String {
    let mut sorted: Vec<&Value> = products.iter().collect();
    sorted.sort_by(|a, b| a["productId"].as_str().cmp(&b["productId"].as_str()));
    let mut canonical = String::from("[");
    for (i, product) in sorted.into_iter().enumerate() {
        if i > 0 {
            canonical.push(',');
        }
        canonical_json(product, &mut canonical);
    }
    canonical.push(']');
    Sha256::digest(canonical.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// `canonicalJson`: object keys in code point (UTF-8 byte) order, whatever
/// order the map keeps.
fn canonical_json(value: &Value, out: &mut String) {
    match value {
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                canonical_json(item, out);
            }
            out.push(']');
        }
        Value::Object(fields) => {
            let mut keys: Vec<&String> = fields.keys().collect();
            keys.sort();
            out.push('{');
            for (i, key) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&js::stringify(&Value::String(key.clone())));
                out.push(':');
                canonical_json(&fields[key], out);
            }
            out.push('}');
        }
        scalar => out.push_str(&js::stringify(scalar)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn product(id: &str) -> Value {
        json!({
            "catalogItemId": "item-1", "productId": id, "measureVersion": "v1",
            "unitLengthInches": 3.5, "unitWidthInches": 2.5, "unitHeightInches": 0.1, "unitWeightOunces": 1e21,
            "selectedOptions": [{ "dimensionId": "d", "optionId": "o" }],
            "physicalFlags": ["rigid", "slab"], "stackBehavior": "stackable-thickness",
            "source": "profile", "confidence": "measured",
            "\u{1f600}k": 1, "\u{ff61}k": [null, true, "a\"b"]
        })
    }

    fn products() -> Vec<Value> {
        let mut last = product("a");
        last["z"] = json!({ "y": 2, "b": -0.0 });
        vec![
            product("\u{1f600}"),
            product("\u{ff61}"),
            product("b"),
            last,
        ]
    }

    /// `digestProductMeasures` of the same products under Node 24, where
    /// code point order and UTF-16 order disagree on the ids and keys.
    #[test]
    fn digests_as_the_contract_does() {
        assert_eq!(
            digest(&products()),
            "4d5188530dc82776ff0bfd1e9683d50705d260b960c06e2b82b698e625074882"
        );
    }

    fn staged(products: &[Value]) -> (Value, Vec<(i64, Value)>) {
        let (first, second) = products.split_at(1);
        let parts = vec![
            (
                3,
                json!({ "catalogItemId": "item-1", "partIndex": 0, "products": first }),
            ),
            (
                4,
                json!({ "catalogItemId": "item-1", "partIndex": 1.0, "products": second }),
            ),
        ];
        let completion = json!({
            "catalogItemId": "item-1", "partCount": 2, "productCount": products.len(),
            "productsDigest": digest(products)
        });
        (completion, parts)
    }

    #[test]
    fn assembles_contiguous_parts_in_version_order() {
        let (completion, mut parts) = staged(&products());
        parts.reverse();
        let assembled =
            assemble("catalog.product-measures-item-1", 5, &completion, &parts).unwrap();
        assert_eq!(assembled, products());
    }

    #[test]
    fn refuses_what_the_contract_refuses() {
        let stream = "catalog.product-measures-item-1";
        let (completion, parts) = staged(&products());
        assert_eq!(
            assemble("catalog.product-measures-item-2", 5, &completion, &parts),
            Err(Invalid)
        );
        assert_eq!(assemble(stream, 6, &completion, &parts), Err(Invalid));
        assert_eq!(assemble(stream, 5, &completion, &parts[..1]), Err(Invalid));
        assert_eq!(assemble(stream, 2, &completion, &parts), Err(Invalid));
        let mut wrong = completion.clone();
        wrong["productsDigest"] = json!("0".repeat(64));
        assert_eq!(assemble(stream, 5, &wrong, &parts), Err(Invalid));
        wrong["productsDigest"] = json!(digest(&products()).to_uppercase());
        assert_eq!(assemble(stream, 5, &wrong, &parts), Err(Invalid));
        let mut duplicate = products();
        duplicate[3]["productId"] = json!("b");
        let (completion, parts) = staged(&duplicate);
        assert_eq!(assemble(stream, 5, &completion, &parts), Err(Invalid));

        assert!(
            part(&json!({ "catalogItemId": "item-1", "partIndex": 0, "products": [] })).is_ok()
        );
        for bad in [
            json!(null),
            json!([]),
            json!({ "catalogItemId": "", "partIndex": 0, "products": [] }),
            json!({ "catalogItemId": "item-1", "partIndex": -1, "products": [] }),
            json!({ "catalogItemId": "item-1", "partIndex": 0.5, "products": [] }),
            json!({ "catalogItemId": "item-1", "partIndex": 9007199254740992.0, "products": [] }),
            json!({ "catalogItemId": "item-1", "partIndex": "0", "products": [] }),
            json!({ "catalogItemId": "item-1", "partIndex": 0, "products": {} }),
        ] {
            assert!(part(&bad).is_err(), "{bad}");
        }
        for (key, value) in [
            ("catalogItemId", json!("item-2")),
            ("productId", json!("")),
            ("measureVersion", json!(1)),
            ("unitWeightOunces", json!(-0.5)),
            ("unitHeightInches", json!("1")),
            ("selectedOptions", json!([{ "dimensionId": "d" }])),
            ("selectedOptions", json!([["d", "o"]])),
            ("physicalFlags", json!(["flat"])),
            ("stackBehavior", json!("stacked")),
            ("source", json!("guess")),
            ("confidence", json!("certain")),
        ] {
            let mut bad = product("p");
            bad[key] = value;
            let data = json!({ "catalogItemId": "item-1", "partIndex": 0, "products": [bad] });
            assert!(part(&data).is_err(), "{key}");
        }
        assert!(identity("catalog.product-measures-item-1", 0, "item-1").is_err());
        assert!(identity("catalog.product-measures-item-1x", 1, "item-1").is_err());
    }
}
