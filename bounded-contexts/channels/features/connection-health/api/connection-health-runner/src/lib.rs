//! Channels' `channels.connector-liveness-sweep` as a leased scheduled job. It
//! opens the `connector-liveness` reason of a connection whose paired connector
//! has stopped polling, which pauses the connection, and closes the reason once
//! the connector polls again or its pairing changes. See the README for what
//! differs from the incumbent.
use chase_sets_channels_connection_runner::{
    ACTIVATED, CONNECTED, DISCONNECTED, PAUSED, RESUMED, activated, connected, connection_only,
};
use chase_sets_projection_runner::Fact;

pub mod health;
pub mod liveness;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// Something stored that the incumbent's codecs refuse, or that this port does
/// not read as they do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Invalid;

/// What a connection's own stream says about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Connection {
    pub id: String,
    pub account: String,
    pub status: &'static str,
}

impl Connection {
    /// `evolveChannelConnection` over the whole stream. One that does not begin
    /// with a connection is refused, as the incumbent finds none in it.
    pub fn fold(history: &[Fact]) -> Result<Self, Invalid> {
        let mut state: Option<Self> = None;
        for fact in history {
            let data = fact.payload.as_object().ok_or(Invalid)?;
            let status = match fact.kind.as_str() {
                CONNECTED => {
                    let fact = connected(data).ok_or(Invalid)?;
                    state = Some(Self {
                        id: fact.connection.into(),
                        account: fact.account.into(),
                        status: "pending-setup",
                    });
                    continue;
                }
                ACTIVATED => activated(data).map(|_| "active"),
                PAUSED => connection_only(data).map(|_| "paused"),
                RESUMED => connection_only(data).map(|_| "active"),
                DISCONNECTED => connection_only(data).map(|_| "disconnected"),
                _ => None,
            };
            state.as_mut().ok_or(Invalid)?.status = status.ok_or(Invalid)?;
        }
        state.ok_or(Invalid)
    }
}

/// `healthTransitionAllowed`: whether health may change while a connection has
/// this status.
pub fn observed(status: &str) -> bool {
    matches!(status, "active" | "pending-setup")
}
