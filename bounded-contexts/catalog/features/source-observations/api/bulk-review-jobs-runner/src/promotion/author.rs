//! The records of a candidate that say what its Item is, and the profile each is promoted under.
//! `promotion/catalog-merge-candidate-application.ts`, `resolveItemAuthors`.
use super::{
    Refusal, facts, list,
    profile::{self, Pinned, Version},
    rollout::Rollout,
    source::Revision,
    text,
};
use chase_sets_projection_runner::js;
use serde_json::Value;
use std::collections::HashMap;

/// `ItemAuthor`
#[derive(Debug, Clone, PartialEq)]
pub struct Author {
    pub revision: Revision,
    pub version: Version,
}

/// The versions of each provider of a candidate, by its key in small letters.
pub type Versions = HashMap<String, Vec<Version>>;

/// The kinds of record that become an Item: `requireCatalogItemPromotionObservation`, and the one
/// only a candidate promotes.
const KINDS: [&str; 10] = [
    "pokemon-card",
    "pokemon-sealed-product",
    "magic-card-print",
    "magic-sealed-product",
    "lorcana-card-print",
    "lorcana-sealed-product",
    "one-piece-card-print",
    "one-piece-sealed-product",
    "yugioh-sealed-product",
    "yugioh-card-print",
];

/// `cardVariantKinds`: the kinds whose printings or finishes are each an Item of their own.
pub const VARIANT_KINDS: [&str; 4] = [
    "pokemon-card",
    "magic-card-print",
    "lorcana-card-print",
    "one-piece-card-print",
];

fn blocked(code: &str, detail: String) -> Refusal {
    Refusal::blocked(code, &detail)
}

/// `resolveItemAuthors`. None of them for a candidate that is reference only.
pub fn authors<'a>(
    revisions: impl IntoIterator<Item = &'a Revision>,
    versions: &Versions,
    rollout: &Rollout,
) -> Result<Vec<Author>, Refusal> {
    let mut authors = Vec::new();
    let mut is_reference = false;
    for revision in revisions {
        let of = versions.get(&profile::small(&revision.provider));
        let of = of.map_or(&[][..], Vec::as_slice);
        if !KINDS.contains(&revision.kind()) {
            is_reference |= is_reference_only(of, revision)?;
            continue;
        }
        let Some(version) = promoting(of, revision)? else {
            is_reference = true;
            continue;
        };
        rollout.allows(version)?;
        authors.push(Author {
            revision: revision.clone(),
            version: version.clone(),
        });
    }
    if authors.is_empty() && !is_reference {
        let detail = "no approved member has a Catalog Item promotion mapping";
        return Err(Refusal::blocked("no-promotable-member", detail));
    }
    Ok(authors)
}

/// The versions a record was reviewed under.
fn reviewed<'a>(versions: &'a [Version], revision: &Revision) -> Vec<&'a Version> {
    let is_own = |version: &&Version| {
        profile::same(&version.provider, &revision.provider)
            && profile::same(&version.key, &revision.profile)
            && version.version == revision.profile_version
    };
    versions.iter().filter(is_own).collect()
}

/// `isReferenceOnlyMember`
fn is_reference_only(versions: &[Version], revision: &Revision) -> Result<bool, Refusal> {
    let reviewed = reviewed(versions, revision);
    let &[own] = &reviewed[..] else {
        return Ok(false);
    };
    if own.makes_items() {
        return Ok(false);
    }
    let mut now = versions.iter().filter(|version| version.promotes_now());
    if own.lifecycle == "deprecated" && now.any(|version| version.competes(own)) {
        profile::eligible(versions, &own.pinned())?;
    }
    Ok(true)
}

/// `resolveMemberPromotionProfile`. None where its records do not become Items.
fn promoting<'a>(
    versions: &'a [Version],
    revision: &Revision,
) -> Result<Option<&'a Version>, Refusal> {
    let kind = revision.kind();
    let Revision {
        provider,
        profile,
        profile_version,
        ..
    } = revision;
    let unit = format!("{provider}/{profile}@{profile_version}");
    const AMBIGUOUS: &str = "promotion-profile-ambiguous";
    const INCOMPATIBLE: &str = "promotion-profile-incompatible";
    let reviewed = reviewed(versions, revision);
    let own = match reviewed[..] {
        [] => {
            let detail = format!("{unit} is not registered");
            return Err(blocked("promotion-profile-unavailable", detail));
        }
        [own] => own,
        _ => {
            let detail = format!("{unit} is registered more than once");
            return Err(blocked(AMBIGUOUS, detail));
        }
    };
    if own.kind() != kind {
        let detail = format!("{unit} does not map '{kind}' observations");
        return Err(blocked(INCOMPATIBLE, detail));
    }
    if !own.makes_items() {
        return Ok(None);
    }
    let active = versions.iter();
    let mut active = active.filter(|version| version.promotes_now() && version.competes(own));
    let version = active.next().ok_or_else(|| {
        let detail = format!("{unit} has no active Catalog Item promotion version");
        blocked("promotion-profile-inactive", detail)
    })?;
    if active.next().is_some() {
        let detail = format!("{unit} has more than one active version");
        return Err(blocked(AMBIGUOUS, detail));
    }
    if version.kind() != kind {
        let Pinned { key, version, .. } = version.pinned();
        let detail = format!("{unit} is promoted by {key}@{version}, which does not map '{kind}'");
        return Err(blocked(INCOMPATIBLE, detail));
    }
    Ok(Some(version))
}

/// `uniqueProfiles`, of the versions these are promoted under.
pub fn pinned<'a>(authors: impl IntoIterator<Item = &'a Author>) -> Vec<Pinned> {
    let mut unique = Vec::new();
    for author in authors {
        let pinned = author.version.pinned();
        if !unique.contains(&pinned) {
            unique.push(pinned);
        }
    }
    unique
}

impl Author {
    pub fn kind(&self) -> &str {
        self.revision.kind()
    }

    pub fn is_of(&self, provider: &str) -> bool {
        profile::same(&self.revision.provider, provider)
    }

    /// `cardVariantLabel`
    pub fn variant(&self) -> Option<String> {
        let facts = self.revision.facts();
        match self.kind() {
            "pokemon-card" | "lorcana-card-print" | "one-piece-card-print" => {
                facts::fact(facts, "cardVariantLabel")
            }
            "magic-card-print" => Some(finish(&self.revision.payload)),
            _ => None,
        }
    }

    /// The ink a Lorcana card says it has.
    pub fn ink(&self) -> Option<String> {
        let is_card = self.kind() == "lorcana-card-print";
        is_card.then(|| facts::fact(self.revision.facts(), "inkColor"))?
    }
}

/// How a Magic card is finished, as its provider's own record says: `magicCardFinishes`. The
/// observation called each card "Standard" before every finish had one of its own.
fn finish(payload: &Value) -> String {
    if let Some(finish) = payload.get("finish").filter(|finish| !finish.is_null()) {
        let label = text(finish, "variant").unwrap_or(NONFOIL);
        return label.to_owned();
    }
    let listed = payload
        .get("card")
        .map_or(&[][..], |card| list(card, "finishes"));
    let has = |key: &str| listed.contains(&key.into());
    let foil = [("foil", "Foil"), ("etched", "Etched Foil")];
    let mut foil = foil.into_iter().filter(|(key, _)| has(key));
    match foil.next() {
        Some((_, label)) if !has("nonfoil") => label.into(),
        _ => NONFOIL.into(),
    }
}

/// `magicNonfoilLabel`
const NONFOIL: &str = "Nonfoil";

/// A text without the blanks around it, unless nothing is left.
pub fn filled(text: &str) -> Option<&str> {
    Some(js::trim(text)).filter(|text| !text.is_empty())
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::promotion::{profile::tests::version, rollout::Work};
    use serde_json::json;
    use std::sync::Arc;

    pub fn revision(facts: Value) -> Revision {
        Revision {
            id: "o1".into(),
            provider: "Scrydex".into(),
            external: "card-1".into(),
            hash: "h".into(),
            profile: "cards".into(),
            profile_version: "1".into(),
            mapping_fingerprint: "m".into(),
            normalized: Some(Arc::new(facts)),
            ..Revision::default()
        }
    }

    pub fn author(facts: Value) -> Author {
        Author {
            revision: revision(facts),
            version: version("cards", "1"),
        }
    }

    fn of(revision: &Revision, versions: Vec<Version>) -> Result<usize, String> {
        let open = Rollout::read(Work::Promotion, |_| None).unwrap();
        let versions = HashMap::from([("scrydex".to_owned(), versions)]);
        let authors = authors([revision], &versions, &open);
        authors
            .map(|authors| authors.len())
            .map_err(|told| told.words)
    }

    #[test]
    fn a_record_is_promoted_under_the_version_that_is_active_now() {
        let card = revision(json!({ "kind": "pokemon-card" }));
        let own = version("cards", "1");
        assert_eq!(of(&card, vec![own.clone()]), Ok(1));
        let blocked = |code: &str| Err(format!("promotion-plan-blocked:{code}"));
        let unit = "Scrydex/cards@1";
        let told = blocked(&format!(
            "promotion-profile-unavailable: {unit} is not registered"
        ));
        assert_eq!(of(&card, vec![version("cards", "2")]), told);
        let twice = vec![own.clone(), version("other", "2")];
        let words = "has more than one active version";
        let told = blocked(&format!("promotion-profile-ambiguous: {unit} {words}"));
        assert_eq!(of(&card, twice), told);
        let mut old = own.clone();
        old.is_active = false;
        let words = "has no active Catalog Item promotion version";
        let told = blocked(&format!("promotion-profile-inactive: {unit} {words}"));
        assert_eq!(of(&card, vec![old]), told);
        let sealed = revision(json!({ "kind": "pokemon-sealed-product" }));
        let words = "does not map 'pokemon-sealed-product' observations";
        let told = blocked(&format!("promotion-profile-incompatible: {unit} {words}"));
        assert_eq!(of(&sealed, vec![own]), told);
    }

    #[test]
    fn a_record_that_is_no_item_leaves_its_candidate_reference_only() {
        let mut own = version("cards", "1");
        let mut profile = (*own.profile).clone();
        profile["capabilities"] = json!([]);
        own.profile = Arc::new(profile);
        let card = revision(json!({ "kind": "pokemon-card" }));
        assert_eq!(of(&card, vec![own.clone()]), Ok(0));
        let set = revision(json!({ "kind": "pokemon-set-reference" }));
        assert_eq!(of(&set, vec![own.clone()]), Ok(0));
        let told = of(&set, vec![]).unwrap_err();
        assert!(told.starts_with("promotion-plan-blocked:no-promotable-member: "));
        // One that a version which makes Items replaced has lost its say.
        own.lifecycle = "deprecated".into();
        own.is_active = false;
        let told = of(&set, vec![own, version("cards", "2")]).unwrap_err();
        assert_eq!(told, "promotion-application-profile-revoked: scrydex@1");
    }

    #[test]
    fn a_magic_card_says_its_finish_in_its_own_record() {
        let mut card = author(json!({ "kind": "magic-card-print" }));
        for (payload, label) in [
            (json!(null), "Nonfoil"),
            (
                json!({ "finish": null, "card": { "finishes": ["foil"] } }),
                "Foil",
            ),
            (
                json!({ "card": { "finishes": ["etched", "foil"] } }),
                "Foil",
            ),
            (
                json!({ "card": { "finishes": ["foil", "nonfoil"] } }),
                "Nonfoil",
            ),
            (json!({ "card": { "finishes": ["glossy"] } }), "Nonfoil"),
            (
                json!({ "finish": { "key": "etched", "variant": "Etched Foil" } }),
                "Etched Foil",
            ),
        ] {
            card.revision.payload = payload;
            assert_eq!(card.variant().as_deref(), Some(label));
        }
    }
}
