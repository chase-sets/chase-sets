//! What a record says of the card it describes. `catalog-merge-candidate-matcher.ts`.
use super::text;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

/// `unknownFinishVariantKey`: the variant of a card when nothing tells which finish it was printed in.
pub const UNKNOWN_FINISH: &str = "unknown-finish";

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

    /// The one a candidate was reviewed under, as its snapshot has it.
    fn kept(identity: &Value) -> Self {
        Self {
            number: fact(identity, "collectorNumber"),
            language: fact(identity, "languageCode").unwrap_or_default(),
            form: fact(identity, "productForm"),
            variant: fact(identity, "variantKey"),
            barcode: fact(identity, "barcode"),
        }
    }

    /// `restatesFinish`: whether a Pokemon card's record has another finish now, and nothing else
    /// that tells products apart.
    fn restated_by(self, current: &Value) -> bool {
        let is_card = text(current, "kind") == Some("pokemon-card");
        let Some(now) = Self::of(current).filter(|_| is_card) else {
            return false;
        };
        let parted = |of: Self| {
            let rest = [of.number, Some(of.language), of.form, of.barcode];
            (small(of.variant), rest.map(small))
        };
        let ((before, card), (now, same)) = (parted(self), parted(now));
        before != now && card == same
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

/// `restatesFinish` of the identity a candidate was reviewed under.
pub fn restates_finish(identity: &Value, current: &Value) -> bool {
    Identity::kept(identity).restated_by(current)
}

/// The same of an approved record.
pub fn changes_finish(approved: &Value, current: &Value) -> bool {
    Identity::of(approved).is_some_and(|approved| approved.restated_by(current))
}

/// `catalogMergeCandidateFingerprint`
pub fn fingerprint(identity: &Value, name: Option<&str>) -> String {
    let of = |member: &str| small(text(identity, member).map(str::to_owned));
    let mut whole = json!({
        "scopeRecordId": identity["scopeRecordId"],
        "collectorNumber": of("collectorNumber"),
        "languageCode": of("languageCode"),
        "productForm": of("productForm"),
        "variantKey": of("variantKey"),
        "barcode": of("barcode"),
    });
    if let Some(name) = name.filter(|name| !name.is_empty()) {
        whole["productName"] = small(Some(name.to_owned())).into();
    }
    let digest = Sha256::digest(js::stringify(&whole));
    let digest: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("sha256:{digest}")
}

/// `catalogMergeCandidateIdForFingerprint`
pub fn id_for(fingerprint: &str) -> String {
    let digest = fingerprint.strip_prefix("sha256:").unwrap_or(fingerprint);
    format!("cand_{}", digest.chars().take(24).collect::<String>())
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
    fn a_card_in_another_finish_is_the_same_card() {
        let card = |variant: &str, number: &str, kind: &str| json!({ "kind": kind, "languageCode": "en", "cardNumber": number, "cardVariantKey": variant });
        let approved = card("standard", "1", "pokemon-card");
        let identity = json!({
            "scopeRecordId": "s", "collectorNumber": "1", "languageCode": "EN", "barcode": null,
            "productForm": "pokemon-card", "variantKey": "Standard",
        });
        for (current, is) in [
            (card("holofoil", "1", "pokemon-card"), true),
            (card(UNKNOWN_FINISH, "1", "pokemon-card"), true),
            (card(" STANDARD", "1", "pokemon-card"), false),
            (card("holofoil", "2", "pokemon-card"), false),
            (card("holofoil", "1", "magic-card-print"), false),
            (json!({ "kind": "pokemon-card", "cardNumber": "1" }), false),
        ] {
            assert_eq!(changes_finish(&approved, &current), is, "{current}");
            assert_eq!(restates_finish(&identity, &current), is, "{current}");
        }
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
