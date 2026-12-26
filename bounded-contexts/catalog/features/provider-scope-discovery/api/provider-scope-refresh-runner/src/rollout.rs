//! The stops an operator sets on provider option queries
//! (`catalog-integration-rollout-controls.ts`).
use crate::text;

/// The settings that stop them, in the order their stops are reported.
pub const SETTINGS: [&str; 9] = [
    "CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS",
    "CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTER_UNITS",
    "CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP",
    "CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP_UNITS",
    "CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES",
    "CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_PROVIDERS_DISABLED",
    "CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_UNITS_DISABLED",
    "CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_PROVIDERS_CACHE_ONLY",
    "CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_UNITS_CACHE_ONLY",
];

/// What the stops of each setting say, `SETTINGS` in order. The mode's own is chosen
/// when it is read.
const SAYS: [&str; 9] = [
    "Provider adapter access is disabled for the configured provider scope.",
    "Provider adapter access is disabled for the configured ingestion-unit scope.",
    "Provider API emergency stop is active for the configured provider scope.",
    "Provider API emergency stop is active for the configured ingestion-unit scope.",
    "Provider option queries are disabled.",
    "Provider option queries are disabled for the configured provider scope.",
    "Provider option queries are disabled for the configured ingestion-unit scope.",
    "Provider option queries are restricted to cache-only mode for the configured provider scope.",
    "Provider option queries are restricted to cache-only mode for the configured ingestion-unit scope.",
];
const CACHE_ONLY: &str = "Provider option queries are restricted to cache-only mode.";

/// The setting that is one mode for every provider.
const MODE: usize = 4;

/// The providers Catalog has profiles for. A stop that names another is a mistake, and
/// ignoring it would leave the provider it meant running.
const PROVIDERS: [&str; 9] = [
    "lorcanajson",
    "lorcast",
    "mtgjson",
    "scrydex",
    "scryfall",
    "tcgdex",
    "tcgplayer",
    "ygojson",
    "ygoprodeck",
];

/// Whom a stop is for.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Scope {
    All,
    Providers(Vec<String>),
    Units(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Stop {
    scope: Scope,
    /// Stored options may still be read.
    cache_only: bool,
    says: &'static str,
}

/// Whether a provider may be asked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    Open,
    /// Only options stored earlier may be used.
    CacheOnly,
    /// Not at all, and why.
    Closed(&'static str),
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Rollout {
    stops: Vec<Stop>,
}

impl Rollout {
    /// Reads the values of `SETTINGS`, in their order. An error names a setting the
    /// incumbent refuses too.
    pub fn read(values: [Option<&str>; 9]) -> Result<Self, &'static str> {
        let mut stops = Vec::new();
        for (at, value) in values.into_iter().enumerate() {
            let value = text::key(value.unwrap_or_default());
            // Every second setting names units.
            let units = matches!(at, 1 | 3 | 6 | 8);
            let scope = match value.as_str() {
                "" | "false" | "open" | "none" => continue,
                "disabled" | "cache-only" if at == MODE => Scope::All,
                _ if at == MODE => return Err(SETTINGS[at]),
                "true" | "all" | "*" => Scope::All,
                list => scope(list, units).ok_or(SETTINGS[at])?,
            };
            let cache_only = at > 6 || value == "cache-only";
            let says = match (at, cache_only) {
                (MODE, true) => CACHE_ONLY,
                _ => SAYS[at],
            };
            stops.push(Stop {
                scope,
                cache_only,
                says,
            });
        }
        Ok(Self { stops })
    }

    /// Whether one unit of a provider may be asked (`admitProviderOptionQuery`, of the
    /// provider and then of the unit). A provider that is stopped itself says so, whatever
    /// else stops the unit.
    pub fn access(&self, provider_key: &str, unit_key: &str) -> Access {
        let provider = decide(self.stops.iter().filter(|stop| stop.on(provider_key, None)));
        if matches!(provider, Access::Closed(_)) {
            return provider;
        }
        let unit = Some(unit_key);
        decide(self.stops.iter().filter(|stop| stop.on(provider_key, unit)))
    }
}

impl Stop {
    fn on(&self, provider_key: &str, unit_key: Option<&str>) -> bool {
        match &self.scope {
            Scope::All => true,
            Scope::Providers(keys) => keys.iter().any(|key| key == provider_key),
            Scope::Units(keys) => keys.iter().any(|key| Some(key.as_str()) == unit_key),
        }
    }
}

/// `decide` for `provider-option-query`, of the stops that apply.
fn decide<'a>(mut stops: impl Iterator<Item = &'a Stop>) -> Access {
    let Some(first) = stops.next() else {
        return Access::Open;
    };
    if first.cache_only && stops.all(|stop| stop.cache_only) {
        Access::CacheOnly
    } else {
        Access::Closed(first.says)
    }
}

/// `parseProviderScope` of a list. None where it names nothing, or no provider.
fn scope(list: &str, units: bool) -> Option<Scope> {
    let keys: Vec<_> = list
        .split(',')
        .filter_map(text::filled)
        .map(str::to_owned)
        .collect();
    if keys.is_empty() {
        None
    } else if !units {
        let known = keys.iter().all(|key| PROVIDERS.contains(&key.as_str()));
        known.then_some(Scope::Providers(keys))
    } else if keys.iter().any(|key| key == "*") {
        Some(Scope::All)
    } else {
        Some(Scope::Units(keys))
    }
}
