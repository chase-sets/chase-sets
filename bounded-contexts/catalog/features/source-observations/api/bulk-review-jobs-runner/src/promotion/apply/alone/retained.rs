//! Whether everything an Item holds is what its observation made of it: `proveRetainedCreate`.
//! Items that were made before promotions said what they write have nothing else to show for it.
use super::{
    super::{Failed, Store, material},
    Author, promotable,
    target::{Authority, Guards, must},
};
use crate::promotion::{
    Entry, Refusal, alike,
    discovery::Evidence,
    item::{ASSETS_SET, FALLBACK_SET, Item, Written},
    keys, list,
    mapping::Mapping,
    plan::{Mode, card_back},
    profile::Version,
    single::{self, Picture, Planned},
    source::Revision,
    text,
};
use chase_sets_catalog_admin_item_runner::identity::Identity;
use chase_sets_projection_runner::js;
use indexmap::IndexMap;
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// How much of what its creation writes an Item has.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Proof {
    Complete,
    /// Only a part. Whoever began it can go on.
    Prefix,
}

const EVIDENCE: &str = "promotion-target-missing-profile-evidence";

/// An Item with what its stream says it was given.
struct Held<'a> {
    id: &'a str,
    item: &'a Item,
    history: &'a [Entry],
    /// None first, then each picture it ever had, and what a plan without one may do instead.
    pictures: Vec<Picture<'a>>,
    /// The card backs it was given.
    backs: Vec<&'a Value>,
}

/// One revision with what it is planned with.
struct Plans {
    author: Author,
    mapping: Mapping,
    reference: String,
    /// What the Item is called by its creation, and by what refreshes it.
    names: [Option<Identity>; 2],
}

/// `proveRetainedCreate` of an Item that one of these revisions became, or may have.
pub(super) async fn prove<S: Store>(
    store: &mut S,
    evidence: &Evidence,
    (revisions, target): (&[Revision], &str),
    guards: &mut Guards,
    authority: &mut Authority,
) -> Result<Proof, Failed<S>> {
    let history = evidence.item_history(target);
    let of = |kind: &'static str| {
        let own = history.iter().filter(move |entry| entry.kind == kind);
        own.map(|entry| &entry.payload)
    };
    let mut pictures = IndexMap::from([("null".to_owned(), Picture::Named)]);
    for set in of(ASSETS_SET).flat_map(|of| list(of, "productAssetSets")) {
        pictures.insert(js::stringify(set), Picture::Stored(set));
    }
    let pictures = pictures.into_values();
    let pictures = pictures.chain([Picture::Kept, Picture::Unchecked]);
    let backs = of(FALLBACK_SET).map(|of| &of["imageFallback"]).collect();
    let held = Held {
        id: target,
        item: &evidence.items[target],
        history,
        pictures: pictures.collect(),
        backs,
    };

    let mut authors = Vec::new();
    let mut versions: HashMap<&str, Vec<Version>> = HashMap::new();
    for revision in revisions {
        let provider = revision.provider.as_str();
        if !versions.contains_key(provider) {
            let listed = store.versions(provider).await?;
            authority.remember(&listed);
            versions.insert(provider, listed);
        }
        authors.push(authored(store, revision, &versions[provider]).await?);
    }
    let mut all = Vec::new();
    for (at, author) in authors.into_iter().enumerate() {
        let mapping = Mapping::load(&author.version.profile, store).await?;
        let (reference, streams) = material(store, &author, "").await?;
        for (stream, version) in streams {
            guards.add(evidence, stream, version)?;
        }
        let mut plans = Plans {
            author,
            mapping,
            reference,
            names: [None, None],
        };
        let own = |revision: &Revision| {
            let told = revision.promotion.fingerprint.clone();
            told.filter(|told| !told.is_empty())
        };
        let before = at.checked_sub(1).and_then(|at| own(&revisions[at]));
        if let Some(told) = own(&revisions[at]).filter(|told| Some(told) != before.as_ref()) {
            must(
                plans.made(store, &held, &told).await?,
                "promotion-target-retained-fingerprint-conflict",
            )?;
        }
        all.push(plans);
    }
    for mut plans in all.into_iter().rev() {
        if let Some(proof) = plans.explain(store, evidence, &held).await? {
            return Ok(proof);
        }
    }
    Err(Refusal::from("promotion-target-retained-history-conflict").into())
}

/// A revision with the version it was promoted under, or would be.
async fn authored<S: Store>(
    store: &mut S,
    revision: &Revision,
    versions: &[Version],
) -> Result<Author, Failed<S>> {
    let only = |key: &str, version: &str| {
        let mut own = versions.iter();
        let mut own = own
            .by_ref()
            .filter(|of| of.key == key && of.version == version);
        own.next().filter(|_| own.next().is_none())
    };
    const CONFLICT: &str = "promotion-target-source-fingerprint-conflict";
    let source = only(&revision.profile, &revision.profile_version);
    let source = source.ok_or(Refusal::from(CONFLICT))?;
    let contract = store.contract(source).await?;
    must(
        fingerprint(source, contract)? == revision.mapping_fingerprint,
        CONFLICT,
    )?;
    let promotion = &revision.promotion;
    let version = only(
        promotion.profile.as_ref().unwrap_or(&revision.profile),
        promotion
            .version
            .as_ref()
            .unwrap_or(&revision.profile_version),
    );
    let version = version
        .filter(|_| revision.normalized.is_some() && !revision.mapping_fingerprint.is_empty());
    let version = version.ok_or(Refusal::from(EVIDENCE))?.clone();
    promotable(revision)?;
    Ok(Author {
        revision: revision.clone(),
        version,
    })
}

/// `catalogProviderSourceMappingFingerprint` of what a version says of its records.
pub(super) fn fingerprint(version: &Version, contract: Value) -> Result<String, Refusal> {
    let contract = match contract {
        // An older row keeps its JSON as a text.
        Value::String(json) => serde_json::from_str(&json).unwrap_or_default(),
        contract => contract,
    };
    let is_said = |of: &Value| !of.is_null() && of != false && of != "" && of.as_f64() != Some(0.0);
    if !contract.get("sourceObservation").is_some_and(is_said) {
        let Version {
            provider, version, ..
        } = version;
        return Err(Refusal::plain(format!(
            "Catalog provider '{provider}' profile version '{version}' does not have a Source Observation mapping contract."
        )));
    }
    let mut told = Map::new();
    for member in [
        "providerKey",
        "profileKey",
        "profileVersion",
        "sourceObservation",
        "normalizedObservation",
        "naturalKeyNormalization",
        "externalReferences",
        "duplicatePrevention",
    ] {
        let said = match member {
            "naturalKeyNormalization" => Some(natural_keys()),
            member => contract.get(member).cloned(),
        };
        told.extend(said.map(|said| (member.to_owned(), said)));
    }
    Ok(keys::sha256(&js::stringify(&told.into())))
}

/// `catalogNaturalKeyNormalizationContract`
fn natural_keys() -> Value {
    json!({
        "version": 1,
        "fields": {
            "setCode": "trim and lowercase",
            "collectorNumber": "trim and remove leading zeroes from numeric-only values",
            "cardNumber": "trim and remove leading zeroes from numeric-only values",
            "languageCode": "BCP-47",
            "providerKey": "trim and lowercase",
            "externalKey": "trim and preserve provider-issued casing and formatting",
        },
        "paddingPolicy": "Numeric-only card and collector numbers use their unpadded form. Alphanumeric or composite numbers remain provider/game significant.",
    })
}

/// `withoutImageFallback`
fn bare(commands: &[Value]) -> Vec<Value> {
    let kept = commands.iter();
    let kept = kept.filter(|command| command["type"] != "SetCatalogItemImageFallback");
    kept.cloned().collect()
}

fn begins(history: &[Entry], expected: &[Written]) -> bool {
    history.len() >= expected.len() && expected.iter().zip(history).all(|(one, held)| one.is(held))
}

impl Plans {
    /// The plans of this revision in one mode, as a finished Item and as a draft. None where it
    /// cannot be planned so.
    async fn planned<S: Store>(
        &mut self,
        store: &mut S,
        held: &Held<'_>,
        mode: Mode,
        picture: Picture<'_>,
    ) -> Result<[Option<Planned>; 2], Failed<S>> {
        let Author { revision, version } = &self.author;
        let wanted = single::Wanted {
            version,
            provider: &revision.provider,
            external: &revision.external,
            mode,
            item: held.id,
            facts: revision.facts(),
            mapping: &self.mapping,
            reference: &self.reference,
            picture,
        };
        if wanted.check().is_err() {
            return Ok([None, None]);
        }
        let draft = wanted.draft()?;
        let name = &mut self.names[usize::from(mode != Mode::Create)];
        let name = match name {
            Some(name) => name,
            None => name.insert(store.identity(&draft.named(held.item)?).await?),
        };
        Ok([false, true].map(|as_draft| draft.planned(held.item, name, as_draft).ok()))
    }

    /// Whether one of the plans of this revision has this fingerprint.
    async fn made<S: Store>(
        &mut self,
        store: &mut S,
        held: &Held<'_>,
        told: &str,
    ) -> Result<bool, Failed<S>> {
        for picture in &held.pictures {
            let mut is_made = false;
            for mode in [Mode::Create, Mode::Refresh] {
                let plans = self.planned(store, held, mode, *picture).await?;
                let mut plans = plans.iter().flatten();
                is_made |= plans.any(|plan| self.is(plan, mode, told, held));
            }
            if is_made {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// `matchesRetainedPromotionFingerprint`. A plan of an earlier release wrote no card back, and
    /// a refresh leaves out one that the Item was given since.
    fn is(&self, plan: &Planned, mode: Mode, told: &str, held: &Held<'_>) -> bool {
        let mut commands = bare(&plan.commands);
        let has_back = commands.len() != plan.commands.len();
        let without = match has_back {
            true => plan.with(&commands),
            false => plan.fingerprint.clone(),
        };
        if told == without {
            return true;
        }
        let Author { revision, version } = &self.author;
        let key = text(&version.profile["catalogFieldMapping"], "blueprintKey");
        let Some(back) = key.and_then(|key| card_back(key, &revision.language)) else {
            return false;
        };
        let mut backs = held.backs.iter();
        let is_known = mode == Mode::Create || backs.any(|of| alike(of, &back["imageFallback"]));
        is_known
            && told
                == match has_back {
                    true => plan.fingerprint.clone(),
                    false => {
                        commands.push(back);
                        plan.with(&commands)
                    }
                }
    }

    /// Whether this revision made the Item what it is.
    async fn explain<S: Store>(
        &mut self,
        store: &mut S,
        evidence: &Evidence,
        held: &Held<'_>,
    ) -> Result<Option<Proof>, Failed<S>> {
        let told = self.author.revision.promotion.fingerprint.clone();
        let told = told.filter(|told| !told.is_empty());
        let became = self.author.revision.item.clone();
        let became = became.filter(|item| !item.is_empty());
        let is_own = became.is_none_or(|item| item == held.id);
        for picture in &held.pictures {
            let creates = self.planned(store, held, Mode::Create, *picture).await?;
            for (at, create) in creates.into_iter().enumerate() {
                let Some(create) = create else { continue };
                let commands = bare(&create.commands);
                let is_before = commands.len() != create.commands.len() && {
                    let before = create.with(&commands);
                    let bindings = evidence.bindings.values().flatten();
                    let mut executions = bindings.filter_map(|of| of.execution.as_ref());
                    told.as_ref() == Some(&before) || executions.any(|of| of.fingerprint == before)
                };
                let commands = if is_before { commands } else { create.commands };
                if let Some(proof) = followed(held.history, &commands)? {
                    return Ok(Some(proof));
                }
                if !is_own {
                    continue;
                }
                let refresh = self.planned(store, held, Mode::Refresh, *picture).await?;
                let [finished, draft] = refresh;
                let Some(refresh) = (if at == 0 { finished } else { draft }) else {
                    continue;
                };
                let mut after = held.item.clone();
                for command in bare(&refresh.commands) {
                    after.take(&command)?;
                }
                let is_it = |told: &String| self.is(&refresh, Mode::Refresh, told, held);
                if alike(&after.told, &held.item.told) && told.as_ref().is_none_or(is_it) {
                    return Ok(Some(Proof::Complete));
                }
            }
        }
        Ok(None)
    }
}

/// Whether a history is what these commands write to a new Item, whatever follows, or only its
/// beginning.
fn followed(history: &[Entry], commands: &[Value]) -> Result<Option<Proof>, Refusal> {
    let mut item = Item::default();
    let mut expected = Vec::new();
    for (at, command) in commands.iter().enumerate() {
        expected.extend(item.take(command)?);
        if history.len() == expected.len() && begins(history, &expected) {
            return Ok(Some(match at + 1 == commands.len() {
                true => Proof::Complete,
                false => Proof::Prefix,
            }));
        }
    }
    Ok(begins(history, &expected).then_some(Proof::Complete))
}
