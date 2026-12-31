//! The providers and units a page offers to choose from (`primary-workbench-provider-scope.ts`).

use chase_sets_projection_runner::js;
use serde_json::{Value, json};

use crate::{
    context::{self, Context},
    page::Core,
    scope::{self, Row},
    selection::{self, Input, NoUnit},
    support::{Names, is, list, plain, pointer, text, texts},
    truthy,
};

/// Import scopes of one unit.
const OFFERED_AT_MOST: usize = 25;

/// `providerScopeProviders`: each provider the scopes, versions or units that import speak of.
pub(crate) fn told(core: &Core<'_>, input: &Input<'_>) -> Result<Vec<Value>, NoUnit> {
    let context = core.context();
    let selected = truthy(&context.provider_key);
    let units = list(&input.overview["readiness"], "units");
    let readiness = list(&input.overview["providerReadiness"], "providers");
    let mut keys = Names::default();
    for row in input.scopes {
        keys.add(&row.provider_key);
    }
    for profile in input.profiles {
        keys.add(plain(profile, "providerKey"));
    }
    for provider in readiness {
        let mut own = units.iter().filter(|unit| is_of(unit, Some(provider)));
        if own.any(imports) {
            keys.add(plain(provider, "providerKey"));
        }
    }
    if let Some(key) = selected {
        keys.add(key);
    }
    let mut keys = keys.told();
    js::sort(&mut keys);
    let providers = keys.iter().map(|key| {
        let has_key = |of: &&Value| text(of, "providerKey") == Some(key.as_str());
        let profiles: Vec<&Value> = input.profiles.iter().filter(has_key).collect();
        let profile = if selected == Some(key) {
            core.selection.active
        } else {
            selection::active_profile(input.profiles, Some(key), None)
        };
        let provider = readiness.iter().find(has_key);
        let units: Vec<&Value> = units
            .iter()
            .filter(has_key)
            .filter(|unit| provider.is_none() || is_of(unit, provider))
            .filter(|unit| text(unit, "ingestionPurpose") != Some("source-observation-proof"))
            .collect();
        let of = Provider {
            key,
            profiles,
            profile,
            units,
            scopes: import_scopes(input.scopes, context, key),
        };
        Ok(json!({
            "providerKey": key,
            "displayName": of.name(),
            "units": of.told(input)?,
        }))
    });
    providers.collect()
}

/// Whether a unit is one of the provider's, which can leave open which ones are.
fn is_of(unit: &Value, provider: Option<&Value>) -> bool {
    provider.is_some_and(|provider| {
        let named = texts(provider, "unitKeys");
        text(unit, "providerKey") == text(provider, "providerKey")
            && (named.is_empty() || named.contains(&plain(unit, "unitKey")))
    })
}

fn imports(unit: &Value) -> bool {
    matches!(
        text(unit, "ingestionPurpose"),
        Some("import" | "source-observation-import")
    )
}

/// `providerImportScopes`: what is selected first.
fn import_scopes(rows: &[Row], context: &Context, provider_key: &str) -> Vec<String> {
    let provider = Some(provider_key);
    let selected = context.import_scope.as_deref();
    let wanted = scope::comparable_key(selected, provider);
    let own = rows.iter().filter(|row| row.provider_key == provider_key);
    let values: Vec<String> = own.map(scope::row_text).collect();
    let mut same = values.iter();
    let same = same.find(|value| scope::comparable_key(Some(value), provider) == wanted);
    let offered = selected
        .into_iter()
        .chain(same.map(String::as_str))
        .chain(values.iter().map(String::as_str))
        .filter(|value| !value.is_empty());
    let mut offered = offered.collect::<Names>().told();
    offered.truncate(OFFERED_AT_MOST);
    offered
}

struct Provider<'a> {
    key: &'a str,
    profiles: Vec<&'a Value>,
    /// The version in force.
    profile: Option<&'a Value>,
    units: Vec<&'a Value>,
    scopes: Vec<String>,
}

impl Provider<'_> {
    fn told(&self, input: &Input<'_>) -> Result<Vec<Value>, NoUnit> {
        // By unit: the place of its first version, and the last one, with the one in force after all.
        let mut versions: Vec<(&str, &Value)> = Vec::new();
        for profile in self.profiles.iter().copied().chain(self.profile) {
            let key = plain(profile, "ingestionUnitKey");
            match versions.iter_mut().find(|(known, _)| *known == key) {
                Some((_, known)) => *known = profile,
                None => versions.push((key, profile)),
            }
        }
        let mut units: Vec<(String, Value)> = versions
            .iter()
            .map(|(key, profile)| {
                let mut units = self.units.iter().copied();
                let unit = units.find(|unit| text(unit, "unitKey") == Some(key));
                self.unit(key, shape(key, Some(profile), unit), Some(profile))
            })
            .collect();
        for unit in &self.units {
            let key = plain(unit, "unitKey");
            if !units.iter().any(|(known, _)| known == key) {
                let shape = (plain(unit, "productDomain"), plain(unit, "productForm"));
                units.push(self.unit(key, shape, None));
            }
        }
        if units.is_empty() {
            let key = selection::inferred_unit(input, Some(self.key), self.profile)?;
            let key = match key {
                Some(key) => key,
                None => selection::unit_of(self.key, "catalog", "source-observation")?,
            };
            units.push(self.unit(&key, shape(&key, None, None), None));
        }
        units.sort_by(|(left, _), (right, _)| context::compare(left, right));
        Ok(units.into_iter().map(|(_, unit)| unit).collect())
    }

    fn unit(
        &self,
        key: &str,
        (domain, form): (&str, &str),
        profile: Option<&Value>,
    ) -> (String, Value) {
        let told = json!({
            "unitKey": key,
            "productDomain": domain,
            "productForm": form,
            "importScopes": self.scopes,
            "activeProfile": pointer(profile),
        });
        (key.to_owned(), told)
    }

    /// `providerDisplayName`: a version's own name, where one alone speaks for the provider.
    fn name(&self) -> &str {
        let in_force: Vec<&&Value> = self.profiles.iter().filter(|of| is(of, "active")).collect();
        let own = [
            self.profile,
            in_force.first().map(|of| **of),
            self.profiles.first().copied(),
            self.units.first().copied(),
        ];
        let mut own = own.into_iter().flatten();
        let own = own.find_map(|of| text(of, "displayName"));
        own.filter(|_| in_force.len() <= 1)
            .unwrap_or(match self.key {
                "mtgjson" => "MTGJSON",
                "scryfall" => "Scryfall",
                "scrydex" => "Scrydex",
                "tcgdex" => "TCGdex",
                "tcgplayer" => "TCGplayer",
                key => key,
            })
    }
}

/// `integrationUnitShape`: the game and the form of a unit.
fn shape<'a>(
    unit_key: &'a str,
    profile: Option<&'a Value>,
    unit: Option<&'a Value>,
) -> (&'a str, &'a str) {
    if let Some((_, domain, form)) = selection::unit_parts(unit_key) {
        return (domain, form);
    }
    let scopes = profile.map_or_else(Vec::new, |profile| texts(profile, "supportedScopes"));
    let mut parts = scopes.first().map(|scope| scope.split('/'));
    let mut part = || parts.as_mut().and_then(Iterator::next);
    let (domain, form) = (part(), part());
    let own = |name: &str| unit.and_then(|unit| text(unit, name));
    (
        own("productDomain").or(domain).unwrap_or("catalog"),
        own("productForm").or(form).unwrap_or("source-observation"),
    )
}
