//! Which Item an observation becomes or joins when it is promoted by itself:
//! `source-observation-target-exclusion.ts` and `promotion-profile-authority.ts`.
use super::{
    super::{Failed, SEARCHES, Session, Store, discovery, fenced},
    retained::{self, Proof},
};
use crate::promotion::{
    Refusal, alike,
    discovery::Evidence,
    keys::{self, Key, Pair},
    list,
    profile::{Choice, Makes, Version},
    source::{self, Revision},
    text,
};
use chase_sets_projection_runner::js;
use indexmap::{IndexMap, IndexSet};
use serde_json::{Value, json};
use std::collections::HashMap;

const INACTIVE: &str = "promotion-target-inactive";
const OPTIONS: &str = "promotion-target-product-options-conflict";

pub(super) fn must(holds: bool, told: &'static str) -> Result<(), Refusal> {
    holds.then_some(()).ok_or_else(|| told.into())
}

/// `trackPromotionProfileAuthority`: every version a promotion went by, each of which has to be as
/// it was when the promotion writes.
#[derive(Debug, Clone)]
pub(super) struct Authority {
    selected: Version,
    choice: Choice,
    makes: Makes,
    listed: Vec<Version>,
}

impl Authority {
    pub fn new(selected: &Version, choice: &Choice, makes: Makes) -> Self {
        Self {
            selected: selected.clone(),
            choice: choice.clone(),
            makes,
            listed: vec![selected.clone()],
        }
    }

    pub fn remember(&mut self, versions: &[Version]) {
        for version in versions {
            let pinned = version.pinned();
            match self.listed.iter_mut().find(|known| pinned.is(known)) {
                Some(known) => known.clone_from(version),
                None => self.listed.push(version.clone()),
            }
        }
    }

    /// `validate`. The profiles stay as they are until the step ends.
    pub async fn check<S: Store>(&self, store: &mut S, of: &Revision) -> Result<(), Failed<S>> {
        store.hold().await?;
        let versions = store.versions(self.choice.provider(of)).await?;
        let now = self.choice.among(&versions, of, self.makes)?;
        must(
            *now == self.selected,
            "promotion-target-profile-selection-changed",
        )?;
        let mut now: HashMap<&str, Vec<Version>> = HashMap::new();
        for known in &self.listed {
            let provider = known.provider.as_str();
            if !now.contains_key(provider) {
                now.insert(provider, store.versions(provider).await?);
            }
            let pinned = known.pinned();
            let mut same = now[provider].iter().filter(|version| pinned.is(version));
            let is_same = same.next() == Some(known) && same.next().is_none();
            must(is_same, "promotion-target-profile-material-changed")?;
        }
        Ok(())
    }
}

/// The versions of streams a choice rests on besides those of its evidence.
#[derive(Debug, Default)]
pub(super) struct Guards(IndexMap<String, usize>);

impl Guards {
    pub fn add(
        &mut self,
        evidence: &Evidence,
        stream: String,
        version: usize,
    ) -> Result<(), Refusal> {
        let known = evidence.histories.get(&stream);
        let known = known.map_or(version, |history| history.len());
        let known = *self.0.entry(stream).or_insert(known);
        must(
            known == version,
            "promotion-target-material-version-changed",
        )
    }
}

/// What a target is looked for with.
pub(super) struct Wanted<'a> {
    /// The observation as its row has it.
    pub row: &'a Revision,
    /// The Item it is of already, or one that is the same card.
    pub selected: Option<&'a str>,
    pub blueprint: &'a str,
}

/// The same with what the observation's stream says.
struct Search<'a> {
    source: &'a Revision,
    keys: Vec<Key>,
    /// The Item it becomes if it is of no other.
    fallback: String,
    selected: Option<&'a str>,
    blueprint: &'a str,
}

/// `acquireSourceObservationTarget`
pub(super) async fn acquired<S: Store>(
    store: &mut S,
    wanted: Wanted<'_>,
    authority: &mut Authority,
) -> Result<Session, Failed<S>> {
    let Wanted {
        row,
        selected,
        blueprint,
    } = wanted;
    let history = store
        .stream(&format!("{}{}", source::STREAM, row.id))
        .await?;
    let folded = source::fold(&row.id, &history)?;
    let source = folded.latest();
    let is_same = alike(source.facts(), row.facts())
        && source.provider == row.provider
        && source.external == row.external
        && source.status == row.status
        && source.item == row.item;
    must(is_same, "promotion-target-source-projection-outdated")?;
    let mut options: HashMap<String, Value> = HashMap::new();
    for of in list(source.facts(), "externalProductReferences") {
        let pair = Pair::of(of).ok_or(Refusal::from(keys::INVALID))?;
        let chosen = chosen(of);
        let known = options.entry(Key::Product(pair).identity()?);
        let known = known.or_insert_with(|| chosen.clone());
        must(alike(known, &chosen), OPTIONS)?;
    }
    let search = Search {
        source,
        keys: keys::source_keys(source)?,
        fallback: keys::source_target(&row.id),
        selected,
        blueprint,
    };
    let targets = [Some(search.fallback.as_str()), selected];
    let targets: IndexSet<&str> = targets.into_iter().flatten().collect();
    let targets: Vec<String> = targets.into_iter().map(str::to_owned).collect();
    let mut is_allowed = false;
    for _ in 0..SEARCHES {
        store.ready().await?;
        let evidence = discovery::discover(store, search.keys.clone(), &targets).await?;
        let mut guards = Guards::default();
        let target = search.select(store, &evidence, &mut guards, authority);
        let target = target.await?;
        let operation = store.operation().await?;
        let (mut session, writes) = Session::open(evidence, target, operation)?;
        for (stream, version) in guards.0 {
            session.guard(&stream, version)?;
        }
        if !is_allowed {
            authority.check(store, row).await?;
            is_allowed = true;
        }
        if fenced(store, &mut session, writes).await? {
            return Ok(session);
        }
    }
    Err(Refusal::from("promotion-target-rediscovery-exhausted").into())
}

impl Search<'_> {
    /// `selectTarget`
    async fn select<S: Store>(
        &self,
        store: &mut S,
        evidence: &Evidence,
        guards: &mut Guards,
        authority: &mut Authority,
    ) -> Result<String, Failed<S>> {
        let source = self.source;
        let again = evidence.sources.get(&source.id);
        must(
            again.is_some_and(|again| again.latest() == source),
            "promotion-target-source-changed",
        )?;
        for key in &self.keys {
            let Some(shared) = evidence.shared.get(&key.identity()?) else {
                continue;
            };
            let own = source.item.as_ref();
            let is_own = own.is_some_and(|item| shared.holders.contains(item));
            must(
                is_own || !(shared.current || !shared.holders.is_empty()),
                "promotion-target-shared-reference",
            )?;
        }
        let mut found: IndexSet<String> = IndexSet::new();
        let bound = evidence.bindings.values().flatten();
        found.extend(bound.map(|bound| bound.target.clone()));
        for (id, item) in &evidence.items {
            if evidence.owns(item)? {
                found.insert(id.clone());
            }
        }
        for (id, held) in &evidence.sources {
            for target in evidence.located(held)? {
                let Some(item) = evidence.item(&target) else {
                    let mut became = held.revisions.iter().map(|of| of.item.as_ref());
                    must(
                        !became.any(|item| item == Some(&target)),
                        "promotion-target-missing-recorded-target",
                    )?;
                    continue;
                };
                must(item.is_open(), INACTIVE)?;
                let proof = retained::prove(
                    store,
                    evidence,
                    (&held.revisions, &target),
                    guards,
                    authority,
                );
                let is_own = *id == source.id
                    && target == self.fallback
                    && self.selected.is_none_or(|selected| selected == target);
                must(
                    proof.await? == Proof::Complete || is_own,
                    "promotion-target-retained-prefix",
                )?;
                found.insert(target);
            }
        }
        must(found.len() <= 1, "promotion-target-ambiguous")?;
        let found = found.pop();
        let is_other = found.as_deref().zip(self.selected);
        must(
            is_other.is_none_or(|(found, selected)| found == selected),
            "promotion-target-bound-elsewhere",
        )?;
        let target = found.or(self.selected.map(str::to_owned));
        let target = target.unwrap_or_else(|| self.fallback.clone());
        let item = evidence.items.get(&target);
        let item = item.ok_or(Refusal::from("promotion-target-missing-target-evidence"))?;
        if item.id().is_none() {
            return Ok(target);
        }
        must(item.is_open(), INACTIVE)?;
        let is_kind = match item.blueprint() {
            Some(blueprint) => blueprint == self.blueprint,
            None => target == self.fallback,
        };
        must(
            is_kind && item.language() == Some(&source.language),
            "promotion-target-incompatible-item",
        )?;
        let canonical = |of: &Value| {
            let pair = Pair::of(of)?;
            Some((
                keys::canonical(&pair.provider),
                keys::canonical(&pair.external),
            ))
        };
        for of in list(source.facts(), "externalProductReferences") {
            let key = canonical(of);
            let mut linked = list(&item.told, "externalProductReferences").iter();
            let linked = linked.find(|linked| canonical(linked) == key);
            must(
                linked.is_none_or(|linked| alike(&chosen(linked), &chosen(of))),
                OPTIONS,
            )?;
        }
        Ok(target)
    }
}

/// `promotionProductOptions`: the options a reference names, in one order.
fn chosen(reference: &Value) -> Value {
    let mut options = list(reference, "selectedOptions").to_vec();
    options.sort_by_cached_key(|of| {
        let named = json!([text(of, "dimensionId"), text(of, "optionId")]);
        js::stringify(&named).encode_utf16().collect::<Vec<_>>()
    });
    options.into()
}
