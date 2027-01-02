//! How each provider stands, as Platform Operations tells it among the platform's connections:
//! `createCatalogProviderConnectionsReadSource`. Another mount answers that route. It asks here, so that both go by the
//! same check of Scrydex's account, and no other mount is given the key.

use crate::routes::Asking;
use catalog_control_plane_readiness::{Readiness, project};
use chase_sets_api_mounts::{
    Failed, Hosted,
    rows::{self, unread},
};
use serde_json::{Value, json};
use std::sync::{Arc, OnceLock};

/// Who says how the providers stand.
type Shared = OnceLock<Option<Arc<Asking>>>;

/// The first of this crate's parts that a host builds says it for all.
pub(crate) fn share(
    hosted: &Hosted,
    asking: impl FnOnce() -> Option<Arc<Asking>>,
) -> Option<Arc<Asking>> {
    let shared = hosted.shared(Shared::default);
    shared.get_or_init(asking).clone()
}

/// What this host says of the providers. It says nothing unless it has this crate's own routes too.
pub struct Providers(Arc<Shared>);

impl Providers {
    pub fn of(hosted: &Hosted) -> Self {
        Self(hosted.shared(Shared::default))
    }

    /// A row for each provider. None where only the TypeScript API can tell.
    pub async fn rows(&self) -> Option<Result<Vec<Value>, Failed>> {
        let told = self.0.get()?.as_ref()?.readiness().await;
        Some(told.and_then(connected))
    }
}

/// `provider-transport-readiness-summary`: for how many seconds what is told is fresh, and after how many it is stale
/// and no longer there.
const SECONDS: [u32; 3] = [15, 60, 300];

fn connected(told: Value) -> Result<Vec<Value>, Failed> {
    let observed = told["generatedAt"].clone();
    let readiness: Readiness = rows::read(told)?;
    let providers = project(&readiness).map_err(|_| unread())?;
    let [fresh, stale, gone] = SECONDS;
    let row = |provider| {
        let provider = serde_json::to_value(provider).map_err(|_| unread())?;
        let key = provider["providerKey"].as_str().ok_or_else(unread)?;
        Ok(json!({
            "id": key,
            "provider": key,
            "capability": "catalog-integration",
            "owner": "catalog",
            "accountId": null,
            "credentialReadiness": provider["credentialReadinessState"],
            "health": provider["readiness"],
            "observedAt": observed,
            "freshness": {
                "freshWithinSeconds": fresh,
                "staleAfterSeconds": stale,
                "unavailableAfterSeconds": gone,
            },
            // A provider's key has nothing in it that an address would write otherwise.
            "destination": {
                "routeId": "provider-detail",
                "href": format!("/catalog/providers/{key}"),
            },
        }))
    };
    providers.into_iter().map(row).collect()
}

#[cfg(test)]
mod tests;
