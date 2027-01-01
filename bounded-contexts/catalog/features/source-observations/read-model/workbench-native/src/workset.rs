//! The units a daily page's scope covers, whichever provider they are of
//! (`primary-workbench-source-scope-workset.ts`): what each holds of it, how its provider names it,
//! and what an operator can do there.

use serde_json::{Value, json};

use crate::{
    context::{self, Context, DAILY},
    jobs,
    scope::{Row, Scope, letters},
    selected::{game_in_scope, line_name, word},
    selection::{Input, imports_products},
    support::{self, Names, action_state, list, option_scopes, plain, text, texts},
    truthy,
};

const NO_SCOPE: &str = "import-scope-required";

/// `sourceScopeWorkset` of a page.
pub(crate) struct Workset {
    pub scope: Scope,
    pub is_concrete: bool,
    pub label: String,
    pub units: Vec<Value>,
    pub told: Value,
}

/// What the units are made from.
pub(crate) struct From<'a> {
    pub input: &'a Input<'a>,
    pub context: &'a Context,
    /// `selectedSourceScope`
    pub scope: Scope,
    /// The imports the page lists.
    pub jobs: &'a [Value],
    /// How the lists to choose from are.
    pub options: &'a str,
    pub generated_at: &'a Value,
}

/// `SourceScopeCandidate`: a unit that may cover the scope.
struct Candidate<'a> {
    provider: &'a str,
    name: String,
    unit: Option<&'a str>,
    game: Option<String>,
    form: Option<String>,
    profile: Option<&'a Value>,
}

/// What a set that was named by its id alone is called (`selectedSetNameOption`).
struct Called {
    name: String,
    line: Option<String>,
}

pub(crate) fn told(from: &From<'_>) -> Workset {
    let scope = from.scope.clone();
    let is_concrete = scope.is_concrete();
    let import_scope = scope.import_scope().filter(|_| is_concrete);
    let label = if is_concrete {
        scope.label()
    } else {
        "Select a source scope".to_owned()
    };
    let candidates = candidates(from);
    let candidates = candidates
        .iter()
        .filter(|candidate| candidate.is_relevant(from));
    let mut units: Vec<Value> = candidates.map(|candidate| candidate.told(from)).collect();
    let found = units.len();
    units.retain(is_usable);
    let is_blocked = |unit: &Value| text(unit, "state") == Some("blocked");
    let blocked = units.iter().filter(|unit| is_blocked(unit)).count();
    let sum = |name: &str| -> i64 {
        units
            .iter()
            .map(|unit| support::whole(&unit["counts"], name))
            .sum()
    };
    let active: i64 = units
        .iter()
        .map(|unit| support::whole(unit, "activeJobCount"))
        .sum();
    let is_degraded = |unit: &Value| text(unit, "optionQueryState") == Some("degraded");
    let status = if units.len() < found {
        "degraded"
    } else if units.is_empty() {
        "not-configured"
    } else if !is_concrete {
        "scope-required"
    } else if blocked == units.len() {
        "blocked"
    } else if blocked > 0 || units.iter().any(is_degraded) {
        "degraded"
    } else {
        "ready"
    };
    let told = json!({
        "status": status,
        "generatedAt": from.generated_at,
        "selectedScope": {
            "hasConcreteScope": is_concrete,
            "importScope": import_scope,
            "label": label,
            "scope": scope,
        },
        "summary": {
            "unitCount": units.len(),
            "readyUnitCount": units.len() - blocked,
            "blockedUnitCount": blocked,
            "activeImportCount": active,
            "changedObservationCount": sum("changed"),
            "promotedObservationCount": sum("promoted"),
        },
        "units": units,
    });
    Workset {
        scope,
        is_concrete,
        label,
        units,
        told,
    }
}

/// `usableUnitRows`: a unit without a name or a link to its page is left out, and the others stay.
fn is_usable(unit: &Value) -> bool {
    let link = plain(unit, "currentWorkbenchHref");
    !plain(unit, "providerKey").is_empty()
        && !plain(unit, "displayName").is_empty()
        && !context::names_retired(link)
        && !link.to_ascii_lowercase().contains("api/")
}

/// `sourceScopeCandidates`: by the versions in force, the units an operator is told of, and the
/// stored scopes. The selected provider is one of them in any case.
fn candidates<'a>(from: &From<'a>) -> Vec<Candidate<'a>> {
    let Input {
        profiles,
        overview,
        scopes,
        ..
    } = *from.input;
    let mut candidates: Vec<Candidate<'a>> = Vec::new();
    for profile in profiles
        .iter()
        .filter(|profile| support::is(profile, "active"))
    {
        let provider = plain(profile, "providerKey");
        let unit = text(profile, "ingestionUnitKey");
        let name = named(&[plain(profile, "displayName")], provider);
        add(
            &mut candidates,
            Candidate::of(provider, name, unit, Some(profile)),
        );
    }
    for unit in list(&overview["readiness"], "units") {
        if text(unit, "ingestionPurpose") == Some("source-observation-proof") {
            continue;
        }
        let provider = plain(unit, "providerKey");
        let key = text(unit, "unitKey");
        let own = profiles.iter().find(|profile| {
            is_in_force(profile, provider) && text(profile, "ingestionUnitKey") == key
        });
        let profile = own.or_else(|| in_force(profiles, provider));
        let of_profile = profile.map_or("", |profile| plain(profile, "displayName"));
        let name = named(&[plain(unit, "displayName"), of_profile], provider);
        let of = |name: &str| text(unit, name).map(str::to_owned);
        let candidate = Candidate {
            provider,
            name,
            unit: key,
            game: of("productDomain"),
            form: of("productForm"),
            profile,
        };
        add(&mut candidates, candidate);
    }
    let of_provider = |provider: &'a str, unit: Option<&'a str>| {
        let profile = in_force(profiles, provider);
        let of_profile = profile.map_or("", |profile| plain(profile, "displayName"));
        let own = profile.and_then(|profile| text(profile, "ingestionUnitKey"));
        let name = named(&[of_profile], provider);
        Candidate::of(provider, name, own.or(unit), profile)
    };
    for row in scopes {
        add(&mut candidates, of_provider(&row.provider_key, None));
    }
    if let Some(provider) = truthy(&from.context.provider_key)
        && !candidates
            .iter()
            .any(|candidate| candidate.provider == provider)
    {
        add(
            &mut candidates,
            of_provider(provider, from.context.unit_key.as_deref()),
        );
    }
    let key = |of: &Candidate<'_>| format!("{}:{}", of.name, of.unit.unwrap_or_default());
    candidates.sort_by(|left, right| context::compare(&key(left), &key(right)));
    candidates
}

/// `upsertCandidate`: what is told of a unit last counts, where it says something.
fn add<'a>(candidates: &mut Vec<Candidate<'a>>, of: Candidate<'a>) {
    let mut known = candidates.iter_mut();
    let known = known.find(|known| known.provider == of.provider && known.unit == of.unit);
    let Some(known) = known else {
        candidates.push(of);
        return;
    };
    if !of.name.is_empty() {
        known.name = of.name;
    }
    known.game = of.game.or(known.game.take());
    known.form = of.form.or(known.form.take());
    known.profile = of.profile.or(known.profile);
}

fn is_in_force(profile: &Value, provider: &str) -> bool {
    support::is(profile, "active") && text(profile, "providerKey") == Some(provider)
}

/// `activeProfileForProvider`
fn in_force<'a>(profiles: &'a [Value], provider: &str) -> Option<&'a Value> {
    profiles
        .iter()
        .find(|profile| is_in_force(profile, provider))
}

/// The first name that says something, or `providerBaseDisplayName`.
fn named(names: &[&str], provider: &str) -> String {
    let name = names.iter().find(|name| !name.is_empty());
    let name = name.copied().unwrap_or(match provider {
        "mtgjson" => "MTGJSON",
        "scryfall" => "Scryfall",
        "scrydex" => "Scrydex",
        "tcgdex" => "TCGdex",
        "tcgplayer" => "TCGplayer",
        other => other,
    });
    name.to_owned()
}

/// `profileCanSelectScope`: a provider that lists sets by name finds them without a product line.
fn can_select(profile: Option<&Value>, scope: &Scope) -> bool {
    let names = |one: &Option<String>, other: &Option<String>| {
        truthy(one).is_some() || truthy(other).is_some()
    };
    let of_product = truthy(&scope.product_id).is_some();
    if of_product && !imports_products(profile) {
        return false;
    }
    let offered = option_scopes(profile);
    let offers = |kind: &str| offered.contains(&kind);
    offered.is_empty()
        || (!of_product || offers("product"))
            && (!names(&scope.product_line_id, &scope.product_line_name)
                || offers("product-line/category")
                || offers("set-name"))
            && (!names(&scope.series_id, &scope.series_name) || offers("series"))
            && (!names(&scope.expansion_id, &scope.expansion_name)
                || offers("expansion")
                || offers("set-name"))
}

/// `scopedValue`
fn either(selected: Option<String>, own: Option<String>, prefers_own: bool) -> Option<String> {
    if prefers_own {
        own.or(selected)
    } else {
        selected.or(own)
    }
}

/// `scopedNameValue`: a provider's id is not taken for a set's name where it has one.
fn set_name(
    selected: Option<String>,
    chosen: &Scope,
    own: &Scope,
    prefers_own: bool,
) -> Option<String> {
    let value = either(selected.clone(), own.expansion_name.clone(), prefers_own);
    let Some(name) = truthy(&own.expansion_name).filter(|_| !prefers_own) else {
        return value;
    };
    let folded = |text: &Option<String>| text.as_deref().and_then(word);
    let id = folded(&own.expansion_id);
    let is_other = word(name) != id;
    let is_id = truthy(&selected).is_some()
        && truthy(&own.expansion_id).is_some()
        && folded(&selected) == id
        && is_other;
    let is_named_by_id = truthy(&chosen.expansion_id).is_some()
        && folded(&chosen.expansion_id) == word(name)
        && is_other;
    if is_id && !is_named_by_id {
        Some(name.to_owned())
    } else {
        value
    }
}

impl<'a> Candidate<'a> {
    fn of(
        provider: &'a str,
        name: String,
        unit: Option<&'a str>,
        profile: Option<&'a Value>,
    ) -> Self {
        let part = |of_unit: usize, of_scope: usize| {
            let key = profile.and_then(|profile| text(profile, "ingestionUnitKey"));
            let supported = profile.and_then(|of| texts(of, "supportedScopes").first().copied());
            let part = key.and_then(|key| key.split(':').nth(of_unit));
            let part = part.or_else(|| supported.and_then(|scope| scope.split('/').nth(of_scope)));
            part.map(str::to_owned)
        };
        Self {
            provider,
            name,
            unit,
            game: part(1, 0),
            form: part(2, 1),
            profile,
        }
    }

    /// `sourceScopeMatchesCandidateProductDomain`
    fn is_of_game(&self, scope: &Scope) -> bool {
        let own = self.game.as_deref().and_then(word);
        let (Some(game), Some(own)) = (game_in_scope(scope), own) else {
            return true;
        };
        game.contains(&own) || own.contains(&game)
    }

    fn holds(&self, row: &Row) -> bool {
        row.provider_key == self.provider && self.is_of_game(&Scope::of_row(row))
    }

    /// `candidateIsRelevantToSelection`
    fn is_relevant(&self, from: &From<'_>) -> bool {
        let (scope, context) = (&from.scope, from.context);
        let is_provider = context.provider_key.as_deref() == Some(self.provider);
        let is_unit = context.unit_key.as_deref() == self.unit;
        if truthy(&scope.product_id).is_some() {
            return is_provider && is_unit && can_select(self.profile, scope);
        }
        if !scope.is_concrete() {
            return is_provider || truthy(&context.provider_key).is_none();
        }
        if is_unit {
            return true;
        }
        let is_of_game = self.is_of_game(scope);
        if is_provider && is_of_game && can_select(self.profile, scope) {
            return true;
        }
        let mut rows = from.input.scopes.iter().filter(|row| self.holds(row));
        rows.any(|row| scope.selects(row)) || is_of_game && self.says(scope)
    }

    /// `candidateProfileMatchesSelectedScope`: whether what is told of the unit names the scope.
    fn says(&self, scope: &Scope) -> bool {
        let tokens = tokens(scope);
        if tokens.is_empty() {
            return true;
        }
        let of_profile = |name: &str| self.profile.map_or("", |profile| plain(profile, name));
        let supported = self
            .profile
            .map(|profile| texts(profile, "supportedScopes"));
        let mut said = vec![
            self.provider,
            &self.name,
            self.unit.unwrap_or_default(),
            self.game.as_deref().unwrap_or_default(),
            self.form.as_deref().unwrap_or_default(),
            of_profile("displayName"),
            of_profile("mappingOutputKind"),
        ];
        said.extend(supported.into_iter().flatten());
        let said = letters(Some(&said.concat()));
        tokens.iter().any(|token| said.contains(token))
    }

    /// `selectedSetNameOption`, where no list of the provider's sets is at hand.
    fn called(&self, scope: &Scope, rows: &[Row]) -> Option<Called> {
        if !option_scopes(self.profile).contains(&"set-name") {
            return None;
        }
        let set = scope
            .expansion_id
            .as_ref()
            .or(scope.expansion_name.as_ref());
        let wanted = letters(Some(set.filter(|set| !set.is_empty())?));
        let is_same = |text: &str| letters(Some(text)) == wanted;
        let row = rows.iter().find(|row| {
            self.is_of_game(&Scope::of_row(row))
                && (is_same(&row.expansion_id)
                    || truthy(&scope.expansion_id).is_none() && is_same(&row.expansion_name))
                && !row.expansion_name.is_empty()
                && !is_same(&row.expansion_name)
        })?;
        let line = Some(row.product_line_name.clone()).filter(|name| !name.is_empty());
        let of_game = || {
            let game = self.game.as_deref().and_then(word);
            game.and_then(|game| line_name(&game)).map(str::to_owned)
        };
        Some(Called {
            name: row.expansion_name.clone(),
            line: line.or_else(of_game),
        })
    }

    /// `providerCommandScope`: the scope as this provider names it.
    fn scope(&self, from: &From<'_>, row: Option<&Row>) -> Scope {
        let chosen = &from.scope;
        let own = row.map_or_else(|| Scope::of_provider(Some(self.provider)), Scope::of_row);
        let called = self.called(chosen, from.input.scopes);
        let is_own = chosen.provider_key.as_deref() == Some(self.provider)
            && self.is_of_game(chosen)
            && can_select(self.profile, chosen);
        let takes = is_own || row.is_some();
        let prefers_own = row.is_some() && !is_own;
        let given = |text: &Option<String>| text.clone().filter(|_| takes);
        let pick = |chosen: &Option<String>, own: &Option<String>| {
            either(given(chosen), own.clone(), prefers_own)
        };
        let languages = self
            .profile
            .map(|profile| texts(profile, "languageOptions"));
        let language = languages.and_then(|languages| languages.first().copied());
        let language = language.filter(|_| takes).map(str::to_owned);
        let (name, line) = called.map(|called| (called.name, called.line)).unzip();
        Scope {
            provider_key: Some(self.provider.to_owned()),
            product_id: chosen.product_id.clone().filter(|_| is_own),
            language_code: given(&chosen.language_code)
                .or(own.language_code.clone())
                .or(language),
            product_line_id: pick(&chosen.product_line_id, &own.product_line_id),
            product_line_name: pick(
                &chosen.product_line_name,
                &own.product_line_name.clone().or(line.flatten()),
            ),
            series_id: pick(&chosen.series_id, &own.series_id),
            series_name: pick(&chosen.series_name, &own.series_name),
            expansion_id: pick(&chosen.expansion_id, &own.expansion_id),
            expansion_name: {
                let named = Scope {
                    expansion_id: given(&chosen.expansion_id),
                    ..Scope::default()
                };
                set_name(
                    given(&name.or(chosen.expansion_name.clone())),
                    &named,
                    &own,
                    prefers_own,
                )
            },
            status: given(&chosen.status),
        }
    }

    /// `unitReadinessBlockers`
    fn blockers(&self, overview: &Value) -> Names {
        let controls = list(&overview["readiness"]["rolloutControls"], "controls");
        let stops = support::stops_for(controls, Some(self.provider), self.unit);
        let mut blockers: Names = stops.into_iter().map(support::stop_blocker).collect();
        for unit in list(&overview["readiness"], "units") {
            let is_unit = self
                .unit
                .is_none_or(|key| key.is_empty() || text(unit, "unitKey") == Some(key));
            if text(unit, "providerKey") != Some(self.provider) || !is_unit {
                continue;
            }
            support::add_unit(&mut blockers, unit);
        }
        for kind in support::transport(overview, Some(self.provider)) {
            blockers.add(support::transport_blocker(&kind));
        }
        blockers
    }

    /// `sourceScopeUnitRow`
    fn told(&self, from: &From<'_>) -> Value {
        let Input {
            scopes,
            overview,
            can_manage,
            ..
        } = *from.input;
        let is_concrete = from.scope.is_concrete();
        let rows: Vec<&Row> = scopes
            .iter()
            .filter(|row| self.holds(row) && from.scope.selects(row))
            .collect();
        let sum = |count: fn(&Row) -> i64| rows.iter().map(|row| count(row)).sum::<i64>();
        let [observed, changed, promoted, rejected] = [
            sum(|row| row.observed_observations),
            sum(|row| row.changed_observations),
            sum(|row| row.promoted_observations),
            sum(|row| row.rejected_observations),
        ];
        let scope = self.scope(from, rows.first().copied());
        let import_scope = scope.import_scope().filter(|_| is_concrete);
        let is_own = |job: &&Value| {
            text(job, "providerKey") == Some(self.provider)
                && self
                    .unit
                    .is_none_or(|unit| unit.is_empty() || text(job, "unitKey") == Some(unit))
                && text(job, "importScope") == import_scope.as_deref()
        };
        let jobs = from.jobs.iter().filter(|_| import_scope.is_some());
        let states: Vec<&str> = jobs.filter(is_own).map(|job| plain(job, "state")).collect();
        let active = states.iter().filter(|state| jobs::is_active(state)).count();
        let blockers = self.blockers(overview);
        let version = self
            .profile
            .and_then(|profile| text(profile, "profileVersion"));
        let is_ready = self
            .profile
            .is_some_and(|profile| support::is(profile, "active"));

        let state = if !is_concrete || import_scope.is_none() || !blockers.is_empty() {
            "blocked"
        } else if changed > 0 {
            "changed"
        } else if promoted > 0 {
            "promoted"
        } else if observed > 0 || active > 0 {
            "imported"
        } else {
            "not-imported"
        };
        // `sharedCommandBlockers`
        let only = |blocker: &str| [blocker].into_iter().collect::<Names>();
        let shared = if import_scope.is_none() {
            only(NO_SCOPE)
        } else if !can_manage {
            only("permission-denied")
        } else if self.unit.is_none_or(str::is_empty) {
            only("unit-selection-required")
        } else if !is_ready {
            only("missing-active-profile")
        } else {
            blockers
        };
        let mut import = shared.clone();
        if active > 0 && !shared.has(NO_SCOPE) {
            import.add("active-job-conflict");
        }
        let unless = |is_so: bool, blocker: &str| {
            if shared.is_empty() && !is_so {
                only(blocker)
            } else {
                shared.clone()
            }
        };
        let promote = unless(observed + changed > 0, "no-promotion-eligible-observations");
        let reapply = unless(promoted > 0, "selection-empty");

        // What a row posts: neither a review's filters nor a status.
        let posted = Context {
            provider_key: Some(self.provider.to_owned()),
            unit_key: self.unit.map(str::to_owned),
            scope: Some(Scope {
                status: None,
                ..scope.clone()
            }),
            import_scope: import_scope.clone(),
            profile_version: version.map(str::to_owned),
            source_observation_filters: Vec::new(),
            ..from.context.clone()
        };
        let there = Context {
            scope: Some(if is_concrete {
                scope.clone()
            } else {
                Scope::of_provider(Some(self.provider))
            }),
            review_offset: None,
            review_limit: None,
            job_id: None,
            promotion_preview_id: None,
            selected_observation_ids: Vec::new(),
            ..posted.clone()
        };
        let commands = import_scope.as_ref().map(|_| {
            json!({
                "import": scope.job_scope(self.unit, &posted),
                "reapply": Scope::of_context(&posted).reapply_scope(self.unit, &posted),
            })
        });
        let mut previewed = action("observation.promote", promote);
        previewed["commandPreview"] = posted.promotion();
        let is_selected = from.context.provider_key.as_deref() == Some(self.provider);
        json!({
            "providerKey": self.provider,
            "displayName": self.name,
            "unitKey": self.unit,
            "productDomain": self.game,
            "productForm": self.form,
            "profileVersion": version,
            "importScope": import_scope,
            "profileReady": is_ready,
            "optionQueryState": if is_selected { from.options } else { "unavailable" },
            "state": state,
            "counts": {
                "observed": observed,
                "changed": changed,
                "promoted": promoted,
                "rejected": rejected,
                "eligible": observed + changed,
            },
            "activeJobCount": active,
            "lastJobState": states.first(),
            "currentWorkbenchHref": there.href(DAILY),
            "commandContext": {
                "providerKey": self.provider,
                "productId": scope.product_id,
                "unitKey": self.unit,
                "importScope": import_scope,
                "profileVersion": version,
                "languageCode": scope.language_code,
                "productLineId": scope.product_line_id,
                "productLineName": scope.product_line_name,
                "seriesId": scope.series_id,
                "seriesName": scope.series_name,
                "expansionId": scope.expansion_id,
                "expansionName": scope.expansion_name,
            },
            "commandScopes": commands,
            "actions": {
                "import": action("scope.import", import),
                "previewPromotion": previewed,
                "reapply": action("observation.reapply", reapply),
            },
        })
    }
}

/// An action without a scope is not blocked, there is just nothing to do it to.
fn action(key: &str, blockers: Names) -> Value {
    let state = if blockers.len() == 1 && blockers.has(NO_SCOPE) {
        "disabled"
    } else {
        action_state(&blockers, "available")
    };
    let copy = (!blockers.is_empty()).then_some("catalog.primary.import.blocked");
    json!({ "key": key, "state": state, "blockers": blockers.told(), "copyKey": copy })
}

/// `scopeTokens`: a scope's names, and the first letters of one of several words.
fn tokens(scope: &Scope) -> Vec<String> {
    let is_plain = |token: &str| {
        matches!(
            token,
            "card"
                | "cards"
                | "data"
                | "import"
                | "line"
                | "product"
                | "products"
                | "reference"
                | "scope"
                | "set"
                | "sets"
                | "single"
                | "source"
                | "the"
        )
    };
    let mut tokens = Vec::new();
    let names = [
        &scope.product_line_id,
        &scope.product_line_name,
        &scope.series_id,
        &scope.series_name,
        &scope.expansion_id,
        &scope.expansion_name,
    ];
    for name in names.into_iter().filter_map(truthy) {
        let token = letters(Some(name));
        if token.is_empty() || is_plain(&token) {
            continue;
        }
        if token.encode_utf16().count() >= 3 {
            tokens.push(token);
        }
        let words = name.split(|c: char| !c.is_ascii_alphanumeric());
        let words = words.filter(|word| !word.is_empty() && !is_plain(&word.to_ascii_lowercase()));
        let first: String = words.filter_map(|word| word.chars().next()).collect();
        if first.len() > 1 {
            tokens.push(first.to_ascii_lowercase());
        }
    }
    tokens
}
