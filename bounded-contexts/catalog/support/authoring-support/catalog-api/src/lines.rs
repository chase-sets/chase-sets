//! The lines of a container, and what the Catalog knows about what is in them. The rules of
//! `features/product-contents/api/runtime.ts` that need no database.

use crate::{Refused, must, order, sent};
use chase_sets_api_mounts::coerce;
use chase_sets_catalog_product_selection::{Applicability, Blueprint, Selected};
use chase_sets_projection_runner::js;
use serde::{Deserialize, de::IgnoredAny};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

const RESOLVER_VERSION: i32 = 1;

/// A choice of options. None is every product of an item, and no options at all is one of them.
pub type Options = Option<Vec<Selected>>;

/// `toSelectedOptions`: a list, or the text of one. Anything else is no choice, but for JSON that
/// cannot be kept: to take that for no choice would change every product instead of one.
pub fn given_options(given: Option<&Value>) -> Result<Options, Refused> {
    let written;
    let given = match given {
        Some(Value::String(text)) => {
            written = serde_json::from_str(text).or_else(|_| {
                must(
                    serde_json::from_str::<IgnoredAny>(text).is_err(),
                    "The chosen options hold a value that cannot be kept.",
                )?;
                Ok(Value::Null)
            })?;
            sent::without_nul(&written)?;
            &written
        }
        Some(given) => given,
        None => return Ok(None),
    };
    let Value::Array(entries) = given else {
        return Ok(None);
    };
    let entries = entries.iter().filter(|entry| entry.is_object());
    let options = entries.map(|entry| {
        let text = |name| {
            let text = coerce::text(entry.get(name));
            text.ok_or_else(|| Refused(format!("{name} must be text.")))
        };
        Ok(Selected {
            dimension_id: text("dimensionId")?,
            option_id: text("optionId")?,
        })
    });
    options.collect::<Result<_, _>>().map(Some)
}

/// `normalizeOptionalSelectedOptions`
pub fn normalized(options: Options) -> Result<Options, Refused> {
    let told = "Product Contents selected options must be unique per dimension.";
    let options = options.map(|options| one_per_dimension(options, told));
    options.transpose()
}

/// Options without the blanks around their ids, in the order of their Dimensions. `told` is what a
/// caller reads who chose two of one Dimension.
pub fn one_per_dimension(options: Vec<Selected>, told: &str) -> Result<Vec<Selected>, Refused> {
    let options = options.into_iter().map(|one| Selected {
        dimension_id: js::trim(&one.dimension_id).to_owned(),
        option_id: js::trim(&one.option_id).to_owned(),
    });
    let mut options: Vec<_> = options
        .filter(|one| !one.dimension_id.is_empty() && !one.option_id.is_empty())
        .collect();
    options.sort_by(|left, right| order::compare(&left.dimension_id, &right.dimension_id));
    let mut seen = HashSet::new();
    must(
        options.iter().all(|one| seen.insert(&one.dimension_id)),
        told,
    )?;
    Ok(options)
}

/// Options whose ids are all texts. None when one is something else.
pub fn written(options: &[Value]) -> Option<Vec<Selected>> {
    let options = options.iter().map(|one| {
        Some(Selected {
            dimension_id: one.get("dimensionId")?.as_str()?.to_owned(),
            option_id: one.get("optionId")?.as_str()?.to_owned(),
        })
    });
    options.collect()
}

pub fn as_json(options: Option<&[Selected]>) -> Value {
    options.map_or(Value::Null, |options| {
        let options = options.iter();
        let options = options
            .map(|one| json!({ "dimensionId": one.dimension_id, "optionId": one.option_id }));
        options.collect()
    })
}

/// A line as a caller wrote it.
#[derive(Clone, Debug)]
pub struct Line {
    pub item: Option<String>,
    pub options: Options,
    /// None for a line that says there is no telling how many.
    quantity: Option<f64>,
    content_type: String,
    policy: Option<String>,
    provenance: Map<String, Value>,
}

impl Line {
    /// `toLineInput`
    pub fn sent(sent: &Value) -> Result<Self, Refused> {
        let item = sent::given(sent, "containedCatalogItemId").filter(|given| *given != "");
        let item = item.map(|given| sent::id(given.as_str(), "cat", "containedCatalogItemId"));
        let content_type = coerce::text(sent.get("contentTypeId"));
        let policy = sent.get("inclusionPolicyId").and_then(Value::as_str);
        let policy = policy.map(js::trim).filter(|policy| !policy.is_empty());
        let provenance = sent.get("provenance").and_then(Value::as_object);
        Ok(Self {
            item: item.transpose()?,
            options: given_options(sent.get("containedSelectedOptions"))?,
            quantity: match sent.get("quantity") {
                None => Some(1.0),
                Some(Value::Null) => None,
                Some(quantity) => Some(coerce::number(quantity).unwrap_or(f64::NAN)),
            },
            content_type: content_type
                .ok_or_else(|| Refused("contentTypeId must be text.".into()))?,
            policy: policy.map(str::to_owned),
            provenance: provenance.map(traced).unwrap_or_default(),
        })
    }

    /// `normalizeQuantity`. The read model keeps 32 bits of it.
    fn quantity(&self) -> Result<Option<i32>, Refused> {
        let Some(quantity) = self.quantity else {
            return Ok(None);
        };
        must(
            quantity.fract() == 0.0 && quantity > 0.0,
            "Product Content Line quantity must be a positive integer or null.",
        )?;
        must(
            quantity <= f64::from(i32::MAX),
            "Product Content Line quantity must be at most 2147483647.",
        )?;
        Ok(Some(quantity as i32))
    }
}

/// `normalizeProvenance`
fn traced(sent: &Map<String, Value>) -> Map<String, Value> {
    let entries = by_name(sent).into_iter();
    entries
        .map(|(name, value)| (name.to_owned(), sent::as_written(value)))
        .collect()
}

/// The members of an object by their names, without the blanks around those. Of two names that
/// differ in blanks alone, the one that has to count comes last.
pub fn by_name(sent: &Map<String, Value>) -> Vec<(&str, &Value)> {
    let mut entries: Vec<_> = sent.iter().collect();
    entries.sort_by_key(|(name, _)| place(name));
    let entries = entries.into_iter();
    let entries = entries.map(|(name, value)| (js::trim(name), value));
    let mut entries: Vec<_> = entries.filter(|(name, _)| !name.is_empty()).collect();
    entries.sort_by(|(left, _), (right, _)| order::compare(left, right));
    entries
}

/// An item, with the rules of its Blueprint. One without a Blueprint has none.
#[derive(Debug, Deserialize)]
pub struct Item {
    pub catalog_item_id: String,
    pub status: String,
    dimension_rules: Value,
    canonical_dimension_order: Value,
}

impl Item {
    /// `deriveProductId`
    fn product(
        &self,
        options: Option<&[Selected]>,
        applicability: &[Applicability],
    ) -> Result<Option<String>, Refused> {
        let Some(options) = options else {
            return Ok(None);
        };
        let rules = self.dimension_rules.as_array();
        let rules =
            rules.ok_or_else(|| Refused("Invalid Product Contents dimension rules.".into()))?;
        let rules: Value = rules.iter().map(by_id).collect();
        let blueprint = Blueprint::parse(&rules, &self.canonical_dimension_order);
        let blueprint =
            blueprint.ok_or_else(|| Refused("Invalid Product Contents blueprint.".into()))?;
        let is_chosen = |open: &str| options.iter().any(|one| one.dimension_id == open);
        must(
            !blueprint.open().any(is_chosen),
            "Selected option is not allowed for the Catalog Item.",
        )?;
        let product = blueprint.product(&self.catalog_item_id, options, applicability);
        let product = product.map_err(|misfit| Refused(misfit.0.to_owned()))?;
        Ok(Some(product.id))
    }
}

/// A rule from before Options had ids of their own in it lists the Options themselves.
fn by_id(rule: &Value) -> Value {
    let Some(Value::Array(options)) = rule.get("allowedOptions") else {
        return rule.clone();
    };
    let ids = rule.get("allowedOptionIds").and_then(Value::as_array);
    let ids = ids.into_iter().flatten().cloned();
    let options = options.iter();
    let of_options = options.map(|option| option.get("optionId").cloned().unwrap_or_default());
    let ids: Value = ids.chain(of_options).collect();
    let mut rule = rule.clone();
    if rule.get("required").is_none() {
        rule["required"] = false.into();
    }
    rule["allowedOptionIds"] = ids;
    rule
}

/// A product that is in another one, and the one it is in.
#[derive(Debug, Deserialize)]
pub struct Edge {
    container_catalog_item_id: String,
    container_product_id: Option<String>,
    contained_catalog_item_id: String,
    contained_product_id: Option<String>,
}

/// What the Catalog says about everything in the lines.
#[derive(Debug, Default)]
pub struct Known {
    pub items: HashMap<String, Item>,
    pub applicability: Vec<Applicability>,
    /// Those in use.
    pub types: Vec<Value>,
    pub policies: Vec<Value>,
    pub edges: Vec<Edge>,
}

/// `buildResolvedFact` over what is known. `cleared` is the product of a container that is emptied.
pub fn fact(
    (container, options): (&str, Option<&[Selected]>),
    cleared: Option<Value>,
    lines: &[Line],
    known: &Known,
    at: &str,
) -> Result<Map<String, Value>, Refused> {
    let product = match (cleared, known.items.get(container)) {
        (Some(product), _) => product,
        (None, Some(item)) => item.product(options, &known.applicability)?.into(),
        (None, None) => Value::Null,
    };
    // What a line says is looked at in every line before what it names is in any.
    let described = lines.iter().map(|line| described(line, known));
    let described: Vec<_> = described.collect::<Result<_, _>>()?;
    let of_container = json!({
        "containerCatalogItemId": container,
        "containerSelectedOptions": as_json(options),
        "containerProductId": product,
    });
    let from = node(container, product.as_str());
    let mut resolved = Vec::with_capacity(lines.len());
    let mut edges = Vec::new();
    for (line, about) in lines.iter().zip(described) {
        let (snapshot, to) = about.resolved(line, &of_container, known)?;
        if let Some(to) = to {
            must(to != from, "Product Content Line cannot contain itself.")?;
            edges.push((from.clone(), to));
        }
        resolved.push(snapshot);
    }
    let id = |line: &Value| line["lineId"].as_str().unwrap_or_default().to_owned();
    resolved.sort_by(|left, right| order::compare(&id(left), &id(right)));
    let mut ids = HashSet::new();
    must(
        resolved.iter().all(|line| ids.insert(id(line))),
        "Product Content Lines must be unique.",
    )?;
    let stored = known.edges.iter().map(|edge| {
        let container = edge.container_product_id.as_deref();
        (
            node(&edge.container_catalog_item_id, container),
            node(
                &edge.contained_catalog_item_id,
                edge.contained_product_id.as_deref(),
            ),
        )
    });
    edges.extend(stored.filter(|(container, _)| *container != from));
    must(
        !is_circular(&from, &edges),
        "Product Contents cannot create cycles.",
    )?;

    let mut fact = of_container;
    fact["lines"] = resolved.into();
    fact["resolverVersion"] = RESOLVER_VERSION.into();
    fact["resolvedAt"] = at.into();
    fact["resolvedFactHash"] = hashed(&fact).into();
    match fact {
        Value::Object(fact) => Ok(fact),
        _ => unreachable!("a fact is written as an object"),
    }
}

/// What a line says, apart from the item in it.
struct Described<'a> {
    content_type: &'a Value,
    policy: Option<&'a Value>,
    quantity: Option<i32>,
    options: Options,
}

fn described<'a>(line: &Line, known: &'a Known) -> Result<Described<'a>, Refused> {
    let id = js::trim(&line.content_type);
    must(
        !id.is_empty(),
        "Product Content Line requires a content type.",
    )?;
    let mut types = known.types.iter();
    let content_type = types.find(|one| one["content_type_id"] == id);
    let content_type = content_type
        .ok_or_else(|| Refused("Product Content Line content type is not active.".into()))?;
    let policy = line.policy.as_deref().map(|id| {
        let mut policies = known.policies.iter();
        let policy = policies.find(|one| one["inclusion_policy_id"] == id);
        policy.ok_or_else(|| Refused("Product Content Line inclusion policy is not active.".into()))
    });
    Ok(Described {
        content_type,
        policy: policy.transpose()?,
        quantity: line.quantity()?,
        options: normalized(line.options.clone())?,
    })
}

impl Described<'_> {
    /// `buildLineSnapshot`, and the product in the line.
    fn resolved(
        self,
        line: &Line,
        of_container: &Value,
        known: &Known,
    ) -> Result<(Value, Option<String>), Refused> {
        let options = self.options.as_deref();
        let mut product = None;
        let item = line.item.as_deref().map(|id| {
            known.items.get(id).ok_or_else(|| {
                Refused("Product Content Line contained Catalog Item was not found.".into())
            })
        });
        let item = item.transpose()?;
        if let Some(item) = item {
            product = item.product(options, &known.applicability)?;
        }
        let content_type = &self.content_type["content_type_id"];
        let policy = self.policy.map(|policy| &policy["inclusion_policy_id"]);
        let id = hashed(&json!({
            "containerCatalogItemId": of_container["containerCatalogItemId"],
            "containerSelectedOptions": of_container["containerSelectedOptions"],
            "containedCatalogItemId": line.item,
            "containedSelectedOptions": as_json(options),
            "contentTypeId": content_type,
            "inclusionPolicyId": policy,
            "provenance": line.provenance,
        }));
        let snapshot = json!({
            "lineId": format!("pcl_{}", &id[..24]),
            "containerCatalogItemId": of_container["containerCatalogItemId"],
            "containerSelectedOptions": of_container["containerSelectedOptions"],
            "containerProductId": of_container["containerProductId"],
            "containedCatalogItemId": line.item,
            "containedSelectedOptions": as_json(options),
            "containedProductId": product,
            "quantity": self.quantity,
            "contentTypeId": content_type,
            "contentTypeDisplayName": self.content_type["display_name"],
            "contentTypeDiscoverySearchWeight": self.content_type["discovery_search_weight"],
            "inclusionPolicyId": policy,
            "inclusionPolicyDisplayName": self.policy.map(|policy| &policy["display_name"]),
            "provenance": line.provenance,
            "resolutionStatus": if item.is_some() { "resolved" } else { "unresolved" },
            "targetLifecycleStatus": item.map(|item| &item.status),
        });
        let to = item.map(|item| node(&item.catalog_item_id, product.as_deref()));
        Ok((snapshot, to))
    }
}

/// `productNodeKey`
fn node(item: &str, product: Option<&str>) -> String {
    format!("{item}::{}", product.unwrap_or("*"))
}

/// Whether anything that is in `start`, however deep, is also in itself.
fn is_circular(start: &str, edges: &[(String, String)]) -> bool {
    let mut inside: HashMap<&str, Vec<&str>> = HashMap::new();
    for (from, to) in edges {
        inside.entry(from).or_default().push(to);
    }
    let mut done = HashSet::new();
    let mut open = HashSet::from([start]);
    let mut path = vec![(start, 0)];
    while let Some((node, at)) = path.last_mut() {
        let next = inside.get(node).and_then(|inside| inside.get(*at));
        *at += 1;
        let Some(next) = next else {
            open.remove(node);
            done.insert(*node);
            path.pop();
            continue;
        };
        if open.contains(next) {
            return true;
        }
        if !done.contains(next) {
            open.insert(next);
            path.push((next, 0));
        }
    }
    false
}

/// `stableHash`
fn hashed(value: &Value) -> String {
    sha256(&canonical(value))
}

/// In hexadecimal digits.
pub fn sha256(text: &str) -> String {
    let digest = Sha256::digest(text);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A value as JSON, with the members of each object in order: `JSON.stringify(sortJson(value))`.
pub fn canonical(value: &Value) -> String {
    js::stringify(&sorted(value))
}

fn sorted(value: &Value) -> Value {
    match value {
        Value::Array(items) => items.iter().map(sorted).collect(),
        Value::Object(members) => {
            let members = members.iter().map(|(name, value)| (name, sorted(value)));
            let mut members: Vec<_> = members.collect();
            members.sort_by(|(left, _), (right, _)| order::compare(left, right));
            members.sort_by_key(|(name, _)| place(name));
            let members = members.into_iter();
            let members = members.map(|(name, value)| (name.clone(), value));
            Value::Object(members.collect())
        }
        value => value.clone(),
    }
}

/// Where a member of an object comes in JavaScript: those that are whole numbers are first, in their
/// order, and the others stay in the order they were given in.
fn place(name: &str) -> (bool, u32) {
    let index = name.parse().ok();
    let index = index.filter(|index: &u32| *index != u32::MAX && index.to_string() == name);
    index.map_or((true, 0), |index| (false, index))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told<T: std::fmt::Debug>(answer: Result<T, Refused>) -> String {
        answer.unwrap_err().0
    }

    fn options(entries: &[(&str, &str)]) -> Vec<Selected> {
        let entries = entries.iter().map(|(dimension, option)| Selected {
            dimension_id: (*dimension).into(),
            option_id: (*option).into(),
        });
        entries.collect()
    }

    #[test]
    fn a_choice_is_a_list_or_the_text_of_one() {
        let given = |given: Value| given_options(Some(&given));
        let one = options(&[("dim_1", "chc_1")]);
        let list = json!([{ "dimensionId": "dim_1", "optionId": "chc_1", "more": 1 }, null, [1]]);
        assert_eq!(given(list.clone()), Ok(Some(one.clone())));
        assert_eq!(given(list.to_string().into()), Ok(Some(one)));
        let odd = options(&[("7", ""), ("", "a,b")]);
        let list = json!([{ "dimensionId": 7 }, { "optionId": ["a", "b"], "dimensionId": null }]);
        assert_eq!(given(list), Ok(Some(odd)));
        assert_eq!(given(json!([])), Ok(Some(vec![])));
        for none in [
            json!(null),
            json!({}),
            json!("{"),
            json!(""),
            json!("7"),
            json!(7),
        ] {
            assert_eq!(given(none.clone()), Ok(None), "{none}");
        }
        assert_eq!(given_options(None), Ok(None));
        let throws = json!([{ "dimensionId": { "toString": 1 } }]);
        assert_eq!(told(given(throws)), "dimensionId must be text.");
        let nul = json!(r#"[{"dimensionId":"\u0000"}]"#);
        assert_eq!(told(given(nul)), "Text cannot hold the character NUL.");
        let deep = "[".repeat(200) + &"]".repeat(200);
        for lost in [r#"[{"dimensionId":1e999}]"#, r#"["\ud800"]"#, &deep] {
            assert_eq!(
                told(given(lost.into())),
                "The chosen options hold a value that cannot be kept."
            );
        }
    }

    #[test]
    fn a_choice_is_kept_trimmed_in_order_and_once_for_a_dimension() {
        let given = options(&[
            (" dim_b", "chc_1"),
            ("dim_B", "chc_3 "),
            ("dim_a", "chc_2"),
            ("dim_c", "\u{feff}"),
            ("", "chc_1"),
        ]);
        let kept = options(&[("dim_a", "chc_2"), ("dim_b", "chc_1"), ("dim_B", "chc_3")]);
        assert_eq!(normalized(Some(given)), Ok(Some(kept)));
        assert_eq!(normalized(None), Ok(None));
        let twice = options(&[("dim_a", "chc_1"), ("dim_a ", "chc_2")]);
        assert_eq!(
            told(normalized(Some(twice))),
            "Product Contents selected options must be unique per dimension."
        );
    }

    #[test]
    fn an_option_that_is_written_has_two_texts() {
        let one = json!({ "dimensionId": " a", "optionId": "" });
        let options = written(&[one.clone(), one]).unwrap();
        assert_eq!((options.len(), &*options[1].dimension_id), (2, " a"));
        assert!(written(&[]).unwrap().is_empty());
        for none in [
            json!(null),
            json!({ "dimensionId": "a" }),
            json!({ "dimensionId": "a", "optionId": 1 }),
        ] {
            assert!(written(&[none]).is_none());
        }
    }

    #[test]
    fn a_quantity_is_a_whole_number_or_none() {
        let quantity = |sent: Value| Line::sent(&sent).unwrap().quantity();
        assert_eq!(quantity(json!({})), Ok(Some(1)));
        assert_eq!(quantity(json!({ "quantity": null })), Ok(None));
        assert_eq!(quantity(json!({ "quantity": 36.0 })), Ok(Some(36)));
        assert_eq!(quantity(json!({ "quantity": " 0x10 " })), Ok(Some(16)));
        assert_eq!(quantity(json!({ "quantity": true })), Ok(Some(1)));
        for none in [
            json!(0),
            json!(-1),
            json!(1.5),
            json!("x"),
            json!({}),
            json!("1e999"),
        ] {
            let refused = told(quantity(json!({ "quantity": none })));
            assert_eq!(
                refused,
                "Product Content Line quantity must be a positive integer or null."
            );
        }
        let refused = told(quantity(json!({ "quantity": 2_147_483_648_i64 })));
        assert_eq!(
            refused,
            "Product Content Line quantity must be at most 2147483647."
        );
    }

    #[test]
    fn where_a_line_is_from_is_kept_in_order() {
        let sent = json!({ "provenance": { "b": 1.0, " a ": { "z": 1, "y": 2 }, " ": 3, "a": 4, "B": 5 } });
        let kept = Line::sent(&sent).unwrap().provenance;
        let kept = Value::Object(kept).to_string();
        assert_eq!(kept, r#"{"a":4,"b":1,"B":5}"#);
        // A name that is a whole number comes before one with blanks, wherever it was written.
        let sent = json!({ "provenance": { " 1": "a", "1": "b", " x": "c", "x": "d" } });
        let kept = Line::sent(&sent).unwrap().provenance;
        assert_eq!(Value::Object(kept), json!({ "1": "a", "x": "d" }));
        for none in [json!({}), json!({ "provenance": [1] }), json!(7)] {
            assert!(Line::sent(&none).unwrap().provenance.is_empty());
        }
    }

    /// The expected texts and hashes are Node 24's, of `stableHash` itself.
    #[test]
    fn a_value_has_one_text_and_one_hash() {
        let value = json!({
            "b": [{ "z": 1.0, "Y": null }], "B": "\u{e9}\u{2028}", "10": 1, "9": 2, "01": 3, "a_b": 4, "ab": 5,
            "4294967295": 6, "4294967294": 7, "-1": 8,
        });
        assert_eq!(canonical(&value), CANONICAL);
        assert_eq!(hashed(&value), HASHED);
    }

    const CANONICAL: &str = "{\"9\":2,\"10\":1,\"4294967294\":7,\"-1\":8,\"01\":3,\"4294967295\":6,\"a_b\":4,\"ab\":5,\"b\":[{\"Y\":null,\"z\":1}],\"B\":\"\u{e9}\u{2028}\"}";
    const HASHED: &str = "7b2e048b1d3826cbb257d7584be2bd6aa5505b8698b69f26c219ce8f3752cd3c";

    fn item(id: &str, rules: Value, order: Value) -> (String, Item) {
        let item = json!({
            "catalog_item_id": id, "status": "active", "dimension_rules": rules,
            "canonical_dimension_order": order,
        });
        (id.to_owned(), serde_json::from_value(item).unwrap())
    }

    fn known() -> Known {
        let sealed = json!([{ "dimensionId": "dim_1", "required": true, "allowedOptionIds": ["chc_1", "chc_2"] }]);
        let old = json!([{ "dimensionId": "dim_1", "allowedOptions": [{ "optionId": "chc_1" }] }]);
        let open = json!([{ "dimensionId": "dim_1", "required": false, "allowedOptionIds": [] }]);
        let ordered = json!(["dim_1"]);
        let kind = |id: &str| json!({ "content_type_id": id, "display_name": { "values": { "en": id } }, "discovery_search_weight": 0.5 });
        Known {
            items: HashMap::from([
                item("cat_box", sealed.clone(), ordered.clone()),
                item("cat_pack", sealed, ordered.clone()),
                item("cat_old", old, ordered.clone()),
                item("cat_open", open, ordered),
                item("cat_plain", json!([]), json!([])),
                item("cat_bad", json!([7]), json!([])),
                item("cat_worse", json!({}), json!([])),
            ]),
            applicability: vec![],
            types: vec![kind("pct_pack"), kind("pct_promo")],
            policies: vec![
                json!({ "inclusion_policy_id": "pip_1", "display_name": { "values": {} } }),
            ],
            edges: vec![],
        }
    }

    fn lines(sent: Value) -> Vec<Line> {
        let sent = sent.as_array().unwrap().iter();
        sent.map(|line| Line::sent(line).unwrap()).collect()
    }

    fn held(
        container: (&str, Option<&[Selected]>),
        sent: Value,
        known: &Known,
    ) -> Result<Map<String, Value>, Refused> {
        fact(
            container,
            None,
            &lines(sent),
            known,
            "2026-12-27T00:00:00.000Z",
        )
    }

    /// The expected ids and hash are Node 24's, of the TypeScript itself.
    #[test]
    fn a_container_says_what_each_line_is() {
        let sealed = options(&[("dim_1", "chc_1")]);
        let sent = json!([
            { "containedCatalogItemId": "cat_pack", "containedSelectedOptions": [{ "dimensionId": "dim_1", "optionId": "chc_2" }],
              "quantity": 36, "contentTypeId": " pct_pack ", "inclusionPolicyId": "pip_1", "provenance": { "source": "test", "10": 1, "2": 1 } },
            { "contentTypeId": "pct_promo", "quantity": null },
        ]);
        let fact = held(("cat_box", Some(&sealed)), sent, &known()).unwrap();
        assert_eq!(fact["containerProductId"], "cat_box::dim_1:chc_1");
        let line = |kind: &str| {
            let mut lines = fact["lines"].as_array().unwrap().iter();
            lines.find(|line| line["contentTypeId"] == kind).unwrap()
        };
        let (pack, promo) = (line("pct_pack"), line("pct_promo"));
        assert_eq!(pack["lineId"], PACK);
        assert_eq!(pack["containedProductId"], "cat_pack::dim_1:chc_2");
        assert_eq!(pack["quantity"], 36);
        assert_eq!(pack["contentTypeDiscoverySearchWeight"], 0.5);
        assert_eq!(pack["inclusionPolicyDisplayName"], json!({ "values": {} }));
        assert_eq!(pack["resolutionStatus"], "resolved");
        assert_eq!(pack["targetLifecycleStatus"], "active");
        assert_eq!(promo["lineId"], PROMO);
        assert_eq!(promo["resolutionStatus"], "unresolved");
        for none in [
            "containedCatalogItemId",
            "containedProductId",
            "containedSelectedOptions",
            "quantity",
            "inclusionPolicyId",
            "inclusionPolicyDisplayName",
            "targetLifecycleStatus",
        ] {
            assert_eq!(promo.get(none), Some(&Value::Null), "{none}");
        }
        assert_eq!(fact["resolvedFactHash"], FACT);
        let names: Vec<_> = fact.keys().collect();
        assert_eq!(
            names,
            [
                "containerCatalogItemId",
                "containerSelectedOptions",
                "containerProductId",
                "lines",
                "resolverVersion",
                "resolvedAt",
                "resolvedFactHash"
            ]
        );
    }

    const PACK: &str = "pcl_cf9dbe65b3ed5713e02d30fe";
    const PROMO: &str = "pcl_7a93b1ca4ba280b87a920d0c";
    const FACT: &str = "614c315e6c49eba1b8e4500d0f3838f400f87a83b9694e73c214172ad5ceba02";

    #[test]
    fn a_line_that_breaks_a_rule_is_told_which() {
        let pack = |more: Value| {
            let mut line = json!({ "contentTypeId": "pct_pack" });
            line.as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            line
        };
        let of = |id: &str, option: &str| {
            let chosen = json!([{ "dimensionId": "dim_1", "optionId": option }]);
            pack(json!({ "containedCatalogItemId": id, "containedSelectedOptions": chosen }))
        };
        let missing = pack(json!({ "containedCatalogItemId": "cat_none" }));
        for (sent, refused) in [
            (json!([7]), "Product Content Line requires a content type."),
            (
                json!([{ "contentTypeId": "pct_x" }]),
                "Product Content Line content type is not active.",
            ),
            (
                json!([pack(json!({ "inclusionPolicyId": "pip_2" }))]),
                "Product Content Line inclusion policy is not active.",
            ),
            (
                json!([missing]),
                "Product Content Line contained Catalog Item was not found.",
            ),
            // What a later line says comes before what an earlier one names.
            (
                json!([missing, pack(json!({ "quantity": 0 }))]),
                "Product Content Line quantity must be a positive integer or null.",
            ),
            (
                json!([of("cat_pack", "chc_3")]),
                "Selections must use only options allowed by the blueprint.",
            ),
            (
                json!([of("cat_open", "chc_1")]),
                "Selected option is not allowed for the Catalog Item.",
            ),
            (
                json!([of("cat_bad", "chc_1")]),
                "Invalid Product Contents blueprint.",
            ),
            (
                json!([of("cat_worse", "chc_1")]),
                "Invalid Product Contents dimension rules.",
            ),
            (
                json!([of("cat_plain", "chc_1")]),
                "Selections cannot include dimensions not defined by the blueprint.",
            ),
            (
                json!([of("cat_pack", "chc_1"), of("cat_pack", "chc_1")]),
                "Product Content Lines must be unique.",
            ),
            (
                json!([pack(json!({ "containedCatalogItemId": "cat_box" }))]),
                "Product Content Line cannot contain itself.",
            ),
        ] {
            assert_eq!(
                told(held(("cat_box", None), sent.clone(), &known())),
                refused,
                "{sent}"
            );
        }
        for (id, option) in [("cat_pack", "chc_1"), ("cat_old", "chc_1")] {
            assert!(held(("cat_box", None), json!([of(id, option)]), &known()).is_ok());
        }
    }

    #[test]
    fn no_options_is_one_product_and_none_said_is_all_of_them() {
        let known = known();
        let product = |options| {
            held(("cat_plain", options), json!([]), &known).unwrap()["containerProductId"].clone()
        };
        assert_eq!(product(None), Value::Null);
        assert_eq!(product(Some(&[])), "cat_plain::");
        let box_ = held(("cat_box", Some(&[])), json!([]), &known);
        assert_eq!(
            told(box_),
            "Selections must include every required dimension."
        );
        // One that is emptied keeps its product, whatever became of its rules.
        let emptied = fact(
            ("cat_box", Some(&[])),
            Some("cat_box::x".into()),
            &[],
            &known,
            "",
        )
        .unwrap();
        assert_eq!(emptied["containerProductId"], "cat_box::x");
        assert_eq!(emptied["lines"], json!([]));
    }

    #[test]
    fn nothing_can_be_in_itself_however_deep() {
        let mut known = known();
        let edge = |from: &str, to: &str| Edge {
            container_catalog_item_id: from.into(),
            container_product_id: None,
            contained_catalog_item_id: to.into(),
            contained_product_id: None,
        };
        let sent = json!([{ "containedCatalogItemId": "cat_pack", "contentTypeId": "pct_pack" }]);
        known.edges = vec![
            edge("cat_box", "cat_old"),
            edge("cat_old", "cat_box"),
            edge("cat_pack", "cat_open"),
        ];
        // What the container held before is replaced.
        assert!(held(("cat_box", None), sent.clone(), &known).is_ok());
        known.edges.push(edge("cat_open", "cat_box"));
        let refused = told(held(("cat_box", None), sent, &known));
        assert_eq!(refused, "Product Contents cannot create cycles.");
    }

    #[test]
    fn a_way_back_is_found_from_where_one_starts() {
        let edges = |pairs: &[(&str, &str)]| {
            let pairs = pairs.iter();
            let pairs = pairs.map(|(from, to)| ((*from).to_owned(), (*to).to_owned()));
            pairs.collect::<Vec<_>>()
        };
        assert!(!is_circular(
            "a",
            &edges(&[("a", "b"), ("a", "c"), ("b", "d"), ("c", "d")])
        ));
        assert!(is_circular(
            "a",
            &edges(&[("a", "b"), ("b", "c"), ("c", "b")])
        ));
        assert!(!is_circular(
            "a",
            &edges(&[("a", "b"), ("c", "d"), ("d", "c")])
        ));
        let deep: Vec<_> = (0..50_000)
            .map(|at| (at.to_string(), (at + 1).to_string()))
            .collect();
        assert!(!is_circular("0", &deep));
    }
}
