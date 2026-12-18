//! `measure-publication-staging.ts`'s `buildProductMeasurePublicationHandlers`
//! on the handler's transaction: a part is checked and staged under the
//! consumer's checkpoint key, a completion assembles and purges its staged
//! parts, and a resolved fact purges them before its replacement. The
//! consumer applies the replacement, the incumbent's `replace` handler.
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
            Ok(Some(Publication::Staged))
        }
        COMPLETED => {
            let completion = measures::completion(&row.payload)?;
            measures::identity(&row.stream, row.version, completion.catalog_item_id)?;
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
            let catalog_item_id = completion.catalog_item_id.to_owned();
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

async fn purge(handler: &Handler<'_>, checkpoint: &str, row: &Fact) -> Result<(), Error> {
    let stmt = handler.prepare(PURGE).await?;
    handler
        .execute(&stmt, &[&checkpoint, &row.stream, &row.version])
        .await
        .map(drop)
}

/// The consumer group's reset of its staged parts.
pub async fn reset(handler: &Handler<'_>, checkpoint: &str) -> Result<(), Error> {
    let stmt = handler.prepare(RESET).await?;
    handler.execute(&stmt, &[&checkpoint]).await.map(drop)
}
