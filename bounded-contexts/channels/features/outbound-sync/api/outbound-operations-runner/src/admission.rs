//! `resolveConnectionExecutionAdmission` over the worker's provider registry:
//! `channelProviderRegistryWith(ebayPublication.descriptors)` in Channels'
//! `index.ts`. TCGplayer is registered for both environments and claimed by
//! the seller's extension. eBay is registered, inline, only for the
//! environment the worker's eBay application is configured for.

/// What the claim does with a connection's operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admission {
    /// This lane sends it.
    Inline,
    /// Another claimant takes it, so this lane leaves it.
    Claimed,
    /// It fails for this reason and stops its listing's lane.
    Blocked(&'static str),
}

/// `ebay` is the worker's eBay environment, None without an eBay application.
/// None where `registry.get` throws, for a provider key that is not lower
/// kebab of 1 to 64 characters, which fails the incumbent's whole claim.
/// `channel_connections` admits no other environment than these two.
pub fn admission(provider: &str, environment: &str, ebay: Option<&str>) -> Option<Admission> {
    if !provider_key(provider) || !matches!(environment, "sandbox" | "production") {
        return None;
    }
    Some(match provider {
        "tcgplayer" if matches!(environment, "sandbox" | "production") => Admission::Claimed,
        "ebay" if ebay == Some(environment) => Admission::Inline,
        _ => Admission::Blocked("provider-descriptor-unregistered"),
    })
}

/// `assertProviderKey`: `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`, at most 64 long.
fn provider_key(key: &str) -> bool {
    key.len() <= 64
        && !key.is_empty()
        && key.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}
