use serde_json::{Value, json};

/// `economicsScopeKey` of the marketplace, and its kind.
const MARKETPLACE: &str = "native-marketplace";
const CHANNEL: &str = "channel-connection";

/// Where a seller sells: an `EconomicsScope`, with who runs it.
#[derive(Clone, Debug)]
pub struct Place {
    /// `economicsScopeKey`.
    pub(crate) key: String,
    pub(crate) scope: Value,
    pub(crate) provider: Value,
    /// Why there are no Economics of a sale there, when nobody says what it costs.
    pub(crate) untold: &'static str,
}

impl Place {
    pub fn marketplace() -> Self {
        Self {
            key: MARKETPLACE.to_owned(),
            scope: json!({ "kind": MARKETPLACE }),
            provider: Value::Null,
            untold: "terms-unavailable",
        }
    }

    /// A channel that is connected to the seller's account. Nobody has registered a provider that
    /// says what one charges (`createEconomicsProviderRegistry`), so that is never known.
    pub fn channel(connection_id: &str, provider_key: &str, environment: &str) -> Self {
        Self {
            key: format!("{CHANNEL}:{connection_id}"),
            scope: json!({ "kind": CHANNEL, "connectionId": connection_id }),
            provider: json!({ "providerKey": provider_key, "environment": environment }),
            untold: "provider-unavailable",
        }
    }
}
