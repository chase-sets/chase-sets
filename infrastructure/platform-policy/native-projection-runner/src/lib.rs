//! The shared platform-policy document projection, replayed natively under
//! each adopting context's group lease, with its leased reset-and-replay
//! recovery. No bootstrap, wake, readiness or cache invalidation.
pub const PROJECTION: &str = "platform-policy-document-projection";
pub const STREAM_PREFIX: &str = "platform-policy.document-";
pub const CREATED: &str = "platform-policy.document.created";
pub const REVISED: &str = "platform-policy.document.revised";
pub const EVENT_TYPES: [&str; 2] = [CREATED, REVISED];

mod plan;
pub use plan::{Bind, Refusal, Statement, plan, plan_document};
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use chase_sets_projection_runner::{Cascades, Replay};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

/// A context whose own event store and database hold its policy documents.
pub trait Context {
    const NAME: &'static str;
    const REPLAY: Replay;
}

/// The incumbent subscription of one context: source and target are the
/// context itself, version 1, 100-event checkpoints, no cascades.
const fn replay(
    context: &'static str,
    subscription: &'static str,
    checkpoint: &'static str,
    lease: &'static str,
) -> Replay {
    Replay {
        subscription,
        projection: PROJECTION,
        source: context,
        target: context,
        version: 1,
        revision: 1,
        checkpoint,
        lease,
        event_types: &EVENT_TYPES,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "policy document mutation rejected",
        interrupted: "policy document transaction interrupted",
    }
}

macro_rules! contexts {
    ($($marker:ident => $name:literal),* $(,)?) => {
        $(
            pub struct $marker;
            impl Context for $marker {
                const NAME: &'static str = $name;
                const REPLAY: Replay = replay(
                    $name,
                    concat!($name, ".platform-policy-document-projection"),
                    concat!("platform-policy-document-projection:", $name, ":v1"),
                    concat!("projection-group:", $name, ".platform-policy-document-projection"),
                );
            }
        )*
        /// Every context whose policy group is exactly this projection.
        /// Commercial Terms is not one: its group also applies agreement and
        /// schedule facts, in a runner of its own over this crate's plan.
        pub const CONTEXTS: &[(&str, Replay)] = &[$(($name, <$marker as Context>::REPLAY)),*];
    };
}

contexts! {
    Channels => "channels",
    CustomerFeedback => "customer-feedback",
    Discovery => "discovery",
    Identity => "identity",
    Marketplace => "marketplace",
    Ordering => "ordering",
    Payments => "payments",
    PlatformOperations => "platform-operations",
    Pricing => "pricing",
    PublicPresence => "public-presence",
    Settlement => "settlement",
}
