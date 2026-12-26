//! Why a connection's work waits, read in the caller's transaction
//! (`readAdditionalOutboundHold` in Channels' `index.ts`).
use super::{Bind, HealthHold, required, rows};
use crate::holds::{self, KILL_SWITCH_KEY, KillSwitch, Source};
use chase_sets_projection_runner::postgres::{Error, Handler};

/// `readReconciliationConnection`'s statement.
pub const CONNECTION: &str =
    "SELECT connection_id,account_id,provider_key,environment,status,bindings
     FROM channel_connections WHERE connection_id=$1";
/// `readCutoverOutboundHold`'s statement, on Inventory's database.
pub const CUTOVER: &str =
    "SELECT account_id,baseline_id,run_id,source,digest,status,old_writer_stopped_at,
              shadow_batch_id,shadow_verified_at,drift
         FROM inventory_switch_cutover_baselines
        WHERE account_id=$1";

/// Whether the worker reads Inventory's cutover hold. The incumbent does only
/// where it has Inventory's database.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cutover {
    Read,
    Unbound,
}

/// The kill switch in force at `at`, None where the policy cannot be decoded,
/// which holds every connection as the incumbent's catch does. One whose read
/// fails aborts the transaction there too.
pub async fn kill_switch(handler: &Handler<'_>, at: &str) -> Result<Option<KillSwitch>, Error> {
    Ok(match handler.active_policy(KILL_SWITCH_KEY, at).await? {
        None => Some(KillSwitch::default()),
        Some(value) => holds::decode_kill_switch(&value),
    })
}

/// What holds the connection at `at`. Every source is read, as there: the
/// health read locks the connection's stream and can write what it learned.
pub async fn sources(
    handler: &mut Handler<'_>,
    health: &mut impl HealthHold,
    cutover: Cutover,
    kill_switch: Option<&KillSwitch>,
    (connection, provider): (&str, &str),
    at: &str,
) -> Result<Vec<Source>, Error> {
    let failing = match account(handler, connection).await? {
        None => true,
        Some(account) => health.paused(handler, &account, connection, at).await?,
    };
    let switching = match cutover {
        Cutover::Unbound => false,
        Cutover::Read => {
            let account = account(handler, connection).await?.unwrap_or_default();
            let status = handler
                .read_context("inventory", async |reader| {
                    let found = reader.rows(CUTOVER, &[&account]).await?;
                    let status = found.first().map(|row| row.try_get::<_, String>(5));
                    status.transpose().map_err(|_| Error::Source)
                })
                .await?;
            status.is_some_and(|status| status != "active")
        }
    };
    Ok(holds::sources(
        failing,
        switching,
        kill_switch,
        connection,
        provider,
    ))
}

async fn account(handler: &Handler<'_>, connection: &str) -> Result<Option<String>, Error> {
    let found = rows(handler, CONNECTION, &[Bind::text(connection)]).await?;
    found
        .first()
        .map(|row| required(row, "account_id"))
        .transpose()
}
