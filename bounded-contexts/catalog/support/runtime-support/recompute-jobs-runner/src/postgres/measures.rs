//! `catalog.product-measure-sweep`: publishes the measures that a changed Blueprint, Option
//! or profile gives to items that are already published.
use super::{
    CATALOG, Done, Endpoint, Error, Failed, JobPass, Schedule, column, current, queue::VERSION,
    rows,
};
use crate::measures::{Blueprint, Position, ProfileRow, Stored, is_settled, next, words};
use chase_sets_catalog_blueprint_runner::REPLAY as BLUEPRINTS;
use chase_sets_catalog_dimension_runner::REPLAY as DIMENSIONS;
use chase_sets_catalog_item_runner::REPLAY as ITEMS;
use chase_sets_catalog_measure_resolution_runner::{
    COMPLETED, Item, Profile, postgres::PROFILES, publication_stream, publish, resolve,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        Handler,
        job::Write,
        steps::{Completion, Steps, run_steps_fenced},
    },
};
use serde_json::Value;
use std::{collections::HashMap, num::NonZeroU32, time::Duration};
use tokio_postgres::{Row, types::ToSql};

/// Those whose rows a publication is resolved from.
const SOURCES: &[&Replay] = &[&ITEMS, &BLUEPRINTS, &DIMENSIONS];
/// `sweepPageSize`.
pub(crate) const PAGE: usize = 50;
/// `maxDurationMs`: no page is begun, and no item of one, later than this.
const TURN: Duration = Duration::from_secs(10);
/// How often an item is decided, when its stream moves each time.
const TRIES: usize = 3;
/// No item is decided again later than this. A statement may take 30 seconds, and the
/// place the pass reached must still be stored.
const AGAIN: Duration = Duration::from_secs(20);

/// The Blueprints `nextProductMeasureSweep` goes through, with what each fingerprint is of.
pub(crate) const BLUEPRINT_ROWS: &str = "WITH conditional_dimensions AS MATERIALIZED (
       SELECT DISTINCT substr(stream_id, length('catalog.dimension-') + 1) AS dimension_id
       FROM event_store_events
       WHERE event_type IN ('catalog.dimension.option-added', 'catalog.dimension.option-revised')
         AND payload -> 'appliesWhen' <> '[]'::jsonb
     )
     SELECT blueprint.blueprint_id,
       blueprint.dimension_rules,
       blueprint.canonical_dimension_order,
       COALESCE((
         SELECT jsonb_agg(
           jsonb_build_object(
             'dimensionId', option.dimension_id,
             'optionId', option.option_id,
             'appliesWhen', option.applies_when
           ) ORDER BY option.dimension_id, option.option_id
         )
         FROM catalog_dimension_options AS option
         WHERE option.applies_when <> '[]'::jsonb
           AND blueprint.dimension_rules @> jsonb_build_array(jsonb_build_object('dimensionId', option.dimension_id))
       ), '[]'::jsonb) AS option_applicability,
       (
         SELECT generation.active_generation::text
           || CASE WHEN generation.cutover_at < now() - interval '2 minutes' THEN '' ELSE ' recent' END
         FROM event_projection_group_generations AS generation
         WHERE generation.target_context_name = 'catalog'
           AND generation.projection_name = 'catalog-blueprint-projection'
       ) AS blueprints_rebuild,
       CASE WHEN EXISTS (
         SELECT 1 FROM conditional_dimensions AS dimension
         WHERE blueprint.dimension_rules @> jsonb_build_array(jsonb_build_object('dimensionId', dimension.dimension_id))
       ) THEN (
         SELECT generation.active_generation::text
           || CASE WHEN generation.cutover_at < now() - interval '2 minutes' THEN '' ELSE ' recent' END
         FROM event_projection_group_generations AS generation
         WHERE generation.target_context_name = 'catalog'
           AND generation.projection_name = 'catalog-dimension-projection'
       ) END AS options_rebuild,
       sweep.fingerprint,
       sweep.after_item_id,
       sweep.failed_items,
       sweep.last_error,
       sweep.completed_at IS NOT NULL AS completed,
       COALESCE(sweep.failed_items > 0 AND sweep.completed_at < now() - interval '1 hour', false) AS retry_due
     FROM catalog_blueprints AS blueprint
     LEFT JOIN catalog_product_measure_sweeps AS sweep
       ON sweep.blueprint_id = blueprint.blueprint_id
     WHERE blueprint.status <> 'draft'
     ORDER BY blueprint.blueprint_id ASC";
macro_rules! item_rows {
    ($which:literal) => {
        concat!(
            "SELECT item.catalog_item_id,
       item.blueprint_id,
       item.category_ids,
       item.field_values,
       COALESCE(blueprint.dimension_rules, '[]'::jsonb) AS dimension_rules,
       COALESCE(blueprint.canonical_dimension_order, '[]'::jsonb) AS canonical_dimension_order,
       COALESCE((
         SELECT jsonb_agg(
           jsonb_build_object(
             'dimensionId', option.dimension_id,
             'optionId', option.option_id,
             'appliesWhen', option.applies_when
           ) ORDER BY option.dimension_id, option.option_id
         )
         FROM catalog_dimension_options AS option
         WHERE option.applies_when <> '[]'::jsonb
           AND blueprint.dimension_rules @> jsonb_build_array(jsonb_build_object('dimensionId', option.dimension_id))
       ), '[]'::jsonb) AS option_applicability
     FROM catalog_items AS item
     LEFT JOIN catalog_blueprints AS blueprint
       ON blueprint.blueprint_id = item.blueprint_id
     ",
            $which
        )
    };
}
pub(crate) const ITEM_PAGE: &str = item_rows!(
    "WHERE item.blueprint_id = $1 AND item.status = 'active' AND item.catalog_item_id > $2
     ORDER BY item.catalog_item_id ASC
     LIMIT $3"
);
pub(crate) const ITEM_ROW: &str = item_rows!("WHERE item.catalog_item_id = $1");
/// `loadNewestPublications`: each stream's newest event, with the parts before it when that
/// event completes a publication in parts.
pub(crate) const NEWEST: &str = "SELECT event.stream_id,
       event.stream_version::bigint AS stream_version,
       event.event_type,
       event.payload
     FROM unnest($1::text[]) AS wanted (stream_id)
     CROSS JOIN LATERAL (
       SELECT stream_version,
         CASE WHEN event_type = $2 AND jsonb_typeof(payload -> 'partCount') = 'number'
           THEN LEAST(GREATEST((payload ->> 'partCount')::numeric, 0), stream_version)::bigint
           ELSE 0 END AS part_count
       FROM event_store_events
       WHERE stream_id = wanted.stream_id
       ORDER BY stream_version DESC
       LIMIT 1
     ) AS newest
     JOIN event_store_events AS event
       ON event.stream_id = wanted.stream_id
       AND event.stream_version >= newest.stream_version - newest.part_count
     ORDER BY event.stream_id, event.stream_version";
/// `saveProductMeasureSweep`.
pub(crate) const SAVE: &str = "INSERT INTO catalog_product_measure_sweeps (
       blueprint_id,
       fingerprint,
       after_item_id,
       failed_items,
       last_error,
       completed_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::boolean THEN now() END, now())
     ON CONFLICT (blueprint_id) DO UPDATE SET
       fingerprint = EXCLUDED.fingerprint,
       after_item_id = EXCLUDED.after_item_id,
       failed_items = EXCLUDED.failed_items,
       last_error = EXCLUDED.last_error,
       completed_at = EXCLUDED.completed_at,
       updated_at = EXCLUDED.updated_at";

/// Public so the host's registry reads its schedule.
pub struct ProductMeasureSweep;

impl ProductMeasureSweep {
    pub const SCHEDULE: Schedule = Schedule {
        name: "catalog.product-measure-sweep",
        target: CATALOG,
        statement_seconds: NonZeroU32::new(30).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// One leased pass of `catalog.product-measure-sweep`.
///
/// Of the pass it returns, `due` counts the items it looked at and the projections it waits
/// for, `ran` the items it is done with and `acted` those of them it published. `failed`
/// names each item that could not be published.
pub async fn run_product_measure_sweep(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let schedule = &ProductMeasureSweep::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, sweep).await
}

/// `sweepProductMeasures`.
async fn sweep(steps: &mut Steps<'_>) -> Result<Done, Error> {
    let (mut checked, mut published) = (0, 0);
    let mut failed = Vec::new();
    let waits = loop {
        let behind = async |handler: &mut Handler<'_>| current::behind(handler, SOURCES).await;
        let waits = steps.on(CATALOG, behind).await?.len() as u64;
        if waits > 0 {
            break waits;
        }
        let page = async |handler: &mut Handler<'_>| Page::read(handler).await;
        let Some(mut page) = steps.on(CATALOG, page).await? else {
            break 0;
        };
        let count = page.items.len();
        let mut done = 0;
        for item in &page.items {
            match settle(steps, item, &page).await? {
                Ok(has_published) => published += u64::from(has_published),
                Err(why) => {
                    page.position.fail(&item.id, &why);
                    failed.push(Failed {
                        item: item.id.clone(),
                        code: Some("not-published".into()),
                    });
                }
            }
            page.position.after.clone_from(&item.id);
            checked += 1;
            done += 1;
            if steps.elapsed() >= TURN {
                break;
            }
        }
        let is_completed = count < PAGE && done == count;
        let position = &page.position;
        let saving = async |handler: &mut Handler<'_>| save(handler, position, is_completed).await;
        steps.on(CATALOG, saving).await?;
        if steps.elapsed() >= TURN {
            break 0;
        }
    };
    if !failed.is_empty() {
        steps.complete_as(Completion::Skip);
    }
    Ok(Done {
        pass: JobPass::Ran {
            due: checked + waits,
            ran: checked - failed.len() as u64,
            acted: published,
        },
        failed,
        amounts: Vec::new(),
    })
}

/// A page of one Blueprint's active items, with what each is checked against.
struct Page {
    position: Position,
    items: Vec<Item>,
    profiles: Vec<ProfileRow>,
    /// The events of each item's last publication, by stream.
    newest: HashMap<String, Vec<Fact>>,
}

impl Page {
    /// None when every item is checked. Without a profile nothing is, or every item would
    /// lose its measures.
    async fn read(handler: &Handler<'_>) -> Result<Option<Self>, Error> {
        let profiles = profiles(handler).await?;
        if profiles.is_empty() {
            return Ok(None);
        }
        let blueprints = rows(handler, BLUEPRINT_ROWS, &[]).await?;
        let blueprints = blueprints.iter().map(blueprint).collect::<Result<_, _>>()?;
        let Some(position) = next(blueprints, &profiles) else {
            return Ok(None);
        };
        let limit = PAGE as i64;
        let from: [&(dyn ToSql + Sync); 3] = [&position.blueprint, &position.after, &limit];
        let found = rows(handler, ITEM_PAGE, &from).await?;
        let items: Vec<Item> = found.iter().map(item).collect::<Result<_, _>>()?;
        let streams: Vec<String> = items
            .iter()
            .map(|item| publication_stream(&item.id))
            .collect();
        let mut newest: HashMap<String, Vec<Fact>> = HashMap::new();
        for row in rows(handler, NEWEST, &[&streams, &COMPLETED]).await? {
            let event = event(&row)?;
            newest.entry(event.stream.clone()).or_default().push(event);
        }
        Ok(Some(Self {
            position,
            items,
            profiles,
            newest,
        }))
    }
}
/// Whether it published the item's measures, or in words why it could not.
///
/// As `resolveCatalogItemMeasuresPastRaces`, the writer that published first may have read
/// older rows, so an append that lost to it is decided again. Nothing else is: a statement
/// that ran out of time would only do so again, and hold up the items behind it.
async fn settle(
    steps: &mut Steps<'_>,
    item: &Item,
    page: &Page,
) -> Result<Result<bool, String>, Error> {
    let stream = publication_stream(&item.id);
    let newest = page.newest.get(&stream);
    let newest = newest.map_or(&[][..], Vec::as_slice);
    match is_settled(item, newest, &matched(&page.profiles)) {
        Ok(true) => return Ok(Ok(false)),
        Ok(false) => {}
        Err(stop) => return Ok(Err(words(stop))),
    }
    for attempt in 1..=TRIES {
        let mut read = None;
        let publishing =
            async |handler: &mut Handler<'_>| publish_measures(handler, &item.id, &mut read).await;
        match steps.on(CATALOG, publishing).await {
            Ok(outcome) => return Ok(outcome.map(|()| true)),
            Err(error @ (Error::Lease | Error::Drain)) => return Err(error),
            Err(Error::Database) if attempt < TRIES && steps.elapsed() < AGAIN => {}
            Err(_) => break,
        }
        let looking = async |handler: &mut Handler<'_>| {
            let now = rows(handler, VERSION, &[&stream]).await?;
            column::<i64>(now.first().ok_or(Error::State)?, "version")
        };
        match steps.on(CATALOG, looking).await {
            Ok(now) if read.is_some_and(|read| read != now) => {}
            Err(error @ (Error::Lease | Error::Drain)) => return Err(error),
            _ => break,
        }
    }
    Ok(Err("Its measures could not be published.".into()))
}

/// `resolveCatalogItemMeasures`: from the item's rows as they are now. `read` becomes the
/// version its publication is decided from.
async fn publish_measures(
    handler: &mut Handler<'_>,
    id: &str,
    read: &mut Option<i64>,
) -> Result<Result<(), String>, Error> {
    let stream = publication_stream(id);
    // Before the rows: a publication another writer makes from newer rows meanwhile
    // then refuses this append.
    let history = handler.target_stream(&stream).await?;
    *read = Some(history.last().map_or(0, |event| event.version));
    let found = rows(handler, ITEM_ROW, &[&id]).await?;
    let Some(row) = found.first() else {
        return Ok(Ok(()));
    };
    let item = item(row)?;
    let profiles = matched(&profiles(handler).await?);
    let decided = resolve(&item, &profiles).and_then(|products| publish(id, &history, products));
    let events = match decided {
        Ok(events) => events,
        Err(stop) => return Ok(Err(words(stop))),
    };
    let write = Write {
        stream,
        length: history.len(),
        events: events
            .into_iter()
            .map(|event| (event.kind, event.payload))
            .collect(),
    };
    handler.append_as_system(vec![write]).await?;
    Ok(Ok(()))
}

fn matched(profiles: &[ProfileRow]) -> Vec<Profile> {
    profiles.iter().cloned().map(ProfileRow::matched).collect()
}

async fn save(handler: &Handler<'_>, position: &Position, is_completed: bool) -> Result<(), Error> {
    let Position {
        blueprint,
        fingerprint,
        after,
        failed,
        error,
    } = position;
    let statement = handler.prepare(SAVE).await?;
    let values: [&(dyn ToSql + Sync); 6] =
        [blueprint, fingerprint, after, failed, error, &is_completed];
    handler.execute(&statement, &values).await?;
    Ok(())
}

async fn profiles(handler: &Handler<'_>) -> Result<Vec<ProfileRow>, Error> {
    let found = rows(handler, PROFILES, &[]).await?;
    let profiles = found.iter().map(|row| {
        let list = |name| column::<Value>(row, name);
        ProfileRow::new(
            column(row, "status")?,
            column(row, "match_blueprint_id")?,
            &list("match_category_ids")?,
            &list("match_selected_options")?,
            &list("match_field_values")?,
            list("measure_snapshot")?,
        )
        .ok_or(Error::State)
    });
    profiles.collect()
}

fn blueprint(row: &Row) -> Result<Blueprint, Error> {
    let fingerprint: Option<String> = column(row, "fingerprint")?;
    let stored = fingerprint.map(|fingerprint| {
        Ok::<_, Error>(Stored {
            fingerprint,
            after: column(row, "after_item_id")?,
            failed: column(row, "failed_items")?,
            error: column(row, "last_error")?,
            is_completed: column(row, "completed")?,
            is_retry_due: column(row, "retry_due")?,
        })
    });
    Ok(Blueprint {
        id: column(row, "blueprint_id")?,
        rules: column(row, "dimension_rules")?,
        order: column(row, "canonical_dimension_order")?,
        applicability: column(row, "option_applicability")?,
        blueprints_rebuild: column(row, "blueprints_rebuild")?,
        options_rebuild: column(row, "options_rebuild")?,
        stored: stored.transpose()?,
    })
}

fn item(row: &Row) -> Result<Item, Error> {
    // One that lost its Blueprint has no profile of any and no Dimension.
    let blueprint: Option<String> = column(row, "blueprint_id")?;
    Ok(Item {
        id: column(row, "catalog_item_id")?,
        blueprint: blueprint.unwrap_or_default(),
        categories: column(row, "category_ids")?,
        rules: column(row, "dimension_rules")?,
        order: column(row, "canonical_dimension_order")?,
        fields: column(row, "field_values")?,
        applicability: column(row, "option_applicability")?,
    })
}

/// Of a publication's event, what says which measures it made.
fn event(row: &Row) -> Result<Fact, Error> {
    Ok(Fact {
        id: String::new(),
        stream: column(row, "stream_id")?,
        version: column(row, "stream_version")?,
        position: 0,
        kind: column(row, "event_type")?,
        payload: column(row, "payload")?,
        recorded_at: String::new(),
        occurred_at: String::new(),
        trace_id: None,
    })
}
