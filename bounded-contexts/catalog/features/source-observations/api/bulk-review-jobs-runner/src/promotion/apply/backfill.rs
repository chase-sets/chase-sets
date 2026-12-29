//! What an earlier promotion left out of an Item that this one can still add: a picture, its
//! card's own shape, the back of a card, its variant, and facts its source corrected since.
//! `backfillAppliedCandidateItem`.
use super::{
    super::{
        Entry, Refusal, alike,
        approval::Candidate,
        author::{self, Author, VARIANT_KINDS},
        facts,
        item::{self, FIELD_SET, Item, Written},
        list,
        mapping::Mapping,
        pictures::{self, Made, Order},
        plan::card_back,
        profile::{Pinned, known},
        reference::{Hierarchy, is_unresolvable},
        session::{Session, Write},
        snapshot, source, target, text,
    },
    Expected, Failed, Fault, Rest, Step, Store, Told, Unit, acquired, allowed, authors_of, held,
    members, must, promoted, skipped, stored, verified,
};
use indexmap::IndexSet;
use serde_json::{Value, json};

const COMPLETE: &str = "Catalog Merge Candidate application is already complete.";
const UNPICTURED: &str =
    "Catalog Merge Candidate application is already complete; its picture could not be prepared.";
/// `correctableFactKeys`: the facts a record may state better than when it was approved.
const CORRECTABLE: [&str; 3] = ["rarity", "productForm", "releaseYear"];

/// What an Item lacks, and the hold on it.
#[derive(Debug, Clone)]
pub struct Found {
    candidate: Candidate,
    plan: Value,
    session: Session,
    profiles: Vec<Pinned>,
    order: Option<Order>,
    /// The command that shows a card's back while it has no picture.
    back: Option<Value>,
    variant: Option<Change>,
    corrections: Vec<Change>,
    /// The Set of its scope, and the streams that lead to it.
    scope: Option<(Change, Vec<(String, usize)>)>,
}

/// A value for a field.
#[derive(Debug, Clone, PartialEq)]
struct Change {
    field: String,
    value: Value,
}

impl Change {
    fn command(&self) -> Value {
        json!({ "type": "SetCatalogItemFieldValue", "fieldId": self.field, "value": self.value })
    }
}

/// What a plan was, for whoever adds to its Item.
struct Past<'a> {
    unit: Unit<'a>,
    snapshot: &'a Value,
    plan: &'a Value,
    /// What its approver chose.
    choices: &'a [Value],
}

fn complete(candidate: &str) -> Told {
    skipped(candidate, COMPLETE)
}

/// `isCandidateAssetReplayRefusal`: what leaves an Item as it is without failing the unit.
fn is_spared(refusal: &Refusal) -> bool {
    const TARGET: [&str; 3] = [
        "promotion-target-bound-elsewhere",
        "promotion-target-inactive",
        "promotion-target-missing-recorded-target",
    ];
    let words = refusal.words.as_str();
    match &refusal.code {
        Some(_) => !is_unresolvable(refusal),
        None => {
            refusal.is_stop
                || TARGET.contains(&words)
                || words.starts_with("promotion-target-conflicting-")
        }
    }
}

fn spared<T, F: Fault>(done: Result<T, F>, otherwise: impl FnOnce() -> T) -> Result<T, F> {
    let error = match done {
        Ok(done) => return Ok(done),
        Err(error) => error,
    };
    let refusal = error.refused()?;
    if is_spared(&refusal) {
        return Ok(otherwise());
    }
    Err(refusal.into())
}

pub(super) async fn begin<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    candidate: Candidate,
) -> Result<Step, Failed<S>> {
    let found = look(store, unit, candidate).await;
    let found = spared(found, || None)?;
    let Some(found) = found else {
        return Ok(Step::End(complete(unit.candidate)));
    };
    let order = found.order.clone();
    let rest = Box::new(Rest::Backfill(found));
    Ok(match order {
        Some(order) => Step::Picture(Box::new(order), rest),
        None => Step::Next(rest),
    })
}

/// What the Item lacks now. Takes hold of it if that is anything.
async fn look<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    candidate: Candidate,
) -> Result<Option<Found>, Failed<S>> {
    let (Some(plan), Some(snapshot)) = (candidate.plan.clone(), candidate.snapshot.clone()) else {
        return Ok(None);
    };
    let past = Past {
        unit,
        snapshot: &snapshot,
        plan: &plan,
        choices: &candidate.resolved,
    };
    let pinned = list(&plan, "profiles").iter().map(Pinned::read);
    let profiles: Vec<&Value> = pinned.filter_map(|pinned| known(&pinned)).collect();
    let kinds = || profiles.iter().filter_map(|of| text(of, "normalizedKind"));
    let is_link = plan["mode"] == "link-existing";
    let mut providers = list(&snapshot, "membership").iter();
    let can_picture = !plan["assetPlan"]["productAssetSets"].is_array()
        && providers.any(|of| text(of, "providerKey").is_some_and(pictures::can_supply))
        && kinds().any(pictures::is_owned);
    let corner = kinds().find_map(pictures::corner);
    let language = text(&snapshot["identity"], "languageCode").unwrap_or_default();
    let back = back_of(&plan, &profiles)
        .filter(|_| !is_link)
        .and_then(|blueprint| card_back(blueprint, language));
    let varied = profiles
        .iter()
        .filter(|_| !is_link && !names_variant(&plan))
        .find(|of| text(of, "normalizedKind").is_some_and(|kind| VARIANT_KINDS.contains(&kind)));
    let correctable = past.correctable();
    let scope = past.scope();
    if !can_picture
        && corner.is_none()
        && back.is_none()
        && varied.is_none()
        && correctable.is_empty()
        && scope.is_none()
    {
        return Ok(None);
    }

    let id = text(&plan, "catalogItemId").unwrap_or_default();
    let history = store.stream(&format!("{}{id}", item::STREAM)).await?;
    let item = Item::read(&history)?;
    let needs_picture = can_picture && lacks_picture(&item, &history);
    let uncut = corner.and_then(|_| pictures::uncut(&item)).cloned();
    let back = back.filter(|_| lacks_back(&item, &history));
    let variant_field = match varied {
        Some(profile) => {
            let mapping = Mapping::load(&told(profile), store).await?;
            mapping.variant().map(str::to_owned)
        }
        None => None,
    };
    let variant_field = variant_field.filter(|field| lacks_field(&item, &history, field));
    let scope = match scope {
        Some(change) => past.accepts(&item, &history, &change)?.then_some(change),
        None => None,
    };
    let is_alone = !needs_picture
        && uncut.is_none()
        && back.is_none()
        && variant_field.is_none()
        && scope.is_none();
    if is_alone && (correctable.is_empty() || !item.is_open()) {
        return Ok(None);
    }
    let members = members(store, &snapshot).await?;
    let describing = members
        .iter()
        .filter(|member| facts::same_product(member.approved.facts(), member.current.facts()));
    let describing: Vec<_> = describing.map(|member| &member.current).collect();
    let differs = |of: &&source::Revision| past.differs(of.facts(), &correctable, &item);
    let current = if variant_field.is_some() || describing.iter().any(differs) {
        current_authors(store, unit, &describing).await?
    } else {
        Vec::new()
    };
    let mut corrections = Vec::new();
    for change in past.corrected(&correctable, &current) {
        if past.accepts(&item, &history, &change)? {
            corrections.push(change);
        }
    }
    if is_alone && corrections.is_empty() {
        return Ok(None);
    }

    let approved: Vec<_> = members.iter().map(|member| &member.approved).collect();
    let authors = authors_of(store, unit, &approved).await?;
    let scope = match scope {
        Some(change) => {
            let record = text(&snapshot["identity"], "scopeRecordId").unwrap_or_default();
            let material = material(store, &authors, record).await?;
            material.map(|material| (change, material))
        }
        None => None,
    };
    let is_owned = |author: &&Author| pictures::is_owned(author.kind());
    let has_picture = |author: &&Author| pictures::evidence_of(author).is_some();
    let of_approved: Vec<&Author> = authors.iter().filter(is_owned).collect();
    let late;
    let pictured: Vec<&Author> = if !needs_picture {
        Vec::new()
    } else if of_approved.iter().any(has_picture) {
        of_approved
    } else {
        late = current_authors(store, unit, &describing).await?;
        late.iter().filter(is_owned).collect()
    };
    let approved_variant = variant_field
        .as_ref()
        .and_then(|_| snapshot::variant(&snapshot, &authors));
    let is_late = approved_variant.is_none();
    let variant = approved_variant.or_else(|| {
        let _ = variant_field.as_ref()?;
        snapshot::variant(&snapshot, &current)
    });
    let is_corrected = !corrections.is_empty() || scope.is_some();
    if authors.is_empty()
        || (uncut.is_none()
            && back.is_none()
            && variant.is_none()
            && !is_corrected
            && !pictured.iter().any(has_picture))
    {
        return Ok(None);
    }

    let mut deciding: Vec<&Author> = authors.iter().chain(pictured.iter().copied()).collect();
    if is_corrected || (variant.is_some() && is_late) {
        deciding.extend(&current);
    }
    let pins = author::pinned(deciding);
    let blueprint = text(&plan["catalogMapping"], "blueprintId");
    let wanted = target::Wanted {
        candidate: unit.candidate,
        snapshot: &snapshot,
        bound: Some(id),
        reuse: &[],
        blueprint: blueprint.unwrap_or_default(),
    };
    let session = acquired(store, wanted, &pins).await?;
    let target = held(&session)?;
    if target.blueprint() != blueprint || !target::same_language(target, language) {
        return Ok(None);
    }
    let baseline = session.evidence.item_history(id);
    verified(baseline, &plan, Expected::Followed)?;
    let order = if let Some(uncut) = uncut.filter(|uncut| is_still(target, uncut)) {
        Some(Order::Recut {
            item: id.into(),
            current: uncut,
            corner,
        })
    } else if lacks_picture(target, baseline) {
        // Records that disagree leave it without one.
        pictures::choose(&pictured, id, target).unwrap_or_default()
    } else {
        None
    };
    let variant = variant_field.zip(variant).map(|(field, value)| Change {
        field,
        value: value.into(),
    });
    Ok(Some(Found {
        plan,
        session,
        profiles: pins,
        order,
        back,
        variant,
        corrections,
        scope,
        candidate,
    }))
}

fn is_still(item: &Item, picture: &Value) -> bool {
    pictures::uncut(item).is_some_and(|held| alike(held, picture))
}

/// The last step: what is still lacking is written together.
pub(super) async fn finish<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    found: Found,
    made: Option<Made>,
) -> Result<Told, Failed<S>> {
    let done = added(store, unit, found, made).await;
    spared(done, || complete(unit.candidate))
}

async fn added<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    found: Found,
    made: Option<Made>,
) -> Result<Told, Failed<S>> {
    let Found {
        candidate,
        plan,
        mut session,
        profiles,
        order,
        back,
        variant,
        mut corrections,
        scope,
    } = found;
    let snapshot = candidate.snapshot.as_ref().unwrap_or(&Value::Null);
    let past = Past {
        unit,
        snapshot,
        plan: &plan,
        choices: &candidate.resolved,
    };
    let target = held(&session)?.clone();
    let baseline = session.evidence.item_history(&session.target).to_vec();
    let mut commands = Vec::new();
    let mut assets = Value::Null;
    match order.as_ref().zip(made.as_ref()) {
        Some((Order::Recut { current, .. }, Ok(Some(set)))) => {
            commands.extend(pictures::replaced(&target, current, set));
        }
        Some((Order::Recut { .. }, Ok(None) | Err(_))) => {
            assets = json!({ "diagnosticCode": pictures::DIAGNOSTIC });
        }
        Some((order, made)) => {
            assets = pictures::planned(order, made)?.unwrap_or_default();
            if let [set] = list(&assets, "productAssetSets") {
                commands.extend([pictures::images(set), pictures::sets(&json!([set]))]);
            }
        }
        None => {}
    }
    commands.extend(back.filter(|_| lacks_back(&target, &baseline)));
    let variant = variant.filter(|change| lacks_field(&target, &baseline, &change.field));
    commands.extend(variant.map(|change| change.command()));
    if let Some((change, material)) = scope
        && past.accepts(&target, &baseline, &change)?
    {
        for (stream, version) in material {
            session.guard(&stream, version)?;
        }
        corrections.push(change);
    }
    let mut corrected = Vec::new();
    for change in &corrections {
        if past.accepts(&target, &baseline, change)? {
            corrected.extend(target.decide(&change.command())?);
        }
    }
    let mut events: Vec<Written> = Vec::new();
    for command in &commands {
        events.extend(target.decide(command)?);
    }

    if events.is_empty() && corrected.is_empty() {
        if assets["diagnosticCode"].is_null() {
            return Ok(complete(unit.candidate));
        }
        let mut told = skipped(unit.candidate, UNPICTURED);
        told.value["diagnosticCode"] = pictures::DIAGNOSTIC.into();
        return Ok(told);
    }
    let stream = session.item_stream();
    let first = Write {
        stream: stream.clone(),
        expected: baseline.len(),
        events,
    };
    let expected = baseline.len() + first.events.len();
    let corrected = Write {
        stream,
        expected,
        events: corrected,
    };
    super::sized(&corrected)?;
    // A profile may have been withdrawn while the picture was made.
    allowed(store, &profiles).await?;
    let writes = session.fenced(vec![first])?;
    must::<S>(stored(store, &writes).await?)?;
    if !corrected.events.is_empty() {
        must::<S>(store.correct(&corrected, unit.candidate).await?)?;
    }
    let none = Value::Null;
    let application = candidate.application.as_ref().unwrap_or(&none);
    Ok(promoted(&candidate, application, &assets))
}

/// The profile of an entry of the registry as `Mapping::load` reads it.
fn told(profile: &Value) -> Value {
    json!({
        "displayName": profile["displayName"],
        "normalizedObservationMapping": { "kind": profile["normalizedKind"] },
        "catalogFieldMapping": profile["catalogFieldMapping"],
    })
}

/// The one blueprint its profiles name, if they name one.
fn back_of<'a>(plan: &'a Value, profiles: &[&'a Value]) -> Option<&'a str> {
    let own = text(&plan["catalogMapping"], "blueprintKey");
    let keys: IndexSet<&str> = match own {
        Some(own) => IndexSet::from([own]),
        None => {
            let keys = profiles.iter();
            keys.filter_map(|of| text(&of["catalogFieldMapping"], "blueprintKey"))
                .collect()
        }
    };
    let key = keys.first().copied().filter(|key| !key.is_empty());
    key.filter(|_| keys.len() == 1)
}

/// `plansCardVariant`
fn names_variant(plan: &Value) -> bool {
    let mut fields = list(&plan["catalogMapping"], "fields").iter();
    fields.any(|field| field["fieldPath"] == "catalogItem.cardVariant")
}

fn has(history: &[Entry], kind: &str) -> bool {
    history.iter().any(|entry| entry.kind == kind)
}

/// `needsCandidatePicture`
fn lacks_picture(item: &Item, history: &[Entry]) -> bool {
    item.is_open()
        && list(&item.told, "productAssetSets").is_empty()
        && !has(history, item::ASSETS_SET)
}

/// `needsImageFallback`
fn lacks_back(item: &Item, history: &[Entry]) -> bool {
    item.is_open() && item.told["imageFallback"].is_null() && !has(history, item::FALLBACK_SET)
}

fn sets(entry: &Entry, field: &str) -> bool {
    entry.kind == FIELD_SET && entry.payload["fieldId"] == field
}

/// `needsFieldValue`
fn lacks_field(item: &Item, history: &[Entry], field: &str) -> bool {
    item.is_open() && !history.iter().any(|entry| sets(entry, field))
}

/// `resolveCurrentAuthors`: none where what the records say now cannot be promoted.
async fn current_authors<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    revisions: &[&source::Revision],
) -> Result<Vec<Author>, Failed<S>> {
    let open = revisions.iter().copied();
    let open: Vec<_> = open.filter(|of| of.status != "rejected").collect();
    let error = match authors_of(store, unit, &open).await {
        Err(error) => error,
        authors => return authors,
    };
    let refusal = error.refused()?;
    if refusal.code.is_some() {
        return Ok(Vec::new());
    }
    Err(refusal.into())
}

/// `readScopeMaterial`: the streams that lead each of these to its scope, or None if one leads
/// anywhere else.
async fn material<S: Store>(
    store: &mut S,
    authors: &[Author],
    scope: &str,
) -> Result<Option<Vec<(String, usize)>>, Failed<S>> {
    let mut all = Vec::new();
    for author in authors {
        let mut hierarchy = Hierarchy::new(store, false);
        let facts = author.revision.facts();
        let found = hierarchy.material(&author.version.profile, facts, scope);
        match found.await {
            Ok(found) if found == scope => all.extend(hierarchy.versions),
            Ok(_) => return Ok(None),
            Err(error) => {
                let refusal = error.refused()?;
                if is_unresolvable(&refusal) {
                    return Ok(None);
                }
                return Err(refusal.into());
            }
        }
    }
    Ok(Some(all))
}

impl Past<'_> {
    /// `isReviewed`
    fn is_reviewed(&self, path: &Value) -> bool {
        let mut entries = list(self.snapshot, "fieldProvenance").iter();
        let mut choices = self.choices.iter();
        entries.any(|entry| entry["fieldPath"] == *path && entry["confidence"] == "manual")
            || choices.any(|choice| choice["fieldPath"] == *path)
    }

    fn fields(&self) -> &[Value] {
        match self.plan["mode"] == "link-existing" {
            true => &[],
            false => list(&self.plan["catalogMapping"], "fields"),
        }
    }

    /// `correctableFields`: each with its field.
    fn correctable(&self) -> Vec<(&'static str, String)> {
        let mut all = Vec::new();
        for name in CORRECTABLE {
            let path = Value::from(snapshot::path_of(name));
            let mut fields = self.fields().iter();
            let field = fields.find(|field| field["fieldPath"] == path);
            let Some(field) = field.and_then(|field| text(field, "fieldId")) else {
                continue;
            };
            let mut commands = list(self.plan, "commands").iter();
            let is_planned = commands.any(|command| {
                command["type"] == "SetCatalogItemFieldValue" && command["fieldId"] == field
            });
            if is_planned && !self.is_reviewed(&path) {
                all.push((name, field.to_owned()));
            }
        }
        all
    }

    /// `scopeReferenceCorrection`
    fn scope(&self) -> Option<Change> {
        let mut fields = self.fields().iter();
        let field = fields.find(|field| field["valueKind"] == "reference-record")?;
        let scope = &self.snapshot["identity"]["scopeRecordId"];
        let is_wrong = field["referenceRecordId"] != *scope;
        (is_wrong && !self.is_reviewed(&field["fieldPath"])).then_some(Change {
            field: text(field, "fieldId")?.to_owned(),
            value: json!({ "referenceId": scope }),
        })
    }

    fn stated(&self, name: &str, facts: &Value) -> Option<Value> {
        let stated = facts::stated(name, facts, &self.snapshot["identity"])?;
        let (value, is_fallback) = stated;
        (!is_fallback).then_some(value)
    }

    /// `differsFromItem`
    fn differs(&self, facts: &Value, fields: &[(&str, String)], item: &Item) -> bool {
        fields.iter().any(|(name, field)| {
            let stated = self.stated(name, facts);
            let both = item.field(field).zip(stated);
            both.is_some_and(|(held, stated)| !facts::equal(held, &stated))
        })
    }

    /// `correctedFields`
    fn corrected(&self, fields: &[(&'static str, String)], authors: &[Author]) -> Vec<Change> {
        let mut changes = Vec::new();
        for (name, field) in fields {
            let stated = authors.iter();
            let stated = stated.filter_map(|author| self.stated(name, author.revision.facts()));
            let stated: Vec<Value> = stated.collect();
            if let Some(value) = stated.first()
                && stated.iter().all(|other| facts::equal(other, value))
            {
                changes.push(Change {
                    field: field.clone(),
                    value: value.clone(),
                });
            }
        }
        changes
    }

    /// `acceptsCorrection`: only a value the plan itself wrote, or a correction of its candidate,
    /// is corrected.
    fn accepts(&self, item: &Item, history: &[Entry], change: &Change) -> Result<bool, Refusal> {
        let held = item.field(&change.field).filter(|_| item.is_open());
        if held.is_none_or(|held| facts::equal(held, &change.value)) {
            return Ok(false);
        }
        let last = history.iter().rposition(|entry| sets(entry, &change.field));
        let end = verified(history, self.plan, Expected::Followed)?;
        let baseline = self.plan["targetBaseline"]["streamVersion"].as_u64();
        let baseline = baseline.and_then(|at| usize::try_from(at).ok());
        let Some(last) = last else { return Ok(false) };
        let is_planned = baseline.is_some_and(|from| (from..end).contains(&last));
        Ok(is_planned || history[last].corrects.as_deref() == Some(self.unit.candidate))
    }
}
