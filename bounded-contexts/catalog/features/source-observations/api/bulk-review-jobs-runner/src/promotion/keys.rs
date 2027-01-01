//! What identifies the target of a promotion, and the stream that says whose each of these keys is.
//! `promotion-target-identity.ts` and `promotion-reference-canonicalization.ts`.
use super::{Refusal, casing, list, source::Revision, text};
use chase_sets_catalog_api::decisions::{Refused, locale};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub const STREAM: &str = "catalog.promotion-target-";
/// How long a provider's name or what it calls something may be.
pub const MOST: usize = 2048;

/// `canonicalPromotionReferenceText`
pub fn canonical(written: &str) -> String {
    casing::small(js::trim(written))
}

/// `sameKey`
pub fn same(left: &str, right: &str) -> bool {
    canonical(left) == canonical(right)
}

pub fn sha256(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// What a provider calls an item or a product.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Pair {
    pub provider: String,
    pub external: String,
}

impl Pair {
    pub fn of(reference: &Value) -> Option<Self> {
        Some(Self {
            provider: text(reference, "providerKey")?.to_owned(),
            external: text(reference, "externalKey")?.to_owned(),
        })
    }

    /// As two of them are compared.
    pub fn canonical(&self) -> Self {
        Self {
            provider: canonical(&self.provider),
            external: canonical(&self.external),
        }
    }

    fn is_one(&self) -> bool {
        is_one(&self.provider, MOST) && is_one(&self.external, MOST)
    }
}

/// Whether zod reads it as a text of at most so many characters, which it counts by code points.
pub fn is_one(text: &str, most: usize) -> bool {
    (1..=most).contains(&text.chars().count())
}

/// `PromotionTargetKey`
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Key {
    /// A Source Observation.
    Member(String),
    Item(Pair),
    Product(Pair),
}

impl Key {
    /// `promotionTargetKeySchema`
    pub fn checked(self) -> Result<Self, Refusal> {
        let is_one = match &self {
            Self::Member(id) => is_one(id, MOST),
            Self::Item(pair) | Self::Product(pair) => pair.is_one(),
        };
        is_one.then_some(self).ok_or(Refusal::plain(INVALID))
    }

    pub fn read(value: &Value) -> Result<Self, Refusal> {
        let members = value.as_object().map_or(0, |members| members.len());
        let key = match (text(value, "level"), members) {
            (Some("member"), 2) => {
                text(value, "observationId").map(|id| Self::Member(id.to_owned()))
            }
            (Some("item"), 3) => Pair::of(value).map(Self::Item),
            (Some("product"), 3) => Pair::of(value).map(Self::Product),
            _ => None,
        };
        key.ok_or(Refusal::plain(INVALID))?.checked()
    }

    pub fn value(&self) -> Value {
        let paired = |level, pair: &Pair| json!({ "level": level, "providerKey": pair.provider, "externalKey": pair.external });
        match self {
            Self::Member(id) => json!({ "level": "member", "observationId": id }),
            Self::Item(pair) => paired("item", pair),
            Self::Product(pair) => paired("product", pair),
        }
    }

    /// `canonicalPromotionTargetKey`
    pub fn canonical(&self) -> Result<Self, Refusal> {
        let key = self.clone().checked()?;
        match key {
            Self::Member(_) => Ok(key),
            Self::Item(pair) => Self::Item(pair.canonical()).checked(),
            Self::Product(pair) => Self::Product(pair.canonical()).checked(),
        }
    }

    fn written(&self) -> String {
        js::stringify(&match self {
            Self::Member(id) => json!(["member", id]),
            Self::Item(pair) => json!(["item", pair.provider, pair.external]),
            Self::Product(pair) => json!(["product", pair.provider, pair.external]),
        })
    }

    /// `promotionTargetKeyIdentity`
    pub fn identity(&self) -> Result<String, Refusal> {
        Ok(self.canonical()?.written())
    }

    /// `promotionTargetBindingStream`
    pub fn stream(&self) -> Result<String, Refusal> {
        Ok(stream_of(&self.identity()?))
    }

    /// `retainedPromotionTargetBindingStream`: where a key was bound as its provider wrote it.
    pub fn retained_stream(&self) -> Result<String, Refusal> {
        Ok(stream_of(&self.clone().checked()?.written()))
    }
}

pub const INVALID: &str = "promotion-target-invalid-key";

fn stream_of(identity: &str) -> String {
    format!("{STREAM}{}", sha256(identity))
}

/// `sourceObservationTargetId`: the item an observation becomes when it is promoted by itself.
pub fn source_target(observation: &str) -> String {
    format!("cat_source_{}", sha256(observation))
}

/// `catalogMergeCandidateTargetId`: the item a candidate becomes that joins no other.
pub fn candidate_target(candidate: &str) -> String {
    format!("cat_candidate_{}", sha256(candidate))
}

/// `sourceObservationLinkExternalKey`
pub fn link_key(language: &str, external: &str) -> Result<String, Refusal> {
    let language = locale(language).map_err(|Refused(words)| Refusal::plain(words))?;
    Ok(format!("{language}:{}", js::trim(external)))
}

/// `sourceObservationTargetKeys`
pub fn source_keys(source: &Revision) -> Result<Vec<Key>, Refusal> {
    let invalid = "promotion-target-invalid-source";
    let facts = source.normalized.as_deref().ok_or(invalid)?;
    if source.id.is_empty() || source.provider.is_empty() || source.external.is_empty() {
        return Err(invalid.into());
    }
    let link = Pair {
        provider: source.provider.clone(),
        external: link_key(&source.language, &source.external)?,
    };
    let mut keys = vec![Key::Member(source.id.clone()), Key::Product(link)];
    for reference in list(facts, "externalCatalogItemReferences") {
        keys.push(Key::Item(Pair::of(reference).ok_or(INVALID)?));
    }
    for reference in list(facts, "externalProductReferences") {
        keys.push(Key::Product(Pair::of(reference).ok_or(INVALID)?));
    }
    keys.into_iter().map(Key::checked).collect()
}
