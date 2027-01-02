//! What an earlier promotion left out of an Item that this one can still add: a picture, its
//! card's own shape, the back of a card, its variant, facts its source corrected since, the finish
//! the card was printed in, and a name that can be read.
//! `backfillAppliedCandidateItem`.
use super::{
    super::{
        By, Correction, Entry, Refusal, alike,
        approval::Candidate,
        author::{self, Author, VARIANT_KINDS},
        facts,
        item::{self, DISPLAY_RESOLVED, FIELD_SET, Item, Written},
        keys::Pair,
        list,
        mapping::Mapping,
        operator,
        pictures::{self, Made, Order, Why},
        plan::{self, Mode, card_back, localized},
        profile::{Pinned, known, same},
        reference::{Hierarchy, is_unresolvable},
        session::Session,
        snapshot, source, target, text,
    },
    Expected, Failed, Fault, Member, Rest, Step, Store, Told, Unit, acquired, allowed, authors_of,
    follow, held, members, must, own, promoted, skipped, spared as spared_coded, stored, verified,
};
use chase_sets_projection_runner::js;
use indexmap::IndexSet;
use serde_json::{Value, json};

mod finish;
pub(super) mod rarity;

const COMPLETE: &str = "Catalog Merge Candidate application is already complete.";
/// `correctableFactKeys`: the facts a record may state better than when it was approved.
const CORRECTABLE: [&str; 4] = [NAME, "rarity", "productForm", "releaseYear"];
/// Corrected only while the Item goes by a name nobody can read or that TCGdex had before: see `Naming`.
const NAME: &str = "name";

/// What an Item lacks, and the hold on it.
#[derive(Debug, Clone)]
pub struct Found {
    pub(super) candidate: Candidate,
    plan: Value,
    session: Session,
    profiles: Vec<Pinned>,
    order: Option<Order>,
    /// What is asked for instead where the print's own picture can't be had.
    recut: Option<Order>,
    /// The card's one picture, if the order is for the print's own in its place.
    shared: Option<Value>,
    /// Why it has no picture, where one could not be had or not even be asked for.
    lost: Option<Why>,
    /// The command that shows a card's back while it has no picture.
    back: Option<Value>,
    variant: Option<Change>,
    corrections: Vec<Change>,
    finish: Option<finish::Finish>,
    naming: Naming,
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

/// When an Item may get another name.
#[derive(Debug, Clone, Default)]
struct Naming {
    /// The field that holds the name, if that may be corrected at all.
    field: Option<String>,
    /// The printed names that the provider's adapter has set aside, as an Item would hold them.
    aside: Vec<Value>,
    /// Whether TCGdex has a record of the card, and whether its name is another than the approved one.
    tcgdex: Option<bool>,
}

impl Naming {
    fn of(correctable: &[(&str, String)], authors: &[Author], members: &[&Member]) -> Self {
        let field = correctable.iter().find(|(name, _)| *name == NAME);
        let aside = authors.iter().filter_map(|author| {
            let card = author.revision.payload.get("card")?;
            Some(localized(js::trim(text(card, "unreadable_printed_name")?)))
        });
        let of_tcgdex = members
            .iter()
            .filter(|of| same(&of.current.provider, "tcgdex"));
        let is_other = |of: &&Member| of.approved.facts()["name"] != of.current.facts()["name"];
        Self {
            field: field.map(|(_, field)| field.clone()),
            aside: aside.collect(),
            tcgdex: of_tcgdex.map(is_other).reduce(|one, other| one || other),
        }
    }

    fn is_of(&self, change: &Change) -> bool {
        self.field.as_ref() == Some(&change.field)
    }

    /// Whether the title and the name are both still what a record said: one that was set aside
    /// (`goesByUnreadableName`), or the same one while TCGdex's is another (`goesByFormerTcgdexName`).
    /// Anyone's own words in either place differ from it, and then both stay. A name that was
    /// corrected before can also go back to the approved one.
    fn allows(&self, past: &Past<'_>, item: &Item, history: &[Entry], change: &Change) -> bool {
        if !self.is_of(change) {
            return true;
        }
        let held = item.field(&change.field);
        let Some(held) = held.filter(|held| alike(held, &item.told["title"])) else {
            return false;
        };
        let is_former = |is_other| is_other || past.wrote_last(history, &change.field);
        self.aside.iter().any(|aside| alike(held, aside)) || self.tcgdex.is_some_and(is_former)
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

fn unpictured(why: Why) -> String {
    let complete = COMPLETE.trim_end_matches('.');
    format!("{complete}; its picture could not be prepared: {why}.")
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
    let found = look(store, unit, candidate.clone()).await;
    let found = spared(found, || None)?;
    let Some(found) = found else {
        return Ok(follow(unit, candidate, complete(unit.candidate)));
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
        && providers.any(|of| {
            let key = text(of, "providerKey");
            key.is_some_and(|key| pictures::can_supply(key) || same(key, "tcgdex"))
        })
        && kinds().any(pictures::fills_later);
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
    let finish_field = past.finish();
    let scope = past.scope();
    if !can_picture
        && corner.is_none()
        && back.is_none()
        && varied.is_none()
        && correctable.is_empty()
        && finish_field.is_none()
        && scope.is_none()
    {
        return Ok(None);
    }

    let id = text(&plan, "catalogItemId").unwrap_or_default();
    let history = store.stream(&format!("{}{id}", item::STREAM)).await?;
    let item = Item::read(&history)?;
    let needs_picture = can_picture && lacks_picture(&item, &history);
    let uncut = corner.and_then(|_| pictures::uncut(&item)).cloned();
    let is_pokemon = kinds().any(|kind| kind == "pokemon-card") && past.is_told_by_tcgdex();
    let shared = pictures::only(&item).filter(|_| is_pokemon).cloned();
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
    let is_settled = correctable.is_empty() && finish_field.is_none();
    if is_alone && shared.is_none() && (is_settled || !item.is_open()) {
        return Ok(None);
    }
    let members = members(store, &snapshot, pictures::may_be_worked_out).await?;
    let refinished = match &finish_field {
        Some(field) => {
            let is_corrected = past.wrote_last(&history, field);
            finish::refinished(store, unit, &snapshot, &members, is_corrected).await?
        }
        None => Vec::new(),
    };
    let described = described(&members, &refinished);
    let describing: Vec<_> = described.iter().map(|of| &of.current).collect();
    let differs = |of: &&source::Revision| past.differs(of.facts(), &correctable, &item);
    let current =
        if !refinished.is_empty() || variant_field.is_some() || describing.iter().any(differs) {
            current_authors(store, unit, &describing).await?
        } else {
            Vec::new()
        };
    let naming = Naming::of(&correctable, &current, &described);
    let finish =
        finish_field.and_then(|field| finish::Finish::of(field, &refinished, &current, &members));
    let mut stated = past.corrected(&correctable, &current);
    stated.extend(finish.as_ref().map(|finish| finish.change.clone()));
    let mut corrections = Vec::new();
    for change in stated {
        if past.accepts(&item, &history, &change)? && naming.allows(&past, &item, &history, &change)
        {
            corrections.push(change);
        }
    }
    // Those that name the Item's own picture are asked too, so records that disagree leave it as it is.
    let names_another = |facts: &Value| {
        let mut shared = shared.iter();
        shared.any(|shared| pictures::is_of_another_print(facts, shared))
    };
    let printed = described.iter().map(|of| &of.current);
    let printed: Vec<_> = printed
        .filter(|of| pictures::names_print(of.facts()))
        .collect();
    let mut printed = match printed.iter().any(|of| names_another(of.facts())) {
        true => current_authors(store, unit, &printed).await?,
        false => Vec::new(),
    };
    if !printed.iter().any(|of| names_another(of.revision.facts())) {
        printed.clear();
    }
    if is_alone && corrections.is_empty() && printed.is_empty() {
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
    let is_filled = |author: &&Author| pictures::fills_later(author.kind());
    let has_picture = |author: &&Author| pictures::evidence_of(author).is_some();
    // An address that Catalog worked out gave the Item nothing so far, or it would not need one.
    let is_named =
        |author: &&Author| has_picture(author) && !pictures::is_worked_out(&author.revision);
    let of_approved: Vec<&Author> = authors.iter().filter(is_filled).collect();
    let late;
    let pictured: Vec<&Author> = if !needs_picture {
        Vec::new()
    } else if of_approved.iter().any(is_named) {
        of_approved
    } else {
        late = current_authors(store, unit, &describing).await?;
        let of_late: Vec<&Author> = late.iter().filter(is_filled).collect();
        match of_late.iter().any(has_picture) {
            true => of_late,
            false => of_approved,
        }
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
            && printed.is_empty()
            && back.is_none()
            && variant.is_none()
            && !is_corrected
            && !pictured.iter().any(has_picture))
    {
        return Ok(None);
    }

    let mut deciding: Vec<&Author> = authors.iter().chain(pictured.iter().copied()).collect();
    deciding.extend(&printed);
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
    let session = acquired(store, wanted).await?;
    let target = held(&session)?;
    if !target::accepts(store, blueprint, target.blueprint()).await?
        || !target::same_language(target, language)
    {
        return Ok(None);
    }
    let baseline = session.evidence.item_history(id);
    verified(baseline, &plan, Expected::Followed)?;
    let mut lost = None;
    // Records that disagree leave it as it is.
    let mut chosen = |of: &[&Author]| {
        pictures::choose(of, id, target).unwrap_or_else(|refusal| {
            let is_failed = refusal.code.as_deref() == Some(pictures::DIAGNOSTIC);
            lost = is_failed.then(Why::default);
            None
        })
    };
    // An operator's choice stays, and so does a picture that changed meanwhile.
    let shared = shared.filter(|shared| {
        !printed.is_empty()
            && pictures::only(target).is_some_and(|held| alike(held, shared))
            && !operator::shows(&session.evidence, id)
    });
    let recut = uncut.filter(|uncut| is_still(target, uncut));
    let mut recut = recut.map(|uncut| Order::Recut {
        item: id.into(),
        current: uncut,
        corner,
    });
    let printed: Vec<&Author> = printed.iter().collect();
    let order = shared.as_ref().and_then(|_| chosen(&printed));
    let order = order.or_else(|| match recut.take() {
        None if lacks_picture(target, baseline) => chosen(&pictured),
        recut => recut,
    });
    let variant = variant_field.zip(variant).map(|(field, value)| Change {
        field,
        value: value.into(),
    });
    Ok(Some(Found {
        plan,
        session,
        profiles: pins,
        order,
        recut,
        shared,
        lost,
        back,
        variant,
        corrections,
        finish,
        naming,
        scope,
        candidate,
    }))
}

fn is_still(item: &Item, picture: &Value) -> bool {
    pictures::uncut(item).is_some_and(|held| alike(held, picture))
}

impl Found {
    /// The picture to ask for after this one: where there is none of the print itself, the Item's own is
    /// cut to its card's shape.
    pub(super) fn instead(&mut self, made: Option<&Made>) -> Option<Order> {
        if matches!(made?, Ok(Some(_))) {
            return None;
        }
        self.order = Some(self.recut.take()?);
        let why = made?.as_ref().err().map(|unmade| unmade.why);
        self.lost = self.lost.or(why);
        self.order.clone()
    }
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
        recut: _,
        shared,
        lost,
        back,
        variant,
        mut corrections,
        finish,
        naming,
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
    let why = made.as_ref().and_then(|made| made.as_ref().err());
    let why = lost.or(why.map(|unmade| unmade.why)).unwrap_or_default();
    match order.as_ref().zip(made.as_ref()) {
        Some((Order::Recut { current, .. }, Ok(Some(set)))) => {
            commands.extend(pictures::replaced(&target, current, set));
            if lost.is_some() {
                assets = pictures::without();
            }
        }
        Some((Order::Recut { .. }, Ok(None) | Err(_))) => {
            assets = pictures::without();
        }
        Some((order, made)) => {
            // One that fails keeps nothing else from being added.
            let planned = pictures::planned(order, made);
            let planned = planned.unwrap_or_else(|_| Some(pictures::without()));
            assets = planned.unwrap_or_default();
            if let ([set], Some(shared)) = (list(&assets, "productAssetSets"), &shared) {
                commands.extend(pictures::replaced(&target, shared, set));
            } else if let [set] = list(&assets, "productAssetSets") {
                let shown = assets.get("imageUrls").map(|_| pictures::images(set));
                commands.extend(shown);
                commands.push(pictures::sets(&json!([set])));
            }
        }
        None if lost.is_some() => assets = pictures::without(),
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
    let (mut name, mut finished) = (None, None);
    let mut changes = Vec::new();
    for change in &corrections {
        if !past.accepts(&target, &baseline, change)?
            || !naming.allows(&past, &target, &baseline, change)
        {
            continue;
        }
        if naming.is_of(change) {
            name = Some(change);
        } else {
            changes.push(change.command());
            finished = finished.or(finish.as_ref().filter(|finish| finish.change == *change));
        }
    }
    let renamed = match name {
        Some(name) => {
            let others = [commands.as_slice(), &changes].concat();
            renamed(store, &target, &baseline, name, others).await?
        }
        None => Vec::new(),
    };
    let mut events: Vec<Written> = Vec::new();
    for command in &commands {
        events.extend(target.decide(command)?);
    }
    let mut corrected = Vec::new();
    for command in &changes {
        corrected.extend(target.decide(command)?);
    }
    corrected.extend(renamed);
    if let Some(finish) = finished {
        corrected.extend(finish.unlinked(&target)?);
    }

    if events.is_empty() && corrected.is_empty() {
        if assets["diagnosticCode"].is_null() {
            return Ok(complete(unit.candidate));
        }
        let mut told = skipped(unit.candidate, &unpictured(why));
        told.value["diagnosticCode"] = pictures::DIAGNOSTIC.into();
        return Ok(told);
    }
    let by = || By::Candidate(Correction::of(unit.candidate));
    events.extend(corrected.into_iter().map(|event| event.by(by())));
    let writes = session.append(events)?;
    // A profile may have been withdrawn while the picture was made.
    allowed(store, &profiles).await?;
    must::<S>(stored(store, &writes).await?)?;
    let none = Value::Null;
    let application = candidate.application.as_ref().unwrap_or(&none);
    Ok(promoted(&candidate, application, &assets))
}

/// `renameCommands`: the title, the name, and what readers are shown the Item as once `others` are
/// done too. An Item that never was shown another way keeps going by its own words. One that was
/// gets its template's, and stays as it is while those are not whole.
async fn renamed<S: Store>(
    store: &mut S,
    target: &Item,
    history: &[Entry],
    name: &Change,
    others: Vec<Value>,
) -> Result<Vec<Written>, Failed<S>> {
    let told = |member: &str| target.told.get(member).cloned().unwrap_or_default();
    let mut revised = json!({
        "type": "ReviseCatalogItemMetadata",
        "languageCode": told("languageCode"),
        "title": name.value,
        "subtitle": told("subtitle"),
    });
    // One that is sent as null would be written as an empty text.
    let description = told("description");
    if !description.is_null() {
        revised["description"] = description;
    }
    let rename = [revised, name.command()];
    let mut all = others;
    all.extend(rename.iter().cloned());
    let named = plan::named(Mode::Refresh, target.id().unwrap_or_default(), &all, target)?;
    let shown = if has(history, DISPLAY_RESOLVED) {
        let shown = store.identity(&named).await?;
        if shown.status != "resolved" {
            return Ok(Vec::new());
        }
        shown
    } else {
        own(&named, None)?
    };
    let mut events = Vec::new();
    for command in &rename {
        events.extend(target.decide(command)?);
    }
    events.push(target.shown(&shown, &store.now()?));
    Ok(events)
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
    fields.any(|field| field["fieldPath"] == finish::PATH)
}

fn has(history: &[Entry], kind: &str) -> bool {
    history.iter().any(|entry| entry.kind == kind)
}

/// `needsCandidatePicture`
fn lacks_picture(item: &Item, history: &[Entry]) -> bool {
    item.is_open()
        && list(&item.told, "productAssetSets").is_empty()
        // An operator can give the Item a picture by its address alone, or take it away.
        && list(&item.told, "imageUrls").is_empty()
        && !operator::removed(history)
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

/// What the records say now that still are of the product they were approved for, or of the same
/// card in the finish it is known to have now.
fn described<'a>(members: &'a [Member], refinished: &[&str]) -> Vec<&'a Member> {
    let same = members.iter().filter(
        |Member {
             approved, current, ..
         }| {
            refinished.contains(&current.id.as_str())
                || facts::same_product(approved.facts(), current.facts())
        },
    );
    same.collect()
}

/// `resolveCurrentAuthors`: none where what the records say now cannot be promoted.
pub(super) async fn current_authors<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    revisions: &[&source::Revision],
) -> Result<Vec<Author>, Failed<S>> {
    let open = revisions.iter().copied();
    let open: Vec<_> = open.filter(|of| of.status != "rejected").collect();
    spared_coded(authors_of(store, unit, &open).await)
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
        // Scryfall's adapter sets a printed name aside, and names of TCGdex are corrected.
        let members = list(self.snapshot, "membership").iter();
        let mut providers = members.filter_map(|of| text(of, "providerKey"));
        let can_rename = providers.any(|key| same(key, "scryfall") || same(key, "tcgdex"));
        let mut all = Vec::new();
        for name in CORRECTABLE {
            if name == NAME && !can_rename {
                continue;
            }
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

    fn is_told_by_tcgdex(&self) -> bool {
        let mut members = list(self.snapshot, "membership").iter();
        members.any(|of| text(of, "providerKey").is_some_and(|key| same(key, "tcgdex")))
    }

    /// `correctableFinishFieldId`: the field that holds a TCGdex card's finish, unless a reviewer
    /// settled it.
    fn finish(&self) -> Option<String> {
        let is_told = self.is_told_by_tcgdex();
        let path = Value::from(finish::PATH);
        // There are none in the plan of a linked Item.
        let mut fields = self.fields().iter().filter(|_| is_told);
        let field = fields.find(|field| field["fieldPath"] == path)?;
        let field = text(field, "fieldId").filter(|_| !self.is_reviewed(&path));
        field.map(str::to_owned)
    }

    /// `isCorrectedBy`: whether a correction of this candidate wrote the field last.
    fn wrote_last(&self, history: &[Entry], field: &str) -> bool {
        let last = history.iter().rev().find(|entry| sets(entry, field));
        let own = last.and_then(Entry::corrects);
        own.is_some_and(|own| own.candidate == self.unit.candidate)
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

    /// `statedFact`: as the Item's field holds it.
    fn stated(&self, name: &str, facts: &Value) -> Option<Value> {
        let stated = facts::stated(name, facts, &self.snapshot["identity"])?;
        let (value, is_fallback) = stated;
        let value = match value.as_str().filter(|_| name == NAME) {
            Some(name) => localized(name),
            None => value,
        };
        (!is_fallback).then_some(value)
    }

    /// `differsFromItem`
    fn differs(&self, facts: &Value, fields: &[(&str, String)], item: &Item) -> bool {
        fields.iter().any(|(name, field)| {
            let stated = self.stated(name, facts);
            let both = item.field(field).zip(stated);
            both.is_some_and(|(held, stated)| !alike(held, &stated))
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
                && stated.iter().all(|other| alike(other, value))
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
        if held.is_none_or(|held| alike(held, &change.value)) {
            return Ok(false);
        }
        let last = history.iter().rposition(|entry| sets(entry, &change.field));
        let end = verified(history, self.plan, Expected::Followed)?;
        let baseline = self.plan["targetBaseline"]["streamVersion"].as_u64();
        let baseline = baseline.and_then(|at| usize::try_from(at).ok());
        let Some(last) = last else { return Ok(false) };
        let is_planned = baseline.is_some_and(|from| (from..end).contains(&last));
        Ok(is_planned || self.wrote_last(history, &change.field))
    }
}
