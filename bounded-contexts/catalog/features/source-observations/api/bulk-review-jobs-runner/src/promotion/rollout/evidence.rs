//! What an operator is shown of the stops: every control the settings lead to, and what each unit may
//! do under them. `catalogIntegrationRolloutEvidence`.
//!
//! It tells no signoff reference and no words of a control, only whether one is recorded. The readiness of the
//! providers tells both, as the incumbent does: Controls::snapshot.
use super::*;
use serde_json::{Value, json};

const OPTION_QUERIES: &str = "CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES";
const NO_OPTIONS: [&str; 2] = [
    "CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_PROVIDERS_DISABLED",
    "CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_UNITS_DISABLED",
];
const STORED_OPTIONS: [&str; 2] = [
    "CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_PROVIDERS_CACHE_ONLY",
    "CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_UNITS_CACHE_ONLY",
];

/// Every setting that decides what is shown.
pub const EVIDENCE_SETTINGS: [&str; 25] = [
    ENVIRONMENT,
    NODE_ENVIRONMENT,
    MODE,
    ADAPTERS[0],
    ADAPTERS[1],
    EMERGENCY[0],
    EMERGENCY[1],
    OPTION_QUERIES,
    NO_OPTIONS[0],
    NO_OPTIONS[1],
    STORED_OPTIONS[0],
    STORED_OPTIONS[1],
    IMPORTS[0],
    IMPORTS[1],
    PROMOTIONS[0],
    PROMOTIONS[1],
    REAPPLIES[0],
    REAPPLIES[1],
    ACTIVATION,
    MAGIC_SIGNOFF,
    ONE_PIECE_SIGNOFF,
    GAMES[0].1,
    GAMES[1].1,
    GAMES[2].1,
    WORKER_MODE,
];

const ASKED: &[&str] = &["provider-transport", "provider-option-query", "import"];
const OPTIONS: &[&str] = &["provider-option-query"];
const IMPORT: &[&str] = &["import"];
const PROMOTION: &[&str] = &["promotion"];
const REAPPLY: &[&str] = &["reapply"];
const CHANGES: &[&str] = &["import", "promotion", "reapply", "activation"];
const ACTIVATE: &[&str] = &["activation"];
const WORK: &[&str] = &["worker-job-processing"];

/// What is told of each unit, in this order.
const DECIDED: [&str; 5] = [
    "provider-transport",
    "provider-option-query",
    "import",
    "promotion",
    "reapply",
];

struct Control {
    id: &'static str,
    status: &'static str,
    severity: &'static str,
    capabilities: &'static [&'static str],
    providers: Vec<String>,
    units: Vec<String>,
    says: String,
}

impl Control {
    fn new(
        id: &'static str,
        (status, severity): (&'static str, &'static str),
        capabilities: &'static [&'static str],
        says: impl Into<String>,
    ) -> Self {
        Self {
            id,
            status,
            severity,
            capabilities,
            providers: Vec::new(),
            units: Vec::new(),
            says: says.into(),
        }
    }

    /// One that stops the providers or units a setting lists, if it lists any.
    fn on(
        id: &'static str,
        capabilities: &'static [&'static str],
        keys: &[String],
        says: &str,
    ) -> Self {
        let is_listed = !keys.is_empty();
        let says = if is_listed {
            says.to_owned()
        } else {
            format!("{says} Default state is open.")
        };
        Self::new(id, when(is_listed), capabilities, says)
    }

    fn stops(&self, capability: &str, provider: &str, unit: &str) -> bool {
        self.status == "blocked"
            && self.capabilities.contains(&capability)
            && holds(&self.providers, Some(provider))
            && holds(&self.units, Some(unit))
    }

    /// What both documents tell of it.
    fn facts(&self) -> Value {
        json!({
            "controlId": self.id,
            "status": self.status,
            "severity": self.severity,
            "capabilities": self.capabilities,
            "providerKeys": self.providers,
            "profileKeys": [],
            "unitKeys": self.units,
        })
    }
}

const OPEN: (&str, &str) = ("open", "info");
const BLOCKED: (&str, &str) = ("blocked", "error");
const GUARDED: (&str, &str) = ("blocked", "warning");
const DEGRADED: (&str, &str) = ("degraded", "warning");

const fn when(is_blocked: bool) -> (&'static str, &'static str) {
    if is_blocked { BLOCKED } else { OPEN }
}

const NO_OPTIONS_SAY: [&str; 2] = [
    "Provider option queries are disabled for the configured provider scope.",
    "Provider option queries are disabled for the configured ingestion-unit scope.",
];
const STORED_OPTIONS_SAY: [&str; 2] = [
    "Provider option queries are restricted to cache-only mode for the configured provider scope.",
    "Provider option queries are restricted to cache-only mode for the configured ingestion-unit scope.",
];

/// A control that stops a unit from doing something.
#[derive(Debug, PartialEq, Eq)]
pub struct Stopping<'a> {
    pub id: &'static str,
    pub severity: &'static str,
    pub says: &'a str,
}

/// Every control that the settings of a process lead to.
pub struct Controls(Vec<Control>);

impl Controls {
    /// An error names a setting the incumbent refuses too.
    pub fn read(setting: impl Fn(&str) -> Option<String>) -> Result<Self, &'static str> {
        controls(&setting).map(Self)
    }

    /// With the words of each, for who manages the providers. A signoff that is recorded is named there.
    /// `since` is when the process read its settings. `rolloutObservation`.
    pub fn snapshot(&self, since: &str) -> Value {
        let controls = self.0.iter().map(|one| {
            let is_denied = one.status == "blocked";
            let mut told = one.facts();
            told["defaultState"] = "open".into();
            told["message"] = one.says.as_str().into();
            told["auditEventName"] = if is_denied {
                "rollout-control-denied"
            } else {
                "rollout-control-evaluated"
            }
            .into();
            told["metricKey"] =
                format!("catalog.integration.rollout.{}", one.id.replace('-', "_")).into();
            told
        });
        json!({ "generatedAt": since, "controls": controls.collect::<Vec<_>>() })
    }

    /// Nothing where the unit may do it. `decideCatalogIntegrationRollout`.
    pub fn stopping(&self, capability: &str, provider: &str, unit: &str) -> Vec<Stopping<'_>> {
        let (provider, unit) = (profile::small(provider), profile::small(unit));
        let stopping = self.0.iter();
        let stopping = stopping.filter(|one| one.stops(capability, &provider, &unit));
        let told = stopping.map(|one| Stopping {
            id: one.id,
            severity: one.severity,
            says: &one.says,
        });
        told.collect()
    }
}

/// `since` is when the process read its settings. An error names a setting the incumbent refuses too.
pub fn evidence(
    setting: impl Fn(&str) -> Option<String>,
    since: &str,
) -> Result<Value, &'static str> {
    let controls = Controls::read(setting)?;
    let mut known = BTreeSet::new();
    let units = registry().iter().filter_map(|of| {
        let said = |member| text(of, member).unwrap_or_default();
        let (provider, unit) = (said("providerKey"), said("unitKey"));
        if !known.insert((provider, unit)) {
            return None;
        }
        let decisions = DECIDED.map(|capability| {
            let is_open = controls.stopping(capability, provider, unit).is_empty();
            (capability.to_owned(), Value::Bool(is_open))
        });
        let decisions: serde_json::Map<_, _> = decisions.into_iter().collect();
        Some(json!({ "providerKey": provider, "unitKey": unit, "decisions": decisions }))
    });
    let units: Vec<Value> = units.collect();
    let controls = controls.0.iter().map(Control::facts);
    Ok(json!({
        "schemaVersion": "catalog-rollout-evidence/v1",
        "policyGeneratedAt": since,
        "controls": controls.collect::<Vec<_>>(),
        "units": units,
    }))
}

/// `buildCatalogIntegrationRolloutControlSnapshot`
fn controls(setting: &dyn Fn(&str) -> Option<String>) -> Result<Vec<Control>, &'static str> {
    let small = &|name: &str| profile::small(&setting(name).unwrap_or_default());
    let is_production = is_production(small);
    let mut controls = Vec::new();

    let (id, state, says) = match small(MODE).as_str() {
        "" if is_production => ("dry-run-only", BLOCKED, DRY_RUN),
        "" | "open" | "false" | "none" => (
            "control-plane-read-only",
            OPEN,
            "Catalog Integration Control Plane write workflows are open.",
        ),
        "read-only" => ("control-plane-read-only", BLOCKED, READ_ONLY),
        "dry-run-only" => ("dry-run-only", BLOCKED, DRY_RUN),
        "rollback-ready" => (
            "rollback-ready-release-mode",
            DEGRADED,
            "Catalog Integration Control Plane rollback-ready release mode is active.",
        ),
        _ => return Err(MODE),
    };
    controls.push(Control::new(id, state, CHANGES, says));

    let pair = |id, capabilities, settings: [&'static str; 2], says: [&str; 2], guards_magic| {
        let providers = providers_of(small, settings[0], is_production && guards_magic)?;
        let units = units_of(small, settings[1])?;
        let on_providers = Control {
            providers: distinct(&providers),
            ..Control::on(id, capabilities, &providers, says[0])
        };
        let on_units = Control {
            units: distinct(&units),
            ..Control::on(id, capabilities, &units, says[1])
        };
        Ok::<_, &'static str>([on_providers, on_units])
    };
    // The lanes are stopped by the same pairs, in the same words.
    let stop = |id, capabilities, work: Work, settings: [&'static str; 2]| {
        let known = work.pairs().into_iter();
        let mut known = known.filter(|pair| pair.settings == settings);
        let known = known.next().ok_or(settings[0])?;
        pair(id, capabilities, settings, known.says, known.guards_magic)
    };
    controls.extend(stop(
        "provider-adapter-disabled",
        ASKED,
        Work::Transport,
        ADAPTERS,
    )?);
    controls.extend(stop(
        "provider-api-emergency-stop",
        ASKED,
        Work::Transport,
        EMERGENCY,
    )?);
    let no_options = "provider-option-queries-disabled";
    let stored_options = "provider-option-queries-cache-only";
    let (id, state, says) = match small(OPTION_QUERIES).as_str() {
        "" | "open" | "false" | "none" => (no_options, OPEN, "Provider option queries are open."),
        "disabled" => (no_options, BLOCKED, "Provider option queries are disabled."),
        "cache-only" => (
            stored_options,
            GUARDED,
            "Provider option queries are restricted to cache-only mode.",
        ),
        _ => return Err(OPTION_QUERIES),
    };
    controls.push(Control::new(id, state, OPTIONS, says));
    controls.extend(pair(
        no_options,
        OPTIONS,
        NO_OPTIONS,
        NO_OPTIONS_SAY,
        false,
    )?);
    controls.extend(pair(
        stored_options,
        OPTIONS,
        STORED_OPTIONS,
        STORED_OPTIONS_SAY,
        false,
    )?);
    controls.extend(stop("imports-disabled", IMPORT, Work::Import, IMPORTS)?);
    controls.extend(stop(
        "promotion-disabled",
        PROMOTION,
        Work::Promotion,
        PROMOTIONS,
    )?);
    controls.extend(stop("reapply-disabled", REAPPLY, Work::Reapply, REAPPLIES)?);

    let for_tests = ("activation-test-profiles-only", GUARDED, FOR_TESTS);
    let (id, state, says) = match small(ACTIVATION).as_str() {
        "" if is_production => for_tests,
        "" | "open" | "false" | "none" => (
            "activation-disabled",
            OPEN,
            "Catalog provider profile activation is open.",
        ),
        "disabled" => ("activation-disabled", BLOCKED, NO_ACTIVATION),
        "test-profiles-only" => for_tests,
        _ => return Err(ACTIVATION),
    };
    controls.push(Control::new(id, state, ACTIVATE, says));

    if is_production {
        let signoff = |id, name: &str, game: &str, missing: &str| {
            let is_signed = is_signed(small, name);
            let says = if is_signed {
                let reference = setting(name).unwrap_or_default();
                let reference = js::trim(&reference);
                format!("{game} production signoff reference recorded: {reference}.")
            } else {
                missing.to_owned()
            };
            Control::new(id, when(!is_signed), CHANGES, says)
        };
        controls.push(Control {
            providers: MAGIC.map(str::to_owned).to_vec(),
            ..signoff(
                "magic-production-signoff-required",
                MAGIC_SIGNOFF,
                "Magic",
                MAGIC_UNSIGNED,
            )
        });
        controls.push(Control {
            providers: ONE_PIECE.map(str::to_owned).to_vec(),
            units: ONE_PIECE_UNITS.map(str::to_owned).to_vec(),
            ..signoff(
                "one-piece-production-signoff-required",
                ONE_PIECE_SIGNOFF,
                "One Piece",
                ONE_PIECE_UNSIGNED,
            )
        });
        let named = [
            ("pokemon-production-signoff-required", "Pokemon"),
            ("yugioh-production-signoff-required", "Yu-Gi-Oh!"),
            ("lorcana-production-signoff-required", "Lorcana"),
        ];
        for ((game, setting, missing), (id, name)) in GAMES.into_iter().zip(named) {
            let (units, providers) = signoff_scope(game);
            controls.push(Control {
                units,
                ..signoff(id, setting, name, missing)
            });
            if !providers.is_empty() {
                controls.push(Control {
                    providers,
                    ..signoff(id, setting, name, missing)
                });
            }
        }
    }

    let (id, state, says) = match small(WORKER_MODE).as_str() {
        "" | "open" | "false" | "none" => (
            "worker-processing-disabled",
            OPEN,
            "Catalog integration worker job processing is open.",
        ),
        "disabled" => (
            "worker-processing-disabled",
            BLOCKED,
            "Catalog integration worker job processing is disabled.",
        ),
        "lane-limited" => (
            "worker-lane-limited",
            DEGRADED,
            "Catalog integration worker job processing is lane-limited.",
        ),
        _ => return Err(WORKER_MODE),
    };
    controls.push(Control::new(id, state, WORK, says));
    Ok(controls)
}

/// `normalizeScope`: each once, where it was first.
fn distinct(keys: &[String]) -> Vec<String> {
    let mut known = BTreeSet::new();
    let keys = keys.iter().filter(|key| known.insert(key.as_str()));
    keys.cloned().collect()
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn told(settings: &[(&str, &str)]) -> Result<Value, &'static str> {
        let setting = |name: &str| {
            let found = settings.iter().find(|(known, _)| *known == name);
            found.map(|(_, value)| (*value).to_owned())
        };
        evidence(setting, "2027-01-05T10:00:00.000Z")
    }

    fn may(told: &Value, unit: &str) -> [bool; 5] {
        let mut units = told["units"].as_array().unwrap().iter();
        let found = units.find(|one| one["unitKey"] == unit).unwrap();
        DECIDED.map(|capability| found["decisions"][capability].as_bool().unwrap())
    }

    fn ids(told: &Value) -> Vec<&str> {
        let controls = told["controls"].as_array().unwrap().iter();
        controls
            .map(|one| one["controlId"].as_str().unwrap())
            .collect()
    }

    const CARD: &str = "tcgdex:pokemon:single-card:source-observation-import";

    #[test]
    fn without_a_stop_every_unit_may_do_everything() {
        let told = told(&[]).unwrap();
        assert_eq!(told["policyGeneratedAt"], "2027-01-05T10:00:00.000Z");
        let controls = told["controls"].as_array().unwrap();
        assert_eq!(controls.len(), 18);
        assert!(controls.iter().all(|one| one["status"] == "open"));
        let units = told["units"].as_array().unwrap();
        for unit in units {
            assert_eq!(may(&told, unit["unitKey"].as_str().unwrap()), [true; 5]);
        }
        let keys = units.iter().map(|one| one["unitKey"].as_str().unwrap());
        assert_eq!(keys.collect::<BTreeSet<_>>().len(), units.len());
    }

    #[test]
    fn a_unit_may_do_what_no_control_stops() {
        for (setting, value, expected) in [
            (ADAPTERS[0], "TCGdex", [false, false, false, true, true]),
            (EMERGENCY[1], CARD, [false, false, false, true, true]),
            (
                OPTION_QUERIES,
                "cache-only",
                [true, false, true, true, true],
            ),
            (NO_OPTIONS[0], "all", [true, false, true, true, true]),
            (STORED_OPTIONS[1], CARD, [true, false, true, true, true]),
            (IMPORTS[0], "tcgdex", [true, true, false, true, true]),
            (PROMOTIONS[1], CARD, [true, true, true, false, true]),
            (REAPPLIES[0], "tcgdex", [true, true, true, true, false]),
            (MODE, "read-only", [true, true, false, false, false]),
            (MODE, "rollback-ready", [true; 5]),
            (ACTIVATION, "disabled", [true; 5]),
            (WORKER_MODE, "disabled", [true; 5]),
            (IMPORTS[0], "scryfall", [true; 5]),
        ] {
            let told = told(&[(setting, value)]).unwrap();
            assert_eq!(may(&told, CARD), expected, "{setting}={value}");
        }
    }

    #[test]
    fn a_key_is_told_once_and_every_key_as_a_star() {
        let settings = [
            (IMPORTS[0], " scryfall, TCGdex,scryfall"),
            (PROMOTIONS[1], "all"),
        ];
        let told = told(&settings).unwrap();
        let controls = told["controls"].as_array().unwrap();
        let of = |id: &str, member: &str| {
            let mut found = controls.iter().filter(|one| one["controlId"] == id);
            found.find_map(|one| (one["status"] == "blocked").then(|| one[member].clone()))
        };
        let keys = of("imports-disabled", "providerKeys").unwrap();
        assert_eq!(keys, json!(["scryfall", "tcgdex"]));
        let keys = of("promotion-disabled", "unitKeys").unwrap();
        assert_eq!(keys, json!([EVERY]));
    }

    #[test]
    fn production_tells_that_a_signoff_is_missing_and_never_what_it_says() {
        let production = (ENVIRONMENT, "production");
        let closed = told(&[production]).unwrap();
        assert_eq!(ids(&closed)[0], "dry-run-only");
        assert!(ids(&closed).contains(&"activation-test-profiles-only"));
        assert_eq!(may(&closed, CARD), [true, true, false, false, false]);

        let open = (MODE, "open");
        let signed = (GAMES[0].1, "SIGNOFF-1");
        let settings = [production, open, signed];
        let told = told(&settings).unwrap();
        assert_eq!(may(&told, CARD), [true; 5]);
        assert!(!told.to_string().contains("SIGNOFF-1"));
        let signoffs = ids(&told)
            .into_iter()
            .filter(|id| id.ends_with("signoff-required"));
        assert_eq!(signoffs.count(), 8);
    }

    #[test]
    fn it_reads_the_settings_it_names_and_refuses_what_they_cannot_mean() {
        let asked = RefCell::new(BTreeSet::new());
        for environment in ["", "production"] {
            let setting = |name: &str| {
                asked.borrow_mut().insert(name.to_owned());
                (name == ENVIRONMENT).then(|| environment.to_owned())
            };
            evidence(setting, "").unwrap();
        }
        let known = EVIDENCE_SETTINGS.map(str::to_owned);
        assert_eq!(asked.into_inner(), known.into_iter().collect());
        for name in [MODE, OPTION_QUERIES, ACTIVATION, WORKER_MODE, ADAPTERS[0]] {
            assert_eq!(told(&[(name, "closed")]).unwrap_err(), name);
        }
    }

    #[test]
    fn who_manages_the_providers_reads_why_each_is_stopped() {
        let settings = [
            (ENVIRONMENT, "production"),
            (MODE, "rollback-ready"),
            (IMPORTS[0], "tcgdex"),
            (NO_OPTIONS[1], CARD),
            (GAMES[0].1, " Signoff-1 "),
        ];
        let setting = |name: &str| {
            let found = settings.iter().find(|(known, _)| *known == name);
            found.map(|(_, value)| (*value).to_owned())
        };
        let controls = Controls::read(setting).unwrap();
        let stopping = controls.stopping("import", "TCGdex", CARD);
        assert_eq!(
            stopping,
            [Stopping {
                id: "imports-disabled",
                severity: "error",
                says: "Catalog integration imports are disabled for the configured provider scope.",
            }]
        );
        assert_eq!(controls.stopping("provider-transport", "tcgdex", CARD), []);
        assert_eq!(
            controls
                .stopping("provider-option-query", "tcgdex", CARD)
                .len(),
            1
        );

        let told = controls.snapshot("2027-01-05T10:00:00.000Z");
        let of = |id: &str| {
            let mut told = told["controls"].as_array().unwrap().iter();
            told.find(|one| one["controlId"] == id).unwrap().clone()
        };
        let mode = of("rollback-ready-release-mode");
        assert_eq!(mode["auditEventName"], "rollout-control-evaluated");
        assert_eq!(
            mode["metricKey"],
            "catalog.integration.rollout.rollback_ready_release_mode"
        );
        assert_eq!(
            of("imports-disabled")["auditEventName"],
            "rollout-control-denied"
        );
        let open = of("promotion-disabled")["message"].clone();
        assert!(open.as_str().unwrap().ends_with("provider scope."));
        let open = of("reapply-disabled")["message"].clone();
        assert!(
            open.as_str()
                .unwrap()
                .starts_with("Catalog integration reapply")
        );
        let signed = of("pokemon-production-signoff-required");
        assert_eq!(
            signed["message"],
            "Pokemon production signoff reference recorded: Signoff-1."
        );
        assert_eq!(
            of("magic-production-signoff-required")["message"],
            MAGIC_UNSIGNED
        );
    }
}
