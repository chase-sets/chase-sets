//! What single parts of the product read from a variable of their own, by the rules of each.

use crate::env::Env;

/// The contexts whose commits can wake the relay: those with `eventStoreWakeNotifications` in
/// `infrastructure/platform-runtime/source-context-wake-registry/`.
const ANNOUNCED: [&str; 11] = [
    "catalog",
    "checkout",
    "commercial-terms",
    "identity",
    "inventory",
    "marketplace",
    "ordering",
    "payments",
    "platform-operations",
    "public-presence",
    "settlement",
];

/// `DISCOVERY_ALIAS_SEARCH` and `DISCOVERY_SEARCH_EMBEDDINGS` are on until one of these.
const SWITCHED_OFF: [&str; 5] = ["disabled", "off", "false", "0", "kill"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decisions {
    /// The contexts whose commits are announced to the relay.
    pub announced: Vec<&'static str>,
    /// Whether search also finds an item by its other names.
    pub searches_aliases: bool,
    /// Whether search engines may list the marketplace.
    pub is_indexed: bool,
    /// Whether funds that somebody adds are kept as Prepaid Balance.
    pub keeps_added_funds: bool,
}

impl Decisions {
    pub(crate) fn read(env: &Env<'_>) -> Self {
        let is_indexed = env.text("CHASE_SETS_MARKETPLACE_INDEXING");
        Self {
            announced: announced(env),
            searches_aliases: is_on(env.text("DISCOVERY_ALIAS_SEARCH").as_deref()),
            is_indexed: is_indexed.is_none_or(|value| {
                let value = value.to_lowercase();
                !["0", "false", "no", "off"].contains(&value.as_str())
            }),
            // To the letter: a setting with a space around it is off.
            keeps_added_funds: env.raw("SETTLEMENT_PREPAID_BALANCE_ENABLED").as_deref()
                == Some("true"),
        }
    }
}

pub(crate) fn is_on(value: Option<&str>) -> bool {
    value.is_none_or(|value| !SWITCHED_OFF.contains(&value.to_lowercase().as_str()))
}

fn announced(env: &Env<'_>) -> Vec<&'static str> {
    let is_emitted = env.text("PLATFORM_EVENT_STORE_WAKE_NOTIFICATIONS_ENABLED");
    if !is_emitted.is_none_or(|value| {
        let value = value.to_lowercase();
        ["1", "true", "yes", "on"].contains(&value.as_str())
    }) {
        return Vec::new();
    }
    let sources = env.text("PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS");
    let named = sources
        .filter(|sources| sources != "*")
        .map(|_| env.list("PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS"));
    let is_named = |context: &&str| {
        let named = named.as_ref();
        named.is_none_or(|named| named.iter().any(|name| name == context))
    };
    ANNOUNCED.into_iter().filter(is_named).collect()
}
