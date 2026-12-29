//! What a record says of the card it describes. `catalog-merge-candidate-matcher.ts`.
use super::text;
use chase_sets_projection_runner::js;
use serde_json::Value;
use std::collections::HashSet;

/// `stringFact`
pub fn fact(of: &Value, member: &str) -> Option<String> {
    let fact = js::trim(text(of, member)?);
    (!fact.is_empty()).then(|| fact.to_owned())
}

/// `canonicalText`
fn small(text: Option<String>) -> Option<String> {
    let text = js::trim(&text?).to_lowercase();
    (!text.is_empty()).then_some(text)
}

/// `CatalogMergeCandidateIdentity` of one record, without its scope.
struct Identity {
    number: Option<String>,
    language: String,
    form: Option<String>,
    variant: Option<String>,
    barcode: Option<String>,
}

impl Identity {
    /// `candidateIdentityFor`. None for a record without a language.
    fn of(facts: &Value) -> Option<Self> {
        let declared = facts.get("mergeIdentity").unwrap_or(&Value::Null);
        let either = |member, other| fact(declared, member).or_else(|| fact(facts, other));
        Some(Self {
            number: either("collectorNumber", "cardNumber"),
            language: either("languageCode", "languageCode")?,
            form: either("productForm", "sealedProductForm")
                .or_else(|| fact(facts, "productForm"))
                .or_else(|| fact(facts, "kind")),
            variant: fact(facts, "cardVariantKey"),
            barcode: either("barcode", "barcode"),
        })
    }

    /// `distinguishingSealedProductName`
    fn name(&self, facts: &Value) -> Option<String> {
        let is_told_apart = self.number.is_some() || self.barcode.is_some();
        if fact(facts, "sealedProductForm").is_none() || is_told_apart {
            return None;
        }
        let declared = facts.get("mergeIdentity").unwrap_or(&Value::Null);
        fact(declared, "printedProductName").or_else(|| fact(facts, "name"))
    }
}

/// `identifiesSameProduct`: whether two revisions of one record still mean the same product.
pub fn same_product(approved: &Value, current: &Value) -> bool {
    let print = |facts: &Value| {
        let identity = Identity::of(facts)?;
        let name = identity.name(facts);
        let Identity {
            number,
            language,
            form,
            variant,
            barcode,
        } = identity;
        Some([number, Some(language), form, variant, barcode, name].map(small))
    };
    let approved = print(approved);
    approved.is_some() && approved == print(current)
}

/// `describesDifferentCards`: whether one provider's records are of more than one card.
pub fn different_cards<'a>(records: impl IntoIterator<Item = &'a Value>) -> bool {
    let mut told: [HashSet<String>; 3] = Default::default();
    for identity in records.into_iter().filter_map(Identity::of) {
        let facts = [identity.number, Some(identity.language), identity.variant];
        for (told, fact) in told.iter_mut().zip(facts) {
            told.extend(small(fact));
        }
    }
    told.iter().any(|told| told.len() > 1)
}

/// `extractMergeCandidateFieldValue`: a fact a record states, and whether only the candidate's
/// identity does. A promotion asks for these facts and no other.
pub fn stated(name: &str, facts: &Value, identity: &Value) -> Option<(Value, bool)> {
    let of_identity = |member| {
        let fact = text(identity, member).filter(|fact| !fact.is_empty());
        fact.map(|fact| (Value::from(fact), true))
    };
    let own = |fact: Option<String>| fact.map(|fact| (Value::from(fact), false));
    match name {
        "name" | "rarity" => own(fact(facts, name)),
        "collectorNumber" => {
            own(fact(facts, "cardNumber")).or_else(|| of_identity("collectorNumber"))
        }
        "releaseYear" => {
            let year = facts.get("releaseYear").filter(|year| year.is_number());
            year.map(|year| (year.clone(), false))
        }
        "productForm" => own(fact(facts, "sealedProductForm")
            .or_else(|| fact(facts, "productForm"))
            .or_else(|| fact(facts, "kind")))
        .or_else(|| of_identity("productForm")),
        _ => None,
    }
}

/// `mergeCandidateFieldValuesEqual`
pub fn equal(left: &Value, right: &Value) -> bool {
    js::stringify(left) == js::stringify(right)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_renamed_set_is_the_same_product_and_another_number_is_not() {
        let card = json!({ "kind": "a", "languageCode": "EN ", "cardNumber": "1", "name": "x" });
        let mut other = card.clone();
        other["setName"] = "B".into();
        other["languageCode"] = "en".into();
        other["name"] = "y".into();
        assert!(same_product(&card, &other));
        other["cardNumber"] = "2".into();
        assert!(!same_product(&card, &other));
        assert!(different_cards([&card, &other]));
        let nothing = json!({ "kind": "a" });
        assert!(!same_product(&nothing, &nothing));
        assert!(!different_cards([&card, &nothing]));
    }

    #[test]
    fn a_sealed_product_without_number_and_barcode_is_told_apart_by_its_name() {
        let mut pack = json!({ "languageCode": "en", "sealedProductForm": "pack", "name": "A" });
        let mut deck = pack.clone();
        deck["name"] = "B".into();
        assert!(!same_product(&pack, &deck));
        for of in [&mut pack, &mut deck] {
            of["barcode"] = "1".into();
        }
        assert!(same_product(&pack, &deck));
    }

    #[test]
    fn a_fact_only_the_identity_has_is_marked() {
        let identity = json!({ "collectorNumber": "7", "productForm": "single" });
        let of = |name, facts: Value| stated(name, &facts, &identity);
        assert_eq!(of("collectorNumber", json!({})), Some((json!("7"), true)));
        let own = json!({ "cardNumber": " 8 " });
        assert_eq!(of("collectorNumber", own), Some((json!("8"), false)));
        assert_eq!(of("productForm", json!({})), Some((json!("single"), true)));
        let kind = json!({ "kind": "k" });
        assert_eq!(of("productForm", kind), Some((json!("k"), false)));
        assert_eq!(of("releaseYear", json!({ "releaseYear": "1999" })), None);
        assert_eq!(of("inkColor", json!({ "inkColor": "Ruby" })), None);
    }
}
