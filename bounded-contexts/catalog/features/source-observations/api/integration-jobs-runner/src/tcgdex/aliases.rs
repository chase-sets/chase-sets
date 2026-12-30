//! The other names an observation of TCGdex gives its card, its set and its series:
//! `providers/tcgdex-alias-intake.ts` and `providers/tcgdex-alias-extraction.ts`.
use crate::{
    mapping::plain,
    normalize::{Contract, Observation},
};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::aliases::{Alias, ITEM, RECORD};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// A name TCGdex has for the record of an id, in the language it was asked in.
const LOCALIZED: &str = "provider-localized-name";
/// A name TCGdex has for the same id in another language.
const SAME: &str = "provider-same-id-localized-endpoint";
/// `CATALOG_ALIAS_SOURCE_GOVERNANCE_POLICY_VERSION`
const POLICY: &str = "alias-source-governance-v1";
/// `TCGDEX_ENGLISH_LANGUAGE_CODE`
pub const ENGLISH: &str = "en";

/// An id of TCGdex, and what TCGdex calls it.
type Named = (String, String);

/// `ParsedTcgdexAliasObservation`: what the names of an observation are taken from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Names {
    language: String,
    pub card: Named,
    pub set: Named,
    pub series: Option<Named>,
    is_pokemon: bool,
}

/// `TcgdexEnglishEndpointMatches`: what English calls the same card, set and series.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct English {
    pub card: Option<String>,
    pub set: Option<String>,
    pub series: Option<String>,
}

/// What a name is of, and how it was found.
struct Kind {
    target: (&'static str, &'static str),
    is: &'static str,
    category: &'static str,
    evidence: &'static str,
}

const SERIES: Kind = Kind {
    target: (RECORD, "series"),
    is: "series-equivalent",
    category: SAME,
    evidence: "series-id",
};
const SET: Kind = Kind {
    target: (RECORD, "expansion"),
    is: "set-equivalent",
    category: SAME,
    evidence: "set-id",
};
const CARD: Kind = Kind {
    target: (ITEM, "card-name"),
    is: LOCALIZED,
    category: LOCALIZED,
    evidence: "card-id",
};
const OFFICIAL: Kind = Kind {
    is: "official-equivalent",
    category: SAME,
    ..CARD
};
const SPECIES: Kind = Kind {
    is: "species-name",
    category: "species-reference",
    evidence: "dex-id",
    ..CARD
};

impl Names {
    /// `parseTcgdexAliasObservation` of what was recorded.
    pub fn of(of: &Observation) -> Option<Self> {
        let said = |member: &str| {
            let text = plain(of.normalized.get(member)?)?;
            let text = js::trim(&text);
            (!text.is_empty()).then(|| text.to_owned())
        };
        let named = |id: &str, name: &str| said(id).zip(said(name));
        // The variant that stands for the card has its key, and any other one its own behind it.
        let variant = match of.normalized["cardVariantIsPrimaryImage"] == false {
            true => said("cardVariantKey").map(|key| format!(":{key}")),
            false => None,
        };
        let card = variant.and_then(|end| of.external.strip_suffix(&end));
        let card = js::trim(card.unwrap_or(&of.external)).to_owned();
        Some(Self {
            language: said("languageCode")?.to_lowercase(),
            is_pokemon: said("category")?.to_lowercase() == "pokemon",
            card: (!card.is_empty()).then_some(card).zip(said("name"))?,
            set: named("setId", "setName")?,
            series: named("seriesId", "seriesName"),
        })
    }

    pub fn is_english(&self) -> bool {
        self.language == ENGLISH
    }

    fn alias(
        &self,
        contract: &Contract,
        observation: &str,
        kind: &Kind,
        name: &str,
        in_english: bool,
        evidence: Value,
    ) -> Option<Alias> {
        let source = &self.language;
        let mut all = json!({
            "evidenceKind": kind.evidence,
            "sourceCategory": kind.category,
            "sourceLanguageCode": source,
            // TCGdex calls Indonesian `id`.
            "sourceLanguageIsIndonesian": source == "id",
            "policyVersion": POLICY,
            "governedReviewState": "pending",
            "governedOfficial": false,
        });
        if let (Value::Object(all), Value::Object(own)) = (&mut all, evidence) {
            all.extend(own);
        }
        let is_same = in_english && kind.category == SAME;
        let alias = Alias {
            kind: kind.target.0.into(),
            key: kind.target.1.into(),
            text: name.into(),
            language: if in_english { ENGLISH } else { source }.into(),
            source_language: Some(source.clone()),
            of: kind.is.into(),
            confidence: if is_same { "high" } else { "candidate" }.into(),
            review: "pending".into(),
            provider: "tcgdex".into(),
            observation: Some(observation.into()),
            category: kind.category.into(),
            profile: contract.profile.clone(),
            version: contract.version.clone(),
            fingerprint: contract.fingerprint.clone(),
            evidence: all,
            ..Alias::default()
        };
        alias.built().ok()
    }
}

/// `extractTcgdexAliasCandidates` of what was recorded, without what English calls it. An operator
/// reviews each of them.
pub fn found(contract: &Contract, of: &Observation) -> Vec<Alias> {
    let Some(names) = Names::of(of) else {
        return Vec::new();
    };
    let own = |((id, name), kind): (&Named, &Kind)| {
        let evidence = json!({ "providerId": id });
        names.alias(contract, &of.id, kind, name, false, evidence)
    };
    let series = names.series.as_ref().map(|of| (of, &SERIES));
    let several = [(&names.set, &SET), (&names.card, &CARD)];
    series.into_iter().chain(several).filter_map(own).collect()
}

/// The rest of it: what English calls the same, and the species of a Pokemon whose card says its
/// `numbers`.
pub fn mirrored(
    contract: &Contract,
    of: &Observation,
    numbers: &Value,
    english: &English,
) -> Vec<Alias> {
    let Some(names) = Names::of(of).filter(|names| !names.is_english()) else {
        return Vec::new();
    };
    let same = |of_it: Option<&Named>, kind: &Kind, name: &Option<String>| {
        let id = &of_it?.0;
        let evidence = json!({
            "providerId": id, "sharedProviderId": id, "englishEndpointLanguageCode": ENGLISH,
        });
        names.alias(contract, &of.id, kind, name.as_ref()?, true, evidence)
    };
    // `hasReliableSpeciesEvidence`
    let numbers = numbers.as_array().into_iter().flatten();
    let numbers: Vec<_> = numbers.filter(|number| number.is_number()).collect();
    let is_known = numbers.iter().any(|of| of.as_f64() > Some(0.0));
    let species = english
        .card
        .as_ref()
        .filter(|_| names.is_pokemon && is_known);
    let species = species.and_then(|name| {
        let evidence = json!({ "dexId": numbers });
        names.alias(contract, &of.id, &SPECIES, name, true, evidence)
    });
    let several = [
        same(names.series.as_ref(), &SERIES, &english.series),
        same(Some(&names.set), &SET, &english.set),
        same(Some(&names.card), &OFFICIAL, &english.card),
        species,
    ];
    several.into_iter().flatten().collect()
}
