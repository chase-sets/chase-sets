//! A Connection as its own history tells it (`loadOwned`).
use chase_sets_channels_connection_runner::{
    ACTIVATED, CONNECTED, DISCONNECTED, PAUSED, RESUMED, activated, connected, connection_only,
};
use chase_sets_projection_runner::Fact;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    PendingSetup,
    Active,
    Paused,
    Disconnected,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Connection {
    pub account: String,
    pub provider: String,
    /// Which of eBay's two, as its first event names it.
    pub environment: String,
    pub status: Status,
    /// How many events its stream holds.
    pub version: i64,
}

/// None for a history the incumbent refuses: an event its codec throws on, one
/// that names another Connection, one that does not begin with the connecting, or
/// one that goes on after the disconnect.
pub fn read(history: &[Fact], id: &str) -> Option<Connection> {
    let (first, rest) = history.split_first()?;
    let opening = connected(first.payload.as_object()?)?;
    if first.kind != CONNECTED || opening.connection != id {
        return None;
    }
    let mut status = Status::PendingSetup;
    for fact in rest {
        let data = fact.payload.as_object()?;
        let (connection, next) = match fact.kind.as_str() {
            ACTIVATED => (activated(data)?.connection, Status::Active),
            PAUSED => (connection_only(data)?, Status::Paused),
            RESUMED => (connection_only(data)?, Status::Active),
            DISCONNECTED => (connection_only(data)?, Status::Disconnected),
            _ => return None,
        };
        if connection != id || status == Status::Disconnected {
            return None;
        }
        status = next;
    }
    Some(Connection {
        account: opening.account.to_owned(),
        provider: opening.provider.to_owned(),
        environment: opening.environment.to_owned(),
        status,
        version: i64::try_from(history.len()).ok()?,
    })
}
