//! `measure-publication-staging.ts`'s `buildProductMeasurePublicationHandlers`
//! on the handler's transaction: a part is checked and staged under the
//! consumer's checkpoint key, a completion assembles and purges its staged
//! parts, and a resolved fact purges them before its replacement. The
//! consumer applies the replacement, the incumbent's `replace` handler.
//!
//! A publication's facts are appended together, so a page mostly holds all of
//! them. Its parts then stage nothing (`leaves`): the completion takes them from
//! the page, which applies all of them or none.
use super::{Error, Handler, realtime::Text};
use crate::{
    Fact, js,
    measures::{self, Invalid},
};
use serde_json::Value;

pub const PART_RECORDED: &str = "catalog.catalog-item.product-measures-publication-part-recorded";
pub const COMPLETED: &str = "catalog.catalog-item.product-measures-publication-completed";
pub const RESOLVED: &str = "catalog.catalog-item.product-measures-resolved";

/// `stageProductMeasurePublicationPart`.
pub const STAGE: &str = "INSERT INTO event_projection_measure_publication_parts (checkpoint_key, stream_id, stream_version, payload)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (checkpoint_key, stream_id, stream_version) DO UPDATE
       SET payload = EXCLUDED.payload
       WHERE event_projection_measure_publication_parts.payload = EXCLUDED.payload
     RETURNING stream_version";

/// `purgeProductMeasurePublicationParts`.
pub const PURGE: &str = "DELETE FROM event_projection_measure_publication_parts
     WHERE checkpoint_key = $1 AND stream_id = $2 AND stream_version <= $3";

/// `takeProductMeasurePublication`'s read.
pub const TAKE: &str =
    "SELECT stream_version, payload FROM event_projection_measure_publication_parts
     WHERE checkpoint_key = $1 AND stream_id = $2 AND stream_version >= $3 AND stream_version < $4
     ORDER BY stream_version";

/// `resetProductMeasurePublicationParts`, for a consumer group's own reset.
pub const RESET: &str =
    "DELETE FROM event_projection_measure_publication_parts WHERE checkpoint_key = $1";

/// `ProductMeasurePublicationError`: a permanent failure that quarantines the stream.
impl From<Invalid> for Error {
    fn from(_: Invalid) -> Self {
        Error::Handler
    }
}

/// What a Product Measure fact leaves for the consumer's replacement.
#[derive(Debug, PartialEq)]
pub enum Publication {
    /// A part was staged; nothing to replace.
    Staged,
    /// A completion: its item and the assembled products, the data the
    /// incumbent's `replace` reads after `takeProductMeasurePublication`.
    Completed {
        catalog_item_id: String,
        products: Value,
    },
    /// A resolved fact, its staged parts purged: the consumer replaces from
    /// the fact's own payload.
    Resolved,
}

/// `Projection::leaves` of a consumer: a part leaves its staging to the next fact of its
/// own publication.
pub fn leaves(event: &Fact, next: &Fact) -> bool {
    event.kind == PART_RECORDED
        && matches!(next.kind.as_str(), PART_RECORDED | COMPLETED)
        && next.stream == event.stream
        && next.version == event.version + 1
}

/// The staging step of a Product Measure fact under `checkpoint`, the
/// consumer subscription's checkpoint key; None for any other type.
pub async fn apply(
    handler: &Handler<'_>,
    checkpoint: &str,
    row: &Fact,
) -> Result<Option<Publication>, Error> {
    match row.kind.as_str() {
        PART_RECORDED => {
            let part = measures::part(&row.payload)?;
            measures::identity(&row.stream, row.version, part.catalog_item_id)?;
            if handler.may_leave() {
                return Ok(Some(Publication::Staged));
            }
            stage_left(handler, checkpoint).await?;
            stage(handler, checkpoint, row).await?;
            Ok(Some(Publication::Staged))
        }
        COMPLETED => {
            let completion = measures::completion(&row.payload)?;
            measures::identity(&row.stream, row.version, completion.catalog_item_id)?;
            let catalog_item_id = completion.catalog_item_id.to_owned();
            let left = handler.left();
            if left.len() as i64 == completion.part_count {
                let parts: Vec<_> = left
                    .iter()
                    .map(|part| (part.version, &part.payload))
                    .collect();
                // Alone, each of these facts is refused for itself, and so is a part that
                // differs from what is staged for it.
                let products = measures::assemble(&row.stream, row.version, &row.payload, &parts)
                    .map_err(|Invalid| Error::State)?;
                let stmt = handler.prepare(PURGE).await?;
                let purged = handler
                    .execute(&stmt, &[&checkpoint, &row.stream, &row.version])
                    .await?;
                if purged > 0 {
                    return Err(Error::State);
                }
                return Ok(Some(Publication::Completed {
                    catalog_item_id,
                    products: Value::Array(products),
                }));
            }
            stage_left(handler, checkpoint).await?;
            let first = row.version - completion.part_count;
            let stmt = handler.prepare(TAKE).await?;
            let parts = handler
                .query(&stmt, &[&checkpoint, &row.stream, &first, &row.version])
                .await?
                .iter()
                .map(|staged| Ok((staged.try_get(0)?, staged.try_get(1)?)))
                .collect::<Result<Vec<(i64, Value)>, tokio_postgres::Error>>()
                .map_err(|_| Error::State)?;
            let products = Value::Array(measures::assemble(
                &row.stream,
                row.version,
                &row.payload,
                &parts,
            )?);
            purge(handler, checkpoint, row).await?;
            Ok(Some(Publication::Completed {
                catalog_item_id,
                products,
            }))
        }
        RESOLVED => {
            purge(handler, checkpoint, row).await?;
            Ok(Some(Publication::Resolved))
        }
        _ => Ok(None),
    }
}

async fn stage(handler: &Handler<'_>, checkpoint: &str, row: &Fact) -> Result<(), Error> {
    let payload = js::stringify(&row.payload);
    let stmt = handler.prepare(STAGE).await?;
    let staged = handler
        .query(
            &stmt,
            &[&checkpoint, &row.stream, &row.version, &Text(&payload)],
        )
        .await?;
    if staged.len() != 1 {
        // "conflicting staged part"
        return Err(Error::Handler);
    }
    Ok(())
}

/// Stages the parts before this fact that left it to this one. What is refused here is not
/// this fact's, so the page's facts run again alone.
async fn stage_left(handler: &Handler<'_>, checkpoint: &str) -> Result<(), Error> {
    for part in handler.left() {
        match stage(handler, checkpoint, part).await {
            Err(Error::Handler) => return Err(Error::State),
            staged => staged?,
        }
    }
    Ok(())
}

async fn purge(handler: &Handler<'_>, checkpoint: &str, row: &Fact) -> Result<(), Error> {
    let stmt = handler.prepare(PURGE).await?;
    handler
        .write(&stmt, &[&checkpoint, &row.stream, &row.version])
        .await
}

/// The consumer group's reset of its staged parts.
pub async fn reset(handler: &Handler<'_>, checkpoint: &str) -> Result<(), Error> {
    let stmt = handler.prepare(RESET).await?;
    handler.execute(&stmt, &[&checkpoint]).await.map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fact(stream: &str, version: i64, kind: &str) -> Fact {
        Fact {
            id: format!("{stream}-{version}"),
            stream: stream.to_owned(),
            version,
            position: version,
            kind: kind.to_owned(),
            payload: Value::Null,
            recorded_at: String::new(),
            occurred_at: String::new(),
            trace_id: None,
        }
    }

    #[test]
    fn a_part_leaves_its_staging_to_the_next_fact_of_its_publication() {
        let part = fact("a", 4, PART_RECORDED);
        for (next, leaves_it) in [
            (fact("a", 5, PART_RECORDED), true),
            (fact("a", 5, COMPLETED), true),
            (fact("a", 5, RESOLVED), false),
            (fact("a", 6, COMPLETED), false),
            (fact("b", 5, COMPLETED), false),
        ] {
            assert_eq!(leaves(&part, &next), leaves_it, "{} {}", next.id, next.kind);
        }
        for kind in [COMPLETED, RESOLVED] {
            assert!(!leaves(&fact("a", 4, kind), &fact("a", 5, PART_RECORDED)));
        }
    }
}
