//! The Merge Candidates of a set that was recorded: what is read for them, and their commits.
use super::{BATCH, STREAMS, TRIES, Turn, at, listed, versions};
use crate::candidates::{
    MATCHED, Row, STREAM,
    matching::{Finishes, Mapping, Units, candidates},
    plan::{
        Evidence, Import, Linked, Loaded, Plan, Refresh, Stop, Write, reason, scope_of, without,
    },
    references::References,
    stored::{Candidate, observation},
};
use crate::record;
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{
    By, Correction, Entry, Refusal, item,
    source::{self, Revision},
    text,
};
use chase_sets_catalog_sync_scope_planner::{game, mapping};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Error,
        append::{Append, Context, Decided, now},
        lane::{Claim, Halt, Held},
    },
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::Arc,
};

/// How many streams are read at once.
const PAGE: usize = 50;
/// How often Items are linked again that changed meanwhile.
const LINKS: usize = 5;

/// `listAcceptedProviderScopeMappingsForProviders`
const MAPPINGS: &str = "SELECT provider_key, unit_key, scope_record_id, product_line_id,
            series_id, set_id, set_name, language_coordinates->>'languageCode'
     FROM catalog_provider_scope_mappings
     WHERE provider_key = ANY($1) AND review_status IN ('accepted', 'auto-accepted')
     ORDER BY provider_key ASC, unit_key ASC, scope_record_id ASC";
/// `listCatalogMergeCandidateIdsForScopeRecords`
const SCOPED: &str = "SELECT candidate_id
     FROM catalog_merge_candidates
     WHERE scope_record_id = ANY($1)
     ORDER BY candidate_id ASC";
/// `listSourceObservationsByIds`
const ROWS: &str = "SELECT observation_id, sync_run_id, provider_key, external_key, language_code,
            source_record_hash, source_profile_key, source_profile_version,
            source_mapping_fingerprint,
            to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'),
            normalized, status, promoted_catalog_item_id
     FROM catalog_source_observations
     WHERE observation_id = ANY($1)
     ORDER BY observation_id ASC";

/// `persistCatalogMergeCandidatesFromObservations` of what an import recorded, and what its
/// outcome says of it. An import that was interrupted begins again: what is written already is as
/// it should be.
pub(super) async fn persist(
    claim: &mut Claim<'_, '_>,
    turn: &Turn<'_>,
    rows: &[Row],
) -> Result<Option<String>, Halt> {
    turn.pace.may_go_on(claim)?;
    let mut tries = 0;
    let (plan, left_out) = loop {
        tries += 1;
        let done = match prepare(claim, rows).await {
            Ok(of) => write(claim, turn, &of.0).await.map(|()| of),
            Err(halt) => Err(halt),
        };
        match done {
            // A review of one of them meanwhile, most likely.
            Err(Halt::Error(Error::Database)) if tries < TRIES && turn.pace.may_try_again() => {}
            done => break done?,
        }
    };
    let linked = link(claim, turn, &plan.refreshes).await?;
    let reviewed = reason(plan.changed, linked, plan.pending);
    let told: Vec<String> = [left_out, reviewed].into_iter().flatten().collect();
    Ok((!told.is_empty()).then(|| told.join(" ")))
}

/// Reads all that decides what becomes of the candidates, and says what was recorded and is in none.
async fn prepare(
    claim: &mut Claim<'_, '_>,
    recorded: &[Row],
) -> Result<(Plan, Option<String>), Halt> {
    let at = now()?;
    let own: Vec<&Row> = recorded.iter().collect();
    let (units, mappings) = places(claim, &own).await?;
    let (first, unplaced) = candidates(&own, &units, &mappings, &Finishes::new(), &at);
    let imported: HashSet<&str> = own.iter().map(|row| row.id.as_str()).collect();
    let scopes: HashSet<String> = first
        .iter()
        .map(|one| scope_of(&one.snapshot).to_owned())
        .collect();
    if scopes.is_empty() {
        return Ok((Plan::default(), without(imported.len(), &unplaced)));
    }
    let mut loaded = Loaded::default();
    let mut wanted: BTreeSet<String> = scoped(claim, &scopes).await?.into_iter().collect();
    wanted.extend(first.into_iter().map(|one| one.id));
    let (all, finishes, batch, mut unplaced) = loop {
        load(claim, &mut loaded, wanted.iter()).await?;
        let mut all = members(claim, &loaded, &scopes).await?;
        all.extend(recorded.iter().map(|row| (row.id.clone(), row.clone())));
        let of: Vec<&Row> = all.values().collect();
        let (units, mappings) = places(claim, &of).await?;
        let finishes = loaded.held_finishes(&scopes, &all);
        let (batch, unplaced) = candidates(&of, &units, &mappings, &finishes, &at);
        if !batch
            .iter()
            .all(|one| scopes.contains(scope_of(&one.snapshot)))
        {
            let words = "Catalog Merge Candidate refresh crossed outside the touched scopes; import failed closed.";
            return Err(Halt::Fail(words.into()));
        }
        let unloaded = batch.iter().filter(|one| loaded.of(&one.id).is_none());
        wanted = unloaded.map(|one| one.id.clone()).collect();
        if wanted.is_empty() {
            break (all, finishes, batch, unplaced);
        }
    };
    unplaced.retain(|id, _| imported.contains(id.as_str()));
    let left_out = without(imported.len(), &unplaced);
    let mut evidence = Evidence::new();
    loop {
        let import = Import {
            loaded: &loaded,
            scopes: &scopes,
            rows: &all,
            evidence: &evidence,
            finishes: &finishes,
            now: &at,
        };
        match import.plan(batch.clone()) {
            Ok(plan) => return Ok((plan, left_out)),
            Err(Stop::Refused(words)) => return Err(Halt::Fail(words)),
            Err(Stop::Unread(asked)) => {
                let read = seen(claim, asked).await?;
                evidence.extend(read);
            }
        }
    }
}

/// The unit of each profile version of these rows' providers, and where their sets belong.
async fn places(claim: &mut Claim<'_, '_>, rows: &[&Row]) -> Result<(Units, Vec<Mapping>), Halt> {
    let providers = rows
        .iter()
        .map(|row| js::trim(&row.provider).to_lowercase());
    let providers: BTreeSet<String> = providers.collect();
    let providers: Vec<String> = providers.into_iter().collect();
    let read = async |held: &mut Held<'_, '_>| {
        let mut units = Units::default();
        for provider in &providers {
            for stored in versions(&**held, provider).await? {
                let of = &stored.version;
                units.add(&of.provider, &of.key, &of.version, &of.unit);
            }
        }
        let mut mappings = Vec::new();
        for row in held.rows(MAPPINGS, &[&providers]).await? {
            mappings.push(Mapping {
                provider: at(&row, 0)?,
                unit: at(&row, 1)?,
                scope: at(&row, 2)?,
                line: at(&row, 3)?,
                series: at(&row, 4)?,
                set: at(&row, 5)?,
                name: at(&row, 6)?,
                language: at(&row, 7)?,
            });
        }
        let sealed = sealed(held, &mappings).await?;
        mappings.extend(sealed);
        Ok((units, mappings))
    };
    claim.on(read).await
}

/// The rest of `listPlacingProviderScopeMappings`: a sealed product names its set in full, while
/// its mapping has the name TCGplayer lists it by. Such a mapping is known by the set's id too.
async fn sealed(held: &Held<'_, '_>, mappings: &[Mapping]) -> Result<Vec<Mapping>, Halt> {
    let trimmed = |of: &Option<String>| {
        let of = of.as_deref().map(js::trim).unwrap_or_default();
        (!of.is_empty()).then(|| of.to_owned())
    };
    let named = mappings.iter().filter_map(|of| {
        let named = mapping::Mapping {
            unit_key: js::trim(&of.unit).to_owned(),
            product_line_id: trimmed(&of.line),
            set_id: trimmed(&of.set),
            // The name is kept as the browser gave it.
            set_name: of.name.clone().filter(|name| !name.is_empty()),
            language_code: trimmed(&of.language).map(|language| language.to_lowercase()),
            ..mapping::Mapping::default()
        };
        let line = game::sealed_line(&named.unit_key)?;
        named.names_a_set_of(line).then_some((of, line, named))
    });
    let named: Vec<_> = named.collect();
    if named.is_empty() {
        return Ok(Vec::new());
    }
    let asked: Vec<_> = named.iter().map(|(.., named)| named).collect();
    let sets = listed(&**held, &asked).await?;
    let placed = named.iter().filter_map(|(of, line, named)| {
        let found = named.found(*line, &sets)?;
        Some(Mapping {
            set: Some(found.set_name_id.to_string()),
            name: None,
            ..(*of).clone()
        })
    });
    Ok(placed.collect())
}

async fn scoped(claim: &mut Claim<'_, '_>, scopes: &HashSet<String>) -> Result<Vec<String>, Halt> {
    let scopes: Vec<&str> = scopes.iter().map(String::as_str).collect();
    let read = async |held: &mut Held<'_, '_>| {
        let rows = held.rows(SCOPED, &[&scopes]).await?;
        let ids: Result<Vec<String>, Error> = rows.iter().map(|row| at(row, 0)).collect();
        Ok(ids?)
    };
    claim.on(read).await
}

/// Reads the streams with these names, a page at a time, and gives each one's events to `take`.
async fn streams(
    claim: &mut Claim<'_, '_>,
    names: &[String],
    mut take: impl FnMut(&str, Vec<Entry>) -> Result<(), Halt>,
) -> Result<(), Halt> {
    for names in names.chunks(PAGE) {
        let read = async |held: &mut Held<'_, '_>| Ok(histories(held, names).await?);
        let mut read = claim.on(read).await?;
        for name in names {
            take(name, read.remove(name).unwrap_or_default())?;
        }
    }
    Ok(())
}

async fn histories(
    held: &Held<'_, '_>,
    names: &[String],
) -> Result<HashMap<String, Vec<Entry>>, Error> {
    let mut histories: HashMap<String, Vec<Entry>> = HashMap::new();
    for row in held.rows(STREAMS, &[&names]).await? {
        let (stream, version): (String, i64) = (at(&row, 0)?, at(&row, 1)?);
        let history = histories.entry(stream).or_default();
        if usize::try_from(version) != Ok(history.len() + 1) {
            return Err(Error::Handler);
        }
        let corrected: Option<String> = at(&row, 4)?;
        history.push(Entry {
            kind: at(&row, 2)?,
            payload: at(&row, 3)?,
            by: corrected.as_deref().map(Correction::of).map(By::Candidate),
            at: None,
        });
    }
    Ok(histories)
}

async fn load(
    claim: &mut Claim<'_, '_>,
    loaded: &mut Loaded,
    ids: impl Iterator<Item = &String>,
) -> Result<(), Halt> {
    let names: Vec<String> = ids.map(|id| format!("{STREAM}{id}")).collect();
    let take = |name: &str, history: Vec<Entry>| {
        let mut candidate = Candidate::default();
        for Entry { kind, payload, .. } in &history {
            candidate.follow(kind, payload).map_err(Halt::Fail)?;
        }
        loaded.add(name[STREAM.len()..].to_owned(), candidate);
        Ok(())
    };
    streams(claim, &names, take).await
}

/// The observations that the open candidates of these scopes have, as far as they take part. One
/// that the projection has not written yet is read from its stream: `listMemberRows`.
async fn members(
    claim: &mut Claim<'_, '_>,
    loaded: &Loaded,
    scopes: &HashSet<String>,
) -> Result<HashMap<String, Row>, Halt> {
    let open = loaded
        .open(scopes)
        .into_iter()
        .filter_map(|id| loaded.of(id));
    let ids = open.flat_map(Candidate::members).filter_map(observation);
    let ids: BTreeSet<&str> = ids.collect();
    let ids: Vec<&str> = ids.into_iter().collect();
    let mut rows = HashMap::new();
    for ids in ids.chunks(10 * PAGE) {
        let read = async |held: &mut Held<'_, '_>| {
            let rows = held.rows(ROWS, &[&ids]).await?;
            let rows: Result<Vec<Row>, Error> = rows.iter().map(projected).collect();
            Ok(rows?)
        };
        let read = claim.on(read).await?.into_iter();
        rows.extend(read.map(|row| (row.id.clone(), row)));
    }
    let unseen = ids.iter().filter(|id| !rows.contains_key(**id));
    let unseen: Vec<String> = unseen.map(|id| format!("{}{id}", record::STREAM)).collect();
    streams(claim, &unseen, |name, history| {
        if history.is_empty() {
            return Ok(());
        }
        let id = &name[record::STREAM.len()..];
        let source =
            source::fold(id, &history).map_err(|Refusal { words, .. }| Halt::Fail(words))?;
        rows.extend(streamed(source.latest()).map(|row| (id.to_owned(), row)));
        Ok(())
    })
    .await?;
    if rows.len() != ids.len() {
        let words = "Catalog Merge Candidate refresh could not prove every existing member row; import failed closed.";
        return Err(Halt::Fail(words.into()));
    }
    rows.retain(|_, row| MATCHED.contains(&row.status.as_str()));
    Ok(rows)
}

fn projected(row: &tokio_postgres::Row) -> Result<Row, Error> {
    Ok(Row {
        id: at(row, 0)?,
        run: at(row, 1)?,
        provider: at(row, 2)?,
        external: at(row, 3)?,
        language: at(row, 4)?,
        hash: at(row, 5)?,
        profile: at(row, 6)?,
        version: at(row, 7)?,
        fingerprint: at(row, 8)?,
        observed_at: at(row, 9)?,
        normalized: Arc::new(at(row, 10)?),
        status: at(row, 11)?,
        item: at(row, 12)?,
    })
}

/// `recordedSourceObservationRow`
fn streamed(of: &Revision) -> Option<Row> {
    let run = of
        .run
        .as_deref()
        .map(js::trim)
        .filter(|run| !run.is_empty());
    Some(Row {
        id: of.id.clone(),
        run: run.map(str::to_owned),
        provider: of.provider.clone(),
        external: of.external.clone(),
        language: of.language.clone(),
        hash: of.hash.clone(),
        profile: of.profile.clone(),
        version: of.profile_version.clone(),
        fingerprint: of.mapping_fingerprint.clone(),
        observed_at: of.observed_at.clone().filter(|at| !at.is_empty())?,
        normalized: of.normalized.clone()?,
        status: of.status.clone(),
        item: of.item.clone(),
    })
}

/// `reviewedNormalizedEvidence` of each member: what the revisions said that its candidate was
/// made of.
async fn seen(claim: &mut Claim<'_, '_>, asked: Vec<(String, Value)>) -> Result<Evidence, Halt> {
    let id = |member: &Value| observation(member).unwrap_or_default().to_owned();
    let mut by_stream: HashMap<String, Vec<(String, Value)>> = HashMap::new();
    for (candidate, member) in asked {
        let stream = format!("{}{}", record::STREAM, id(&member));
        by_stream
            .entry(stream)
            .or_default()
            .push((candidate, member));
    }
    let names: Vec<String> = by_stream.keys().cloned().collect();
    let mut evidence = Evidence::new();
    streams(claim, &names, |name, history| {
        // An unreadable history shows nothing.
        let source = source::fold(&name[record::STREAM.len()..], &history).ok();
        for (candidate, member) in &by_stream[name] {
            let shown = source
                .as_ref()
                .and_then(|source| shown(member, &source.revisions));
            evidence.insert((candidate.clone(), id(member)), shown);
        }
        Ok(())
    })
    .await?;
    Ok(evidence)
}

fn shown(member: &Value, revisions: &[Revision]) -> Option<Vec<Arc<Value>>> {
    let of = |name| text(member, name).unwrap_or_default();
    // A projected time can have three digits more, which are zeros.
    let short = |at: &str| match at.strip_suffix("000Z") {
        Some(short) if short.len() == 23 => format!("{short}Z"),
        _ => at.to_owned(),
    };
    let is_it = |one: &&Revision| {
        [
            &one.provider,
            &one.external,
            &one.hash,
            &one.profile,
            &one.profile_version,
        ] == [
            of("providerKey"),
            of("externalKey"),
            of("sourceRecordHash"),
            of("sourceProfileKey"),
            of("sourceProfileVersion"),
        ] && one.mapping_fingerprint == of("sourceMappingFingerprint")
            && one.run.as_deref() == text(member, "syncRunId")
            && one.observed_at.as_deref().map(short) == Some(short(of("observedAt")))
    };
    let shown = revisions
        .iter()
        .filter(is_it)
        .map(|one| one.normalized.clone());
    let shown: Vec<Arc<Value>> = shown.collect::<Option<_>>()?;
    (!shown.is_empty()).then_some(shown)
}

/// The commits of a plan. What one candidate hands to another is in one of them.
async fn write(claim: &mut Claim<'_, '_>, turn: &Turn<'_>, plan: &Plan) -> Result<(), Halt> {
    let together = plan.together.iter().map(Vec::as_slice);
    for writes in together.chain(plan.apart.chunks(BATCH)) {
        turn.pace.may_go_on(claim)?;
        claim
            .on(async |held: &mut Held<'_, '_>| append(held, &turn.context, writes).await)
            .await?;
        turn.pace.wrote();
    }
    Ok(())
}

async fn append(held: &mut Held<'_, '_>, context: &Context, writes: &[Write]) -> Result<(), Halt> {
    let events = writes.iter().map(|write| {
        let decided = Decided {
            kind: write.kind,
            payload: write.event.clone(),
        };
        (format!("{STREAM}{}", write.id), write.version, [decided])
    });
    let events: Vec<_> = events.collect();
    let appends = events.iter().map(|(stream, loaded, events)| Append {
        stream,
        loaded: *loaded,
        events,
    });
    held.append_all(context, &appends.collect::<Vec<_>>())
        .await?;
    Ok(())
}

/// `linkReviewedCatalogItemReferences` of each Item: the references its candidates' reviewers have
/// not seen yet, and those of the finish it was corrected to. An Item can change after its candidate
/// was compared, so what depends on its finish is told from the version the links are written at.
async fn link(
    claim: &mut Claim<'_, '_>,
    turn: &Turn<'_>,
    refreshes: &[Refresh],
) -> Result<Linked, Halt> {
    let mut by_item: Vec<(&str, Vec<&References>)> = Vec::new();
    let mut places: HashMap<&str, usize> = HashMap::new();
    for Refresh { item, references } in refreshes {
        let place = *places.entry(item).or_insert_with(|| {
            by_item.push((item, Vec::new()));
            by_item.len() - 1
        });
        by_item[place].1.push(references);
    }
    let mut linked = Linked::default();
    for items in by_item.chunks(BATCH) {
        turn.pace.may_go_on(claim)?;
        let mut tries = 0;
        let done = loop {
            tries += 1;
            let link = async |held: &mut Held<'_, '_>| linked_of(held, &turn.context, items).await;
            match claim.on(link).await {
                Err(Halt::Error(Error::Database)) if tries < LINKS && turn.pace.may_try_again() => {
                }
                done => break done?,
            }
        };
        linked.linked += done.linked;
        linked.already += done.already;
        linked.refused += done.refused;
        if done.linked > 0 {
            turn.pace.wrote();
        }
    }
    Ok(linked)
}

async fn linked_of(
    held: &mut Held<'_, '_>,
    context: &Context,
    items: &[(&str, Vec<&References>)],
) -> Result<Linked, Halt> {
    let names = items.iter().map(|(id, _)| format!("{}{id}", item::STREAM));
    let names: Vec<String> = names.collect();
    let mut histories = histories(held, &names).await?;
    let (mut linked, mut writes) = (Linked::default(), Vec::new());
    for (name, (_, wanted)) in names.iter().zip(items) {
        let history = histories.remove(name).unwrap_or_default();
        let mut item = item::Item::read(&history).map_err(|_| Halt::from(Error::Handler))?;
        let mut events = Vec::new();
        for references in wanted {
            for reference in references.for_item(&item, &history) {
                let command = json!({
                    "type": "LinkExternalCatalogItemReference",
                    "providerKey": reference["providerKey"],
                    "externalKey": reference["externalKey"],
                });
                match item.take(&command) {
                    Ok(Some(written)) => {
                        linked.linked += 1;
                        events.push(written);
                    }
                    Ok(None) => linked.already += 1,
                    Err(_) => linked.refused += 1,
                }
            }
        }
        if !events.is_empty() {
            let loaded = i64::try_from(history.len()).map_err(|_| Error::State)?;
            writes.push((name, loaded, super::decided(events)?));
        }
    }
    let appends = writes.iter().map(|(stream, loaded, events)| Append {
        stream,
        loaded: *loaded,
        events,
    });
    let appends: Vec<_> = appends.collect();
    if !appends.is_empty() {
        held.append_all(context, &appends).await?;
    }
    Ok(linked)
}
