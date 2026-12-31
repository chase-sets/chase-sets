//! `catalog.display-identity-recompute`: publishes the words of the items whose display
//! identity a change may have moved, then the aliases that changed.
use super::{
    CATALOG, Done, Endpoint, Error, Failed, Handler, JobPass, Schedule, aliases, column, current,
    queue::{Batch, Claim, Queue, Worked, common, execute},
    rows,
};
use crate::identities::{CREATED, INPUTS, Published, RESOLVED, matches, payload};
use chase_sets_catalog_admin_item_runner::{
    Collation,
    postgres::{refresh, resolve_stored},
};
use chase_sets_catalog_alias_runner::REPLAY as ALIASES;
use chase_sets_catalog_display_template_runner::REPLAY as TEMPLATES;
use chase_sets_catalog_field_runner::REPLAY as FIELDS;
use chase_sets_catalog_item_runner::REPLAY as ITEMS;
use chase_sets_projection_runner::{
    Replay,
    postgres::{
        job::Write,
        steps::{Completion, Steps, run_steps_fenced},
    },
};
use std::{
    num::NonZeroU32,
    time::{Duration, Instant},
};
use tokio_postgres::types::ToSql;

/// `DISPLAY_IDENTITY_SOURCE_PROJECTIONS`.
const SOURCES: &[&Replay] = &[&ITEMS, &FIELDS, &TEMPLATES, &ALIASES];
/// `DISPLAY_IDENTITY_RECOMPUTE_PASS` and `ALIAS_RECOMPUTE_PASS`: how many targets of a queue
/// a pass takes, and how long it goes on claiming them.
const LIMIT: u8 = 50;
const TURN: Duration = Duration::from_secs(5);
const ALIAS_TURN: Duration = Duration::from_secs(2);

macro_rules! due {
    () => {
        "((status = 'pending' AND available_at <= now())
       OR (status = 'running' AND updated_at <= now() - interval '15 minutes'))"
    };
}
const PICK: &str = concat!(
    "SELECT catalog_item_id, updated_at::text AS queued_at
     FROM catalog_item_display_identity_recompute_work
     WHERE ",
    due!(),
    "
     ORDER BY available_at ASC, catalog_item_id ASC
     LIMIT $1"
);
/// `claimDisplayIdentityWork`: none when another has the row, or when it was queued again
/// after it was chosen.
const CLAIM: &str = concat!(
    "UPDATE catalog_item_display_identity_recompute_work
     SET status = 'running', attempts = attempts + 1, updated_at = now()
     WHERE catalog_item_id = $1 AND ",
    due!(),
    " AND updated_at = $2::text::timestamptz
     RETURNING updated_at::text AS claimed_at, last_error, postponements"
);
/// `loadDisplayIdentityItem`'s versions, and whether the stream created the item.
const VERSIONS: &str = "SELECT item.source_stream_version::bigint AS row_version, stream.*
     FROM catalog_items AS item
     CROSS JOIN LATERAL (
       SELECT COALESCE(MAX(event.stream_version), 0)::bigint AS stream_version,
              COALESCE(MAX(event.stream_version) FILTER (WHERE event.event_type = ANY($2::text[])), 0)::bigint
                AS input_version,
              COALESCE(BOOL_OR(event.event_type = $3), false) AS is_created
       FROM event_store_events AS event
       WHERE event.stream_id = 'catalog.item-' || item.catalog_item_id
     ) AS stream
     WHERE item.catalog_item_id = $1";
/// What `lastPublishedCopyMatches` compares.
const LAST: &str = "SELECT payload->>'languageCode' AS language_code,
            payload->>'title' AS title,
            payload->>'subtitle' AS subtitle
     FROM event_store_events
     WHERE stream_id = $1
       AND event_type = $2
     ORDER BY stream_version DESC
     LIMIT 1";
/// `recordPublishedDisplayIdentityHash`. The row's `updated_at` is its refresh's.
const RECORD: &str = "UPDATE catalog_item_display_identities
     SET last_published_display_identity_hash = $3,
       last_published_at = COALESCE($4::text::timestamptz, last_published_at)
     WHERE catalog_item_id = $1
       AND language_code = $2";
/// `new Date().toISOString()`.
pub(crate) const NOW: &str = r#"SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now"#;

const COMMON: [&str; 2] = common!(
    "catalog_item_display_identity_recompute_work",
    "catalog_item_id"
);
const QUEUE: Queue = Queue {
    stream: "catalog.item-",
    hold: COMMON[0],
    complete: "UPDATE catalog_item_display_identity_recompute_work
     SET status = 'completed', postponements = 0, updated_at = now(), completed_at = now(), last_completed_at = now()
     WHERE catalog_item_id = $1 AND status = 'running' AND updated_at = $2::text::timestamptz",
    postpone: "UPDATE catalog_item_display_identity_recompute_work
     SET status = 'pending',
       attempts = GREATEST(attempts - 1, 0),
       postponements = postponements + 1,
       available_at = now() + interval '1 minute',
       updated_at = now()
     WHERE catalog_item_id = $1 AND status = 'running' AND updated_at = $2::text::timestamptz",
    fail: COMMON[1],
};
const BEHIND: &str = "the item's row has not taken its newest change.";

/// Public so the host's registry reads its schedule.
pub struct DisplayIdentityRecompute;

impl DisplayIdentityRecompute {
    pub const SCHEDULE: Schedule = Schedule {
        name: "catalog.display-identity-recompute",
        target: CATALOG,
        statement_seconds: NonZeroU32::new(30).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// One leased pass of `catalog.display-identity-recompute`.
///
/// Of the pass it returns, `due` counts the targets it took and the projections it waits
/// for, `ran` the targets it is done with and `acted` those of them it published about.
/// `failed` names each target that failed otherwise than it did before.
pub async fn run_display_identity_recompute(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let schedule = &DisplayIdentityRecompute::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, recompute).await
}

async fn recompute(steps: &mut Steps<'_>) -> Result<Done, Error> {
    let started = Instant::now();
    let limit = i64::from(LIMIT);
    let pick = async |handler: &mut Handler<'_>| {
        let picked = rows(handler, PICK, &[&limit]).await?;
        let picked = picked
            .iter()
            .map(|row| Ok((column(row, "catalog_item_id")?, column(row, "queued_at")?)));
        picked.collect::<Result<Vec<(String, String)>, Error>>()
    };
    let picked = steps.on(CATALOG, pick).await?;
    // Asked after the items are chosen, so a yes covers every change that queued one of
    // them. An alias change queues its target in the transaction that stores it.
    let behind = async |handler: &mut Handler<'_>| current::behind(handler, SOURCES).await;
    let waits = steps.on(CATALOG, behind).await?.len() as u64;
    if waits > 0 {
        let pass = JobPass::Ran {
            due: waits,
            ran: 0,
            acted: 0,
        };
        return Ok(pass.into());
    }
    let collation = Collation::new().map_err(|_| Error::State)?;
    let mut items = Batch::default();
    for (id, queued) in picked {
        if started.elapsed() >= TURN {
            break;
        }
        let claiming = async |handler: &mut Handler<'_>| claim(handler, id, &queued).await;
        let Some(claim) = steps.on(CATALOG, claiming).await? else {
            continue;
        };
        let mut version = None;
        let working =
            async |handler: &mut Handler<'_>| work(handler, &claim, collation, &mut version).await;
        let worked = steps.on(CATALOG, working).await;
        let ended = QUEUE.end(steps, &mut items, &claim, worked, version);
        ended.await?;
    }
    let mut batches = vec![("display-identity", items)];
    for (name, queue) in [
        ("item-aliases", &aliases::ITEMS),
        ("record-aliases", &aliases::RECORDS),
    ] {
        let batch = queue.batch(steps, LIMIT.into(), ALIAS_TURN, collation);
        batches.push((name, batch.await?));
    }
    let of = |count: fn(&Batch) -> u64| batches.iter().map(|(_, batch)| count(batch)).sum();
    let pass = JobPass::Ran {
        due: of(|batch| batch.selected),
        ran: of(|batch| batch.closed),
        acted: of(|batch| batch.published),
    };
    let failed: Vec<Failed> = batches
        .into_iter()
        .flat_map(|(name, batch)| batch.failed.into_iter().map(move |item| (name, item)))
        .map(|(name, item)| Failed {
            item,
            code: Some(name.into()),
        })
        .collect();
    if !failed.is_empty() {
        steps.complete_as(Completion::Skip);
    }
    Ok(Done {
        pass,
        failed,
        amounts: Vec::new(),
    })
}

async fn claim(handler: &Handler<'_>, id: String, queued: &str) -> Result<Option<Claim>, Error> {
    let claimed = rows(handler, CLAIM, &[&id, &queued]).await?;
    let Some(row) = claimed.first() else {
        return Ok(None);
    };
    Ok(Some(Claim {
        at: column(row, "claimed_at")?,
        error: column(row, "last_error")?,
        postponements: column(row, "postponements")?,
        id,
    }))
}

/// Works an item's identity out, stores it with its pages, publishes it unless buyers have
/// the same words, and closes the claim, all together or not at all.
async fn work(
    handler: &mut Handler<'_>,
    claim: &Claim,
    collation: Collation,
    version: &mut Option<i64>,
) -> Result<Worked, Error> {
    let found = rows(handler, VERSIONS, &[&claim.id, &&INPUTS[..], &CREATED]).await?;
    let Some(row) = found.first() else {
        if !QUEUE.holds(handler, claim).await? {
            return Ok(Worked::Lost);
        }
        QUEUE.complete(handler, claim).await?;
        return Ok(Worked::Missing);
    };
    let at: i64 = column(row, "stream_version")?;
    *version = Some(at);
    let row_version: i64 = column(row, "row_version")?;
    if row_version > 0 && row_version < column::<i64>(row, "input_version")? {
        return Ok(Worked::Behind(BEHIND));
    }
    let is_created: bool = column(row, "is_created")?;
    // Read after the version: words from a newer row are then refused by the append.
    let Some(identity) = resolve_stored(handler, &claim.id).await? else {
        return Ok(Worked::Behind(BEHIND));
    };
    let stream = format!("{}{}", QUEUE.stream, claim.id);
    let last = rows(handler, LAST, &[&stream, &RESOLVED]).await?;
    let last = last.first().map(|row| {
        let text = |name| column::<Option<String>>(row, name);
        Ok::<Published, Error>((text("language_code")?, text("title")?, text("subtitle")?))
    });
    let mut publication = None;
    if !matches(last.transpose()?.as_ref(), &identity) {
        if !is_created {
            let why = "Catalog item must be created first.";
            return Ok(Worked::Refused(why.into()));
        }
        let now = rows(handler, NOW, &[]).await?;
        let now: String = column(now.first().ok_or(Error::State)?, "now")?;
        match payload(&claim.id, &identity, &now, collation) {
            Ok(payload) => publication = Some((now, payload)),
            Err(why) => return Ok(Worked::Refused(why.into())),
        }
    }
    if !QUEUE.holds(handler, claim).await? {
        return Ok(Worked::Lost);
    }
    refresh(handler, std::slice::from_ref(&claim.id)).await?;
    let published_at = publication.as_ref().map(|(now, _)| now);
    let recorded: [&(dyn ToSql + Sync); 4] =
        [&claim.id, &identity.language, &identity.hash, &published_at];
    execute(handler, RECORD, &recorded).await?;
    QUEUE.complete(handler, claim).await?;
    let Some((_, payload)) = publication else {
        return Ok(Worked::Unchanged);
    };
    let write = Write {
        stream,
        length: usize::try_from(at).map_err(|_| Error::State)?,
        events: vec![(RESOLVED, payload)],
    };
    handler.append_as_system(vec![write]).await?;
    Ok(Worked::Published)
}
