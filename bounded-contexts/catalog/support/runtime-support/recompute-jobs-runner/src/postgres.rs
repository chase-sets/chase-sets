//! The leased passes of the jobs.
mod aliases;
pub mod current;
pub mod identities;
pub mod measures;
mod queue;

use chase_sets_projection_runner::postgres::Handler;
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
    sweeps::{Done, Failed},
};
pub use identities::{DisplayIdentityRecompute, run_display_identity_recompute};
pub use measures::{ProductMeasureSweep, run_product_measure_sweep};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

const CATALOG: &str = "catalog";

async fn rows(
    handler: &Handler<'_>,
    sql: &'static str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, Error> {
    let statement = handler.prepare(sql).await?;
    handler.query(&statement, params).await
}

fn column<'a, T: FromSql<'a>>(row: &'a Row, name: &str) -> Result<T, Error> {
    row.try_get(name).map_err(|_| Error::State)
}
