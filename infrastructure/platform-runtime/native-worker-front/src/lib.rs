//! What the platform worker shows of itself when no Node process runs: its probes, its status, its
//! heartbeat, and the order in which it stops. What it works on is the host's, which gives it here as
//! a [`Worker`].

pub mod heartbeat;
pub mod postgres;
pub mod server;
pub mod status;

use chase_sets_projection_schedule::Failure;
use serde_json::{Map, Value};

/// The databases that the worker has not reached since it started.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Unverified {
    pub contexts: Vec<String>,
    /// Those of them that refuse the database, the role or the credential.
    pub misconfigured: Vec<String>,
}

/// What the host says of its own work. Nothing of it waits.
pub trait Worker {
    /// None while its schedule has not started.
    fn unverified(&self) -> Option<Unverified>;

    /// The members of `/internal/workers/status` that no database holds: `runtimeProfile`,
    /// `workerKind`, `loop`, `loops`, `capacity`, `databasePoolPressure`, `projectionWakeControls`,
    /// `projectionWakeRelay` and one for each kind of native work.
    fn status(&self) -> Map<String, Value>;

    /// The metadata of its heartbeat, as of now.
    fn heartbeat(&self) -> Map<String, Value>;
}

/// What the databases hold of all workers.
#[allow(async_fn_in_trait)]
pub trait Board {
    /// Whether the control database answers.
    async fn is_alive(&self) -> Result<(), Failure>;

    async fn beat(&self, sql: &'static str, of: [&str; 3]) -> Result<(), Failure>;

    /// The members of `/internal/workers/status` that the databases hold.
    async fn status(&self) -> Result<Map<String, Value>, Failure>;

    /// What the workers said last of each projection group.
    async fn snapshots(&self) -> Result<Value, Failure>;
}

#[cfg(test)]
mod tests;
