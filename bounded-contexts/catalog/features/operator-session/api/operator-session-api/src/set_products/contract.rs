//! What the extension sends of the products of a set: `parseSealedAnswer` of `answer-contract.ts`, with the
//! products of `sealed-products/contract.ts` and the cards of `card-products/contract.ts`. Nothing that
//! does not fit is stored or repeated to anybody.

use crate::set_names::contract::is_millisecond;
use chase_sets_catalog_scope_sync_batch_runner::postgres::{
    Detail,
    products::{Open, Stored},
};
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use unicode_properties::{GeneralCategory, GeneralCategoryGroup, UnicodeGeneralCategory};

/// How large a part may be, and an end, in bytes.
pub const LARGEST_PART: usize = 2 * 1024 * 1024;
pub const LARGEST_END: usize = 36_000;
const MOST_PARTS: usize = 500;
const MOST_IN_ALL: i32 = 12_000;
const MOST_SEALED: usize = 24;
const MOST_CARDS: usize = 500;
const MOST_SKUS: usize = 250;
const LONGEST: usize = 256;

/// The product lines whose sealed products are kept, by TCGplayer's number and name.
pub const SEALED_LINES: [(i32, &str); 3] = [
    (1, "Magic: The Gathering"),
    (3, "Pokemon"),
    (71, "Disney Lorcana"),
];

pub const CODES: [&str; 4] = [
    "provider-request-failed",
    "provider-response-unqualified",
    "provider-collection-incomplete",
    "extension-unavailable",
];
pub const ENDPOINTS: [&str; 9] = [
    "http-not-success",
    "non-json",
    "body-cap-exceeded",
    "timeout",
    "network-error",
    "invalid-response",
    "unavailable",
    "refused",
    "invalid-product-line-id",
];
/// The code that may say where a page was another than expected.
const UNQUALIFIED: &str = "provider-response-unqualified";

pub const STAGES: [&str; 5] = [
    "search",
    "detail",
    "search-match",
    "detail-identity",
    "post",
];
pub const KINDS: [&str; 7] = [
    "missing", "null", "string", "number", "boolean", "array", "object",
];
pub const ISSUES: [&str; 11] = [
    "invalid_type",
    "too_big",
    "too_small",
    "invalid_format",
    "not_multiple_of",
    "unrecognized_keys",
    "invalid_union",
    "invalid_key",
    "invalid_element",
    "invalid_value",
    "custom",
];
const MOST_ISSUES: usize = 8;
const UNLISTED: &str = "unlisted";
const SUMMARY: &str = "results[].results[]";
pub const SEARCH: [&str; 16] = [
    "$",
    "errors",
    "errors[]",
    "results",
    "results[]",
    "results[].results",
    SUMMARY,
    "results[].aggregations",
    "results[].aggregations.productTypeName",
    "results[].aggregations.productTypeName[]",
    "results[].aggregations.productTypeName[].value",
    "results[].aggregations.productTypeName[].count",
    "results[].aggregations.productTypeName[].urlValue",
    "results[].aggregations.productTypeName[].isActive",
    "results[].totalResults",
    "results[].resultId",
];
pub const OF_SUMMARY: [&str; 16] = [
    "productId",
    "productName",
    "productLineId",
    "productLineName",
    "productTypeId",
    "setId",
    "setName",
    "setUrlName",
    "rarityName",
    "sealed",
    "productStatusId",
    "customAttributes",
    "customAttributes.number",
    "customAttributes.releaseDate",
    "customAttributes.cardType",
    "customAttributes.cardType[]",
];
/// Of a product, whether it is looked at alone or in a list.
pub const DETAIL: [&str; 32] = [
    "productTypeName",
    "rarityName",
    "sealed",
    "productName",
    "setId",
    "setCode",
    "productId",
    "setName",
    "productLineId",
    "productStatusId",
    "productLineName",
    "customAttributes",
    "customAttributes.number",
    "customAttributes.releaseDate",
    "customAttributes.cardType",
    "customAttributes.cardType[]",
    "customAttributes.detailNote",
    "customAttributes.barcode",
    "customAttributes.gtin",
    "customAttributes.upc",
    "customAttributes.packCount",
    "barcode",
    "gtin",
    "upc",
    "formattedAttributes",
    "formattedAttributes.Artist",
    "skus",
    "skus[]",
    "skus[].sku",
    "skus[].condition",
    "skus[].variant",
    "skus[].language",
];
const IDENTITY: [&str; 4] = ["productLineId", "productLineName", "setId", "setName"];
const POST: [&str; 5] = [
    "$",
    "contractVersion",
    "observedAt",
    "products",
    "products[]",
];

/// What the extension says.
#[derive(Debug, Clone, PartialEq)]
pub enum Said {
    Part(Part),
    End(End),
    /// Why there is nothing, as it is told and as it is kept.
    Nothing(&'static str, Detail),
}

/// A part of a set's products, all of one set.
#[derive(Debug, Clone, PartialEq)]
pub struct Part {
    pub index: i32,
    pub products: Vec<i32>,
    /// As it is kept: each number is whole.
    pub post: Value,
    set: Set,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Set {
    line: i32,
    /// None for cards, whose line has a number only.
    line_name: Option<String>,
    id: i32,
    name: String,
}

/// What names all parts there are.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct End {
    digests: Vec<String>,
    pub count: i32,
    pub is_empty: bool,
}

pub fn said(value: &Value, part: Option<&str>) -> Option<Said> {
    match part {
        Some(part) => {
            let index = index(part)?;
            let (set, products, post) = sealed(value).or_else(|| cards(value))?;
            Some(Said::Part(Part {
                index,
                products,
                post,
                set,
            }))
        }
        None => end(value).map(Said::End).or_else(|| nothing(value)),
    }
}

/// A number below the most there may be, as JavaScript writes one.
fn index(part: &str) -> Option<i32> {
    let is_digits = (1..=3).contains(&part.len()) && part.bytes().all(|one| one.is_ascii_digit());
    let is_written_so = is_digits && (part == "0" || !part.starts_with('0'));
    let index = part.parse().ok().filter(|_| is_written_so)?;
    usize::try_from(index)
        .is_ok_and(|index| index < MOST_PARTS)
        .then_some(index)
}

impl Part {
    /// `answersScope`: it holds what the request asks for, all of it of that set.
    pub fn answers(&self, open: &Open) -> bool {
        let Set {
            line,
            line_name,
            id,
            name,
        } = &self.set;
        let is_wanted = match (open.cards_line(), line_name) {
            (Some(cards), None) => i64::from(cards) == i64::from(*line),
            (None, Some(name)) => SEALED_LINES.contains(&(*line, name.as_str())),
            _ => false,
        };
        is_wanted
            && open.of("productLineId") == Some(line.to_string().as_str())
            && open.of("setId") == Some(id.to_string().as_str())
            && open.of("setName") == Some(name)
    }
}

impl End {
    /// It names these parts and no other, which were all seen at the same time.
    pub fn names(&self, parts: &[Stored]) -> bool {
        let count: i64 = parts.iter().map(|part| i64::from(part.products)).sum();
        parts.len() == self.digests.len()
            && count == i64::from(self.count)
            && parts.iter().zip(0..).all(|(part, place)| {
                part.index == place && part.observed_at == parts[0].observed_at
            })
            && parts
                .iter()
                .zip(&self.digests)
                .all(|(part, digest)| part.digest == *digest)
    }
}

fn end(value: &Value) -> Option<End> {
    let members = ["kind", "partDigests", "productCount", "verifiedEmpty"];
    let sent = object(value, &members, &[])?;
    if sent["kind"] != "complete" {
        return None;
    }
    let digests = sent["partDigests"].as_array()?;
    let is_digest = |digest: &str| {
        digest.len() == 64
            && digest
                .bytes()
                .all(|one| matches!(one, b'0'..=b'9' | b'a'..=b'f'))
    };
    let digests = digests.iter().map(|digest| {
        let digest = digest.as_str().filter(|digest| is_digest(digest))?;
        Some(digest.to_owned())
    });
    let digests: Vec<String> = digests.collect::<Option<_>>()?;
    let count = whole(&sent["productCount"], 0..=MOST_IN_ALL)?;
    let is_empty = sent["verifiedEmpty"].as_bool()?;
    let fits = match digests.len() {
        0 => count == 0 && is_empty,
        parts => usize::try_from(count).is_ok_and(|count| count >= parts) && !is_empty,
    };
    (fits && digests.len() <= MOST_PARTS).then_some(End {
        digests,
        count,
        is_empty,
    })
}

fn nothing(value: &Value) -> Option<Said> {
    let sent = object(value, &["kind", "code", "endpointCode"], &["responseShape"])?;
    if sent["kind"] != "failure" {
        return None;
    }
    let code = one_of(&CODES, &sent["code"])?;
    let endpoint = match &sent["endpointCode"] {
        Value::Null => None,
        endpoint => Some(one_of(&ENDPOINTS, endpoint)?),
    };
    let shape = match sent.get("responseShape") {
        Some(shape) => Some(issues(shape).filter(|_| code == UNQUALIFIED)?),
        None => None,
    };
    Some(Said::Nothing(code, Detail { endpoint, shape }))
}

fn issues(value: &Value) -> Option<Value> {
    let sent = value.as_array()?;
    if !(1..=MOST_ISSUES).contains(&sent.len()) {
        return None;
    }
    let issue = |one: &Value| {
        let sent = object(one, &["stage", "path", "issue", "received"], &[])?;
        let stage = one_of(&STAGES, &sent["stage"])?;
        let path = sent["path"].as_str()?;
        is_path(stage, path).then_some(json!({
            "stage": stage,
            "path": path,
            "issue": one_of(&ISSUES, &sent["issue"])?,
            "received": one_of(&KINDS, &sent["received"])?,
        }))
    };
    sent.iter().map(issue).collect()
}

/// `isSealedShapePath`
pub fn is_path(stage: &str, path: &str) -> bool {
    let of_product = |path: &str| DETAIL.contains(&path);
    fn of_summary(path: &str) -> Option<&str> {
        path.strip_prefix(SUMMARY)?.strip_prefix('.')
    }
    path == UNLISTED
        || match stage {
            "search" => {
                SEARCH.contains(&path)
                    || of_summary(path).is_some_and(|path| OF_SUMMARY.contains(&path))
            }
            "detail" => path == "$" || of_product(path),
            "search-match" => {
                path == SUMMARY || of_summary(path).is_some_and(|path| IDENTITY.contains(&path))
            }
            "detail-identity" => path == "productId" || IDENTITY.contains(&path),
            _ => POST.contains(&path) || path.strip_prefix("products[].").is_some_and(of_product),
        }
}

type Products = (Set, Vec<i32>, Value);

fn sealed(value: &Value) -> Option<Products> {
    let members = ["contractVersion", "observedAt", "products"];
    let sent = object(value, &members, &[])?;
    let observed_at = seen(sent)?;
    let products = some(&sent["products"], MOST_SEALED)?;
    let products = products.iter().map(product);
    let products: Vec<(Set, i32, Value)> = products.collect::<Option<_>>()?;
    let set = products.first()?.0.clone();
    if products.iter().any(|(of, ..)| *of != set) {
        return None;
    }
    let (ids, products) = split(products.into_iter().map(|(_, id, product)| (id, product)))?;
    let post = json!({ "contractVersion": 1, "observedAt": observed_at, "products": products });
    Some((set, ids, post))
}

fn cards(value: &Value) -> Option<Products> {
    let members = [
        "contractVersion",
        "kind",
        "observedAt",
        "productLineId",
        "setId",
        "setName",
        "products",
    ];
    let sent = object(value, &members, &[])?;
    let observed_at = seen(sent)?;
    if sent["kind"] != "card-products" {
        return None;
    }
    let set = Set {
        line: id(&sent["productLineId"])?,
        line_name: None,
        id: id(&sent["setId"])?,
        name: label(&sent["setName"])?.to_owned(),
    };
    let card = |value: &Value| {
        let needed = ["productId", "productName"];
        let sent = object(value, &needed, &["number", "rarityName"])?;
        let number = id(&sent["productId"])?;
        let texts = ["productName", "number", "rarityName"];
        let mut card = labels(sent, &texts)?;
        card.insert("productId".into(), number.into());
        Some((number, Value::Object(card)))
    };
    let products = some(&sent["products"], MOST_CARDS)?.iter().map(card);
    let products: Vec<(i32, Value)> = products.collect::<Option<_>>()?;
    let (ids, products) = split(products.into_iter())?;
    let post = json!({
        "contractVersion": 1,
        "kind": "card-products",
        "observedAt": observed_at,
        "productLineId": set.line,
        "setId": set.id,
        "setName": set.name,
        "products": products,
    });
    Some((set, ids, post))
}

/// The time of an answer of the one version there is.
fn seen(sent: &Map<String, Value>) -> Option<&str> {
    if sent["contractVersion"].as_f64() != Some(1.0) {
        return None;
    }
    let at = sent["observedAt"].as_str()?;
    // The first year of this calendar is as long as another one that 400 divides.
    let is_first = |rest: &str| is_millisecond(&format!("2000{rest}"));
    (is_millisecond(at) || at.strip_prefix("0000").is_some_and(is_first)).then_some(at)
}

/// The ids, each of which there is once, and what has them.
fn split(products: impl Iterator<Item = (i32, Value)>) -> Option<(Vec<i32>, Vec<Value>)> {
    let (ids, products): (Vec<i32>, Vec<Value>) = products.unzip();
    are_distinct(&ids).then_some((ids, products))
}

fn are_distinct(ids: &[i32]) -> bool {
    ids.iter().collect::<HashSet<_>>().len() == ids.len()
}

fn product(value: &Value) -> Option<(Set, i32, Value)> {
    let needed = [
        "productTypeName",
        "sealed",
        "productName",
        "setId",
        "setCode",
        "productId",
        "setName",
        "productLineId",
        "productStatusId",
        "productLineName",
        "customAttributes",
        "skus",
    ];
    let codes = ["barcode", "gtin", "upc"];
    let maybe = [
        "rarityName",
        "barcode",
        "gtin",
        "upc",
        "formattedAttributes",
    ];
    let sent = object(value, &needed, &maybe)?;
    if sent["sealed"] != true {
        return None;
    }
    let texts = [
        "productTypeName",
        "rarityName",
        "productName",
        "setCode",
        "setName",
        "productLineName",
    ];
    let mut product = labels(sent, &texts)?;
    product.append(&mut digits(sent, &codes)?);
    product.insert("sealed".into(), true.into());
    for member in ["setId", "productId", "productLineId", "productStatusId"] {
        product.insert(member.into(), id(&sent[member])?.into());
    }
    let own = attributes(&sent["customAttributes"])?;
    product.insert("customAttributes".into(), own);
    if let Some(of) = sent.get("formattedAttributes") {
        let of = labels(object(of, &[], &["Artist"])?, &["Artist"])?;
        product.insert("formattedAttributes".into(), of.into());
    }
    let skus = some(&sent["skus"], MOST_SKUS)?.iter().map(sku);
    let (_, skus) = split(skus.collect::<Option<Vec<_>>>()?.into_iter())?;
    product.insert("skus".into(), skus.into());
    let number = id(&sent["productId"])?;
    let set = Set {
        line: id(&sent["productLineId"])?,
        line_name: Some(label(&sent["productLineName"])?.to_owned()),
        id: id(&sent["setId"])?,
        name: label(&sent["setName"])?.to_owned(),
    };
    Some((set, number, product.into()))
}

fn attributes(value: &Value) -> Option<Value> {
    let texts = ["number", "releaseDate", "detailNote"];
    let codes = ["barcode", "gtin", "upc"];
    let maybe = [
        "number",
        "releaseDate",
        "detailNote",
        "barcode",
        "gtin",
        "upc",
        "cardType",
        "packCount",
    ];
    let sent = object(value, &[], &maybe)?;
    let mut own = labels(sent, &texts)?;
    own.append(&mut digits(sent, &codes)?);
    if let Some(types) = sent.get("cardType") {
        let types = some(types, LONGEST)?.iter().map(label);
        own.insert("cardType".into(), json!(types.collect::<Option<Vec<_>>>()?));
    }
    if let Some(count) = sent.get("packCount") {
        let count = match count.as_str() {
            Some(text) => {
                let is_short = text.len() <= 10 && is_digits(text);
                let count: i64 = text.parse().ok().filter(|_| is_short)?;
                (1..=i64::from(i32::MAX))
                    .contains(&count)
                    .then(|| text.into())?
            }
            None => id(count)?.into(),
        };
        own.insert("packCount".into(), count);
    }
    Some(own.into())
}

fn sku(value: &Value) -> Option<(i32, Value)> {
    let texts = ["condition", "variant", "language"];
    let sent = object(value, &["sku", "condition", "variant", "language"], &[])?;
    let number = id(&sent["sku"])?;
    let mut sku = labels(sent, &texts)?;
    sku.insert("sku".into(), number.into());
    Some((number, sku.into()))
}

/// An object with all of the first members, any of the others, and no more.
fn object<'a>(value: &'a Value, needed: &[&str], maybe: &[&str]) -> Option<&'a Map<String, Value>> {
    let sent = value.as_object()?;
    let has_all = needed.iter().all(|member| sent.contains_key(*member));
    let is_known = |member: &String| {
        let mut known = needed.iter().chain(maybe);
        known.any(|known| known == member)
    };
    (has_all && sent.keys().all(is_known)).then_some(sent)
}

/// At least one, and at most so many.
fn some(value: &Value, most: usize) -> Option<&Vec<Value>> {
    let all = value.as_array()?;
    (1..=most).contains(&all.len()).then_some(all)
}

fn one_of(known: &[&'static str], value: &Value) -> Option<&'static str> {
    let text = value.as_str()?;
    known.iter().copied().find(|one| *one == text)
}

/// A number JavaScript holds as a whole one, however it was written.
fn whole(value: &Value, within: std::ops::RangeInclusive<i32>) -> Option<i32> {
    let number = value.as_f64()?;
    let range = f64::from(*within.start())..=f64::from(*within.end());
    (number.fract() == 0.0 && range.contains(&number)).then_some(number as i32)
}

fn id(value: &Value) -> Option<i32> {
    whole(value, 1..=i32::MAX)
}

/// Those of the members that are there, each a label.
fn labels(sent: &Map<String, Value>, members: &[&str]) -> Option<Map<String, Value>> {
    texts(sent, members, label)
}

fn digits(sent: &Map<String, Value>, members: &[&str]) -> Option<Map<String, Value>> {
    texts(sent, members, |value| {
        let text = value.as_str()?;
        (text.len() <= LONGEST && is_digits(text)).then_some(text)
    })
}

fn texts<'a>(
    sent: &'a Map<String, Value>,
    members: &[&str],
    read: impl Fn(&'a Value) -> Option<&'a str>,
) -> Option<Map<String, Value>> {
    let there = members
        .iter()
        .filter_map(|member| Some((*member, sent.get(*member)?)));
    there
        .map(|(member, value)| Some((member.to_owned(), read(value)?.into())))
        .collect()
}

fn is_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|one| one.is_ascii_digit())
}

/// `providerLabel`: a short line of text that is nobody's key.
fn label(value: &Value) -> Option<&str> {
    let text = value.as_str()?;
    let is_shown = |one: char| {
        one.general_category_group() != GeneralCategoryGroup::Other
            && !matches!(
                one.general_category(),
                GeneralCategory::LineSeparator | GeneralCategory::ParagraphSeparator
            )
    };
    let length = text.encode_utf16().take(LONGEST + 1).count();
    let fits = (1..=LONGEST).contains(&length) && text.chars().all(is_shown) && !is_secret(text);
    fits.then_some(text)
}

/// `/(?:TCGAuthTicket\s*=|\bBearer\s|\bCookie\s*:)/i`, of a text whose only spaces are separators.
fn is_secret(text: &str) -> bool {
    let text = text.to_ascii_lowercase();
    let is_word = |one: char| one.is_ascii_alphanumeric() || one == '_';
    let after = |word: &str, is_apart: bool, follows: fn(&str) -> bool| {
        text.match_indices(word).any(|(at, _)| {
            let begins = !is_apart || !text[..at].ends_with(is_word);
            begins && follows(&text[at + word.len()..])
        })
    };
    after("tcgauthticket", false, |rest| {
        rest.trim_start().starts_with('=')
    }) || after("bearer", true, |rest| rest.starts_with(char::is_whitespace))
        || after("cookie", true, |rest| rest.trim_start().starts_with(':'))
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-12-31T23:59:59.000Z";

    fn product(id: i32) -> Value {
        json!({
            "productTypeName": "Sealed Products",
            "sealed": true,
            "productName": "Booster Box",
            "setId": 7,
            "setCode": "ABC",
            "productId": id,
            "setName": "A Set",
            "productLineId": 1,
            "productStatusId": 1,
            "productLineName": "Magic: The Gathering",
            "customAttributes": {},
            "skus": [{ "sku": 1, "condition": "Unopened", "variant": "Normal", "language": "English" }],
        })
    }

    fn sealed(products: Vec<Value>) -> Value {
        json!({ "contractVersion": 1, "observedAt": AT, "products": products })
    }

    fn cards(products: Vec<Value>) -> Value {
        json!({
            "contractVersion": 1,
            "kind": "card-products",
            "observedAt": AT,
            "productLineId": 2,
            "setId": 7,
            "setName": "A Set",
            "products": products,
        })
    }

    fn fits(value: &Value) -> bool {
        said(value, Some("0")).is_some()
    }

    #[test]
    fn a_part_has_a_number_as_javascript_writes_it() {
        let of = |part| said(&sealed(vec![product(1)]), Some(part)).is_some();
        for part in ["0", "9", "10", "499"] {
            assert!(of(part), "{part}");
        }
        for part in [
            "", "00", "01", "500", "1000", "-1", "+1", "1.0", " 1", "1, 1",
        ] {
            assert!(!of(part), "{part}");
        }
    }

    #[test]
    fn a_product_has_what_it_needs_and_nothing_unknown() {
        assert!(fits(&sealed(vec![product(1), product(2)])));
        assert!(!fits(&sealed(vec![])));
        assert!(!fits(&sealed(vec![product(1), product(1)])));
        assert!(!fits(&sealed((1..=25).map(product).collect())));
        for member in product(1).as_object().unwrap().keys() {
            let mut less = product(1);
            less.as_object_mut().unwrap().remove(member);
            assert!(!fits(&sealed(vec![less])), "{member}");
        }
        for (member, value, expected) in [
            ("price", json!(1), false),
            ("sealed", json!(false), false),
            ("rarityName", json!("Rare"), true),
            ("rarityName", Value::Null, false),
            ("barcode", json!("0123"), true),
            ("barcode", json!("12a"), false),
            ("barcode", json!(""), false),
            ("formattedAttributes", json!({}), true),
            ("formattedAttributes", json!({ "Artist": "A" }), true),
            ("formattedAttributes", json!({ "Other": "A" }), false),
            ("customAttributes", json!({ "packCount": 36 }), true),
            ("customAttributes", json!({ "packCount": "0036" }), true),
            ("customAttributes", json!({ "packCount": "0" }), false),
            (
                "customAttributes",
                json!({ "packCount": "2147483648" }),
                false,
            ),
            (
                "customAttributes",
                json!({ "packCount": "00000000001" }),
                false,
            ),
            ("customAttributes", json!({ "cardType": ["A"] }), true),
            ("customAttributes", json!({ "cardType": [] }), false),
            ("customAttributes", json!({ "Number": "A" }), false),
            ("skus", json!([]), false),
            ("setId", json!(7.0), true),
            ("setId", json!("7"), false),
            ("productStatusId", json!(2_147_483_648_i64), false),
        ] {
            let mut one = product(1);
            one[member] = value.clone();
            assert_eq!(fits(&sealed(vec![one])), expected, "{member} {value}");
        }
    }

    #[test]
    fn all_products_of_a_part_are_of_one_set() {
        for member in ["setId", "setName", "productLineId", "productLineName"] {
            let mut other = product(2);
            other[member] = match other[member].is_number() {
                true => json!(9),
                false => json!("Other"),
            };
            assert!(!fits(&sealed(vec![product(1), other])), "{member}");
        }
    }

    #[test]
    fn a_card_is_named_only() {
        let card = json!({ "productId": 1.0, "productName": "A", "number": "A-1" });
        let Some(Said::Part(part)) = said(&cards(vec![card.clone()]), Some("3")) else {
            panic!("it fits");
        };
        assert_eq!((part.index, part.products), (3, vec![1]));
        assert!(part.post["products"][0]["productId"].is_i64());
        let mut more = card.clone();
        more["price"] = json!(1);
        assert!(!fits(&cards(vec![more])));
        assert!(!fits(&cards(vec![card.clone(), card])));
        let many = |count| {
            let card = |id: i32| json!({ "productId": id, "productName": "A" });
            fits(&cards((1..=count).map(card).collect()))
        };
        assert!(many(500));
        assert!(!many(501));
    }

    #[test]
    fn a_label_is_a_short_line_that_is_nobodys_key() {
        for (text, expected) in [
            ("A\u{a0}B", true),
            ("", false),
            ("A\nB", false),
            ("A\u{200b}B", false),
            ("A\u{2028}B", false),
            ("A\u{e000}B", false),
            ("A\u{378}B", false),
            ("TcgAuthTicket =", false),
            ("myTCGAuthTicket=", false),
            ("TCGAuthTicket", true),
            ("Bearer of Gifts", false),
            ("Bearer", true),
            ("Forebearer of", true),
            ("The Bearer, A", true),
            ("Cookie : A", false),
            ("Cookies: A", true),
            ("\u{e9}Cookie:", false),
        ] {
            assert_eq!(label(&json!(text)).is_some(), expected, "{text:?}");
        }
        assert!(label(&json!("\u{1f0a1}".repeat(128))).is_some());
        assert!(label(&json!("\u{1f0a1}".repeat(129))).is_none());
    }

    #[test]
    fn an_end_names_parts_or_says_that_there_are_none() {
        let digest = "0a".repeat(32);
        let end = |digests: &[&str], count: i64, is_empty: bool| {
            let sent = json!({
                "kind": "complete",
                "partDigests": digests,
                "productCount": count,
                "verifiedEmpty": is_empty,
            });
            said(&sent, None).is_some()
        };
        assert!(end(&[], 0, true));
        assert!(!end(&[], 0, false));
        assert!(!end(&[], 1, true));
        assert!(end(&[&digest], 1, false));
        assert!(end(&[&digest], 12_000, false));
        assert!(!end(&[&digest], 12_001, false));
        assert!(!end(&[&digest], 0, false));
        assert!(!end(&[&digest], 1, true));
        assert!(!end(&[&digest.to_uppercase()], 1, false));
        assert!(!end(&[&digest[1..]], 1, false));
    }

    #[test]
    fn a_failure_is_one_of_the_known_ones() {
        let issue = |stage: &str, path: &str| json!([{ "stage": stage, "path": path, "issue": "custom", "received": "null" }]);
        let of = |code: &str, endpoint: Value, shape: Option<Value>| {
            let mut sent = json!({ "kind": "failure", "code": code, "endpointCode": endpoint });
            if let Some(shape) = shape {
                sent["responseShape"] = shape;
            }
            said(&sent, None).is_some()
        };
        for code in CODES {
            assert!(of(code, Value::Null, None), "{code}");
            let shaped = of(code, Value::Null, Some(issue("search", "$")));
            assert_eq!(shaped, code == UNQUALIFIED, "{code}");
        }
        assert!(!of("extension-request-stale", Value::Null, None));
        assert!(of(CODES[0], json!("timeout"), None));
        assert!(!of(CODES[0], json!("other"), None));
        for (stage, path, expected) in [
            ("search", "results[].results[].setId", true),
            ("search", "results[].results[].price", false),
            ("detail", "$", true),
            ("detail", "skus[].language", true),
            ("search-match", "results[].results[]", true),
            ("search-match", "results[].results[].productId", false),
            ("detail-identity", "productId", true),
            ("detail-identity", "$", false),
            ("post", "products[].skus[].sku", true),
            ("post", "products[].$", false),
            ("post", "unlisted", true),
        ] {
            let told = of(UNQUALIFIED, Value::Null, Some(issue(stage, path)));
            assert_eq!(told, expected, "{stage} {path}");
        }
        assert!(!of(UNQUALIFIED, Value::Null, Some(json!([]))));
    }
}
