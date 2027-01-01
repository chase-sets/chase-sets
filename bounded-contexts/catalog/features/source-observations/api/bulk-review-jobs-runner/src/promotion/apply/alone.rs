//! The promotion of one observation by itself, which becomes an Item or a set, and what brings a
//! promoted one up to date: `promoteObservationIds` and `reapplyObservationIds` of
//! `source-observation-promotion-reapply-runtime.ts`.
use super::{
    Failed, Fault, Session, Step, Store, Told, held, provided, reserved, rests_on, stored,
};
use crate::{
    Event, Unread, observation as records,
    promotion::{
        Refusal, aliases,
        author::Author,
        binding::Execution,
        discovery::Evidence,
        duplicate::{Card, Verdict},
        item::{ASSETS_SET, Item, Written},
        keys, list,
        mapping::{Mapping, reference_field},
        operator,
        pictures::{self, DIAGNOSTIC, Made, Order},
        plan::Mode,
        profile::{Choice, Makes, Version, small},
        reference::{Hierarchy, Pause, Resolved},
        rollout::Rollout,
        session::{self, Write},
        single::{self, Picture},
        source::{self, Revision},
        text,
    },
};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use target::Authority;

mod retained;
mod target;

/// How one ends whose Item, or the set of it, somebody changed while its plan was made.
const CHANGED_MEANWHILE: &str = "This item changed while it was being promoted. Promote it again.";

/// What the promotion of an observation asks of the projected rows.
#[expect(async_fn_in_trait, reason = "one task runs a promotion")]
pub trait Rows: aliases::Rows {
    /// `getSourceObservationDetail`
    async fn observation(&mut self, id: &str) -> Result<Option<Observation>, Self::Error>;

    /// The mapping contract that is stored with a version of a profile.
    async fn contract(&mut self, of: &Version) -> Result<Value, Self::Error>;
}

/// An observation as its row has it, which may be behind its stream.
#[derive(Debug, Clone, PartialEq)]
pub struct Observation {
    pub row: Revision,
    /// The record of reference data it became.
    pub record: Option<String>,
}

/// What is asked for an observation.
#[derive(Debug, Clone, PartialEq)]
pub enum Task {
    Promote {
        /// Whether an Item whose name lacks something may stay a draft.
        as_draft: bool,
    },
    /// What it was promoted to is made what this version of its profile makes of it.
    Reapply(Choice),
}

impl Task {
    fn choice(&self) -> &Choice {
        match self {
            Self::Promote { .. } => &Choice::Now,
            Self::Reapply(choice) => choice,
        }
    }

    pub fn is_promotion(&self) -> bool {
        matches!(self, Self::Promote { .. })
    }

    /// How an observation ends that it was done for.
    fn done(&self) -> &'static str {
        match self {
            Self::Promote { .. } => "promoted",
            Self::Reapply(_) => "reapplied",
        }
    }
}

/// A unit as its job asks for it.
#[derive(Debug, Clone, Copy)]
pub struct Unit<'a> {
    pub observation: &'a str,
    pub task: &'a Task,
    /// Whether there is a place for pictures.
    pub stores: bool,
    pub rollout: &'a Rollout,
}

/// What is left of a unit.
#[derive(Debug, Clone)]
pub enum Rest {
    /// It has hold of its Item.
    Placed(Placed),
    /// The records its Item belongs to are there too.
    Referred(Placed, Resolved),
}

#[derive(Debug, Clone)]
pub struct Placed {
    author: Author,
    mapping: Mapping,
    session: Session,
    authority: Authority,
    mode: Mode,
}

impl Placed {
    /// Whether its Item shows what an operator chose, which a refresh leaves as it is.
    fn keeps_picture(&self) -> bool {
        self.mode == Mode::Refresh && operator::shows(&self.session.evidence, &self.session.target)
    }
}

/// How an observation ends that failed for a reason of its store or its host.
pub fn failed(id: &str, words: &str) -> Told {
    unpromoted(id, "failed", words, [None, None])
}

/// How one ends that stays as it was. The record it became is said only of one that is skipped.
fn unpromoted(id: &str, status: &'static str, words: &str, ids: [Option<&str>; 2]) -> Told {
    let [item, record] = ids;
    let mut value = json!({
        "observationId": id, "status": status, "catalogItemId": item, "reason": words,
    });
    if status == "skipped" {
        value["referenceRecordId"] = json!(record);
    }
    Told {
        status,
        reason: Some(words.into()),
        value,
    }
}

/// How one ends that is what it should be, with the Item it is of.
fn done(id: &str, status: &'static str, item: Option<&str>) -> Told {
    let value = json!({
        "observationId": id, "status": status, "catalogItemId": item, "reason": null,
    });
    Told {
        status,
        reason: None,
        value,
    }
}

/// The same with the record it is of.
fn done_of(id: &str, status: &'static str, item: Option<&str>, record: Option<&str>) -> Told {
    let mut told = done(id, status, item);
    told.value["referenceRecordId"] = json!(record);
    told
}

/// `recoverAlreadyPromotedObservationOutcome`: whoever else promoted it did what was asked for.
pub async fn recovered<S: Store>(store: &mut S, id: &str) -> Result<Option<Told>, Failed<S>> {
    let id = js::trim(id);
    let Some(Observation { row, record }) = store.observation(id).await? else {
        return Ok(None);
    };
    let is_said = |id: &Option<String>| id.as_ref().is_some_and(|id| !id.is_empty());
    let is_one = row.status == "promoted" && (is_said(&row.item) || is_said(&record));
    Ok(is_one.then(|| done_of(id, "promoted", row.item.as_deref(), record.as_deref())))
}

/// The first step of a unit, or the one after `Again`. A refusal is how it ends, and keeps what
/// it wrote before.
pub async fn begin<S: Store>(store: &mut S, unit: Unit<'_>) -> Result<Step<Rest>, Failed<S>> {
    // Before it is known whose the observation is, it is named as the unit does.
    if let Err(told) = unit.rollout.allows_provider(None) {
        return Ok(Step::End(failed(unit.observation, &told.words)));
    }
    let id = js::trim(unit.observation);
    if id.is_empty() {
        return Ok(Step::End(failed(unit.observation, "No outcome.")));
    }
    let Some(found) = store.observation(id).await? else {
        return Ok(Step::End(failed(id, records::NOT_FOUND)));
    };
    let begun = begun(store, unit, found).await;
    ended(store, unit, begun).await
}

/// The step after another one. `made` is the picture that one asked for.
pub async fn go_on<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    rest: Rest,
    made: Option<Made>,
) -> Result<Step<Rest>, Failed<S>> {
    let done = match rest {
        Rest::Placed(placed) => referred(store, placed).await,
        Rest::Referred(placed, resolved) => {
            let told = finished(store, unit, placed, resolved, made).await;
            told.map(Step::End)
        }
    };
    ended(store, unit, done).await
}

async fn ended<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    done: Result<Step<Rest>, Failed<S>>,
) -> Result<Step<Rest>, Failed<S>> {
    let refusal = match done {
        Ok(step) => return Ok(step),
        Err(error) => error.refused()?,
    };
    let id = js::trim(unit.observation);
    let mut told = failed(id, &refusal.words);
    if unit.task.is_promotion() {
        if let Some(told) = recovered(store, id).await? {
            return Ok(Step::End(told));
        }
        if refusal.code.as_deref() == Some(DIAGNOSTIC) {
            told.value["diagnosticCode"] = DIAGNOSTIC.into();
        }
    }
    Ok(Step::End(told))
}

async fn begun<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    found: Observation,
) -> Result<Step<Rest>, Failed<S>> {
    let Observation { row, record } = found;
    unit.rollout.allows_provider(Some(&row.provider))?;
    let is_promotion = unit.task.is_promotion();
    let is_open = is_promotion && ["observed", "changed"].contains(&row.status.as_str());
    if !is_open && row.status != "promoted" {
        let words = format!("Source observation is {}.", row.status);
        let ids = [row.item.as_deref(), record.as_deref()];
        let told = match is_promotion {
            true => recovered(store, &row.id).await?,
            false => None,
        };
        let told = told.unwrap_or_else(|| unpromoted(&row.id, "skipped", &words, ids));
        return Ok(Step::End(told));
    }
    if single::is_set(row.kind()) {
        return set(store, unit, row).await;
    }
    placed(store, unit, row).await
}

/// `requireCatalogItemPromotionObservation`
pub fn promotable(of: &Revision) -> Result<(), Refusal> {
    let kind = text(of.facts(), "kind").unwrap_or("undefined");
    if single::is_item(kind) {
        return Ok(());
    }
    Err(Refusal::plain(format!(
        "Catalog promotion for provider '{}' requires a Catalog Item source observation. Normalized kind '{kind}' is not promotable.",
        of.provider
    )))
}

/// `promoteCatalogItemObservationFromRow` or `reapplyCatalogItemObservationFromRow`, up to the hold
/// on its Item.
async fn placed<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    row: Revision,
) -> Result<Step<Rest>, Failed<S>> {
    promotable(&row)?;
    let choice = unit.task.choice();
    let versions = store.versions(choice.provider(&row)).await?;
    let version = choice.among(&versions, &row, Makes::Item)?;
    unit.rollout.allows(version)?;
    let base = text(row.facts(), "imageBaseUrl").filter(|base| !base.is_empty());
    if row.kind() == "pokemon-card" && base.is_some() && !unit.stores {
        return Err(unpictured(pictures::UNSTORED).into());
    }
    let missing = match row.status.as_str() {
        "changed" => Some("Changed"),
        "promoted" => Some("Promoted"),
        _ => None,
    };
    let own = row.item.clone();
    let own = own.filter(|item| missing.is_some() && !item.is_empty());
    if let (Some(status), None) = (missing, &own) {
        let its = match unit.task.is_promotion() {
            true => "promoted Catalog Item",
            false => "Catalog Item",
        };
        let words = format!("{status} source observation is missing its {its}.");
        return Err(Refusal::plain(words).into());
    }
    let mapping = Mapping::load(&version.profile, store).await?;
    let author = Author {
        version: version.clone(),
        revision: row,
    };
    let selected = match &own {
        Some(item) => Some(item.clone()),
        None => same_card(store, &author, &mapping).await?,
    };
    let mut authority = Authority::new(&author.version, choice, Makes::Item);
    let wanted = target::Wanted {
        row: &author.revision,
        selected: selected.as_deref(),
        blueprint: &mapping.blueprint,
    };
    let session = target::acquired(store, wanted, &mut authority).await?;
    let id = &author.revision.id;
    let is_begun = own.is_none()
        && session.target == keys::source_target(id)
        && !session
            .evidence
            .is_of_earlier_revision(id, &session.target)?;
    let mode = match held(&session)?.id() {
        // An Item that a promoted observation names is there, or its target was refused.
        Some(_) if !is_begun => Mode::Refresh,
        _ => Mode::Create,
    };
    Ok(Step::Next(Box::new(Rest::Placed(Placed {
        author,
        mapping,
        session,
        authority,
        mode,
    }))))
}

/// The Item that is the same card already, as the rules of its profile find it.
async fn same_card<S: Store>(
    store: &mut S,
    author: &Author,
    mapping: &Mapping,
) -> Result<Option<String>, Failed<S>> {
    let Author { revision, version } = author;
    let mut hierarchy = Hierarchy::new(store, false);
    let resolved = hierarchy.resolve(&version.profile, revision.facts(), "");
    let resolved = resolved.await?;
    let field = reference_field(revision.kind()).map(|field| (field, resolved.target.as_str()));
    let shared = HashSet::new();
    let card = Card::new(&version.profile, &mapping.fields, revision, &shared, field)?;
    match card.resolve(store).await? {
        Verdict::None => Ok(None),
        Verdict::Matched(item) => Ok(Some(item)),
        Verdict::Stopped(_, words) => Err(Refusal::plain(words).into()),
    }
}

/// The records its Item belongs to, and the picture it asks for.
async fn referred<S: Store>(store: &mut S, mut placed: Placed) -> Result<Step<Rest>, Failed<S>> {
    let resolved = match provided(store, &placed.author, "").await? {
        Ok(resolved) => resolved,
        Err(Pause::Wrote) => return Ok(Step::Next(Box::new(Rest::Placed(placed)))),
        Err(Pause::Busy) => return Ok(Step::Busy),
    };
    let versions = rests_on(store, &placed.author, "", &resolved.target).await?;
    let versions = versions.ok_or(Refusal::from(CHANGED_MEANWHILE))?;
    for (stream, version) in versions {
        placed.session.guard(&stream, version)?;
    }
    if placed.keeps_picture() {
        return Ok(Step::Next(Box::new(Rest::Referred(placed, resolved))));
    }
    let target = &placed.session.target;
    let order = pictures::order(&placed.author, target, held(&placed.session)?);
    let mut order = order.map_err(|told| {
        let prefix = format!("{DIAGNOSTIC}: ");
        unpictured(told.words.strip_prefix(&prefix).unwrap_or(&told.words))
    })?;
    if let Some(Order::Fetch { held, .. }) = &mut order {
        let begun = bound_pictures(&placed.session.evidence, target, placed.mode);
        held.extend(begun.into_iter().cloned());
    }
    let rest = Box::new(Rest::Referred(placed, resolved));
    Ok(match order {
        Some(order) => Step::Picture(Box::new(order), rest),
        None => Step::Next(rest),
    })
}

/// A card whose picture cannot be had is not promoted: `CatalogAssetStorageError`.
fn unpictured(words: &str) -> Refusal {
    Refusal {
        code: Some(DIAGNOSTIC.into()),
        ..Refusal::plain(words)
    }
}

/// What became of the picture of an Item.
enum Got {
    Made(Value),
    /// Its record names none.
    Missing,
    /// It names none, and there is none at the address that Catalog worked out: `missing`.
    Absent,
    /// It names one that Catalog does not ask for: `refused`.
    Refused,
    /// None was asked for, because an operator chose what the Item shows.
    Kept,
}

/// `pictureToPlan`: what a plan does about it. One that was begun goes on with its own.
fn planned_picture<'a>(
    session: &'a Session,
    revision: &Revision,
    mode: Mode,
    got: &'a Got,
) -> Result<Picture<'a>, Refusal> {
    if matches!(got, Got::Kept) {
        return Ok(Picture::Kept);
    }
    let evidence = &session.evidence;
    let provider = revision.provider.to_lowercase();
    let is_its = |set: &Value| match got {
        Got::Made(made) => set["sourceHash"] == made["sourceHash"],
        Got::Missing | Got::Kept => false,
        Got::Refused | Got::Absent => set["sourcePolicy"]["sourceProviderKey"] == *provider,
    };
    let begun = bound_pictures(evidence, &session.target, mode);
    if let Some(set) = begun.into_iter().find(|set| is_its(set)) {
        return Ok(Picture::Stored(set));
    }
    match got {
        Got::Made(made) => return Ok(Picture::Stored(made)),
        Got::Missing => return Ok(Picture::Named),
        // The Item keeps what it shows, and a new one never shows an address without a picture.
        Got::Absent => return Ok(Picture::Kept),
        Got::Refused | Got::Kept => {}
    }
    let item = held(session)?;
    let shown = list(&item.told, "imageUrls");
    if mode == Mode::Create {
        // What the first try wrote is shown already, so its plan writes nothing and is finished.
        let mut named = list(revision.facts(), "imageUrls").iter();
        return Ok(match named.all(|url| shown.contains(url)) {
            true => Picture::Unchecked,
            false => Picture::Named,
        });
    }
    // `showsRefusedAddress`
    let records = evidence.sources.values().flat_map(|of| &of.revisions);
    let shows_refused = records.into_iter().any(|record| {
        let mut named = list(record.facts(), "imageUrls").iter();
        named.any(|url| {
            let is_own = |url| pictures::is_known(&record.provider, url);
            shown.contains(url) && !url.as_str().is_some_and(is_own)
        })
    });
    let first = list(&item.told, "productAssetSets").first();
    Ok(match shows_refused {
        true => first.map_or(Picture::Named, Picture::Stored),
        false => Picture::Kept,
    })
}

/// `boundPicture`: the pictures of plans that were begun. A later release can call the sizes of the
/// same source something else.
fn bound_pictures<'a>(evidence: &'a Evidence, item: &str, mode: Mode) -> Vec<&'a Value> {
    let events = resumable(evidence, item, mode).flat_map(Execution::expected);
    let sets = events.filter(|event| event.kind == ASSETS_SET);
    sets.flat_map(|event| list(&event.payload, "productAssetSets"))
        .collect()
}

/// `resumableExecutions`: the bound plans that a promotion may still have to finish. A create is
/// always a first promotion or its retry. A refresh whose events the Item already holds is finished.
fn resumable<'a>(
    evidence: &'a Evidence,
    item: &str,
    mode: Mode,
) -> impl Iterator<Item = &'a Execution> {
    let version = evidence.item_history(item).len();
    let bindings = evidence.bindings.values().flatten();
    let executions = bindings.filter_map(|bound| bound.execution.as_ref());
    executions.filter(move |execution| {
        mode != Mode::Refresh || version < execution.baseline + execution.expected().count()
    })
}

async fn planned<S: Store>(
    store: &mut S,
    wanted: single::Wanted<'_>,
    now: &Item,
    as_draft: bool,
) -> Result<single::Planned, Failed<S>> {
    let draft = wanted.draft()?;
    let identity = store.identity(&draft.named(now)?).await?;
    Ok(draft.planned(now, &identity, as_draft)?)
}

/// `planAsBound`: the plan for this picture, or the unfinished one without a picture when that is what
/// was bound. TCGdex may have added the file since. Only that plan can go on, and the next refresh adds
/// the picture.
async fn planned_as_bound<S: Store>(
    store: &mut S,
    session: &Session,
    wanted: single::Wanted<'_>,
    as_draft: bool,
) -> Result<single::Planned, Failed<S>> {
    let now = held(session)?;
    let plan = planned(store, wanted, now, as_draft).await;
    let bound = resumable(&session.evidence, &session.target, wanted.mode);
    let bound: HashSet<&str> = bound.map(|of| of.fingerprint.as_str()).collect();
    let is_bound = |plan: &single::Planned| bound.contains(plan.fingerprint.as_str());
    if !matches!(wanted.picture, Picture::Stored(_))
        || bound.is_empty()
        || plan.as_ref().is_ok_and(is_bound)
    {
        return plan;
    }
    // What the store itself fails with ends the step.
    let plan = match plan {
        Ok(plan) => Ok(plan),
        Err(fault) => Err(fault.refused()?),
    };
    let wanted = single::Wanted {
        picture: Picture::Kept,
        ..wanted
    };
    match planned(store, wanted, now, as_draft).await {
        Ok(without) if is_bound(&without) => Ok(without),
        Ok(_) => Ok(plan?),
        Err(fault) => {
            fault.refused()?;
            Ok(plan?)
        }
    }
}

/// The plan, what it does to the Item, the other names of both, and the word of the observation
/// that it is promoted.
async fn finished<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    placed: Placed,
    resolved: Resolved,
    made: Option<Made>,
) -> Result<Told, Failed<S>> {
    let keeps_picture = placed.keeps_picture();
    let Placed {
        author,
        mapping,
        mut session,
        authority,
        mode,
    } = placed;
    let Author { revision, version } = &author;
    let got = match made {
        Some(Ok(Some(set))) => Got::Made(set),
        Some(Ok(None)) => Got::Refused,
        Some(Err(unmade)) if unmade.is_missing() && pictures::is_worked_out(revision) => {
            Got::Absent
        }
        Some(Err(unmade)) => return Err(unpictured(&unmade.words).into()),
        None if keeps_picture => Got::Kept,
        None if pictures::names_only_unknown(&revision.provider, revision.facts()) => {
            let provider = Some(revision.provider.as_str());
            pictures::log(&session.target, provider, Some(pictures::REFUSED), None);
            Got::Refused
        }
        None => Got::Missing,
    };
    let picture = planned_picture(&session, revision, mode, &got)?;
    let wanted = single::Wanted {
        version,
        provider: &revision.provider,
        external: &revision.external,
        mode,
        item: &session.target,
        facts: revision.facts(),
        mapping: &mapping,
        reference: &resolved.target,
        picture,
    };
    let as_draft = *unit.task == Task::Promote { as_draft: true };
    let plan = planned_as_bound(store, &session, wanted, as_draft).await?;
    if plan.contents().is_some() {
        let words =
            "Product Contents services are required to promote reviewed Product Contents evidence.";
        return Err(Refusal::plain(words).into());
    }
    let item = session.target.clone();
    reserved(store, &item, &plan.commands).await?;
    let asked = session::Plan {
        item: &item,
        mode: mode.name(),
        commands: &plan.commands,
        fingerprint: &plan.fingerprint,
    };
    let writes = session.apply(asked, None)?;
    authority.check(store, revision).await?;
    if !stored(store, &writes).await? {
        return Err(Refusal::from(CHANGED_MEANWHILE).into());
    }
    aliases::promote(store, &revision.id, &item, &resolved.by_type).await?;
    let became = ("catalogItemId", item.as_str());
    say(store, unit.task, &author, became, &plan.fingerprint).await?;
    Ok(done(&revision.id, unit.task.done(), Some(&item)))
}

/// `promoteReferenceObservationFromRow` or `reapplyReferenceObservationFromRow`
async fn set<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    row: Revision,
) -> Result<Step<Rest>, Failed<S>> {
    let choice = unit.task.choice();
    let versions = store.versions(choice.provider(&row)).await?;
    let version = choice.among(&versions, &row, Makes::Set)?;
    unit.rollout.allows(version)?;
    let author = Author {
        version: version.clone(),
        revision: row,
    };
    let record = match provided(store, &author, "").await? {
        Ok(resolved) => resolved.target,
        Err(Pause::Wrote) => return Ok(Step::Again),
        Err(Pause::Busy) => return Ok(Step::Busy),
    };
    let fingerprint = set_fingerprint(&author, &record);
    let became = ("referenceRecordId", record.as_str());
    say(store, unit.task, &author, became, &fingerprint).await?;
    let (id, status) = (&author.revision.id, unit.task.done());
    Ok(Step::End(done_of(id, status, None, Some(&record))))
}

/// `referenceDataPromotionPlanFingerprint`
fn set_fingerprint(author: &Author, record: &str) -> String {
    let Author { revision, version } = author;
    let mut told = Map::new();
    let known = [
        ("providerKey", version.provider.as_str()),
        ("profileKey", &version.key),
        ("profileVersion", &version.version),
        ("normalizedKind", revision.kind()),
        ("referenceRecordId", record),
    ];
    told.extend(known.map(|(member, said)| (member.to_owned(), said.into())));
    for member in ["setCode", "setName", "releaseDate", "cardCount"] {
        let said = revision.facts().get(member).cloned();
        told.extend(said.map(|said| (member.to_owned(), said)));
    }
    format!("sha256:{}", keys::sha256(&js::stringify(&told.into())))
}

/// `PromoteSourceObservation` or `PromoteSourceObservationReference`, unless its row says that it
/// is promoted already. Of one that is brought up to date it is always
/// `RecordSourceObservationPromotionPlan` or `RecordSourceObservationReferencePromotionPlan`. None of
/// them says it of a revision that was not applied.
async fn say<S: Store>(
    store: &mut S,
    task: &Task,
    author: &Author,
    (member, id): (&str, &str),
    fingerprint: &str,
) -> Result<(), Failed<S>> {
    let Author { revision, version } = author;
    let is_promotion = task.is_promotion();
    if is_promotion && revision.status == "promoted" {
        return Ok(());
    }
    let stream = format!("{}{}", source::STREAM, revision.id);
    let history = store.stream(&stream).await?;
    let events = history.iter().map(|entry| Event {
        kind: entry.kind.clone(),
        payload: entry.payload.clone(),
    });
    let events: Vec<Event> = events.collect();
    let otherwise = match is_promotion {
        true => "Promotion failed.",
        false => "Reapply failed.",
    };
    let status = records::status(&events)
        .map_err(|Unread(words)| Refusal::plain(words.unwrap_or(otherwise.into())))?;
    let status = status.ok_or(Refusal::from(records::UNRECORDED))?;
    if is_promotion && !["observed", "changed"].contains(&status.as_str()) {
        let words = "Only observed or changed source observations can be promoted.";
        return Err(Refusal::plain(words).into());
    }
    if !revision.is_last_of(&history) {
        return Err(Refusal::plain(source::CHANGED_SINCE).into());
    }
    let kind = match (is_promotion, member == "catalogItemId") {
        (true, true) => "catalog.source-observation.promoted",
        (true, false) => "catalog.source-observation.reference-promoted",
        (false, true) => "catalog.source-observation.promotion-plan-recorded",
        (false, false) => "catalog.source-observation.reference-promotion-plan-recorded",
    };
    let mut payload = json!({});
    if is_promotion {
        payload["promotedAt"] = store.now()?.into();
    }
    payload[member] = js::trim(id).into();
    payload["promotionProfileKey"] = small(&version.key).into();
    payload["promotionProfileVersion"] = js::trim(&version.version).into();
    payload["promotionPlanFingerprint"] = fingerprint.into();
    let write = Write {
        stream,
        expected: history.len(),
        events: vec![Written::new(kind, payload)],
    };
    super::must::<S>(stored(store, &[write]).await?)
}

#[cfg(test)]
mod tests;
