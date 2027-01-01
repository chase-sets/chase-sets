//! One unit of a promotion, step by step: `applyCatalogMergeCandidatePromotion`. Each step is
//! a transaction of its own, so nothing is locked while a picture is made, and what an ended
//! step wrote is found again by whoever tries the unit next.
use super::{
    Correction, Refusal, alike,
    approval::{self, Candidate},
    artwork,
    author::{self, Author, Versions, authors},
    discovery::{self, Reads},
    duplicate::{Card, Items, Verdict},
    item::{self, Item, Written},
    keys::{Key, Pair},
    list,
    mapping::{Ids, Mapping, reference_field},
    operator,
    pictures::{self, Cause, Made, Order},
    plan::{self, Mode, Planned},
    profile::{Pinned, Version, eligible, small},
    reference::{self, Hierarchy, Pause},
    rollout::Rollout,
    session::{self, Session, Write},
    snapshot,
    source::{self, Payload, Revision},
    target, text,
};
use crate::candidate::{self, Actor};
use chase_sets_catalog_admin_item_runner::{
    Collation,
    history::Item as Named,
    identity::{self, Identity},
};
use chase_sets_projection_runner::js;
use indexmap::{IndexMap, IndexSet};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, hash_map::Entry};

pub mod alone;
mod backfill;
mod english;

/// `promotionApplicationVersion`
pub const VERSION: u64 = 1;
/// How often a target is looked for again because something about it moved.
const SEARCHES: usize = 3;
/// `EVENT_STORE_MAX_PAYLOAD_BYTES`
const LARGEST: usize = 65_536;

/// What ends a step before its decision.
pub trait Fault: From<Refusal> {
    /// That a stream is not at the version that was read any more. Another try may do better.
    fn moved() -> Self;

    /// The reason a candidate cannot be promoted, or the fault again for any other.
    fn refused(self) -> Result<Refusal, Self>
    where
        Self: Sized;
}

/// What the steps of a promotion ask of the store, on the transaction of the step.
#[expect(async_fn_in_trait, reason = "one task runs a promotion")]
pub trait Store:
    Reads<Error = <Self as Store>::Fault> + Items + Ids<Error = <Self as Store>::Fault> + alone::Rows
{
    type Fault: Fault;

    /// Refuses a promotion while a key could not be looked up in time.
    async fn ready(&mut self) -> Result<(), <Self as Store>::Fault>;

    /// `listProfileVersions`
    async fn versions(&mut self, provider: &str) -> Result<Vec<Version>, <Self as Store>::Fault>;

    /// Keeps every profile as it is until this step ends.
    async fn hold(&mut self) -> Result<(), <Self as Store>::Fault>;

    /// This many parts of what a provider sent, the first at this version.
    async fn parts(
        &mut self,
        stream: &str,
        from: usize,
        count: usize,
    ) -> Result<Vec<Value>, <Self as Store>::Fault>;

    async fn identity(&mut self, item: &Named) -> Result<Identity, <Self as Store>::Fault>;

    /// The same behind this alias, whichever ones the rows have. None shows no alias.
    async fn behind(
        &mut self,
        item: &Named,
        alias: Option<&identity::Alias>,
    ) -> Result<Identity, <Self as Store>::Fault>;

    /// Waits for whoever may reserve these categories of an Item, before a stream is locked.
    async fn reserve(
        &mut self,
        item: &str,
        categories: &[&str],
    ) -> Result<(), <Self as Store>::Fault>;

    /// A new name for one hold on a target.
    async fn operation(&mut self) -> Result<String, <Self as Store>::Fault>;

    fn now(&mut self) -> Result<String, <Self as Store>::Fault>;

    /// Stores all of these, in their order, or nothing and false once one of the streams is at
    /// another version.
    async fn write(&mut self, writes: &[Write]) -> Result<bool, <Self as Store>::Fault>;

    /// The same for events that an applied candidate adds to its Item.
    async fn correct(
        &mut self,
        write: &Write,
        why: &Correction,
    ) -> Result<bool, <Self as Store>::Fault>;

    /// The card of an observation, while this is the record that is stored of it.
    async fn tcgdex_card(
        &mut self,
        observation: &str,
        hash: &str,
    ) -> Result<Option<artwork::Card>, <Self as Store>::Fault>;

    /// Every card of these English sets of TCGdex.
    async fn tcgdex_cards(
        &mut self,
        sets: &[&str],
    ) -> Result<Vec<artwork::Card>, <Self as Store>::Fault>;
}

type Failed<S> = <S as Store>::Fault;

/// A unit as its job asks for it.
#[derive(Debug, Clone, Copy)]
pub struct Unit<'a> {
    pub candidate: &'a str,
    pub job: &'a str,
    pub unit: &'a str,
    /// Why its candidates are approved, with the name of the job.
    pub reason: &'a str,
    pub actor: Actor<'a>,
    pub rollout: &'a Rollout,
}

/// How a unit ended: `CatalogMergeCandidateBulkUnitResult`.
#[derive(Debug, Clone, PartialEq)]
pub struct Told {
    pub status: &'static str,
    pub reason: Option<String>,
    pub value: Value,
}

/// What follows a step, with what is left of its unit.
#[derive(Debug)]
pub enum Step<R = Rest> {
    End(Told),
    /// It wrote reference data. The unit begins once more, and finds it.
    Again,
    /// It has to create a set while someone else creates one. The unit begins once more after a
    /// while.
    Busy,
    Next(Box<R>),
    /// The picture is asked for first.
    Picture(Box<Order>, Box<R>),
}

impl<R> Step<R> {
    /// The same step with what is left as another says it.
    pub fn map<T>(self, of: impl FnOnce(Box<R>) -> T) -> Step<T> {
        match self {
            Self::End(told) => Step::End(told),
            Self::Again => Step::Again,
            Self::Busy => Step::Busy,
            Self::Next(rest) => Step::Next(Box::new(of(rest))),
            Self::Picture(order, rest) => Step::Picture(order, Box::new(of(rest))),
        }
    }
}

/// What is left of a unit.
#[derive(Debug, Clone)]
#[expect(clippy::large_enum_variant, reason = "a step keeps it in a box")]
pub enum Rest {
    Plan(Prepared),
    Bound(Bound),
    Backfill(backfill::Found),
    Rarity(Applied),
    English(Applied),
}

impl Rest {
    /// `isPassingPictureFailure`: whether its unit is tried again once this picture may be had. What
    /// an applied Item lacks is added without it.
    pub fn waits_for(&self, made: &Made) -> bool {
        let cause = made.as_ref().err().and_then(|unmade| unmade.cause);
        cause == Some(Cause::Passing) && matches!(self, Self::Plan(_))
    }
}

/// Everything a plan is made of but its picture.
#[derive(Debug, Clone)]
pub struct Prepared {
    candidate: Candidate,
    /// The snapshot with what its approver chose and its records state.
    snapshot: Value,
    choices: Vec<Value>,
    catalog: Value,
    references: Map<String, Value>,
    mode: Mode,
    session: Session,
    profiles: Vec<Pinned>,
    order: Option<Order>,
}

/// A plan that an earlier release kept before it wrote the Item, and the hold on its target.
#[derive(Debug, Clone)]
pub struct Bound {
    candidate: Candidate,
    plan: Value,
    session: Session,
    profiles: Vec<Pinned>,
}

fn skipped(candidate: &str, reason: &str) -> Told {
    unapplied(candidate, "skipped-not-eligible", reason)
}

/// `unappliedOutcome`
fn unapplied(candidate: &str, status: &'static str, reason: &str) -> Told {
    Told {
        status,
        reason: Some(reason.into()),
        value: json!({
            "candidateId": candidate,
            "status": status,
            "catalogItemId": null,
            "reason": reason,
            "appliedCatalogItemId": null,
            "appliedMode": null,
            "approvalVersion": null,
            "planFingerprint": null,
        }),
    }
}

/// How a unit ends that its store or its host failed, in words of theirs.
pub fn failed(candidate: &str, words: &str) -> Told {
    refused(candidate, &Refusal::plain(words))
}

/// How a unit ends that was refused.
pub fn refused(candidate: &str, refusal: &Refusal) -> Told {
    let mut told = unapplied(candidate, "failed", &refusal.words);
    let code = refusal.code.as_deref();
    let code = code.unwrap_or("unexpected-promotion-error");
    let member = match code {
        pictures::DIAGNOSTIC => "diagnosticCode",
        _ => "failureDiagnosticCode",
    };
    told.value[member] = code.into();
    if let Some(identity) = &refusal.identity {
        told.value["displayIdentity"] = (**identity).clone();
    }
    told
}

/// `promotedOutcome`
fn promoted(candidate: &Candidate, application: &Value, assets: &Value) -> Told {
    let snapshot = candidate.snapshot.as_ref().unwrap_or(&Value::Null);
    let of = |member: &str| application.get(member).cloned().unwrap_or_default();
    let mut value = json!({
        "candidateId": candidate.id,
        "status": "promoted",
        "catalogItemId": snapshot["matches"]["catalogItemId"],
        "reason": null,
        "appliedCatalogItemId": of("catalogItemId"),
        "appliedMode": of("appliedMode"),
        "approvalVersion": of("approvalVersion"),
        "planFingerprint": of("planFingerprint"),
    });
    if assets["diagnosticCode"] == pictures::DIAGNOSTIC {
        value["diagnosticCode"] = pictures::DIAGNOSTIC.into();
    }
    Told {
        status: "promoted",
        reason: None,
        value,
    }
}

/// The first step of a unit, or the one after `Again`. A refusal is how it ends, and keeps what
/// it wrote before.
pub async fn begin<S: Store>(store: &mut S, unit: Unit<'_>) -> Result<Step, Failed<S>> {
    ended(unit, begun(store, unit).await)
}

/// The step after another one. `made` is the picture that one asked for.
pub async fn go_on<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    rest: Rest,
    made: Option<Made>,
) -> Result<Step, Failed<S>> {
    let step = match rest {
        Rest::Plan(prepared) => planned(store, unit, prepared, made).await,
        Rest::Bound(bound) => carried_on(store, unit, bound).await,
        Rest::Backfill(found) => {
            let candidate = found.candidate.clone();
            let told = backfill::finish(store, unit, found, made).await;
            told.map(|told| follow(unit, candidate, told))
        }
        Rest::Rarity(applied) => {
            let applied = backfill::rarity::finish(store, unit, applied).await;
            applied.map(english::follow)
        }
        Rest::English(applied) => english::finish(store, unit, applied).await.map(Step::End),
    };
    ended(unit, step)
}

fn ended<F: Fault>(unit: Unit<'_>, done: Result<Step, F>) -> Result<Step, F> {
    let error = match done {
        Ok(step) => return Ok(step),
        Err(error) => error,
    };
    error
        .refused()
        .map(|refusal| Step::End(refused(unit.candidate, &refusal)))
}

async fn begun<S: Store>(store: &mut S, unit: Unit<'_>) -> Result<Step, Failed<S>> {
    let id = unit.candidate;
    let candidate = loaded(store, id).await?;
    let (Some(_), Some(snapshot)) = (&candidate.id, &candidate.snapshot) else {
        let told = skipped(id, "Catalog Merge Candidate was not found.");
        return Ok(Step::End(told));
    };
    if let Some(application) = &candidate.application {
        let is = |member, wanted: &str| text(application, member) == Some(wanted);
        if is("jobId", unit.job) && is("unitId", unit.unit) {
            let assets = candidate.plan.as_ref().map(|plan| &plan["assetPlan"]);
            let told = promoted(&candidate, application, assets.unwrap_or(&Value::Null));
            return Ok(follow(unit, candidate, told));
        }
        return backfill::begin(store, unit, candidate).await;
    }
    if candidate.plan.is_some() {
        return resumed(store, unit, candidate).await;
    }
    if !["ready", "promoted"].contains(&candidate.status.as_str()) {
        let words = format!("Catalog Merge Candidate is {}.", candidate.status);
        return Ok(Step::End(skipped(id, &words)));
    }
    let members = members(store, snapshot, pictures::may_be_worked_out).await?;
    let approved: Vec<&Revision> = members.iter().map(|member| &member.approved).collect();
    let authors = authors_of(store, unit, &approved).await?;
    if authors.is_empty() {
        let words = "Catalog Merge Candidate has no item-producing member; its members supply provenance and references only.";
        let mut told = skipped(id, words);
        told.value["disposition"] = "reference-only".into();
        return Ok(Step::End(told));
    }
    prepared(store, unit, candidate, &authors).await
}

async fn loaded<S: Store>(store: &mut S, id: &str) -> Result<Candidate, Failed<S>> {
    let history = store.stream(&format!("{}{id}", candidate::STREAM)).await?;
    Ok(Candidate::read(id, &history)?)
}

/// `MemberRevisions`: what was approved of a record, what it says now, and all it ever said.
struct Member {
    approved: Revision,
    current: Revision,
    recorded: Vec<Revision>,
}

/// `resolveMemberRevisions`, with what the provider sent for those that `reads` it.
async fn members<S: Store>(
    store: &mut S,
    snapshot: &Value,
    reads: fn(&Revision) -> bool,
) -> Result<Vec<Member>, Failed<S>> {
    let mut members = Vec::new();
    for member in list(snapshot, "membership") {
        let id = text(member, "observationId").unwrap_or_default();
        let missing = || Refusal::blocked("member-revision-missing", id);
        let conflict = |told: Refusal| {
            let words = format!("{id}: {}", told.words);
            Refusal::refused("member-history-conflict", &words)
        };
        let stream = format!("{}{id}", source::STREAM);
        let history = store.stream(&stream).await?;
        if history.is_empty() {
            return Err(missing().into());
        }
        let folded = source::fold(id, &history).map_err(conflict)?;
        let is = |member_of: &str, own: &str| text(member, member_of) == Some(own);
        let approved = folded.revisions.iter().rposition(|of| {
            is("providerKey", &of.provider)
                && is("externalKey", &of.external)
                && is("sourceRecordHash", &of.hash)
                && is("sourceProfileKey", &of.profile)
                && is("sourceProfileVersion", &of.profile_version)
                && is("sourceMappingFingerprint", &of.mapping_fingerprint)
        });
        let approved = approved.filter(|at| folded.revisions[*at].normalized.is_some());
        let approved = approved.ok_or_else(missing)?;
        let mut revisions = Vec::new();
        for at in [approved, folded.revisions.len() - 1] {
            let mut revision = folded.revisions[at].clone();
            // A Magic card always says something in its provider's own record.
            if revision.kind() == "magic-card-print" || reads(&revision) {
                let at = source::payload_of(&history, folded.versions[at]);
                revision.payload = match at.map_err(conflict)? {
                    Payload::Inline(payload) => payload,
                    Payload::Parts { from, count } => {
                        let parts = store.parts(&stream, from, count).await?;
                        source::assembled(parts, count).map_err(conflict)?
                    }
                };
            }
            revisions.push(revision);
        }
        let current = revisions.pop().unwrap_or_default();
        let approved = revisions.pop().unwrap_or_default();
        members.push(Member {
            approved,
            current,
            recorded: folded.revisions,
        });
    }
    Ok(members)
}

/// `resolveItemAuthors`
async fn authors_of<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    revisions: &[&Revision],
) -> Result<Vec<Author>, Failed<S>> {
    let mut versions = Versions::new();
    for revision in revisions {
        let provider = small(&revision.provider);
        if let Entry::Vacant(own) = versions.entry(provider) {
            let listed = store.versions(own.key()).await?;
            own.insert(listed);
        }
    }
    let authors = authors(revisions.iter().copied(), &versions, unit.rollout);
    Ok(authors?)
}

/// `prepareApplicationPlan`, up to the picture.
async fn prepared<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    candidate: Candidate,
    authors: &[Author],
) -> Result<Step, Failed<S>> {
    let approved = candidate.snapshot.as_ref().unwrap_or(&Value::Null);
    let choices = snapshot::chosen(&candidate.resolved).map_err(|path| {
        let words = format!("{path}: choose an explicit scalar value");
        Refusal::blocked("ambiguous-conflict-resolution", &words)
    })?;
    let wanted = snapshot::resolved(approved, &choices);
    let wanted = snapshot::authored(&wanted, authors)?;
    let mut mappings = Vec::new();
    for author in authors {
        mappings.push(Mapping::load(&author.version.profile, store).await?);
    }
    let (Some(first), Some(mapping)) = (authors.first(), mappings.first()) else {
        return Err(Refusal::plain("A promotion needs a record.").into());
    };
    let kind = first.kind();
    let mut both = authors.iter().zip(&mappings);
    if both.any(|(author, of)| author.kind() != kind || !of.is(mapping)) {
        let words = "approved members resolve different Catalog blueprints, categories or fields";
        return Err(Refusal::blocked("profile-disagreement", words).into());
    }
    let scope = text(&approved["identity"], "scopeRecordId").unwrap_or_default();
    let mut references: Option<reference::Resolved> = None;
    let mut is_ambiguous = false;
    for author in authors {
        let found = match provided(store, author, scope).await? {
            Ok(found) => found,
            Err(Pause::Wrote) => return Ok(Step::Again),
            Err(Pause::Busy) => return Ok(Step::Busy),
        };
        let known = references.get_or_insert_with(|| found.clone());
        is_ambiguous |= known.target != found.target;
    }
    let references = references.filter(|_| !is_ambiguous).ok_or_else(|| {
        let words = "approved members resolve different hierarchy Reference Records";
        Refusal::blocked("reference-provenance-ambiguous", words)
    })?;
    let facts = first.revision.facts();
    let catalog = mapping.catalog(facts, first.variant().is_some(), &references.target)?;

    let matched = text(&approved["matches"], "catalogItemId");
    let mut reuse: IndexSet<String> = matched.into_iter().map(str::to_owned).collect();
    let pairs = authors.iter().flat_map(|author| {
        let facts = author.revision.facts();
        list(facts, "externalCatalogItemReferences")
            .iter()
            .filter_map(Pair::of)
    });
    let shared = discovery::shared(store, pairs).await?;
    let field = reference_field(kind).map(|field| (field, references.target.as_str()));
    for author in authors {
        let Author { revision, version } = author;
        let card = Card::new(&version.profile, &mapping.fields, revision, &shared, field)?;
        match card.resolve(store).await? {
            Verdict::None => {}
            Verdict::Matched(item) => {
                reuse.insert(item);
            }
            Verdict::Stopped(items, _) => {
                let items = items.join(", ");
                return Err(Refusal::blocked("ambiguous-duplicate-candidates", &items).into());
            }
        }
    }

    let profiles = author::pinned(authors);
    let reuse: Vec<String> = reuse.into_iter().collect();
    let target = target::Wanted {
        candidate: unit.candidate,
        snapshot: &wanted,
        bound: None,
        reuse: &reuse,
        blueprint: &mapping.blueprint,
    };
    // Looking for a set waits for every append in progress, and one of them may wait for a stream
    // that the bindings of the target lock.
    let mut guards = Vec::new();
    for author in authors {
        guards.extend(rests_on(store, author, scope, &references.target).await?);
    }
    let mut session = acquired(store, target, &profiles).await?;
    for (stream, version) in guards {
        session.guard(&stream, version)?;
    }
    let target = held(&session)?;
    let mode = match text(approved, "promotionIntent") {
        _ if target.id().is_none() => Mode::Create,
        Some("link-existing-catalog-item") => Mode::Link,
        _ => Mode::Refresh,
    };
    if mode == Mode::Create && approved["promotionIntent"] != "create-catalog-item" {
        let words = "the reviewed intent requires an existing Catalog Item";
        return Err(Refusal::blocked("missing-catalog-item-target", words).into());
    }
    let of: Vec<&Author> = authors.iter().collect();
    let order = match operator::shows(&session.evidence, &session.target) {
        true => None,
        false => pictures::choose(&of, &session.target, target)?,
    };
    let prepared = Prepared {
        candidate,
        snapshot: wanted,
        choices,
        catalog,
        references: references.by_type,
        mode,
        session,
        profiles,
        order: order.clone(),
    };
    let rest = Box::new(Rest::Plan(prepared));
    Ok(match order {
        Some(order) => Step::Picture(Box::new(order), rest),
        None => Step::Next(rest),
    })
}

/// The records a card's hierarchy comes to, once what is missing is written, or why a step has to
/// end before that.
async fn provided<S: Store>(
    store: &mut S,
    author: &Author,
    scope: &str,
) -> Result<Result<reference::Resolved, Pause>, Failed<S>> {
    let mut hierarchy = Hierarchy::new(store, true);
    let facts = author.revision.facts();
    let found = hierarchy.resolve(&author.version.profile, facts, scope);
    // A store that failed keeps nothing of this step, whatever it wrote before.
    let found = match found.await {
        Ok(found) => Ok(found),
        Err(error) => Err(error.refused()?),
    };
    if let Some(pause) = hierarchy.pause {
        return Ok(Err(pause));
    }
    Ok(Ok(found?))
}

/// `readPromotionMaterial`: the record a promotion would choose now, and the version of each
/// stream that choice rests on.
async fn material<S: Store>(
    store: &mut S,
    author: &Author,
    scope: &str,
) -> Result<(String, HashMap<String, usize>), Failed<S>> {
    let mut hierarchy = Hierarchy::new(store, false);
    let facts = author.revision.facts();
    let found = hierarchy.material(&author.version.profile, facts, scope);
    Ok((found.await?, hierarchy.versions))
}

/// `guardPromotionMaterial`: the versions that the choice of this record rests on. If a promotion
/// would choose another one now, they are of that one, and it has to plan again.
async fn rests_on<S: Store>(
    store: &mut S,
    author: &Author,
    scope: &str,
    chosen: &str,
) -> Result<HashMap<String, usize>, Failed<S>> {
    let (found, versions) = material(store, author, scope).await?;
    must::<S>(chosen.is_empty() || found == chosen)?;
    Ok(versions)
}

/// The Item a promotion has hold of.
fn held(session: &Session) -> Result<&Item, Refusal> {
    let item = session.evidence.items.get(&session.target);
    item.ok_or("promotion-target-undiscovered-target".into())
}

/// `acquireCandidateTarget`
async fn acquired<S: Store>(
    store: &mut S,
    wanted: target::Wanted<'_>,
    profiles: &[Pinned],
) -> Result<Session, Failed<S>> {
    let mut is_allowed = false;
    for _ in 0..SEARCHES {
        store.ready().await?;
        let (keys, targets) = (wanted.keys()?, wanted.targets());
        let evidence = discovery::discover(store, keys, &targets).await?;
        let target = wanted.select(&evidence)?;
        let operation = store.operation().await?;
        let (mut session, writes) = Session::open(evidence, target, operation)?;
        if !is_allowed {
            allowed(store, profiles).await?;
            is_allowed = true;
        }
        if fenced(store, &mut session, writes).await? {
            return Ok(session);
        }
    }
    Err(Refusal::from("promotion-target-rediscovery-exhausted").into())
}

/// `pinnedProfileAuthority`: holds the profiles, once it is sure that each may still promote.
async fn allowed<S: Store>(store: &mut S, profiles: &[Pinned]) -> Result<(), Failed<S>> {
    store.hold().await?;
    let mut versions: IndexMap<&str, Vec<Version>> = IndexMap::new();
    for pinned in profiles {
        if !versions.contains_key(pinned.provider.as_str()) {
            let listed = store.versions(&pinned.provider).await?;
            versions.insert(&pinned.provider, listed);
        }
        eligible(&versions[pinned.provider.as_str()], pinned)?;
    }
    Ok(())
}

/// Stores these if nothing the promotion decided on moved.
async fn fenced<S: Store>(
    store: &mut S,
    session: &mut Session,
    writes: Vec<Write>,
) -> Result<bool, Failed<S>> {
    let writes = session.fenced(writes)?;
    let is_stored = stored(store, &writes).await?;
    if is_stored {
        session.stored(&writes);
    }
    Ok(is_stored)
}

/// Stores these unless one of them is too large, which no other try would change.
async fn stored<S: Store>(store: &mut S, writes: &[Write]) -> Result<bool, Failed<S>> {
    for write in writes {
        sized(write)?;
    }
    store.write(writes).await
}

fn sized(write: &Write) -> Result<(), Refusal> {
    let sizes = write.events.iter();
    let mut sizes = sizes.map(|event| js::stringify(&event.payload).len());
    let Some(size) = sizes.find(|size| *size > LARGEST) else {
        return Ok(());
    };
    let words = format!("Event payload is {size} bytes, which exceeds the {LARGEST} byte limit.");
    Err(Refusal::plain(words))
}

fn must<S: Store>(is_stored: bool) -> Result<(), Failed<S>> {
    is_stored.then_some(()).ok_or_else(Fault::moved)
}

/// `referenceKey` of what `planCatalogMergeCandidatePromotionCommands` is given: without what
/// other cards have too.
fn own_references(snapshot: &Value, session: &Session) -> Result<Value, Refusal> {
    let mut own = Vec::new();
    for reference in list(snapshot, "proposedExternalCatalogItemReferences") {
        let identity = Pair::of(reference).map(|pair| Key::Item(pair).identity());
        let shared = identity.transpose()?;
        let shared = shared.and_then(|identity| session.evidence.shared.get(&identity));
        if !shared.is_some_and(|shared| shared.current) {
            own.push(reference.clone());
        }
    }
    Ok(own.into())
}

/// The plan with its picture. The approval it is bound to, the plan, the Item's events and the
/// candidate's word that it is done are one append.
async fn planned<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    prepared: Prepared,
    made: Option<Made>,
) -> Result<Step, Failed<S>> {
    let Prepared {
        candidate,
        mut snapshot,
        choices,
        catalog,
        references,
        mode,
        mut session,
        profiles,
        order,
    } = prepared;
    let assets = match order.as_ref().zip(made.as_ref()) {
        Some((order, made)) => pictures::planned(order, made)?,
        None => None,
    };
    snapshot["proposedExternalCatalogItemReferences"] = own_references(&snapshot, &session)?;
    let target = held(&session)?;
    let wanted = plan::Wanted {
        candidate: unit.candidate,
        snapshot: &snapshot,
        item: &session.target,
        mode,
        catalog: &catalog,
        assets: assets.as_ref(),
        choices: &choices,
    };
    let draft = wanted.draft()?;
    let identity = store.identity(&draft.named(target)?).await?;
    let Planned {
        commands,
        fingerprint,
    } = draft.planned(target, &identity)?;

    let is_ready = candidate.status == "ready";
    let approval = if is_ready {
        Some(candidate.version + 1)
    } else {
        candidate.approval
    };
    let approved = candidate.snapshot.as_ref().unwrap_or(&Value::Null);
    let baseline = session.evidence.item_history(&session.target).len();
    let profiles_told = profiles.iter().map(|of| {
        json!({
            "providerKey": of.provider,
            "profileKey": of.key,
            "profileVersion": of.version,
        })
    });
    let plan = json!({
        "approvalVersion": approval,
        "jobId": unit.job,
        "unitId": unit.unit,
        "catalogItemId": session.target,
        "mode": mode.name(),
        "targetBaseline": { "streamVersion": baseline, "status": target.status() },
        "identityFingerprint": approved["identityFingerprint"],
        "membership": approved["membership"],
        "profiles": profiles_told.collect::<Vec<_>>(),
        "catalogMapping": catalog,
        "referenceRecordIds": references,
        "assetPlan": assets,
        "commands": commands,
        "planFingerprint": fingerprint,
    });
    reserved(store, &session.target, list(&plan, "commands")).await?;
    let now = store.now()?;
    let expected = candidate.version;
    let mut candidate = candidate;
    let mut events = Vec::new();
    if is_ready {
        let written = candidate.approve(unit.reason, unit.actor, &now);
        let written = written.map_err(Refusal::plain)?;
        candidate = candidate.with(&written)?;
        events.push(written);
    }
    let written = candidate.plan(&plan, &now).map_err(Refusal::plain)?;
    candidate = candidate.with(&written)?;
    events.push(written);
    let application = approval::application_for(&plan);
    let written = candidate.apply(&application, &now);
    let written = written.map_err(Refusal::plain)?;
    candidate = candidate.with(&written)?;
    events.push(written);
    let asked = bound_plan(&plan)?;
    let writes = session.apply(asked, Some(kept(unit, expected, events)))?;
    allowed(store, &profiles).await?;
    must::<S>(stored(store, &writes).await?)?;
    let told = promoted(&candidate, &application, &plan["assetPlan"]);
    Ok(follow(unit, candidate, told))
}

/// These, for the candidate's stream.
fn kept(unit: Unit<'_>, expected: usize, events: Vec<approval::Written>) -> Write {
    let events = events.into_iter().map(|(kind, payload)| Written {
        kind: kind.into(),
        payload,
    });
    Write {
        stream: format!("{}{}", candidate::STREAM, unit.candidate),
        expected,
        events: events.collect(),
    }
}

/// A candidate's plan as its target is asked for it.
fn bound_plan(plan: &Value) -> Result<session::Plan<'_>, Refusal> {
    let of = |member| text(plan, member).unwrap_or_default();
    let written = of("planFingerprint");
    let fingerprint = written.strip_prefix("sha256:").unwrap_or(written);
    if !approval::is_sha256(fingerprint) {
        return Err(Refusal::refused("invalid-plan-fingerprint", written));
    }
    Ok(session::Plan {
        item: of("catalogItemId"),
        mode: of("mode"),
        commands: list(plan, "commands"),
        fingerprint,
    })
}

/// `resumeBoundPlan`
async fn resumed<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    candidate: Candidate,
) -> Result<Step, Failed<S>> {
    let plan = candidate.plan.clone().unwrap_or_default();
    let profiles: Vec<Pinned> = list(&plan, "profiles").iter().map(Pinned::read).collect();
    for pinned in &profiles {
        let versions = store.versions(&pinned.provider).await?;
        unit.rollout.allows(eligible(&versions, pinned)?)?;
    }
    let item = text(&plan, "catalogItemId").unwrap_or_default();
    let history = store.stream(&format!("{}{item}", item::STREAM)).await?;
    verified(&history, &plan, Expected::Begun)?;
    let snapshot = candidate.snapshot.as_ref().unwrap_or(&Value::Null);
    let blueprint = text(&plan["catalogMapping"], "blueprintId");
    let wanted = target::Wanted {
        candidate: unit.candidate,
        snapshot,
        bound: Some(item),
        reuse: &[],
        blueprint: blueprint.unwrap_or_default(),
    };
    let mut session = acquired(store, wanted, &profiles).await?;
    let records = plan["referenceRecordIds"].as_object().into_iter().flatten();
    for (_, record) in records {
        let record = record.as_str().unwrap_or_default();
        let stream = format!("{}{record}", reference::RECORDS);
        let history = store.stream(&stream).await?;
        if history.is_empty() {
            return Err(Refusal::refused("missing-reference-evidence", &stream).into());
        }
        session.guard(&stream, history.len())?;
    }
    Ok(Step::Next(Box::new(Rest::Bound(Bound {
        candidate,
        plan,
        session,
        profiles,
    }))))
}

async fn carried_on<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    bound: Bound,
) -> Result<Step, Failed<S>> {
    let item = text(&bound.plan, "catalogItemId").unwrap_or_default();
    reserved(store, item, list(&bound.plan, "commands")).await?;
    execute(store, unit, bound).await
}

/// The first lock of a transaction that carries out a plan. A repricing request takes the same one
/// before it waits for the Item.
async fn reserved<S: Store>(
    store: &mut S,
    item: &str,
    commands: &[Value],
) -> Result<(), Failed<S>> {
    let commands = commands.iter();
    let assigned = commands.filter(|command| command["type"] == "AssignCatalogItemToCategory");
    let categories: Vec<&str> = assigned.filter_map(|of| text(of, "categoryId")).collect();
    store.reserve(item, &categories).await
}

/// `executeCatalogItemPromotionCommands`: what a plan has left to do to its Item, after the
/// bindings that say so, and what the Item's stream holds then.
async fn carried_out<S: Store>(
    store: &mut S,
    session: &mut Session,
    bindings: Vec<Write>,
    mut history: Vec<super::Entry>,
    left: &[Value],
) -> Result<Vec<super::Entry>, Failed<S>> {
    must::<S>(fenced(store, session, bindings).await?)?;
    let events = Item::read(&history)?.decide_all(left)?;
    let events: Vec<Written> = events.into_iter().flatten().collect();
    if !events.is_empty() {
        let write = Write {
            stream: session.item_stream(),
            expected: history.len(),
            events: events.clone(),
        };
        must::<S>(fenced(store, session, vec![write]).await?)?;
    }
    history.extend(events.into_iter().map(Written::stored));
    Ok(history)
}

/// `executeBoundPlan`: what the plan still has to do to its Item, and the candidate's word that
/// it is done.
async fn execute<S: Store>(store: &mut S, unit: Unit<'_>, bound: Bound) -> Result<Step, Failed<S>> {
    let Bound {
        candidate,
        plan,
        mut session,
        profiles,
    } = bound;
    if Some(session.target.as_str()) != text(&plan, "catalogItemId") {
        return Err(Refusal::refused("bound-elsewhere", &session.target).into());
    }
    let asked = bound_plan(&plan)?;
    let commands = asked.commands;
    let history = store.stream(&session.item_stream()).await?;
    let (completed, writes) = session.prepare(asked, &history)?;
    allowed(store, &profiles).await?;
    let left = &commands[completed..];
    let history = carried_out(store, &mut session, writes, history, left).await?;
    verified(&history, &plan, Expected::Complete)?;

    let application = approval::application_for(&plan);
    let now = store.now()?;
    let written = candidate.apply(&application, &now);
    let written = written.map_err(Refusal::plain)?;
    let write = kept(unit, candidate.version, vec![written]);
    if !stored(store, &[write]).await? {
        // Whoever moved it may have carried out the same plan.
        let now = loaded(store, unit.candidate).await?;
        let is_same = now.application.is_some_and(|now| alike(&now, &application));
        must::<S>(is_same)?;
    }
    let told = promoted(&candidate, &application, &plan["assetPlan"]);
    Ok(follow(unit, candidate, told))
}

/// A candidate whose application is complete, and how its unit ends but for what follows.
#[derive(Debug, Clone)]
pub struct Applied {
    candidate: Candidate,
    told: Told,
}

impl Applied {
    /// A unit that changed its Item says so.
    fn after(mut self, is_changed: bool) -> Self {
        if is_changed && self.told.status != "promoted" {
            let none = Value::Null;
            let application = self.candidate.application.as_ref().unwrap_or(&none);
            self.told = promoted(&self.candidate, application, &self.told.value);
        }
        self
    }
}

/// What follows a complete application: a rarity the Item lacks, then its English name. Each
/// has a step of its own, so a unit that stops before it does it when it is claimed again.
fn follow(unit: Unit<'_>, candidate: Candidate, told: Told) -> Step {
    let may_lack_rarity = backfill::rarity::may_lack(unit, &candidate);
    let applied = Applied { candidate, told };
    if may_lack_rarity {
        return Step::Next(Box::new(Rest::Rarity(applied)));
    }
    english::follow(applied)
}

/// What an Item is shown by without a template, behind this alias.
fn own(named: &Named, alias: Option<&identity::Alias>) -> Result<Identity, Refusal> {
    let own = Collation::new().and_then(|collation| identity::own(named, alias, collation));
    own.map_err(|_| Refusal::plain("The Item cannot be shown by its own words."))
}

/// Nothing where this was refused for a reason a promotion knows. Any other one is passed on.
fn spared<T: Default, F: Fault>(done: Result<T, F>) -> Result<T, F> {
    let error = match done {
        Err(error) => error,
        done => return done,
    };
    let refusal = error.refused()?;
    if refusal.code.is_some() {
        return Ok(T::default());
    }
    Err(refusal.into())
}

/// How much of a plan an Item must have.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Expected {
    /// `prefix`: any part of it, and nothing else.
    Begun,
    Complete,
    /// `applied-prefix`: all of it, whatever follows.
    Followed,
}

/// `verifyBoundTargetHistory`: at which version of the Item the plan ends.
fn verified(history: &[super::Entry], plan: &Value, expected: Expected) -> Result<usize, Refusal> {
    let conflict = |words: &str| Refusal::refused("target-history-conflict", words);
    let baseline = &plan["targetBaseline"];
    let version = baseline["streamVersion"].as_u64();
    let version = version.and_then(|version| usize::try_from(version).ok());
    let before = version.and_then(|version| history.get(..version));
    let Some(before) = before else {
        return Err(conflict("the target is shorter than its bound baseline"));
    };
    let item = Item::read(before)?;
    if item.status() != baseline["status"].as_str() {
        return Err(conflict("the target baseline state changed"));
    }
    let events = item.decide_all(list(plan, "commands"))?;
    let events: Vec<Written> = events.into_iter().flatten().collect();
    let suffix = &history[before.len()..];
    let begins = || {
        events
            .iter()
            .zip(suffix)
            .all(|(event, held)| event.is(held))
    };
    let matches = match expected {
        Expected::Begun => suffix.len() <= events.len() && begins(),
        Expected::Complete => suffix.len() == events.len() && begins(),
        Expected::Followed => suffix.len() >= events.len() && begins(),
    };
    if matches {
        return Ok(before.len() + events.len());
    }
    Err(conflict(match expected {
        Expected::Begun => "unrelated events follow the bound baseline",
        _ => "the target does not hold the bound plan's complete event sequence",
    }))
}

#[cfg(test)]
mod tests;
