//! What the native eBay jobs share: the deployment's eBay application and what
//! they ask eBay with it, the sellers' stored credentials and, with
//! `native-postgres`, a Connection's history, its binding, its disconnect and the
//! closure that every change of a Connection goes through.
//!
//! Nothing here can print a secret: no type that holds one is `Debug`, and a
//! failure says only what kind it is.
#[cfg(feature = "provider")]
use std::sync::OnceLock;

mod connection;
mod credential;
mod keyring;
#[cfg(feature = "provider")]
mod provider;
#[cfg(feature = "provider")]
pub mod settings;
mod subject;
#[cfg(test)]
#[cfg(feature = "provider")]
mod tests;

#[cfg(all(feature = "native-postgres", feature = "provider"))]
pub mod card_origins;
#[cfg(all(feature = "native-postgres", feature = "provider"))]
pub mod closure;
#[cfg(all(feature = "native-postgres", feature = "provider"))]
pub mod disconnect;
#[cfg(feature = "native-postgres")]
pub mod evidence;
#[cfg(feature = "native-postgres")]
pub mod lease;
#[cfg(feature = "native-postgres")]
pub mod pairing;
#[cfg(all(feature = "native-postgres", feature = "provider"))]
pub mod postgres;

/// The events that begin a Connection and end it.
pub use chase_sets_channels_connection_runner::{CONNECTED, DISCONNECTED};
pub use connection::{Connection, Status, read as read_connection};
pub use credential::{Envelope, Refresh, Sealed, TokenSet};
pub use keyring::{Closed, Keyring};
#[cfg(feature = "provider")]
pub use provider::{
    ANSWER, Answered, CALLING, Call, Ebay, Feed, Listings, REFRESHING, REVOCATION, Reply,
    SIGNING_IN, Unanswered, Unread, component, error_ids, sign_in_state,
};
pub use subject::{SealedSubject, is_subject};

/// The one provider whose Connections these jobs touch.
pub const PROVIDER: &str = "ebay";

/// A setting that names something unusable. It never says what.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Invalid;

/// eBay's two worlds (`ChannelEnvironment`). A grant is only ever sent to the one
/// that issued it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Environment {
    Sandbox,
    Production,
}

impl Environment {
    pub fn named(text: &str) -> Option<Self> {
        match text {
            "sandbox" => Some(Self::Sandbox),
            "production" => Some(Self::Production),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Sandbox => "sandbox",
            Self::Production => "production",
        }
    }
}

/// What the deployment gives the eBay jobs. Either may be missing: a seller's
/// account is still removed here without them.
#[cfg(feature = "provider")]
pub struct Custody {
    pub ebay: Option<Ebay>,
    pub keyring: Option<Keyring>,
}

#[cfg(feature = "provider")]
impl Custody {
    /// Whether a credential of this environment may be used here (`issuedHere`).
    pub fn issued(&self, envelope: &Envelope) -> bool {
        self.ebay
            .as_ref()
            .is_none_or(|ebay| ebay.environment().as_str() == envelope.environment)
    }
}

#[cfg(feature = "provider")]
static KEPT: OnceLock<Custody> = OnceLock::new();

/// Set once by the host, before the first pass that needs it. False if it was
/// already set.
#[cfg(feature = "provider")]
pub fn keep(custody: Custody) -> bool {
    KEPT.set(custody).is_ok()
}

/// What the host named, if it did.
#[cfg(feature = "provider")]
pub fn kept() -> Option<&'static Custody> {
    KEPT.get()
}
