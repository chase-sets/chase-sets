//! One listing's feed row, as `refreshGoogleShoppingFeedRowForListing` builds it
//! from its joined facts row. Pure: no reads, clock or environment.
use crate::js::{
    contains_word, encode_uri_component, normalize_token, string_to_number, to_fixed_2, to_number,
    trim, trim_to_null,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

pub const SHIPPING_POLICY_URL: &str = "https://chasesets.com/policies/shipping";
pub const RETURN_POLICY_URL: &str = "https://chasesets.com/policies/returns";
pub const RETURN_POLICY_LABEL: &str = "chase-sets-standard-returns";
const MARKETPLACE_CANONICAL_ORIGIN: &str = "https://marketplace.chasesets.com";

/// Where the incumbent would throw, or where this port refuses a shape whose
/// incumbent result depends on engine sort internals.
#[derive(Debug, PartialEq, Eq)]
pub enum RowError {
    /// A row that is not a named object, or a column of the wrong type.
    Facts,
    /// A JSONB string member that `JSON.parse` would reject (or that serde_json does).
    Json(&'static str),
    /// A null or variant-less product asset set, or a null variant.
    AssetSet,
    /// A reached image candidate whose URL is neither text nor nullish.
    ImageUrl,
    /// Detail variants whose comparator is not a consistent order, so the
    /// incumbent's result would depend on the engine's sort.
    AssetOrder,
    /// An image host the `url` crate rejects for IDNA. Node does not validate
    /// ASCII `xn--` labels, so the incumbent may accept it.
    ImageHost,
}

/// The joined facts row (`loadListingFacts`). JSONB columns stay opaque.
#[derive(Debug, Deserialize)]
pub struct Facts {
    pub listing_id: String,
    pub listing_slug: Option<String>,
    pub account_id: String,
    pub catalog_catalog_item_id: String,
    pub product_id: String,
    pub item_title: Option<String>,
    pub item_subtitle: Option<String>,
    #[serde(default)]
    pub selected_options: Value,
    pub product_summary: Option<String>,
    pub ship_from_code: Option<String>,
    pub price_amount: String,
    pub price_currency_code: Option<String>,
    pub listing_stream_version: i32,
    pub shipping_allowance_percentage_bps: i32,
    pub quantity_cap: i32,
    pub status: String,
    pub seller_listing_availability_status: Option<String>,
    pub seller_account_status: Option<String>,
    pub catalog_title: Option<String>,
    pub catalog_subtitle: Option<String>,
    pub catalog_description: Option<String>,
    #[serde(default)]
    pub image_urls: Value,
    #[serde(default)]
    pub product_asset_sets: Value,
    #[serde(default)]
    pub image_fallback: Value,
    #[serde(default)]
    pub product_schema: Value,
}

impl Facts {
    /// The derived decoder also accepts positional arrays; a row is a named object.
    pub fn from_row(row: Value) -> Result<Self, RowError> {
        if !row.is_object() {
            return Err(RowError::Facts);
        }
        serde_json::from_value(row).map_err(|_| RowError::Facts)
    }
}

#[derive(Debug, PartialEq)]
pub struct FeedRow {
    pub row_id: String,
    pub merchant_offer_id: String,
    pub external_seller_id: String,
    pub canonical_url: Option<String>,
    pub payload: Option<Map<String, Value>>,
    pub payload_hash: Option<String>,
    pub reasons: Vec<&'static str>,
    pub image_reasons: Vec<&'static str>,
}

impl FeedRow {
    /// The upsert's 21 binds in the incumbent's order. JSONB binds are serialized text.
    pub fn binds(&self, facts: &Facts) -> Vec<Value> {
        let status = |reasons: &[&str]| {
            if reasons.is_empty() {
                "eligible"
            } else {
                "excluded"
            }
        };
        vec![
            json!(self.row_id),
            json!(facts.listing_id),
            json!(facts.account_id),
            json!(facts.catalog_catalog_item_id),
            json!(facts.product_id),
            json!(self.merchant_offer_id),
            json!(self.external_seller_id),
            json!(self.canonical_url.as_deref().unwrap_or("")),
            json!(facts.price_amount),
            json!(facts.price_currency_code),
            json!(facts.listing_stream_version),
            json!(Value::Object(self.payload.clone().unwrap_or_default()).to_string()),
            json!(self.payload_hash),
            json!(status(&self.reasons)),
            json!(json!(self.reasons).to_string()),
            json!(status(&self.image_reasons)),
            json!(json!(self.image_reasons).to_string()),
            json!(SHIPPING_POLICY_URL),
            json!(RETURN_POLICY_URL),
            json!(RETURN_POLICY_LABEL),
            json!(if facts.status == "withdrawn" {
                "withdrawn"
            } else {
                "live"
            }),
        ]
    }
}

/// `indexing` is the worker's `CHASE_SETS_MARKETPLACE_INDEXING` decision.
pub fn build(facts: &Facts, indexing: bool) -> Result<FeedRow, RowError> {
    // Input assembly parses every JSONB member before any mapping, as the incumbent does.
    let names = dimension_names(&facts.product_schema)?;
    let options = selected_options(&facts.selected_options, &names)?;
    let asset_sets = array_value(Some(&facts.product_asset_sets), "product_asset_sets")?;
    let image_urls: Vec<String> = array_value(Some(&facts.image_urls), "image_urls")?
        .into_iter()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    let fallback = object_value(Some(&facts.image_fallback), "image_fallback")?;
    let form = object_value(Some(&facts.product_schema), "product_schema")?
        .and_then(|schema| string_value(schema.get("productForm")).map(str::to_owned))
        .filter(|form| {
            matches!(
                form.as_str(),
                "single" | "graded" | "sealed" | "lot" | "unknown"
            )
        });

    let slug = facts
        .listing_slug
        .as_deref()
        .map(trim)
        .filter(|s| !s.is_empty());
    let canonical_url = slug.map(|s| {
        format!(
            "{MARKETPLACE_CANONICAL_ORIGIN}/listings/{}",
            encode_uri_component(s)
        )
    });
    let crawlable = facts.status == "active" && slug.is_some() && indexing;

    // Product attributes.
    let base_title = trim_to_null(
        facts
            .catalog_title
            .as_deref()
            .or(facts.item_title.as_deref()),
    );
    let subtitle = trim_to_null(
        facts
            .catalog_subtitle
            .as_deref()
            .or(facts.item_subtitle.as_deref()),
    );
    let title = base_title.map(|t| subtitle.map_or_else(|| t.to_owned(), |s| format!("{t} {s}")));
    let description = trim_to_null(
        facts
            .catalog_description
            .as_deref()
            .or(facts.product_summary.as_deref()),
    )
    .or_else(|| trim_to_null(facts.product_summary.as_deref()));
    let candidates = image_candidates(&asset_sets, &image_urls, fallback)?;
    let image = select_image(&candidates)?;
    let (condition, condition_reason) = condition(&options, form.as_deref());
    let details = product_details(&options);
    let mut product = Vec::new();
    if title.is_none() {
        product.push("missing-title");
    }
    if description.is_none() {
        product.push("missing-description");
    }
    product.extend(&image.1);
    if condition.is_none() {
        product.push(condition_reason);
    }

    // Offer attributes.
    let price = positive_money(Some(&facts.price_amount));
    let currency = currency_code(facts.price_currency_code.as_deref());
    let mut offer = Vec::new();
    if facts.status != "active" {
        offer.push("listing-not-active");
    }
    if facts
        .seller_listing_availability_status
        .as_deref()
        .unwrap_or("available")
        != "available"
    {
        offer.push("seller-unavailable");
    }
    if facts
        .seller_account_status
        .as_deref()
        .is_some_and(|s| !s.is_empty() && s != "active")
    {
        offer.push("seller-not-active");
    }
    if facts.quantity_cap <= 0 {
        offer.push("sold-out");
    }
    let link = trim_to_null(canonical_url.as_deref()).map(str::to_owned);
    if link.is_none() {
        offer.push("missing-link");
    }
    if price.is_none() || currency.is_none() {
        offer.push("missing-price");
    }
    if !crawlable || link.is_none() {
        offer.push("not-crawlable");
    }
    let offer_id = format!("cs-listing-{}", facts.listing_id);
    let seller_id = format!("cs-account-{}", facts.account_id);

    // Policies. The return policy is the fixed public URL and label.
    let shipping_ready = trim_to_null(facts.ship_from_code.as_deref()).is_some();
    let shipping = shipping_ready.then(|| {
        let mut shipping = Map::new();
        shipping.insert("country".into(), json!("US"));
        shipping.insert("service".into(), json!("Standard shipping"));
        let allowance =
            shipping_allowance(&facts.price_amount, facts.shipping_allowance_percentage_bps);
        if let (Some(amount), Some(code)) = (positive_money(allowance.as_deref()), &currency) {
            shipping.insert(
                "price".into(),
                json!({ "amount": amount, "currencyCode": code }),
            );
        }
        shipping
    });
    let policy: &[&'static str] = if shipping.is_some() {
        &[]
    } else {
        &["missing-shipping-policy"]
    };

    let reasons = unique(
        product
            .into_iter()
            .chain(unique(offer))
            .chain(policy.iter().copied()),
    );
    let payload = match (&title, &description, &image.0, condition, &link, &price) {
        (Some(title), Some(description), Some(image), Some(condition), Some(link), Some(price))
            if reasons.is_empty() =>
        {
            let mut payload = Map::new();
            for (key, value) in [
                ("offerId", json!(offer_id)),
                ("title", json!(title)),
                ("description", json!(description)),
                ("link", json!(link)),
                ("imageLink", json!(image)),
                ("priceAmount", json!(price)),
                ("currencyCode", json!(currency.as_deref().unwrap_or(""))),
                ("availability", json!("in stock")),
                ("condition", json!(condition)),
                ("externalSellerId", json!(seller_id)),
                ("targetCountry", json!("US")),
                ("contentLanguage", json!("en")),
                ("feedLabel", json!("US")),
                ("identifierExists", json!(false)),
            ] {
                payload.insert(key.into(), value);
            }
            if !details.is_empty() {
                payload.insert("productDetails".into(), Value::Array(details));
            }
            if let Some(shipping) = shipping {
                payload.insert("shipping".into(), Value::Object(shipping));
            }
            payload.insert("returnPolicyLabel".into(), json!(RETURN_POLICY_LABEL));
            Some(payload)
        }
        _ => None,
    };
    let payload_hash = payload.as_ref().map(|payload| {
        let mut text = String::new();
        stable_json(&Value::Object(payload.clone()), &mut text);
        Sha256::digest(text.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    });
    Ok(FeedRow {
        row_id: format!("google-shopping:listing:{}", facts.listing_id),
        merchant_offer_id: offer_id,
        external_seller_id: seller_id,
        canonical_url,
        payload,
        payload_hash,
        reasons,
        image_reasons: image.1,
    })
}

fn unique(reasons: impl IntoIterator<Item = &'static str>) -> Vec<&'static str> {
    let mut out = Vec::new();
    for reason in reasons {
        if !out.contains(&reason) {
            out.push(reason);
        }
    }
    out
}

// `arrayValue` and `objectValue`: a JSONB string holding JSON is parsed again.
fn parsed(value: Option<&Value>, column: &'static str) -> Result<Option<Value>, RowError> {
    match value {
        Some(Value::String(text)) => serde_json::from_str(text)
            .map(Some)
            .map_err(|_| RowError::Json(column)),
        other => Ok(other.cloned()),
    }
}

fn array_value(value: Option<&Value>, column: &'static str) -> Result<Vec<Value>, RowError> {
    Ok(match parsed(value, column)? {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    })
}

fn object_value(
    value: Option<&Value>,
    column: &'static str,
) -> Result<Option<Map<String, Value>>, RowError> {
    Ok(match parsed(value, column)? {
        Some(Value::Object(map)) => Some(map),
        _ => None,
    })
}

/// `stringValue`: nonblank text, returned untrimmed.
fn string_value(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .filter(|s| !trim(s).is_empty())
}

fn dimension_names(schema: &Value) -> Result<HashMap<String, String>, RowError> {
    let mut names = HashMap::new();
    let Some(schema) = object_value(Some(schema), "product_schema")? else {
        return Ok(names);
    };
    let order = array_value(
        schema.get("canonicalDimensionOrder"),
        "canonicalDimensionOrder",
    )?;
    let dimensions = array_value(schema.get("dimensions"), "dimensions")?;
    // Later entries win, so the dimension list overrides the canonical order.
    for entry in order.iter().chain(&dimensions) {
        let Value::Object(record) = entry else {
            continue;
        };
        if let (Some(id), Some(name)) = (
            string_value(record.get("dimensionId")),
            string_value(record.get("dimensionName")),
        ) {
            names.insert(id.to_owned(), name.to_owned());
        }
    }
    Ok(names)
}

struct Selected {
    dimension_id: String,
    dimension_name: Option<String>,
    option_id: String,
    option_code: Option<String>,
    option_label: Option<String>,
}

fn selected_options(
    value: &Value,
    names: &HashMap<String, String>,
) -> Result<Vec<Selected>, RowError> {
    Ok(array_value(Some(value), "selected_options")?
        .iter()
        .filter_map(|entry| {
            let Value::Object(selection) = entry else {
                return None;
            };
            let dimension_id = string_value(selection.get("dimensionId"))?;
            let option_id = string_value(selection.get("optionId"))?;
            Some(Selected {
                dimension_id: dimension_id.into(),
                dimension_name: names.get(dimension_id).cloned(),
                option_id: option_id.into(),
                option_code: string_value(selection.get("optionCode")).map(Into::into),
                option_label: string_value(selection.get("optionLabel")).map(Into::into),
            })
        })
        .collect())
}

fn joined(parts: &[Option<&str>]) -> String {
    parts
        .iter()
        .flatten()
        .filter(|s| !s.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join(" ")
}

fn any_of(text: &str, words: &[&str]) -> bool {
    words.iter().any(|w| text.contains(w))
}

fn looks_like_condition(option: &Selected) -> bool {
    let dimension = normalize_token(&joined(&[
        Some(&option.dimension_id),
        option.dimension_name.as_deref(),
    ]));
    let text = normalize_token(&joined(&[
        Some(&option.option_id),
        option.option_code.as_deref(),
        option.option_label.as_deref(),
    ]));
    dimension.contains("condition")
        || contains_word(&text, "new")
        || any_of(
            &text,
            &[
                "sealed", "unopened", "pristine", "mint", "played", "poor", "damaged", "raw",
                "graded", "used",
            ],
        )
}

fn condition(options: &[Selected], form: Option<&str>) -> (Option<&'static str>, &'static str) {
    let Some(option) = options.iter().find(|o| looks_like_condition(o)) else {
        let sealed = form == Some("sealed");
        return (sealed.then_some("new"), "missing-condition");
    };
    let text = normalize_token(&joined(&[
        option.option_code.as_deref(),
        option.option_label.as_deref(),
        Some(&option.option_id),
    ]));
    if contains_word(&text, "new") || any_of(&text, &["sealed", "unopened"]) {
        return (Some("new"), "missing-condition");
    }
    if any_of(
        &text,
        &[
            "pristine",
            "mint",
            "excellent",
            "good",
            "played",
            "poor",
            "damaged",
            "raw",
            "graded",
            "used",
        ],
    ) {
        return (Some("used"), "missing-condition");
    }
    (None, "ambiguous-condition")
}

fn product_details(options: &[Selected]) -> Vec<Value> {
    options
        .iter()
        .filter_map(|o| {
            let name = trim_to_null(o.dimension_name.as_deref())
                .or_else(|| trim_to_null(Some(&o.dimension_id)))?;
            let value = trim_to_null(o.option_label.as_deref())
                .or_else(|| trim_to_null(o.option_code.as_deref()))
                .or_else(|| trim_to_null(Some(&o.option_id)))?;
            Some(json!({
                "sectionName": "Product options",
                "attributeName": name,
                "attributeValue": value,
            }))
        })
        .collect()
}

#[derive(Clone, Copy, PartialEq)]
enum Source {
    ProductAsset,
    ImageUrl,
    Fallback { permanent: bool },
}

struct Candidate {
    /// The raw URL member; `None` is undefined.
    url: Option<Value>,
    width: Option<Value>,
    height: Option<Value>,
    source: Source,
}

fn image_candidates(
    asset_sets: &[Value],
    image_urls: &[String],
    fallback: Option<Map<String, Value>>,
) -> Result<Vec<Candidate>, RowError> {
    let mut candidates = Vec::new();
    for set in asset_sets {
        // `assetSet.variants.filter(...)` throws unless variants is an array.
        let Some(Value::Array(variants)) = set.as_object().and_then(|set| set.get("variants"))
        else {
            return Err(RowError::AssetSet);
        };
        let mut detail = Vec::new();
        for variant in variants {
            match variant {
                Value::Null => return Err(RowError::AssetSet),
                Value::Object(v)
                    if v.get("role").and_then(Value::as_str) == Some("catalog-detail") =>
                {
                    let width = to_number(v.get("width"));
                    let density = match v.get("density") {
                        None | Some(Value::Null) => 0.0,
                        other => to_number(other),
                    };
                    detail.push((width, density, v));
                }
                _ => {}
            }
        }
        let keys: Vec<_> = detail.iter().map(|(w, d, _)| (*w, *d)).collect();
        if !consistent(&keys) {
            return Err(RowError::AssetOrder);
        }
        // A consistent comparator has one stable result, which V8 also produces.
        detail.sort_by(|a, b| compare((a.0, a.1), (b.0, b.1)));
        for (_, _, v) in detail {
            candidates.push(Candidate {
                url: v.get("publicUrl").cloned(),
                width: v.get("width").cloned(),
                height: v.get("height").cloned(),
                source: Source::ProductAsset,
            });
        }
    }
    for url in image_urls {
        candidates.push(Candidate {
            url: Some(json!(url)),
            width: None,
            height: None,
            source: Source::ImageUrl,
        });
    }
    if let Some(fallback) = fallback {
        candidates.push(Candidate {
            url: fallback.get("url").cloned(),
            width: Some(Value::Null),
            height: Some(Value::Null),
            source: Source::Fallback {
                permanent: fallback.get("usage").and_then(Value::as_str) == Some("permanent"),
            },
        });
    }
    Ok(candidates)
}

/// The first valid candidate's trimmed URL, or the first candidate's reasons.
/// Candidates after a valid one are never validated, as in the incumbent.
fn select_image(candidates: &[Candidate]) -> Result<(Option<String>, Vec<&'static str>), RowError> {
    let mut first = None;
    for candidate in candidates {
        let (url, reasons) = validate(candidate)?;
        if reasons.is_empty() {
            return Ok((url, reasons));
        }
        first.get_or_insert(reasons);
    }
    Ok((None, first.unwrap_or_else(|| vec!["missing-image"])))
}

fn validate(candidate: &Candidate) -> Result<(Option<String>, Vec<&'static str>), RowError> {
    let url = match &candidate.url {
        None | Some(Value::Null) => "",
        Some(Value::String(url)) => trim(url),
        Some(_) => return Err(RowError::ImageUrl),
    };
    if url.is_empty() {
        return Ok((None, vec!["missing-image"]));
    }
    let mut reasons = Vec::new();
    if matches!(candidate.source, Source::Fallback { permanent: false }) {
        reasons.push("fallback-image-not-approved");
    }
    let parsed = match url::Url::parse(url) {
        Ok(parsed) => parsed,
        Err(url::ParseError::IdnaError) => return Err(RowError::ImageHost),
        Err(_) => {
            reasons.push("invalid-image-url");
            return Ok((None, unique(reasons)));
        }
    };
    if parsed.scheme() != "https" {
        reasons.push("image-not-public");
    }
    if local_or_non_production(parsed.host_str().unwrap_or("")) {
        reasons.push("image-not-public");
    }
    // `width !== null && width < 100`; undefined compares as NaN.
    let small = |v: &Option<Value>| match v {
        None | Some(Value::Null) => false,
        Some(v) => to_number(Some(v)) < 100.0,
    };
    if small(&candidate.width) || small(&candidate.height) {
        reasons.push("image-too-small");
    }
    Ok((Some(url.to_owned()), unique(reasons)))
}

/// `(right.width - left.width) || (right.density ?? 0) - (left.density ?? 0)`,
/// where `sort` reads a NaN result as zero.
fn compare(left: (f64, f64), right: (f64, f64)) -> std::cmp::Ordering {
    let width = right.0 - left.0;
    let value = if width != 0.0 && !width.is_nan() {
        width
    } else {
        right.1 - left.1
    };
    value.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
}

/// Whether `compare` is a strict weak order over these keys: antisymmetric,
/// transitive, and with transitive equivalence. Finite keys always are.
fn consistent(keys: &[(f64, f64)]) -> bool {
    use std::cmp::Ordering::{Equal, Less};
    if keys.iter().all(|(w, d)| w.is_finite() && d.is_finite()) {
        return true;
    }
    // Checking every triple stays cheap at real variant counts.
    if keys.len() > 32 {
        return false;
    }
    keys.iter().all(|&a| {
        keys.iter().all(|&b| {
            compare(a, b) == compare(b, a).reverse()
                && keys.iter().all(|&c| {
                    let (ab, bc, ac) = (compare(a, b), compare(b, c), compare(a, c));
                    !(ab == Less && bc == Less && ac != Less)
                        && !(ab == Equal && bc == Equal && ac != Equal)
                })
        })
    })
}

fn local_or_non_production(host: &str) -> bool {
    host == "localhost"
        || host == "127.0.0.1"
        || host.ends_with(".local")
        || host.contains("staging.chasesets.com")
}

fn positive_money(value: Option<&str>) -> Option<String> {
    let value = value.filter(|v| !trim(v).is_empty())?;
    let amount = string_to_number(value);
    (amount.is_finite() && amount > 0.0).then(|| to_fixed_2(amount))
}

fn currency_code(value: Option<&str>) -> Option<String> {
    let code = trim_to_null(value)?.to_uppercase();
    (code.len() == 3 && code.bytes().all(|b| b.is_ascii_uppercase())).then_some(code)
}

fn shipping_allowance(price: &str, bps: i32) -> Option<String> {
    let price = string_to_number(price);
    if !price.is_finite() || price <= 0.0 {
        return None;
    }
    Some(to_fixed_2(f64::max(
        0.0,
        (price * f64::from(bps)) / 10_000.0,
    )))
}

// The incumbent's `stableJsonStringify`: keys in `localeCompare` order. Every
// payload key is distinct ASCII letters, where that order is case-insensitive.
fn stable_json(value: &Value, out: &mut String) {
    match value {
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                stable_json(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<_> = map.keys().collect();
            keys.sort_by_key(|k| k.to_ascii_lowercase());
            out.push('{');
            for (i, key) in keys.into_iter().enumerate() {
                debug_assert!(key.bytes().all(|b| b.is_ascii_alphabetic()));
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(key.clone()).to_string());
                out.push(':');
                stable_json(&map[key], out);
            }
            out.push('}');
        }
        other => out.push_str(&other.to_string()),
    }
}
