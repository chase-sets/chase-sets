//! Who Marketplace is as a consumer of sessions and connections, which each bootstrap makes sure of for the workers:
//! `initialize` of `listing-consumer.ts`. No route leads here.

use crate::NAME;
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::Pool;
use chase_sets_owner_writes::{Failure, resident, transaction};

const STORED: &str = "SELECT store_id FROM event_configuration_store_identity";

/// Whether nobody was stored. Who is stored stays, also by another name: one database may hold several contexts.
pub async fn make_sure(db: &Pool) -> Result<bool, Failed> {
    let told = |failure: Failure| Failed(failure.to_string());
    let mut session = transaction::begin(db).await.map_err(told)?;
    let stored = session.query(STORED, &[]).await?;
    let store = resident(&mut session, NAME).await;
    let store = transaction::finish(session, store).await.map_err(told)?;
    let is_known = !store.store_id.is_empty() && !store.incarnation.is_empty();
    is_known
        .then_some(stored.is_empty())
        .ok_or_else(|| Failed("Marketplace consumer identity is unavailable.".into()))
}
