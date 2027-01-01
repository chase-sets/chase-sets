use crate::{
    ITEM_PROJECTION_KEY, Item, Profile, REPLAY, Stop, item_id, publication_stream, publish,
    resolve, subscribed,
};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, append::Decided},
    recovery::Reset,
};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

/// `loadCatalogItemResolutionState` and `loadCatalogProductRow` in one read.
pub(crate) const ITEM: &str = "SELECT item.status,
       item.blueprint_id,
       blueprint.status AS blueprint_status,
       EXISTS (SELECT 1 FROM catalog_product_measure_profiles) AS has_product_measure_profiles,
       item.category_ids,
       COALESCE(blueprint.dimension_rules, '[]'::jsonb) AS dimension_rules,
       COALESCE(blueprint.canonical_dimension_order, '[]'::jsonb) AS canonical_dimension_order,
       item.field_values,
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
     WHERE item.catalog_item_id = $1";
/// What `listProductMeasureProfiles` returns that a match reads.
pub const PROFILES: &str = "SELECT status,
       match_blueprint_id,
       match_category_ids,
       match_selected_options,
       measure_snapshot,
       match_field_values
     FROM catalog_product_measure_profiles
     ORDER BY precedence ASC, key ASC";

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(MeasureResolution, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(MeasureResolution, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(MeasureResolution, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(MeasureResolution, endpoints, owner, stream).await
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on the first itself, and this port does not
        // decide the other.
        Stop::Data | Stop::Shape => Error::State,
        Stop::Poison | Stop::TooLarge(_) => Error::Handler,
    }
}

/// Public so the host's registry reads that this group is a reaction.
pub struct MeasureResolution;
impl Projection for MeasureResolution {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay resolves each item again from the
    // rows as they are now and appends only what they changed.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    const ONLY_READS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        if !subscribed(row).map_err(stopped)? {
            return Ok(());
        }
        // Each `Error::Waiting` below is the incumbent's dependency wait, which
        // its group retries as transient.
        let named = item_id(&row.stream).ok();
        let named: [&(dyn ToSql + Sync); 1] = [&named];
        let (applied, found) = handler
            .target_projection_applied_then(ITEM_PROJECTION_KEY, &[(ITEM, &named)])
            .await?;
        if !applied {
            return Err(Error::Waiting);
        }
        let id = item_id(&row.stream).map_err(stopped)?;
        if ready(found.first(), id)?.is_none() {
            return Ok(());
        }
        let stream = publication_stream(id);
        // As the incumbent, the rows to resolve are read after the stream: a
        // publication another writer makes from newer rows meanwhile then
        // fails the append instead of being replaced with older measures.
        let (history, found) = handler
            .target_stream_then(&stream, &[(ITEM, &named), (PROFILES, &[])])
            .await?;
        let Some(item) = ready(found.first(), id)? else {
            return Ok(());
        };
        let sizes = profiles(found.get(1).ok_or(Error::State)?)?;
        let products = resolve(&item, &sizes).map_err(stopped)?;
        let decided = publish(id, &history, products).map_err(stopped)?;
        if decided.is_empty() {
            return Ok(());
        }
        let events: Vec<_> = decided
            .into_iter()
            .map(|event| Decided {
                kind: event.kind,
                payload: event.payload,
            })
            .collect();
        let context = handler.source_context().await?;
        let loaded = history.last().map_or(0, |event| event.version);
        handler.append(&context, &stream, loaded, &events).await
    }
}

fn get<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}

/// The item to resolve. None for one that was removed, is not active or has no
/// Blueprint, which needs no publication.
fn ready(rows: Option<&Vec<Row>>, id: &str) -> Result<Option<Item>, Error> {
    let Some(row) = rows.ok_or(Error::State)?.first() else {
        return Ok(None);
    };
    let status: String = get(row, 0)?;
    let blueprint: Option<String> = get(row, 1)?;
    let Some(blueprint) = blueprint.filter(|_| status == "active") else {
        return Ok(None);
    };
    let projected: Option<String> = get(row, 2)?;
    if projected.is_none_or(|status| status == "draft") || !get::<bool>(row, 3)? {
        return Err(Error::Waiting);
    }
    Ok(Some(Item {
        id: id.to_owned(),
        blueprint,
        categories: get(row, 4)?,
        rules: get(row, 5)?,
        order: get(row, 6)?,
        fields: get(row, 7)?,
        applicability: get(row, 8)?,
    }))
}

fn profiles(rows: &[Row]) -> Result<Vec<Profile>, Error> {
    rows.iter()
        .map(|row| {
            Ok(Profile {
                active: matches!(
                    get::<String>(row, 0)?.as_str(),
                    "active" | "active-by-field"
                ),
                blueprint: get(row, 1)?,
                categories: get(row, 2)?,
                options: get(row, 3)?,
                snapshot: get(row, 4)?,
                fields: get(row, 5)?,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_handler_throw_quarantines() {
        for refused in [Stop::Poison, Stop::TooLarge(None)] {
            assert!(matches!(stopped(refused), Error::Handler));
        }
        for stall in [Stop::Data, Stop::Shape] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
