//! What an operator is shown of the stops: every control the settings lead to, and what each unit may
//! do under them. `catalogIntegrationRolloutEvidence`.
//!
//! No signoff reference and no words of a control are told, only whether one is recorded.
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
}

impl Control {
    fn new(
        id: &'static str,
        (status, severity): (&'static str, &'static str),
        capabilities: &'static [&'static str],
    ) -> Self {
        Self {
            id,
            status,
            severity,
            capabilities,
            providers: Vec::new(),
            units: Vec::new(),
        }
    }

    fn stops(&self, capability: &str, provider: &str, unit: &str) -> bool {
        self.status == "blocked"
            && self.capabilities.contains(&capability)
            && holds(&self.providers, Some(provider))
            && holds(&self.units, Some(unit))
    }
}

const OPEN: (&str, &str) = ("open", "info");
const BLOCKED: (&str, &str) = ("blocked", "error");
const GUARDED: (&str, &str) = ("blocked", "warning");
const DEGRADED: (&str, &str) = ("degraded", "warning");

const fn when(is_blocked: bool) -> (&'static str, &'static str) {
    if is_blocked { BLOCKED } else { OPEN }
}

/// `since` is when the process read its settings. An error names a setting the incumbent refuses too.
pub fn evidence(
    setting: impl Fn(&str) -> Option<String>,
    since: &str,
) -> Result<Value, &'static str> {
    let controls = controls(&|name| profile::small(&setting(name).unwrap_or_default()))?;
    let mut known = BTreeSet::new();
    let units = registry().iter().filter_map(|of| {
        let said = |member| text(of, member).unwrap_or_default();
        let (provider, unit) = (said("providerKey"), said("unitKey"));
        if !known.insert((provider, unit)) {
            return None;
        }
        let keys = (profile::small(provider), profile::small(unit));
        let decisions = DECIDED.map(|capability| {
            let mut controls = controls.iter();
            let is_stopped = controls.any(|one| one.stops(capability, &keys.0, &keys.1));
            (capability.to_owned(), Value::Bool(!is_stopped))
        });
        let decisions: serde_json::Map<_, _> = decisions.into_iter().collect();
        Some(json!({ "providerKey": provider, "unitKey": unit, "decisions": decisions }))
    });
    let units: Vec<Value> = units.collect();
    let controls = controls.iter().map(|one| {
        json!({
            "controlId": one.id,
            "status": one.status,
            "severity": one.severity,
            "capabilities": one.capabilities,
            "providerKeys": one.providers,
            "profileKeys": [],
            "unitKeys": one.units,
        })
    });
    Ok(json!({
        "schemaVersion": "catalog-rollout-evidence/v1",
        "policyGeneratedAt": since,
        "controls": controls.collect::<Vec<_>>(),
        "units": units,
    }))
}

/// `buildCatalogIntegrationRolloutControlSnapshot`
fn controls(small: &dyn Fn(&str) -> String) -> Result<Vec<Control>, &'static str> {
    let is_production = is_production(small);
    let mut controls = Vec::new();

    let (id, state) = match small(MODE).as_str() {
        "" if is_production => ("dry-run-only", BLOCKED),
        "" | "open" | "false" | "none" => ("control-plane-read-only", OPEN),
        "read-only" => ("control-plane-read-only", BLOCKED),
        "dry-run-only" => ("dry-run-only", BLOCKED),
        "rollback-ready" => ("rollback-ready-release-mode", DEGRADED),
        _ => return Err(MODE),
    };
    controls.push(Control::new(id, state, CHANGES));

    let pair = |id, capabilities, settings: [&'static str; 2], guards_magic: bool| {
        let providers = providers_of(small, settings[0], is_production && guards_magic)?;
        let units = units_of(small, settings[1])?;
        let on_providers = Control {
            providers: distinct(&providers),
            ..Control::new(id, when(!providers.is_empty()), capabilities)
        };
        let on_units = Control {
            units: distinct(&units),
            ..Control::new(id, when(!units.is_empty()), capabilities)
        };
        Ok::<_, &'static str>([on_providers, on_units])
    };
    controls.extend(pair("provider-adapter-disabled", ASKED, ADAPTERS, false)?);
    controls.extend(pair(
        "provider-api-emergency-stop",
        ASKED,
        EMERGENCY,
        false,
    )?);
    let no_options = "provider-option-queries-disabled";
    let stored_options = "provider-option-queries-cache-only";
    let (id, state) = match small(OPTION_QUERIES).as_str() {
        "" | "open" | "false" | "none" => (no_options, OPEN),
        "disabled" => (no_options, BLOCKED),
        "cache-only" => (stored_options, GUARDED),
        _ => return Err(OPTION_QUERIES),
    };
    controls.push(Control::new(id, state, OPTIONS));
    controls.extend(pair(no_options, OPTIONS, NO_OPTIONS, false)?);
    controls.extend(pair(stored_options, OPTIONS, STORED_OPTIONS, false)?);
    controls.extend(pair("imports-disabled", IMPORT, IMPORTS, true)?);
    controls.extend(pair("promotion-disabled", PROMOTION, PROMOTIONS, true)?);
    controls.extend(pair("reapply-disabled", REAPPLY, REAPPLIES, true)?);

    let for_tests = ("activation-test-profiles-only", GUARDED);
    let (id, state) = match small(ACTIVATION).as_str() {
        "" if is_production => for_tests,
        "" | "open" | "false" | "none" => ("activation-disabled", OPEN),
        "disabled" => ("activation-disabled", BLOCKED),
        "test-profiles-only" => for_tests,
        _ => return Err(ACTIVATION),
    };
    controls.push(Control::new(id, state, ACTIVATE));

    if is_production {
        let signoff = |id, setting| Control::new(id, when(!is_signed(small, setting)), CHANGES);
        controls.push(Control {
            providers: MAGIC.map(str::to_owned).to_vec(),
            ..signoff("magic-production-signoff-required", MAGIC_SIGNOFF)
        });
        controls.push(Control {
            providers: ONE_PIECE.map(str::to_owned).to_vec(),
            units: ONE_PIECE_UNITS.map(str::to_owned).to_vec(),
            ..signoff("one-piece-production-signoff-required", ONE_PIECE_SIGNOFF)
        });
        let ids = [
            "pokemon-production-signoff-required",
            "yugioh-production-signoff-required",
            "lorcana-production-signoff-required",
        ];
        for ((game, setting, _), id) in GAMES.into_iter().zip(ids) {
            let (units, providers) = signoff_scope(game);
            controls.push(Control {
                units,
                ..signoff(id, setting)
            });
            if !providers.is_empty() {
                controls.push(Control {
                    providers,
                    ..signoff(id, setting)
                });
            }
        }
    }

    let (id, state) = match small(WORKER_MODE).as_str() {
        "" | "open" | "false" | "none" => ("worker-processing-disabled", OPEN),
        "disabled" => ("worker-processing-disabled", BLOCKED),
        "lane-limited" => ("worker-lane-limited", DEGRADED),
        _ => return Err(WORKER_MODE),
    };
    controls.push(Control::new(id, state, WORK));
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
}
