//! The provider, unit, profile and scope one request selects, once what its address says is
//! brought together with the stored profiles and scopes (`primary-workbench-route-selection.ts`).

use chase_sets_projection_runner::js;
use serde_json::Value;
use url::Url;

use crate::{
    context::{self, Context},
    scope::{self, Row, Scope},
    support::{Names, game_of_record, game_of_unit, is, list, option_scopes, text, texts},
    truthy,
};

/// What the routes read for a page.
pub struct Input<'a> {
    pub url: &'a Url,
    pub scopes: &'a [Row],
    pub profiles: &'a [Value],
    /// Null where it could not be read.
    pub overview: &'a Value,
    pub overview_failed: bool,
    pub can_manage: bool,
}

/// Where the TypeScript cannot name a unit and fails: a part of the name is no plain word.
#[derive(Debug, PartialEq, Eq)]
pub struct NoUnit;

/// `CatalogPrimaryWorkbenchRouteSelection`. The unit and the import's scope are the context's.
#[derive(Debug)]
pub struct Selection<'a> {
    pub context: Context,
    pub is_structured: bool,
    pub active: Option<&'a Value>,
    pub profile: Option<&'a Value>,
    pub asked_version: Option<String>,
}

/// `resolveCatalogPrimaryWorkbenchRouteSelection`
pub fn select<'a>(input: &Input<'a>) -> Result<Selection<'a>, NoUnit> {
    let parsed = Context::of(input.url);
    let profiles = input.profiles;
    let provider_key = parsed
        .provider_key
        .clone()
        .or_else(|| inferred_provider(input, &parsed));
    let provider = provider_key.as_deref();
    let own = parsed.scope.clone().unwrap_or_default();
    let unit = own_unit(parsed.unit_key.as_deref(), provider);
    let active = active_profile(profiles, provider, unit);
    let version = parsed.profile_version.as_deref();
    let selected = selected_profile(profiles, provider, version, unit, active);

    let asks_for_options = context::asks_for_options(input.url);
    let takes_active =
        asks_for_options && version.is_some() && selected.is_none() && active.is_some();
    let offering = selected.filter(|_| asks_for_options).or(active);
    let is_structured = context::names_scope(input.url);
    let is_other_unit = parsed.unit_key.is_some() && provider.is_some() && unit.is_none();
    let unit_key = match unit {
        Some(unit) => Some(unit.to_owned()),
        None => inferred_unit(input, provider, active)?,
    };
    let is_ambiguous =
        provider.is_some() && unit.is_none() && has_several_units(profiles, provider);

    let is_left_over = asks_for_options
        && !is_other_unit
        && provider.is_some_and(|provider| {
            is_left_over(
                input,
                &parsed,
                &own,
                provider,
                unit,
                offering,
                is_structured,
            )
        });
    let is_other_product = truthy(&own.product_id).is_some()
        && (parsed.provider_key.is_none()
            || unit.is_none()
            || offering.and_then(|profile| text(profile, "ingestionUnitKey")) != unit
            || !imports_products(offering)
            || cannot_select(offering, &own));
    let is_discarded = is_other_unit || is_left_over || is_other_product;

    let only_provider = Scope {
        provider_key: provider_key.clone(),
        ..Scope::default()
    };
    let scope = if is_other_product {
        only_provider
    } else if is_left_over && is_structured {
        let names_language = context::names_language(input.url);
        offered_part(&own, offering, only_provider, names_language)
    } else if is_discarded {
        only_provider
    } else if is_structured {
        with_language(own, offering, input.scopes)
    } else {
        own
    };

    let given = parsed.import_scope.as_deref().filter(|_| !is_discarded);
    let given = match given {
        // One that no longer names what is selected beside it is told anew.
        Some(given)
            if is_structured
                && !given.is_empty()
                && !scope::names_selection(given, Some(&scope)) =>
        {
            scope.import_scope()
        }
        given => given.map(str::to_owned),
    };
    let names_only_unit =
        parsed.unit_key.is_some() && parsed.import_scope.is_none() && !is_structured;
    let import_scope = if is_other_unit {
        None
    } else {
        let structured = || scope.import_scope().filter(|_| is_structured);
        let is_open = !is_structured && !is_left_over && !names_only_unit && !is_ambiguous;
        given.or_else(structured).or_else(|| {
            is_open
                .then(|| inferred_import_scope(input.scopes, provider))
                .flatten()
        })
    };

    let mut context = Context {
        provider_key: provider_key.clone(),
        import_scope: import_scope.clone(),
        scope: Some(scope),
        ..parsed.clone()
    };
    // Only what was accepted is completed. What was discarded, or named without its parts, does not
    // come back by being inferred.
    context.scope = Some(Scope::of_context(&context));
    context.unit_key = unit_key;
    let forgets = is_structured || is_discarded || names_only_unit;
    context.source_observation_filters = filters(
        parsed.source_observation_filters,
        provider,
        import_scope.as_deref(),
        forgets,
    );
    let in_force = active.and_then(|profile| text(profile, "profileVersion"));
    let in_force = in_force.map(str::to_owned);
    context.profile_version = if is_other_unit || takes_active {
        in_force
    } else {
        parsed.profile_version.clone().or(in_force)
    };
    let asked_version = if takes_active {
        context.profile_version.clone()
    } else {
        parsed.profile_version
    };
    Ok(Selection {
        context,
        is_structured,
        active,
        profile: if takes_active { active } else { selected },
        asked_version,
    })
}

impl Selection<'_> {
    /// `selectedProviderScopeRows`, of the provider's rows. `selected` is the scope the page tells
    /// as selected.
    pub fn rows<'b>(&self, rows: &[&'b Row], selected: &Scope) -> Vec<&'b Row> {
        let import_scope = truthy(&self.context.import_scope);
        let is_shown = |row: &Row| {
            if self.is_structured {
                truthy(&selected.product_id).is_none() && selected.selects(row)
            } else {
                import_scope.is_none_or(|scope| scope::import_scope_holds(Some(scope), row))
            }
        };
        rows.iter().copied().filter(|row| is_shown(row)).collect()
    }
}

/// `inferProviderKey`. The page of a Scope Record infers only a provider that serves its game: the
/// scopes are every game's, newest first.
fn inferred_provider(input: &Input<'_>, parsed: &Context) -> Option<String> {
    let provider_of = |profile: &Value| text(profile, "providerKey").map(str::to_owned);
    if let Some(game) = game_of_record(parsed) {
        let serves =
            |profile: &&Value| game_of_unit(text(profile, "ingestionUnitKey")) == Some(game);
        let serving: Vec<&Value> = input.profiles.iter().filter(serves).collect();
        let in_force = || {
            serving
                .iter()
                .copied()
                .filter(|profile| is(profile, "active"))
        };
        let found = input.scopes.iter().find(|row| {
            in_force().any(|profile| text(profile, "providerKey") == Some(&row.provider_key))
        });
        return found
            .map(|row| row.provider_key.clone())
            .or_else(|| in_force().next().and_then(provider_of))
            .or_else(|| serving.first().copied().and_then(provider_of));
    }
    let in_force = || input.profiles.iter().find(|profile| is(profile, "active"));
    let first = input.scopes.first().map(|row| row.provider_key.clone());
    first
        .or_else(|| in_force().and_then(provider_of))
        .or_else(|| input.profiles.first().and_then(provider_of))
}

/// `inferUnitKey`
pub fn inferred_unit(
    input: &Input<'_>,
    provider_key: Option<&str>,
    active: Option<&Value>,
) -> Result<Option<String>, NoUnit> {
    let told = |text: &str| Some(text.to_owned());
    let of_profile = active.and_then(|profile| text(profile, "ingestionUnitKey"));
    if let Some(unit) = of_profile.filter(|unit| !unit.is_empty()) {
        return Ok(told(unit));
    }
    let units = list(&input.overview["readiness"], "units").iter();
    let units: Vec<&Value> = units
        .filter(|unit| provider_key.is_some() && text(unit, "providerKey") == provider_key)
        .collect();
    match units[..] {
        [] => {}
        [unit] => return Ok(text(unit, "unitKey").and_then(told)),
        _ => return Ok(None),
    }
    let Some(provider) = provider_key.filter(|key| !key.is_empty()) else {
        return Ok(None);
    };
    let of_provider = of_provider(input.profiles, provider_key);
    if unit_keys(of_provider).len() > 1 {
        return Ok(None);
    }
    let supported = active.and_then(|profile| texts(profile, "supportedScopes").first().copied());
    let mut parts = supported.unwrap_or("catalog/source-observation").split('/');
    let domain = unit_part(parts.next().unwrap_or("catalog"));
    let form = unit_part(parts.next().unwrap_or("source-observation"));
    unit_of(provider, &domain, &form).map(Some)
}

/// `defineCatalogIntegrationUnitKey`, of a unit that imports.
pub(crate) fn unit_of(provider: &str, domain: &str, form: &str) -> Result<String, NoUnit> {
    if is_unit_part(provider) {
        Ok(format!("{provider}:{domain}:{form}:import"))
    } else {
        Err(NoUnit)
    }
}

/// `normalizeUnitSegment`
fn unit_part(text: &str) -> String {
    let text = text.to_lowercase();
    let words = text.split(|c: char| !c.is_ascii_lowercase() && !c.is_ascii_digit());
    let words: Vec<&str> = words.filter(|word| !word.is_empty()).collect();
    if words.is_empty() {
        "catalog".to_owned()
    } else {
        words.join("-")
    }
}

/// `integrationUnitSegmentPattern`
fn is_unit_part(text: &str) -> bool {
    let is_word = |word: &str| {
        !word.is_empty()
            && word
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    };
    text.split('-').all(is_word)
}

/// `parseCatalogIntegrationUnitKey`: the provider, the game and the form.
pub(crate) fn unit_parts(unit_key: &str) -> Option<(&str, &str, &str)> {
    let parts: Vec<&str> = unit_key.split(':').collect();
    let [provider, domain, form, purpose @ ..] = &parts[..] else {
        return None;
    };
    let is_whole = [provider, domain, form]
        .iter()
        .all(|part| is_unit_part(part))
        && match purpose {
            [] => true,
            [purpose] => purpose.is_empty() || is_unit_part(purpose),
            _ => false,
        };
    is_whole.then_some((provider, domain, form))
}

/// `normalizeSelectedUnitKey`: the unit an address names, if it is the provider's.
fn own_unit<'b>(unit_key: Option<&'b str>, provider_key: Option<&str>) -> Option<&'b str> {
    let unit = unit_key.filter(|unit| !unit.is_empty())?;
    let Some(provider) = provider_key.filter(|key| !key.is_empty()) else {
        return Some(unit);
    };
    unit_parts(unit)
        .is_some_and(|(own, ..)| own == provider)
        .then_some(unit)
}

fn of_provider<'b, 'p>(
    profiles: &'b [Value],
    provider_key: Option<&'p str>,
) -> impl Iterator<Item = &'b Value> + use<'b, 'p> {
    let wanted = provider_key.filter(|key| !key.is_empty());
    profiles
        .iter()
        .filter(move |profile| wanted.is_none_or(|key| text(profile, "providerKey") == Some(key)))
}

/// `uniqueProfileUnitKeys`
fn unit_keys<'b>(profiles: impl Iterator<Item = &'b Value>) -> Names {
    let keys: Vec<String> = profiles
        .map(|profile| folded(profile, "ingestionUnitKey"))
        .collect();
    let keys = keys.iter().map(String::as_str);
    keys.filter(|key| !key.is_empty()).collect()
}

fn folded(value: &Value, name: &str) -> String {
    js::trim(text(value, name).unwrap_or_default()).to_lowercase()
}

/// `findActiveProfile`
pub fn active_profile<'a>(
    profiles: &'a [Value],
    provider_key: Option<&str>,
    unit_key: Option<&str>,
) -> Option<&'a Value> {
    let in_force: Vec<&Value> = of_provider(profiles, provider_key)
        .filter(|profile| is(profile, "active") && serves(profile, unit_key, profiles))
        .collect();
    let is_named = unit_key.is_some_and(|key| !key.is_empty());
    if !is_named && unit_keys(in_force.iter().copied()).len() > 1 {
        return None;
    }
    in_force.first().copied()
}

/// `providerHasMultipleActiveProfileUnits`
pub(crate) fn has_several_units(profiles: &[Value], provider_key: Option<&str>) -> bool {
    let in_force = of_provider(profiles, provider_key).filter(|profile| is(profile, "active"));
    unit_keys(in_force).len() > 1
}

/// `findNamedProfile`: the profile whose version the address names.
pub fn named_profile<'a>(profiles: &'a [Value], context: &Context) -> Option<&'a Value> {
    let version = truthy(&context.profile_version)?;
    let provider = context.provider_key.as_deref();
    let unit = own_unit(context.unit_key.as_deref(), provider);
    selected_profile(profiles, provider, Some(version), unit, None)
}

/// `findSelectedProfile`
pub(crate) fn selected_profile<'a>(
    profiles: &'a [Value],
    provider_key: Option<&str>,
    version: Option<&str>,
    unit_key: Option<&str>,
    active: Option<&'a Value>,
) -> Option<&'a Value> {
    let mut own = of_provider(profiles, provider_key);
    match version.filter(|version| !version.is_empty()) {
        Some(version) => own.find(|profile| {
            text(profile, "profileVersion") == Some(version) && serves(profile, unit_key, profiles)
        }),
        None => active.or_else(|| own.next()),
    }
}

/// `profileMatchesUnit`: a provider with one unit serves any the address names for it.
fn serves(profile: &Value, unit_key: Option<&str>, profiles: &[Value]) -> bool {
    let Some(unit) = unit_key.filter(|key| !key.is_empty()) else {
        return true;
    };
    if text(profile, "ingestionUnitKey") == Some(unit) {
        return true;
    }
    let provider = folded(profile, "providerKey");
    let beside = profiles
        .iter()
        .filter(|beside| folded(beside, "providerKey") == provider);
    let units: Vec<String> = beside
        .map(|beside| folded(beside, "ingestionUnitKey"))
        .collect();
    let units: Names = units.iter().map(String::as_str).collect();
    let unit = js::trim(unit).to_lowercase();
    units.len() <= 1 && unit.starts_with(&format!("{provider}:"))
}

/// `canSelectStandaloneProductCoordinate`, of a profile as an operator is told it.
pub fn imports_products(profile: Option<&Value>) -> bool {
    let Some(profile) = profile.filter(|profile| is(profile, "active")) else {
        return false;
    };
    texts(profile, "supportedScopes").contains(&"product")
        && is(profile, "hasExecutableMappingContract")
        && matches!(
            text(profile, "mappingOutputKind"),
            Some(
                "provider-product"
                    | "pokemon-sealed-product"
                    | "magic-sealed-product"
                    | "yugioh-sealed-product"
                    | "one-piece-sealed-product"
                    | "lorcana-sealed-product"
            )
        )
        && list(profile, "sourceOptionKinds").iter().any(|kind| {
            text(kind, "scope") == Some("product")
                && kind["parentScope"].is_null()
                && !is(kind, "parentRequired")
        })
}

/// `sourceOptionProfileCannotSelectScope`
fn cannot_select(profile: Option<&Value>, scope: &Scope) -> bool {
    let names = |fields: &[&Option<String>]| fields.iter().any(|text| truthy(text).is_some());
    let of_product = names(&[&scope.product_id]);
    if of_product && !imports_products(profile) {
        return true;
    }
    let offered = option_scopes(profile);
    let offers = |kind: &str| offered.contains(&kind);
    !offered.is_empty()
        && (of_product && !offers("product")
            || names(&[&scope.product_line_id, &scope.product_line_name])
                && !offers("product-line/category")
            || names(&[&scope.series_id, &scope.series_name]) && !offers("series")
            || names(&[&scope.expansion_id, &scope.expansion_name])
                && !offers("expansion")
                && !offers("set-name"))
}

/// `legacyImportScopeConflictsWithSelectedProvider`, of a request for a provider's options: whether
/// the scope in the address is what was selected of another provider or product line.
fn is_left_over(
    input: &Input<'_>,
    parsed: &Context,
    scope: &Scope,
    provider: &str,
    unit: Option<&str>,
    offering: Option<&Value>,
    is_structured: bool,
) -> bool {
    let import_scope = truthy(&parsed.import_scope);
    if import_scope.is_none() && !is_structured {
        return false;
    }
    if option_scopes(offering).is_empty() {
        return unit.is_some() && import_scope.is_some();
    }
    if let Some(import_scope) = import_scope.filter(|_| !is_structured) {
        let mut rows = input
            .scopes
            .iter()
            .filter(|row| row.provider_key == provider)
            .filter(|row| scope::import_scope_holds(Some(import_scope), row))
            .peekable();
        if rows.peek().is_none()
            || unit.is_some_and(|unit| rows.all(|row| is_of_other_game(row, unit)))
        {
            return true;
        }
    }
    cannot_select(offering, scope)
}

/// `sourceObservationScopeProductLineConflictsWithUnit`
fn is_of_other_game(row: &Row, unit: &str) -> bool {
    let of_unit = unit_parts(unit).map(|(_, domain, _)| domain);
    let of_row = line_game(row);
    of_unit.is_some_and(|unit| of_row.is_some_and(|row| row != unit))
}

/// `productDomainFromIntegrationScope`
fn line_game(row: &Row) -> Option<String> {
    let id = js::trim(&row.product_line_id);
    let by_id = match id {
        "1" => Some("mtg"),
        "2" => Some("yugioh"),
        "3" => Some("pokemon"),
        _ => None,
    };
    let told = by_id.or_else(|| game_in(&row.product_line_name));
    told.map(str::to_owned).or_else(|| {
        let id = id.to_lowercase();
        let is_name = !id.is_empty() && !id.bytes().all(|byte| byte.is_ascii_digit());
        is_name.then(|| game_in(&id).map_or(id.clone(), str::to_owned))
    })
}

/// `productDomainFromProductLineName`
fn game_in(name: &str) -> Option<&'static str> {
    let name = js::trim(name).to_lowercase();
    let says = |words: &[&str]| words.iter().any(|word| name.contains(word));
    if says(&["pokemon"]) {
        Some("pokemon")
    } else if says(&["magic", "mtg"]) {
        Some("mtg")
    } else if says(&["yu-gi-oh", "yugioh"]) {
        Some("yugioh")
    } else {
        None
    }
}

/// `structuredScopeWithProfileLanguage`: a set named without its language has the one its stored
/// scopes, or its profile, leave it.
fn with_language(scope: Scope, offering: Option<&Value>, rows: &[Row]) -> Scope {
    let names = |text: &Option<String>| truthy(text).is_some();
    let names_set = !names(&scope.series_id)
        && (names(&scope.expansion_id) || names(&scope.expansion_name) || names(&scope.product_id));
    let names_line = names(&scope.product_line_id) || names(&scope.product_line_name);
    let offered = option_scopes(offering);
    let offers_set = if names(&scope.product_id) {
        imports_products(offering)
    } else {
        offered.is_empty() || offered.contains(&"expansion") || offered.contains(&"set-name")
    };
    if names(&scope.language_code) || !names_set || (!names_line && !offers_set) {
        return scope;
    }
    let languages: Names = rows
        .iter()
        .filter(|row| scope.holds_set_of(row))
        .map(|row| js::trim(&row.language_code))
        .filter(|language| !language.is_empty())
        .collect();
    let stored = languages.told();
    let language = match &stored[..] {
        [language] => Some(language.clone()),
        _ => match texts(offering.unwrap_or(&Value::Null), "languageOptions")[..] {
            [language] => Some(js::trim(language).to_owned()),
            _ => None,
        },
    };
    match language.filter(|language| !language.is_empty()) {
        Some(language) => Scope {
            language_code: Some(language),
            ..scope
        },
        None => scope,
    }
}

/// `sanitizeScopeForSourceOptionProfile`: the part of a selection the profile has options for.
fn offered_part(
    scope: &Scope,
    offering: Option<&Value>,
    only_provider: Scope,
    names_language: bool,
) -> Scope {
    let offered = option_scopes(offering);
    if offered.is_empty() {
        return only_provider;
    }
    let offers = |kind: &str| offered.contains(&kind);
    let kept = |text: &Option<String>, is_kept: bool| text.clone().filter(|_| is_kept);
    let by_name = offers("set-name");
    let has_line = offers("product-line/category") || by_name;
    let is_name = by_name
        && [&scope.expansion_name, &scope.series_id, &scope.series_name]
            .iter()
            .all(|text| truthy(text).is_none());
    Scope {
        product_id: kept(&scope.product_id, imports_products(offering)),
        language_code: kept(&scope.language_code, names_language),
        product_line_id: kept(&scope.product_line_id, has_line),
        product_line_name: kept(&scope.product_line_name, has_line),
        series_id: kept(&scope.series_id, offers("series")),
        series_name: kept(&scope.series_name, offers("series")),
        expansion_id: kept(&scope.expansion_id, offers("expansion") || is_name),
        expansion_name: kept(&scope.expansion_name, offers("expansion") || by_name),
        status: scope.status.clone(),
        ..only_provider
    }
}

/// `inferImportScope`. A stored scope of nothing is the empty text.
fn inferred_import_scope(rows: &[Row], provider_key: Option<&str>) -> Option<String> {
    let wanted = provider_key.filter(|key| !key.is_empty());
    let mut own = rows
        .iter()
        .filter(|row| wanted.is_none_or(|key| row.provider_key == key));
    own.next().or_else(|| rows.first()).map(scope::row_text)
}

/// `sourceObservationFiltersForRouteContext`
fn filters(
    mut filters: Vec<(String, String)>,
    provider_key: Option<&str>,
    import_scope: Option<&str>,
    forgets: bool,
) -> Vec<(String, String)> {
    let import_scope = import_scope.filter(|scope| !scope.is_empty());
    if import_scope.is_some() || forgets {
        filters.retain(|(name, _)| name != "importScope");
    }
    if let Some(key) = provider_key.filter(|key| !key.is_empty()) {
        match filters.iter_mut().find(|(name, _)| name == "providerKey") {
            Some((_, value)) => key.clone_into(value),
            None => filters.push(("providerKey".to_owned(), key.to_owned())),
        }
    }
    if let Some(scope) = import_scope {
        filters.push(("importScope".to_owned(), scope.to_owned()));
    }
    filters
}
