//! Keeping what a provider listed, and proposing which scope record each new or changed
//! option stands for (`upsertProviderScopeObservations`, `proposeMappingsForTarget`).
use super::{Context, Count, KEEPING, Pass, Place, Stop, get, reading::Listing};
use crate::{
    mapping::{ACTOR, Candidate, Mapping},
    matching::{Codes, Matcher, ScopeRecord},
    observation::{Observation, Target},
    proposal::{Proposal, Proposing, Review},
    scope::{Kind, UNQUALIFIED},
    text,
};
use chase_sets_projection_runner::{
    js,
    postgres::{Error, Handler, job::Write},
};
use serde_json::{Value, json};
use std::collections::HashMap;
use tokio_postgres::Row;

/// How many options one transaction keeps. An option commits with the mappings it leads
/// to, so one whose mappings were not recorded counts as new again.
const BATCH: usize = 25;

/// `acc_identity_system`, whoever proposes.
const ACCOUNT: &str = "acc_identity_system";

/// How often a batch is written in all when the database could not take it, as after a
/// deadlock with an operator extension's post.
const ATTEMPTS: usize = 3;

/// `upsertProviderScopeObservations` of several options of one target. Returns the ids
/// of those that are new or changed, and whether each is new.
pub(super) const STORE: &str = "WITH listed AS (
         SELECT external_id, label, parents, image_url, metadata, observation_hash
         FROM jsonb_to_recordset($6::text::jsonb) AS listed (
           external_id text, label text, parents jsonb, image_url text, metadata jsonb, observation_hash text
         )
       ), prior AS (
         SELECT stored.external_id, stored.observation_hash
         FROM catalog_provider_scope_observations stored
         JOIN listed ON listed.external_id = stored.external_id
         WHERE stored.provider_key = $1
           AND stored.unit_key = $2
           AND stored.scope_kind = $3
           AND stored.language_code = $5
       ), written AS (
       INSERT INTO catalog_provider_scope_observations (
         provider_key, unit_key, scope_kind, source_query_kind, language_code,
         external_id, label, parents, image_url, metadata, observation_hash,
         scan_id, scanned_at, first_observed_at, updated_at
       )
       SELECT $1::text, $2::text, $3::text, $4::text, $5::text,
              external_id, label, parents, image_url, metadata, observation_hash,
              $7::text, $8::text::timestamptz, $8::text::timestamptz, now()
       FROM listed
       ON CONFLICT (provider_key, unit_key, scope_kind, language_code, external_id) DO UPDATE SET
         source_query_kind = EXCLUDED.source_query_kind,
         label = EXCLUDED.label,
         parents = EXCLUDED.parents,
         image_url = EXCLUDED.image_url,
         metadata = EXCLUDED.metadata,
         observation_hash = EXCLUDED.observation_hash,
         scan_id = EXCLUDED.scan_id,
         scanned_at = EXCLUDED.scanned_at,
         updated_at = now()
       )
       SELECT listed.external_id, prior.external_id IS NULL
       FROM listed
       LEFT JOIN prior ON prior.external_id = listed.external_id
       WHERE prior.observation_hash IS DISTINCT FROM listed.observation_hash";

/// `loadCanonicalScopeRecords`: those of a domain, and of the language edition `$2` where
/// it names one. `$3` takes the ones that record no edition as well.
pub(super) const RECORDS: &str = "SELECT records.scope_record_id,
            records.reference_record_id,
            records.reference_record_key,
            records.scope_kind,
            records.name,
            records.official_set_code,
            to_char(records.release_date, 'YYYY-MM-DD'),
            COALESCE(
              array_agg(aliases.alias_type ORDER BY aliases.alias_hash)
                FILTER (WHERE aliases.alias_hash IS NOT NULL),
              '{}'
            ),
            COALESCE(
              array_agg(aliases.normalized_alias_text ORDER BY aliases.alias_hash)
                FILTER (WHERE aliases.alias_hash IS NOT NULL),
              '{}'
            )
     FROM catalog_scope_records records
     LEFT JOIN catalog_reference_record_aliases aliases
       ON aliases.reference_record_id = records.reference_record_id
      AND aliases.review_status IN ('accepted', 'auto-accepted')
      AND aliases.alias_type IN ('set-equivalent', 'series-equivalent')
     WHERE records.product_domain = $1
       AND records.lifecycle_status IN ('draft', 'active')
       AND ($2::text IS NULL OR records.language_editions ? $2
         OR ($3::boolean AND records.language_editions = '[]'::jsonb))
     GROUP BY records.scope_record_id";
/// `listCanonicalScopeRecordProposals`, of the same.
pub(super) const PROPOSALS: &str = "SELECT scope_record_id, scope_kind, name, official_set_code,
            to_char(release_date, 'YYYY-MM-DD'), review_status, accepted_scope_record_id
     FROM catalog_scope_record_proposals
     WHERE product_domain = $1
       AND ($2::text IS NULL OR language_editions ? $2
         OR ($3::boolean AND language_editions = '[]'::jsonb))
     ORDER BY first_proposed_at DESC, proposal_id ASC
     LIMIT 2000";
/// `proposeCanonicalScopeRecord`. Those of a batch share its time.
pub(super) const PROPOSE: &str = "INSERT INTO catalog_scope_record_proposals (
       proposal_id, scope_record_id, product_domain, scope_kind, name, normalized_name,
       official_set_code, release_date, language_editions, parent_external_ids,
       review_status, evidence, first_proposed_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::date, $9::text::jsonb, $10::text::jsonb, 'proposed', $11::text::jsonb, now(), now())
     ON CONFLICT (proposal_id) DO UPDATE SET
       evidence = CASE
         WHEN catalog_scope_record_proposals.review_status = 'proposed'
           THEN catalog_scope_record_proposals.evidence || EXCLUDED.evidence
         ELSE catalog_scope_record_proposals.evidence
       END,
       updated_at = CASE
         WHEN catalog_scope_record_proposals.review_status = 'proposed' THEN now()
         ELSE catalog_scope_record_proposals.updated_at
       END
     RETURNING scope_record_id, scope_kind, name, official_set_code,
            to_char(release_date, 'YYYY-MM-DD'), review_status, accepted_scope_record_id";
/// The last event of each stream, which decides what may still be proposed on it.
const LAST: &str =
    "SELECT wanted.stream_id, last.stream_version::bigint, last.event_type, last.payload
     FROM (SELECT DISTINCT unnest($1::text[]) AS stream_id) AS wanted
     CROSS JOIN LATERAL (
       SELECT stream_version, event_type, payload
       FROM event_store_events
       WHERE stream_id = wanted.stream_id
       ORDER BY stream_version DESC
       LIMIT 1
     ) AS last";

/// Keeps every list, a batch of options at a time, and counts in `kept` what it kept.
pub async fn keep(
    place: &mut impl Place,
    pass: &Pass,
    listings: &[Listing],
    kept: &mut Count,
) -> Result<(), Stop> {
    // Of everything the scan read, as a batch may hold only one of the options that share a code.
    let mut codes = Codes::default();
    for listing in listings {
        codes.add(&listing.target, &listing.observations);
    }
    for Listing {
        target,
        observations,
    } in listings
    {
        for batch in observations.chunks(BATCH) {
            let (new, proposed) = keep_batch(place, pass, target, batch, &codes).await?;
            kept.options += number(batch.len())?;
            kept.new += number(new)?;
            kept.proposed += number(proposed)?;
        }
    }
    Ok(())
}

fn number(count: usize) -> Result<i32, Error> {
    i32::try_from(count).map_err(|_| Error::State)
}

/// Keeps a batch, again if the database did not take it, which then kept nothing of it. Tells how many of it
/// nobody had seen before, and how many mappings were proposed.
async fn keep_batch(
    place: &mut impl Place,
    pass: &Pass,
    target: &Target,
    batch: &[Observation],
    codes: &Codes<'_>,
) -> Result<(usize, usize), Stop> {
    let mut attempt = 1;
    loop {
        if place.elapsed() >= KEEPING {
            return Err(Stop::OutOfTime);
        }
        let written = place
            .on(async |handler: &mut Handler<'_>| {
                let stored = store(handler, pass, batch).await?;
                let changed: Vec<_> = batch
                    .iter()
                    .filter(|observation| stored.contains_key(&observation.external_id))
                    .collect();
                let mut matcher = None;
                let candidates =
                    matched(handler, &pass.scan, target, (&mut matcher, codes), &changed).await?;
                let by = Proposer {
                    actor: ACTOR,
                    by: pass.context.as_ref().map_or(SYSTEM, By::Context),
                };
                let proposed = map(handler, &candidates, &by).await?;
                let new = stored.values().filter(|is_new| **is_new).count();
                Ok((new, proposed))
            })
            .await;
        match written {
            Err(Error::Database) if attempt < ATTEMPTS => attempt += 1,
            written => return written.map_err(Stop::from),
        }
    }
}

/// Keeps options of one target. Says which are new or changed, and of each whether it is new.
pub(super) async fn store(
    handler: &Handler<'_>,
    pass: &Pass,
    batch: &[Observation],
) -> Result<HashMap<String, bool>, Error> {
    let Some(of) = batch.first() else {
        return Ok(HashMap::new());
    };
    let listed = batch.iter().map(|observation| {
        json!({
            "external_id": observation.external_id,
            "label": observation.label,
            "parents": observation.parents,
            "image_url": observation.image_url,
            "metadata": observation.metadata,
            "observation_hash": observation.hash,
        })
    });
    let listed = js::stringify(&listed.collect());
    let store = handler.prepare(STORE).await?;
    let changed = handler
        .query(
            &store,
            &[
                &of.provider_key,
                &of.unit_key,
                &of.kind.as_str(),
                &of.query_kind,
                &of.language_code,
                &listed,
                &pass.scan,
                &pass.began,
            ],
        )
        .await?;
    let changed = changed.iter().map(|row| Ok((get(row, 0)?, get(row, 1)?)));
    changed.collect()
}

/// The mappings to propose for the options that are new or changed
/// (`matchScopeObservationsToScopeRecords`). One that matches nothing has a scope record
/// proposed for it. The `matcher` is made for the first of them, and is good for the same
/// target until the transaction ends.
pub(super) async fn matched<'a>(
    handler: &Handler<'_>,
    scan: &str,
    target: &'a Target,
    (matcher, codes): (&mut Option<Matcher<'a>>, &Codes<'_>),
    changed: &[&Observation],
) -> Result<Vec<Candidate>, Error> {
    // No scope record stands for a language.
    if changed.is_empty() || target.scope.kind(target.domain) == Kind::Language {
        return Ok(Vec::new());
    }
    let matcher = match matcher {
        Some(matcher) => matcher,
        None => matcher.insert(competitors(handler, target).await?),
    };
    let mut candidates = Vec::new();
    for observation in changed {
        match matcher.candidates(observation, codes) {
            Some(found) => candidates.extend(found),
            None => {
                let proposing = Proposing::of(target, observation, scan);
                let stored = propose(handler, &proposing).await?;
                candidates.extend(matcher.proposed(observation, &stored));
            }
        }
    }
    Ok(candidates)
}

/// The scope records and proposals the options of a target are matched with.
async fn competitors<'a>(handler: &Handler<'_>, target: &'a Target) -> Result<Matcher<'a>, Error> {
    let domain = target.domain.as_str();
    let edition = target.domain.by_edition().then_some(target.language_code);
    let unrecorded = target.language_code == UNQUALIFIED;
    let records = handler.prepare(RECORDS).await?;
    let records = handler
        .query(&records, &[&domain, &edition, &unrecorded])
        .await?;
    let records = records.iter().map(record).collect::<Result<Vec<_>, _>>()?;
    let proposals = handler.prepare(PROPOSALS).await?;
    let proposals = handler
        .query(&proposals, &[&domain, &edition, &unrecorded])
        .await?;
    let proposals = proposals.iter().map(proposal);
    let proposals = proposals.collect::<Result<Vec<_>, _>>()?;
    Ok(Matcher::new(target, &records, &proposals))
}

async fn propose(handler: &Handler<'_>, proposing: &Proposing) -> Result<Proposal, Error> {
    let propose = handler.prepare(PROPOSE).await?;
    let stored = handler
        .query(
            &propose,
            &[
                &proposing.id,
                &proposing.scope_record_id,
                &proposing.domain.as_str(),
                &proposing.kind.as_str(),
                &proposing.name,
                &proposing.normalized_name,
                &proposing.code,
                &proposing.released,
                &text::array(&proposing.languages),
                &text::array(&proposing.parents),
                &js::stringify(&proposing.evidence),
            ],
        )
        .await?;
    stored.first().ok_or(Error::State).and_then(proposal)
}

fn record(row: &Row) -> Result<ScopeRecord, Error> {
    let (kinds, texts): (Vec<String>, Vec<String>) = (get(row, 7)?, get(row, 8)?);
    Ok(ScopeRecord {
        id: get(row, 0)?,
        reference_id: get(row, 1)?,
        reference_key: get(row, 2)?,
        kind: kind(row, 3)?,
        name: get(row, 4)?,
        code: get(row, 5)?,
        released: get(row, 6)?,
        aliases: kinds.into_iter().zip(texts).collect(),
    })
}

fn proposal(row: &Row) -> Result<Proposal, Error> {
    Ok(Proposal {
        scope_record_id: get(row, 0)?,
        kind: kind(row, 1)?,
        name: get(row, 2)?,
        code: get(row, 3)?,
        released: get(row, 4)?,
        review: Review::named(get(row, 5)?).ok_or(Error::State)?,
        accepted_as: get(row, 6)?,
    })
}

fn kind(row: &Row, at: usize) -> Result<Kind, Error> {
    Kind::named(get(row, at)?).ok_or(Error::State)
}

/// Who proposes a mapping: as its event names them, and how it is stored.
pub(super) struct Proposer<'a> {
    pub actor: &'a str,
    pub by: By<'a>,
}

/// By a user for the system's account, or in the context of a request.
pub(super) enum By<'a> {
    User(&'a str),
    Context(&'a Context),
}

const SYSTEM: By<'_> = By::User("usr_identity_system");

/// Records each mapping its stream still allows, in their order, and says how many.
pub(super) async fn map(
    handler: &mut Handler<'_>,
    candidates: &[Candidate],
    by: &Proposer<'_>,
) -> Result<usize, Error> {
    if candidates.is_empty() {
        return Ok(0);
    }
    let streams: Vec<_> = candidates.iter().map(Candidate::stream).collect();
    let last = handler.prepare(LAST).await?;
    let mut mappings: HashMap<String, (Mapping, usize)> = HashMap::new();
    for row in &handler.query(&last, &[&streams]).await? {
        let length = usize::try_from(get::<i64>(row, 1)?).map_err(|_| Error::State)?;
        let mapping = after(get(row, 2)?, get(row, 3)?)?;
        mappings.insert(get(row, 0)?, (mapping, length));
    }
    let mut writes: Vec<Write> = Vec::new();
    let mut proposed = 0;
    for (stream, candidate) in streams.into_iter().zip(candidates) {
        let (mapping, length) = mappings.entry(stream.clone()).or_default();
        let Some(event) = mapping.propose(candidate, by.actor) else {
            continue;
        };
        // Appended together, each stream may be named once.
        if writes.iter().any(|write| write.stream == stream) {
            append(handler, by, std::mem::take(&mut writes)).await?;
        }
        *mapping = after(event.0, event.1.clone())?;
        writes.push(Write {
            stream,
            length: *length,
            events: vec![event],
        });
        *length += 1;
        proposed += 1;
    }
    append(handler, by, writes).await?;
    Ok(proposed)
}

async fn append(
    handler: &mut Handler<'_>,
    by: &Proposer<'_>,
    writes: Vec<Write>,
) -> Result<(), Error> {
    match by.by {
        By::Context(context) => handler.append_for(context, writes).await.map(drop),
        By::User(user) => handler.append_as(user, ACCOUNT, writes).await.map(drop),
    }
}

fn after(kind: &str, payload: Value) -> Result<Mapping, Error> {
    Mapping::after(kind, payload).map_err(|_| Error::State)
}
