//! What keeps a unit out of a batch that is not a matter of its profile or of the scope: the rollout
//! controls, and how its provider's credentials and transport stand. Who plans knows them.
use serde_json::{Value, json};

use crate::profile::Profile;
use crate::unit::Blocker;

/// `appendProviderReadinessBlockers`
#[derive(Clone, Default)]
pub struct Readiness {
    pub credentials: Vec<Value>,
    pub transport: Vec<Value>,
    pub blockers: Vec<Blocker>,
}

/// What Scrydex says of its account's credits, which goes with each of its estimates.
pub struct Usage<'a> {
    pub check: &'a str,
    pub credits: Option<&'a str>,
    pub degraded: Option<&'a str>,
}

impl Usage<'_> {
    pub(crate) fn tell(&self, estimate: &mut Value) {
        estimate["usageCheckState"] = json!(self.check);
        estimate["creditDiagnostic"] = json!(self.credits);
        estimate["degradedDiagnostic"] = json!(self.degraded);
    }
}

pub trait Gates {
    /// Whether the unit may send requests and import, as evidence, and what stops it.
    fn rollout(&self, profile: &Profile) -> (Vec<Value>, Vec<Blocker>);
    /// Asked only of a unit whose provider this service itself asks.
    fn readiness(&self, profile: &Profile) -> Readiness;
    fn usage(&self) -> Usage<'_>;
}

/// The `planningEvidence` of a unit.
#[derive(Default)]
pub(crate) struct Evidence {
    pub rollout: Vec<Value>,
    pub credentials: Vec<Value>,
    pub transport: Vec<Value>,
}

impl Evidence {
    pub fn value(self) -> Value {
        json!({
            "rollout": self.rollout,
            "credentials": self.credentials,
            "transport": self.transport,
        })
    }
}
