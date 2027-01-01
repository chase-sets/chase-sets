//! The stops an operator sets on promotions and imports, and those production begins with.
//! `governance/catalog-integration-rollout-controls.ts`.
use super::{
    Refusal,
    profile::{self, Version, registry},
    text,
};
use chase_sets_projection_runner::js;
use std::collections::{BTreeMap, BTreeSet};

mod evidence;
pub use evidence::{Controls, EVIDENCE_SETTINGS, Stopping, evidence};

/// The providers Catalog has profiles for. A stop that names another is a mistake, and ignoring it
/// would leave the provider it meant running.
fn is_provider(key: &str) -> bool {
    let mut known = registry().iter().filter_map(|of| text(of, "providerKey"));
    known.any(|known| profile::small(known) == key)
}

const MAGIC: [&str; 3] = ["mtgjson", "scryfall", "tcgplayer"];
const ONE_PIECE: [&str; 2] = ["scrydex", "tcgplayer"];
const ONE_PIECE_UNITS: [&str; 4] = [
    "scrydex:one-piece:single-card:source-observation-import",
    "scrydex:one-piece:sealed-product:source-observation-import",
    "tcgplayer:one-piece:single-card:source-observation-import",
    "tcgplayer:one-piece:sealed-product:source-observation-import",
];

const MAGIC_SIGNOFF: &str = "CATALOG_INTEGRATION_MAGIC_PRODUCTION_SIGNOFF_REFERENCE";
const ONE_PIECE_SIGNOFF: &str = "CATALOG_INTEGRATION_ONE_PIECE_PRODUCTION_SIGNOFF_REFERENCE";
const MAGIC_UNSIGNED: &str = "Magic production sync requires recorded provider-data signoff and interface-only staging UAT evidence.";
const ONE_PIECE_UNSIGNED: &str = "One Piece production sync requires recorded provider-data signoff, redacted provider usage evidence, and interface-only staging UAT evidence.";
/// The games whose units the registry lists, with the setting of each and what its stop says.
const GAMES: [(&str, &str, &str); 3] = [
    (
        "pokemon",
        "CATALOG_INTEGRATION_POKEMON_PRODUCTION_SIGNOFF_REFERENCE",
        "Pokemon production sync requires recorded provider-data signoff and staging UAT evidence.",
    ),
    (
        "yugioh",
        "CATALOG_INTEGRATION_YUGIOH_PRODUCTION_SIGNOFF_REFERENCE",
        "Yu-Gi-Oh! production sync requires recorded provider-data signoff and staging UAT evidence.",
    ),
    (
        "lorcana",
        "CATALOG_INTEGRATION_LORCANA_PRODUCTION_SIGNOFF_REFERENCE",
        "Lorcana production sync requires recorded provider-data signoff, provider-use attestation, and staging UAT evidence.",
    ),
];

/// Every setting that may stop a promotion or a reapply, beside those that say whether this is
/// production. One that is missing may have stopped something.
pub const SETTINGS: [&str; 10] = [
    MODE,
    PROMOTIONS[0],
    PROMOTIONS[1],
    REAPPLIES[0],
    REAPPLIES[1],
    MAGIC_SIGNOFF,
    ONE_PIECE_SIGNOFF,
    GAMES[0].1,
    GAMES[1].1,
    GAMES[2].1,
];
/// Every setting that may stop an import or what it asks of a provider, in the same way.
pub const IMPORT_SETTINGS: [&str; 12] = [
    MODE,
    ADAPTERS[0],
    ADAPTERS[1],
    EMERGENCY[0],
    EMERGENCY[1],
    IMPORTS[0],
    IMPORTS[1],
    MAGIC_SIGNOFF,
    ONE_PIECE_SIGNOFF,
    GAMES[0].1,
    GAMES[1].1,
    GAMES[2].1,
];
/// Every setting that may stop a profile version from being put in force, in the same way.
pub const ACTIVATION_SETTINGS: [&str; 7] = [
    MODE,
    ACTIVATION,
    MAGIC_SIGNOFF,
    ONE_PIECE_SIGNOFF,
    GAMES[0].1,
    GAMES[1].1,
    GAMES[2].1,
];
const ACTIVATION: &str = "CATALOG_INTEGRATION_ACTIVATION_MODE";
const ADAPTERS: [&str; 2] = [
    "CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS",
    "CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTER_UNITS",
];
const EMERGENCY: [&str; 2] = [
    "CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP",
    "CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP_UNITS",
];
const IMPORTS: [&str; 2] = [
    "CATALOG_INTEGRATION_IMPORTS_DISABLED",
    "CATALOG_INTEGRATION_IMPORT_UNITS_DISABLED",
];
const PROMOTIONS: [&str; 2] = [
    "CATALOG_INTEGRATION_PROMOTION_DISABLED",
    "CATALOG_INTEGRATION_PROMOTION_UNITS_DISABLED",
];
/// Every setting that may stop a reapply alone.
pub const REAPPLIES: [&str; 2] = [
    "CATALOG_INTEGRATION_REAPPLY_DISABLED",
    "CATALOG_INTEGRATION_REAPPLY_UNITS_DISABLED",
];
/// Says whether the lane may claim an import at all.
pub const WORKER_MODE: &str = "CATALOG_INTEGRATION_WORKER_MODE";
/// Says that it is production. `NODE_ENV` says so where this is empty.
pub const ENVIRONMENT: &str = "DEPLOYMENT_ENVIRONMENT";
const NODE_ENVIRONMENT: &str = "NODE_ENV";
const MODE: &str = "CATALOG_INTEGRATION_CONTROL_PLANE_MODE";

/// A stop is on a unit that each of its lists has. An empty list has every one.
#[derive(Debug, Clone, Default, PartialEq)]
struct Stop {
    providers: Vec<String>,
    units: Vec<String>,
    says: &'static str,
}

/// What an operator may stop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Work {
    Promotion,
    Reapply,
    Import,
    /// What is asked of a provider.
    Transport,
    /// Putting a profile version in force. A stop of all but profiles for tests is read as one of all.
    Activation,
}

/// A setting that lists providers and one that lists units, with what the stop of each says.
struct Pair {
    settings: [&'static str; 2],
    says: [&'static str; 2],
    /// Whether production stops the Magic providers where nothing is set.
    guards_magic: bool,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Rollout(Vec<Stop>);

const EVERY: &str = "*";

impl Rollout {
    /// Reads the settings of the process. An error names one the incumbent refuses too.
    pub fn read(
        work: Work,
        setting: impl Fn(&str) -> Option<String>,
    ) -> Result<Self, &'static str> {
        let small = |name: &str| profile::small(&setting(name).unwrap_or_default());
        let is_production = is_production(&small);
        let mut stops = Vec::new();

        let mode = match work {
            Work::Transport => "open".to_owned(),
            _ => small(MODE),
        };
        let says = match mode.as_str() {
            "" if is_production => Some(DRY_RUN),
            "" | "open" | "false" | "none" | "rollback-ready" => None,
            "read-only" => Some(READ_ONLY),
            "dry-run-only" => Some(DRY_RUN),
            _ => return Err(MODE),
        };
        stops.extend(says.map(|says| Stop {
            says,
            ..Stop::default()
        }));

        if work == Work::Activation {
            let says = match small(ACTIVATION).as_str() {
                "" if is_production => Some(FOR_TESTS),
                "" | "open" | "false" | "none" => None,
                "disabled" => Some(NO_ACTIVATION),
                "test-profiles-only" => Some(FOR_TESTS),
                _ => return Err(ACTIVATION),
            };
            stops.extend(says.map(|says| Stop {
                says,
                ..Stop::default()
            }));
        }
        for pair in work.pairs() {
            let ([providers, units], [on_providers, on_units]) = (pair.settings, pair.says);
            let listed = providers_of(&small, providers, is_production && pair.guards_magic)?;
            if !listed.is_empty() {
                stops.push(Stop {
                    providers: listed,
                    units: Vec::new(),
                    says: on_providers,
                });
            }
            let listed = units_of(&small, units)?;
            if !listed.is_empty() {
                stops.push(Stop {
                    providers: Vec::new(),
                    units: listed,
                    says: on_units,
                });
            }
        }

        if is_production && work != Work::Transport {
            let is_signed = |name| is_signed(&small, name);
            let owned = |keys: &[&str]| keys.iter().map(|key| (*key).to_owned()).collect();
            if !is_signed(MAGIC_SIGNOFF) {
                stops.push(Stop {
                    providers: owned(&MAGIC),
                    units: Vec::new(),
                    says: MAGIC_UNSIGNED,
                });
            }
            if !is_signed(ONE_PIECE_SIGNOFF) {
                stops.push(Stop {
                    providers: owned(&ONE_PIECE),
                    units: owned(&ONE_PIECE_UNITS),
                    says: ONE_PIECE_UNSIGNED,
                });
            }
            for (game, setting, says) in GAMES {
                if is_signed(setting) {
                    continue;
                }
                let (units, providers) = signoff_scope(game);
                stops.push(Stop {
                    providers: Vec::new(),
                    units,
                    says,
                });
                if !providers.is_empty() {
                    stops.push(Stop {
                        providers,
                        units: Vec::new(),
                        says,
                    });
                }
            }
        }
        Ok(Self(stops))
    }

    /// Whether nothing is stopped at all.
    pub fn is_open(&self) -> bool {
        self.0.is_empty()
    }

    /// `assertCatalogIntegrationProfileUnitAllowed`
    pub fn allows(&self, version: &Version) -> Result<(), Refusal> {
        self.allows_unit(Some(&version.provider), Some(&version.unit))
    }

    /// Whether it may go on for a provider, before it is known of which unit. None before the
    /// provider is known too.
    pub fn allows_provider(&self, provider: Option<&str>) -> Result<(), Refusal> {
        self.allows_unit(provider, None)
    }

    fn allows_unit(&self, provider: Option<&str>, unit: Option<&str>) -> Result<(), Refusal> {
        let (provider, unit) = (provider.map(profile::small), unit.map(profile::small));
        let stop = self.0.iter().find(|stop| {
            holds(&stop.providers, provider.as_deref()) && holds(&stop.units, unit.as_deref())
        });
        let Some(stop) = stop else { return Ok(()) };
        Err(Refusal {
            is_stop: true,
            ..Refusal::plain(stop.says)
        })
    }
}

const READ_ONLY: &str = "Catalog Integration Control Plane read-only mode is active.";
const DRY_RUN: &str = "Catalog Integration Control Plane dry-run-only mode is active.";
const NO_ACTIVATION: &str = "Catalog provider profile activation is disabled.";
const FOR_TESTS: &str = "Catalog provider profile activation is restricted to test profiles.";

impl Work {
    fn pairs(self) -> Vec<Pair> {
        let pair = |settings, says| Pair {
            settings,
            says,
            guards_magic: true,
        };
        let asked = || {
            let pair = |settings, says| Pair {
                settings,
                says,
                guards_magic: false,
            };
            vec![
                pair(
                    ADAPTERS,
                    [
                        "Provider adapter access is disabled for the configured provider scope.",
                        "Provider adapter access is disabled for the configured ingestion-unit scope.",
                    ],
                ),
                pair(
                    EMERGENCY,
                    [
                        "Provider API emergency stop is active for the configured provider scope.",
                        "Provider API emergency stop is active for the configured ingestion-unit scope.",
                    ],
                ),
            ]
        };
        match self {
            Self::Promotion => vec![pair(
                PROMOTIONS,
                [
                    "Catalog integration promotion is disabled for the configured provider scope.",
                    "Catalog integration promotion is disabled for the configured ingestion-unit scope.",
                ],
            )],
            Self::Reapply => vec![pair(
                REAPPLIES,
                [
                    "Catalog integration reapply is disabled for the configured provider scope.",
                    "Catalog integration reapply is disabled for the configured ingestion-unit scope.",
                ],
            )],
            Self::Import => {
                let mut pairs = asked();
                pairs.push(pair(
                    IMPORTS,
                    [
                        "Catalog integration imports are disabled for the configured provider scope.",
                        "Catalog integration imports are disabled for the configured ingestion-unit scope.",
                    ],
                ));
                pairs
            }
            Self::Transport => asked(),
            Self::Activation => Vec::new(),
        }
    }
}

/// `isProductionLikeCatalogIntegrationEnvironment`
fn is_production(small: &dyn Fn(&str) -> String) -> bool {
    match small(ENVIRONMENT).as_str() {
        "" => small(NODE_ENVIRONMENT) == "production",
        environment => environment == "production",
    }
}

/// `normalizeProductionSignoffReference`
fn is_signed(small: &dyn Fn(&str) -> String, setting: &str) -> bool {
    !["", "false", "none", "open"].contains(&small(setting).as_str())
}

/// The providers a setting stops, or those production stops where nothing is set.
fn providers_of(
    small: &dyn Fn(&str) -> String,
    setting: &'static str,
    guards_magic: bool,
) -> Result<Vec<String>, &'static str> {
    Ok(match scope(&small(setting)).ok_or(setting)? {
        Scope::Unset if guards_magic => MAGIC.map(str::to_owned).to_vec(),
        Scope::Unset | Scope::Open => Vec::new(),
        Scope::All => vec![EVERY.to_owned()],
        Scope::Listed(keys) if keys.iter().all(|key| is_provider(key)) => keys,
        Scope::Listed(_) => return Err(setting),
    })
}

/// The same of units, which nobody checks.
fn units_of(
    small: &dyn Fn(&str) -> String,
    setting: &'static str,
) -> Result<Vec<String>, &'static str> {
    Ok(match scope(&small(setting)).ok_or(setting)? {
        Scope::Unset | Scope::Open => Vec::new(),
        Scope::All => vec![EVERY.to_owned()],
        Scope::Listed(keys) => keys,
    })
}

/// Whether the lane may claim a job. An error names the setting it cannot read.
pub fn may_work(setting: impl Fn(&str) -> Option<String>) -> Result<bool, &'static str> {
    let mode = profile::small(&setting(WORKER_MODE).unwrap_or_default());
    match mode.as_str() {
        "" | "open" | "false" | "none" | "lane-limited" => Ok(true),
        "disabled" => Ok(false),
        _ => Err(WORKER_MODE),
    }
}
/// `scopeMatches`
fn holds(scope: &[String], key: Option<&str>) -> bool {
    let is_it = |one: &String| one == EVERY || key == Some(one);
    scope.is_empty() || scope.iter().any(is_it)
}

enum Scope {
    Unset,
    Open,
    All,
    Listed(Vec<String>),
}

/// `parseProviderScope`. None for a list that names nothing.
fn scope(value: &str) -> Option<Scope> {
    Some(match value {
        "" => Scope::Unset,
        "false" | "open" | "none" => Scope::Open,
        "true" | "all" | EVERY => Scope::All,
        list => {
            let keys = list.split(',').map(js::trim).filter(|key| !key.is_empty());
            let keys: Vec<String> = keys.map(str::to_owned).collect();
            if keys.is_empty() {
                return None;
            }
            Scope::Listed(keys)
        }
    })
}

/// `productionSignoffScope`: the units of a game, and the providers of that game only.
fn signoff_scope(game: &str) -> (Vec<String>, Vec<String>) {
    let mut units = BTreeSet::new();
    let mut games: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for of in registry() {
        let said = |member| text(of, member).unwrap_or_default();
        if said("productDomain") == game {
            units.insert(said("unitKey").to_owned());
        }
        let provider = games.entry(said("providerKey")).or_default();
        provider.insert(said("productDomain"));
    }
    let providers = games.into_iter().filter(|(_, games)| {
        let mut games = games.iter();
        games.next() == Some(&game) && games.next().is_none()
    });
    let providers = providers.map(|(provider, _)| provider.to_owned());
    (units.into_iter().collect(), providers.collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    const POKEMON: (&str, &str) = (
        "tcgdex",
        "tcgdex:pokemon:single-card:source-observation-import",
    );
    const ONE_PIECE_CARD: (&str, &str) = ("scrydex", ONE_PIECE_UNITS[0]);

    fn says(settings: &[(&str, &str)], unit: (&str, &str)) -> Option<String> {
        told(Work::Promotion, settings, unit)
    }

    fn told(
        work: Work,
        settings: &[(&str, &str)],
        (provider, unit): (&str, &str),
    ) -> Option<String> {
        let setting = |name: &str| {
            let found = settings.iter().find(|(known, _)| *known == name);
            found.map(|(_, value)| (*value).to_owned())
        };
        let rollout = Rollout::read(work, setting).unwrap();
        let told = rollout.allows_unit(Some(provider), Some(unit)).err()?;
        assert!(told.is_stop && told.code.is_none());
        Some(told.words)
    }

    #[test]
    fn a_stop_is_for_the_providers_and_units_it_names() {
        assert_eq!(says(&[], POKEMON), None);
        let providers = "CATALOG_INTEGRATION_PROMOTION_DISABLED";
        assert!(says(&[(providers, " TCGdex, scrydex")], POKEMON).is_some());
        assert_eq!(says(&[(providers, "scrydex")], POKEMON), None);
        assert!(says(&[(providers, "all")], POKEMON).is_some());
        assert_eq!(says(&[(providers, "none")], POKEMON), None);
        let units = "CATALOG_INTEGRATION_PROMOTION_UNITS_DISABLED";
        assert!(says(&[(units, POKEMON.1)], POKEMON).is_some());
        let reapply = "CATALOG_INTEGRATION_REAPPLY_DISABLED";
        assert_eq!(says(&[(reapply, "all")], POKEMON), None);
    }

    #[test]
    fn a_setting_that_means_nothing_is_named() {
        for (name, value) in [
            ("CATALOG_INTEGRATION_CONTROL_PLANE_MODE", "closed"),
            ("CATALOG_INTEGRATION_PROMOTION_DISABLED", "nobody"),
            ("CATALOG_INTEGRATION_PROMOTION_DISABLED", " , "),
            ("CATALOG_INTEGRATION_PROMOTION_UNITS_DISABLED", ","),
        ] {
            let setting = |known: &str| (known == name).then(|| value.to_owned());
            assert_eq!(Rollout::read(Work::Promotion, setting), Err(name));
        }
    }

    #[test]
    fn nothing_else_is_asked_for() {
        for (settings, works) in [
            (&SETTINGS[..], [Work::Promotion, Work::Reapply]),
            (&IMPORT_SETTINGS[..], [Work::Import, Work::Transport]),
            (&ACTIVATION_SETTINGS[..], [Work::Activation; 2]),
        ] {
            let asked = std::cell::RefCell::new(BTreeSet::new());
            for environment in ["production", ""] {
                for work in works {
                    let setting = |name: &str| {
                        asked.borrow_mut().insert(name.to_owned());
                        (name == ENVIRONMENT).then(|| environment.to_owned())
                    };
                    Rollout::read(work, setting).unwrap();
                }
            }
            let known = settings.iter().copied().chain([ENVIRONMENT, "NODE_ENV"]);
            assert_eq!(asked.into_inner(), known.map(str::to_owned).collect());
        }
    }

    #[test]
    fn an_import_has_stops_of_its_own_and_asking_has_fewer() {
        const SCRYFALL: (&str, &str) = ("scryfall", "scryfall:mtg:single-card:reference-data");
        let production = ("DEPLOYMENT_ENVIRONMENT", "production");
        let open = (MODE, "open");
        let import = |settings: &[(&str, &str)]| told(Work::Import, settings, SCRYFALL);
        let ask = |settings: &[(&str, &str)]| told(Work::Transport, settings, SCRYFALL);
        assert_eq!((import(&[]), ask(&[])), (None, None));

        // In the order they are read.
        assert_eq!(import(&[production]).as_deref(), Some(DRY_RUN));
        for (setting, value, says) in [
            (
                ADAPTERS[0],
                "scryfall",
                "Provider adapter access is disabled for the configured provider scope.",
            ),
            (
                ADAPTERS[1],
                SCRYFALL.1,
                "Provider adapter access is disabled for the configured ingestion-unit scope.",
            ),
            (
                EMERGENCY[0],
                "all",
                "Provider API emergency stop is active for the configured provider scope.",
            ),
            (
                EMERGENCY[1],
                SCRYFALL.1,
                "Provider API emergency stop is active for the configured ingestion-unit scope.",
            ),
        ] {
            let settings = [production, open, (setting, value)];
            assert_eq!(import(&settings).as_deref(), Some(says));
            assert_eq!(ask(&settings).as_deref(), Some(says));
        }
        let says = "Catalog integration imports are disabled for the configured provider scope.";
        assert_eq!(import(&[production, open]).as_deref(), Some(says));
        let imports = (IMPORTS[0], "none");
        let told = import(&[production, open, imports]).unwrap();
        assert!(told.starts_with("Magic production sync"));
        let signed = (MAGIC_SIGNOFF, "SIGNOFF-1");
        assert_eq!(import(&[production, open, imports, signed]), None);
        let unit = (IMPORTS[1], SCRYFALL.1);
        let says =
            "Catalog integration imports are disabled for the configured ingestion-unit scope.";
        assert_eq!(import(&[unit]).as_deref(), Some(says));

        // None of these is about what is asked.
        assert_eq!(
            ask(&[production, (MODE, "read-only"), unit, (IMPORTS[0], "all")]),
            None
        );
    }

    #[test]
    fn a_version_is_put_in_force_only_where_that_is_open() {
        let is_open = |settings: &[(&str, &str)]| {
            let setting = |name: &str| {
                let found = settings.iter().find(|(known, _)| *known == name);
                found.map(|(_, value)| (*value).to_owned())
            };
            Rollout::read(Work::Activation, setting).map(|rollout| rollout.is_open())
        };
        assert_eq!(is_open(&[]), Ok(true));
        for (value, expected) in [
            (" Open ", Ok(true)),
            ("none", Ok(true)),
            ("disabled", Ok(false)),
            ("test-profiles-only", Ok(false)),
            ("closed", Err(ACTIVATION)),
        ] {
            assert_eq!(is_open(&[(ACTIVATION, value)]), expected, "{value}");
        }
        assert_eq!(is_open(&[(MODE, "read-only")]), Ok(false));
        let signed = [
            MAGIC_SIGNOFF,
            ONE_PIECE_SIGNOFF,
            GAMES[0].1,
            GAMES[1].1,
            GAMES[2].1,
        ];
        let mut production = vec![("DEPLOYMENT_ENVIRONMENT", "production"), (MODE, "open")];
        production.extend(signed.map(|name| (name, "SIGNOFF-1")));
        assert_eq!(is_open(&production), Ok(false));
        production.push((ACTIVATION, "open"));
        assert_eq!(is_open(&production), Ok(true));
    }

    #[test]
    fn the_lane_works_unless_it_is_told_not_to() {
        let mode = |value: &str| may_work(|name| (name == WORKER_MODE).then(|| value.to_owned()));
        assert_eq!(may_work(|_| None), Ok(true));
        for open in ["", " Open ", "false", "none", "lane-limited"] {
            assert_eq!(mode(open), Ok(true), "{open}");
        }
        assert_eq!(mode("Disabled"), Ok(false));
        assert_eq!(mode("closed"), Err(WORKER_MODE));
    }

    #[test]
    fn production_is_closed_until_a_game_is_signed_off() {
        let production = ("DEPLOYMENT_ENVIRONMENT", "Production");
        assert_eq!(says(&[production], POKEMON).as_deref(), Some(DRY_RUN));
        let open = ("CATALOG_INTEGRATION_CONTROL_PLANE_MODE", "open");
        let told = says(&[production, open], POKEMON).unwrap();
        assert!(told.starts_with("Pokemon production sync"));
        let signed = (GAMES[0].1, "SIGNOFF-1");
        assert_eq!(says(&[production, open, signed], POKEMON), None);
        // A provider of one game only is stopped whatever its unit is called.
        let other = ("tcgdex", "tcgdex:other:single-card");
        assert!(says(&[production, open], other).is_some());
        let told = says(&[production, open, signed], ONE_PIECE_CARD).unwrap();
        assert!(told.starts_with("One Piece production sync"));
        let other = ("scrydex", "scrydex:other:single-card");
        assert_eq!(says(&[production, open, signed], other), None);
        // Another deployment is not production, whatever Node is told.
        let staging = [
            ("DEPLOYMENT_ENVIRONMENT", "staging"),
            ("NODE_ENV", "production"),
        ];
        assert_eq!(says(&staging, POKEMON), None);
    }
}
