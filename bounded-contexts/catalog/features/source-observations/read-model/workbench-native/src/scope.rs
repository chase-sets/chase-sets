//! What a request selects of a provider's data (`primary-workbench-scope-context.ts`): a language,
//! a product line, a series, a set or a product, by themselves or as an import's scope
//! (`en:product line:series:set`).

use chase_sets_projection_runner::js;
use icu_normalizer::ComposingNormalizerBorrowed;
use icu_properties::{CodePointMapData, props::GeneralCategory};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::{context::Context, truthy};

/// `CatalogPrimaryWorkbenchScopeContext`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Scope {
    pub provider_key: Option<String>,
    pub product_id: Option<String>,
    pub language_code: Option<String>,
    pub product_line_id: Option<String>,
    pub product_line_name: Option<String>,
    pub series_id: Option<String>,
    pub series_name: Option<String>,
    pub expansion_id: Option<String>,
    pub expansion_name: Option<String>,
    pub status: Option<String>,
}

/// A scope the Catalog holds observations of (`SourceObservationIntegrationScope`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct Row {
    pub provider_key: String,
    pub language_code: String,
    pub expansion_id: String,
    pub expansion_name: String,
    pub series_id: String,
    pub series_name: String,
    pub product_line_id: String,
    pub product_line_name: String,
    pub total_observations: i64,
    pub observed_observations: i64,
    pub changed_observations: i64,
    pub promoted_observations: i64,
    pub rejected_observations: i64,
    pub first_observed_at: String,
    pub latest_observed_at: String,
    pub latest_source_updated_at: Option<String>,
}

/// What the second part of `language:X` names (`provider-import-scope-shape.ts`). Of any other
/// provider it is a series.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Second {
    ProductLine,
    Expansion,
}

fn second_of(provider_key: Option<&str>) -> Option<Second> {
    match provider_key? {
        "tcgplayer" => Some(Second::ProductLine),
        "lorcanajson" | "lorcast" | "mtgjson" | "scryfall" | "scrydex" | "ygojson"
        | "ygoprodeck" => Some(Second::Expansion),
        _ => None,
    }
}

/// `clean`
pub(crate) fn clean(text: Option<&str>) -> Option<String> {
    text.map(js::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

/// `comparableScopeValue`: TCGdex's ids are the same in small and in capital letters.
fn comparable(text: Option<&str>, provider_key: Option<&str>) -> Option<String> {
    let text = clean(text)?;
    Some(if provider_key == Some("tcgdex") {
        text.to_lowercase()
    } else {
        text
    })
}

/// `importScopeSegments`
fn segments(import_scope: Option<&str>) -> Vec<&str> {
    let parts = import_scope.unwrap_or_default().split(':').map(js::trim);
    parts.filter(|part| !part.is_empty()).collect()
}

/// `normalizedScopeSegment`
fn folded(text: &str) -> String {
    js::trim(text).to_lowercase()
}

impl Scope {
    /// `emptyCatalogPrimaryWorkbenchScopeContext`
    pub fn of_provider(provider_key: Option<&str>) -> Self {
        Self {
            provider_key: clean(provider_key),
            ..Self::default()
        }
    }

    /// `scopeHasConcreteSelection`
    pub(crate) fn is_concrete(&self) -> bool {
        [
            &self.product_id,
            &self.language_code,
            &self.product_line_id,
            &self.product_line_name,
            &self.series_id,
            &self.series_name,
            &self.expansion_id,
            &self.expansion_name,
        ]
        .into_iter()
        .any(|part| truthy(part).is_some())
    }

    /// `scopeContextFromFields`
    fn cleaned(self) -> Self {
        let clean = |text: Option<String>| clean(text.as_deref());
        Self {
            provider_key: clean(self.provider_key),
            product_id: clean(self.product_id),
            language_code: clean(self.language_code),
            product_line_id: clean(self.product_line_id),
            product_line_name: clean(self.product_line_name),
            series_id: clean(self.series_id),
            series_name: clean(self.series_name),
            expansion_id: clean(self.expansion_id),
            expansion_name: clean(self.expansion_name),
            status: clean(self.status),
        }
    }

    /// `scopeContextFromImportScope`
    pub fn of_import(import_scope: Option<&str>, provider_key: Option<&str>) -> Self {
        let mut scope = Self::of_provider(provider_key);
        let text = |part: &str| Some(part.to_owned());
        match segments(import_scope)[..] {
            [] => {}
            [language] => scope.language_code = text(language),
            [language, second] => {
                scope.language_code = text(language);
                match second_of(provider_key) {
                    Some(Second::ProductLine) => scope.product_line_id = text(second),
                    Some(Second::Expansion) => scope.expansion_id = text(second),
                    None => scope.series_id = text(second),
                }
            }
            [language, series, expansion] => {
                scope.language_code = text(language);
                scope.series_id = text(series);
                scope.expansion_id = text(expansion);
            }
            [language, line, series, expansion, ..] => {
                scope.language_code = text(language);
                scope.product_line_id = text(line);
                scope.series_id = text(series);
                scope.expansion_id = text(expansion);
            }
        }
        scope
    }

    /// `scopeContextFromProviderScope`
    pub fn of_row(row: &Row) -> Self {
        let text = |text: &str| Some(text.to_owned());
        Self {
            provider_key: text(&row.provider_key),
            product_id: None,
            language_code: text(&row.language_code),
            product_line_id: text(&row.product_line_id),
            product_line_name: text(&row.product_line_name),
            series_id: text(&row.series_id),
            series_name: text(&row.series_name),
            expansion_id: text(&row.expansion_id),
            expansion_name: text(&row.expansion_name),
            status: None,
        }
        .cleaned()
    }

    /// `scopeContextFromSearchParams`: `asked` tells a parameter's first value, and `status` is the
    /// review filter's.
    pub(crate) fn asked<'a>(
        asked: impl Fn(&str) -> Option<&'a str>,
        provider_key: Option<&str>,
        import_scope: Option<&str>,
        status: Option<&str>,
    ) -> Self {
        let either = |name: &str, other: &str| asked(name).or_else(|| asked(other));
        let text = |text: Option<&str>| text.map(str::to_owned);
        let explicit = Self {
            provider_key: text(provider_key),
            product_id: text(asked("productId")),
            language_code: text(either("languageCode", "language")),
            product_line_id: text(asked("productLineId")),
            product_line_name: text(asked("productLineName")),
            series_id: text(asked("seriesId")),
            series_name: text(asked("seriesName")),
            expansion_id: text(either("expansionId", "setId")),
            expansion_name: text(either("expansionName", "setName")),
            status: text(asked("status").or(status)),
        }
        .cleaned();
        let import_scope = beside(import_scope, Some(&explicit));
        Self::of_import(import_scope.as_deref(), provider_key).merged(&explicit)
    }

    /// `scopeContextFromRouteContext`
    pub fn of_context(context: &Context) -> Self {
        let provider_key = context.provider_key.as_deref();
        let import_scope = beside(context.import_scope.as_deref(), context.scope.as_ref());
        let last = Self {
            status: clean(context.filter("status")),
            ..Self::of_provider(provider_key)
        };
        let scope = Self::of_import(import_scope.as_deref(), provider_key);
        match &context.scope {
            Some(own) => scope.merged(own),
            None => scope,
        }
        .merged(&last)
    }

    /// One step of `mergeScopeContexts`: another set's name does not stay beside a new set's id.
    fn merged(self, over: &Self) -> Self {
        let either = |over: &Option<String>, own: Option<String>| over.clone().or(own);
        let is_other = over.expansion_id.is_some() && over.expansion_id != self.expansion_id;
        Self {
            provider_key: either(&over.provider_key, self.provider_key),
            product_id: either(&over.product_id, self.product_id),
            language_code: either(&over.language_code, self.language_code),
            product_line_id: either(&over.product_line_id, self.product_line_id),
            product_line_name: either(&over.product_line_name, self.product_line_name),
            series_id: either(&over.series_id, self.series_id),
            series_name: either(&over.series_name, self.series_name),
            expansion_id: either(&over.expansion_id, self.expansion_id),
            expansion_name: over
                .expansion_name
                .clone()
                .or(self.expansion_name.filter(|_| !is_other)),
            status: either(&over.status, self.status),
        }
    }

    /// `importScopeFromScopeContext`
    pub fn import_scope(&self) -> Option<String> {
        let language = truthy(&self.language_code)?;
        if let Some(product) = truthy(&self.product_id) {
            return Some(format!("{language}:{product}"));
        }
        let expansion = match &self.expansion_id {
            Some(_) => truthy(&self.expansion_id),
            None => truthy(&self.expansion_name),
        };
        let parts = [
            Some(language),
            truthy(&self.product_line_id),
            truthy(&self.series_id),
            expansion,
        ];
        Some(parts.into_iter().flatten().collect::<Vec<_>>().join(":"))
    }

    /// `integrationJobScopeForUnit`: what an import of the unit posts.
    pub fn job_scope(&self, unit_key: Option<&str>, context: &Context) -> Value {
        let set = context.filter("setId").or(context.filter("expansionId"));
        compact([
            ("provider", self.provider_key.as_deref()),
            ("ingestionUnitKey", unit_key),
            (
                "language",
                context.filter("language").or(self.language_code.as_deref()),
            ),
            ("productLineId", self.product_line_id.as_deref()),
            ("seriesId", self.series_id.as_deref()),
            ("setId", set.or(self.expansion_id.as_deref())),
            ("setName", self.expansion_name.as_deref()),
            ("productId", self.product_id.as_deref()),
        ])
    }

    /// `scopeContextToObservationFilterScope`
    pub fn observations(&self, context: &Context) -> Value {
        let filter = |name: &str| context.filter(name);
        let provider = self.provider_key.as_deref();
        let same = |name: &str, own: &Option<String>| {
            comparable(filter(name).or(own.as_deref()), provider)
        };
        let set = filter("expansionId")
            .or(filter("setId"))
            .or(self.expansion_id.as_deref())
            .or(self.expansion_name.as_deref());
        let set = comparable(set, provider);
        compact([
            ("provider", provider),
            ("language", same("language", &self.language_code).as_deref()),
            (
                "productLineId",
                same("productLineId", &self.product_line_id).as_deref(),
            ),
            ("seriesId", same("seriesId", &self.series_id).as_deref()),
            ("expansionId", set.as_deref()),
            ("setId", set.as_deref()),
            ("status", filter("status").or(self.status.as_deref())),
            ("search", filter("search")),
        ])
    }

    /// `reapplyScopeForUnit`: what applying the unit's version again posts.
    pub fn reapply_scope(&self, unit_key: Option<&str>, context: &Context) -> Value {
        let mut scope = self.observations(context);
        if let (Some(unit), Some(scope)) = (
            unit_key.filter(|unit| !unit.is_empty()),
            scope.as_object_mut(),
        ) {
            scope.insert("ingestionUnitKey".into(), json!(unit));
        }
        scope
    }

    /// `scopeContextMatchesProviderScope`
    pub fn holds(&self, row: &Row) -> bool {
        let provider = Some(self.provider_key.as_deref().unwrap_or(&row.provider_key));
        let is = |wanted: &Option<String>, given: &[&str]| fits(wanted, given, provider);
        truthy(&self.product_id).is_none()
            && is(&self.provider_key, &[&row.provider_key])
            && is(&self.language_code, &[&row.language_code])
            && is(&self.product_line_id, &[&row.product_line_id])
            && is(&self.product_line_name, &[&row.product_line_name])
            && is(&self.series_id, &[&row.series_id])
            && is(&self.series_name, &[&row.series_name])
            && is(&self.expansion_id, &[&row.expansion_id])
            && is(
                &self.expansion_name,
                &[&row.expansion_name, &row.expansion_id],
            )
    }

    /// `compactExpansionRouteScopeMatchesProviderScope`
    pub fn holds_by_set(&self, row: &Row) -> bool {
        let provider = Some(self.provider_key.as_deref().unwrap_or(&row.provider_key));
        if truthy(&self.product_id).is_some() || second_of(provider) != Some(Second::Expansion) {
            return false;
        }
        let pair = |own: [&Option<String>; 2], given: [&str; 2]| {
            let mut wanted = own.into_iter().filter_map(truthy).peekable();
            wanted.peek().is_none()
                || wanted.any(|wanted| {
                    given.iter().any(|given| {
                        comparable(Some(wanted), provider) == comparable(Some(given), provider)
                    })
                })
        };
        fits(&self.provider_key, &[&row.provider_key], provider)
            && fits(&self.language_code, &[&row.language_code], provider)
            && pair(
                [&self.product_line_id, &self.product_line_name],
                [&row.product_line_id, &row.product_line_name],
            )
            && pair(
                [&self.series_id, &self.series_name],
                [&row.series_id, &row.series_name],
            )
            && pair(
                [&self.expansion_id, &self.expansion_name],
                [&row.expansion_id, &row.expansion_name],
            )
    }

    /// `providerScopeMatchesStructuredSet`: the language aside, so the row's can fill a missing one.
    pub fn holds_set_of(&self, row: &Row) -> bool {
        let is = |given: &str, wanted: &Option<String>| {
            truthy(wanted).is_none_or(|wanted| folded(given) == folded(wanted))
        };
        let named = [&row.expansion_id, &row.expansion_name].map(|text| folded(text));
        let names = |wanted: &Option<String>| {
            truthy(wanted).is_some_and(|wanted| {
                let wanted = folded(wanted);
                !wanted.is_empty() && named.contains(&wanted)
            })
        };
        self.provider_key.as_deref() == Some(row.provider_key.as_str())
            && is(&row.product_line_id, &self.product_line_id)
            && is(&row.product_line_name, &self.product_line_name)
            && is(&row.series_id, &self.series_id)
            && is(&row.series_name, &self.series_name)
            && (names(&self.expansion_id) || names(&self.expansion_name))
    }

    /// `providerScopeMatchesSelectedScope`: by letters and digits alone, and the provider aside.
    pub fn selects(&self, row: &Row) -> bool {
        let own = Self::of_row(row);
        let pair = |wanted: [&Option<String>; 2], given: [&Option<String>; 2]| {
            let mut wanted = wanted.into_iter().filter_map(truthy).peekable();
            wanted.peek().is_none()
                || wanted.any(|wanted| {
                    let wanted = letters(Some(wanted));
                    let mut given = given.iter();
                    given.any(|given| letters(given.as_deref()) == wanted)
                })
        };
        pair([&self.language_code, &None], [&own.language_code; 2])
            && pair(
                [&self.product_line_id, &self.product_line_name],
                [&own.product_line_id, &own.product_line_name],
            )
            && pair(
                [&self.series_id, &self.series_name],
                [&own.series_id, &own.series_name],
            )
            && pair(
                [&self.expansion_id, &self.expansion_name],
                [&own.expansion_id, &own.expansion_name],
            )
    }

    /// `scopeDisplayLabel`
    pub fn label(&self) -> String {
        fn either<'a>(name: &'a Option<String>, id: &'a Option<String>) -> &'a Option<String> {
            if name.is_some() { name } else { id }
        }
        let parts = [
            &self.provider_key,
            &self.language_code,
            either(&self.product_line_name, &self.product_line_id),
            either(&self.series_name, &self.series_id),
            either(&self.expansion_name, &self.expansion_id),
            &self.product_id,
            &self.status,
        ];
        let parts: Vec<&str> = parts.into_iter().filter_map(truthy).collect();
        if parts.is_empty() {
            "All provider observations".to_owned()
        } else {
            parts.join(" / ")
        }
    }
}

/// `comparableText`: a text's letters and digits, however they are written.
pub(crate) fn letters(text: Option<&str>) -> String {
    const NFKC: ComposingNormalizerBorrowed<'static> = ComposingNormalizerBorrowed::new_nfkc();
    let categories = CodePointMapData::<GeneralCategory>::new();
    let is_told = |c: &char| {
        matches!(
            categories.get(*c),
            GeneralCategory::UppercaseLetter
                | GeneralCategory::LowercaseLetter
                | GeneralCategory::TitlecaseLetter
                | GeneralCategory::ModifierLetter
                | GeneralCategory::OtherLetter
                | GeneralCategory::DecimalNumber
                | GeneralCategory::LetterNumber
                | GeneralCategory::OtherNumber
        )
    };
    let text = NFKC.normalize(text.unwrap_or_default()).to_lowercase();
    text.chars().filter(is_told).collect()
}

/// `optionalAnyFieldMatches`
fn fits(wanted: &Option<String>, given: &[&str], provider: Option<&str>) -> bool {
    truthy(wanted).is_none_or(|wanted| {
        let wanted = comparable(Some(wanted), provider);
        given
            .iter()
            .any(|given| wanted == comparable(Some(given), provider))
    })
}

/// `providerScopeValue`: a stored scope as an import names it, the empty text where it says nothing.
pub(crate) fn row_text(row: &Row) -> String {
    let parts = [
        &row.language_code,
        &row.product_line_id,
        &row.series_id,
        &row.expansion_id,
    ];
    let parts = parts.into_iter().filter(|part| !part.is_empty());
    parts.map(String::as_str).collect::<Vec<_>>().join(":")
}

/// `scopeKey`
pub fn row_key(row: &Row) -> String {
    Scope::of_row(row).import_scope().unwrap_or_default()
}

/// `comparableImportScopeKey`
pub fn comparable_key(import_scope: Option<&str>, provider_key: Option<&str>) -> Option<String> {
    let key = Scope::of_import(import_scope, provider_key).import_scope();
    comparable(key.as_deref(), provider_key)
}

/// `providerImportScopeSetId`
pub fn set_of(provider_key: Option<&str>, import_scope: Option<&str>) -> Option<String> {
    let set = Scope::of_import(import_scope, provider_key).expansion_id;
    comparable(set.as_deref(), provider_key)
}

/// `importScopeMatchesProviderScope`
pub fn import_scope_holds(import_scope: Option<&str>, row: &Row) -> bool {
    Scope::of_import(import_scope, Some(&row.provider_key)).holds(row)
}

/// `importScopeMatchesStructuredSelection`: whether an import's scope still names the selection
/// beside it.
pub fn names_selection(import_scope: &str, scope: Option<&Scope>) -> bool {
    let Some(scope) = scope else {
        return true;
    };
    if truthy(&scope.product_id).is_some() {
        return scope.import_scope().as_deref() == Some(import_scope);
    }
    let parts: Vec<String> = import_scope
        .split(':')
        .map(folded)
        .filter(|part| !part.is_empty())
        .collect();
    let names = |text: &Option<String>| truthy(text).is_some_and(|t| parts.contains(&folded(t)));
    if truthy(&scope.language_code).is_some() && !names(&scope.language_code) {
        return false;
    }
    let pairs = [
        [&scope.expansion_id, &scope.expansion_name],
        [&scope.series_id, &scope.series_name],
        [&scope.product_line_id, &scope.product_line_name],
    ];
    pairs
        .into_iter()
        .find(|pair| pair.iter().any(|text| truthy(text).is_some()))
        .is_none_or(|pair| pair.into_iter().any(names))
}

/// `importScopeForStructuredMerge`: what of an import's scope still counts beside the fields that
/// were named by themselves.
fn beside(import_scope: Option<&str>, explicit: Option<&Scope>) -> Option<String> {
    let given = import_scope?;
    let kept = || Some(given.to_owned());
    let Some(explicit) = explicit.filter(|_| !given.is_empty()) else {
        return kept();
    };
    if truthy(&explicit.product_id).is_some() {
        return None;
    }
    let provider = explicit.provider_key.as_deref();
    let parts = segments(Some(given));
    let last = parts.last().copied();
    let set = explicit.expansion_id.as_ref();
    let expansion = set
        .or(explicit.expansion_name.as_ref())
        .filter(|text| !text.is_empty());
    let is_same = |one: &str, other: &str| {
        comparable(Some(one), provider) == comparable(Some(other), provider)
    };
    let language = truthy(&explicit.language_code);
    let speaks = language.is_none_or(|language| parts.first() == Some(&language));
    if let (Some(expansion), Some(last)) = (expansion, last)
        && !is_same(expansion, last)
    {
        return None;
    }
    let line = truthy(&explicit.product_line_id);
    let series = truthy(&explicit.series_id);
    if let (Some(set), None, None, Some(last)) =
        (truthy(&explicit.expansion_id), line, series, last)
        && parts.len() == 2
        && speaks
        && is_same(set, last)
    {
        return None;
    }
    if let (Some(line), None, Some(expansion)) = (line, series, expansion)
        && parts.len() == 3
        && parts[1] == line
        && parts[2] == expansion
        && speaks
    {
        return None;
    }
    if truthy(&explicit.expansion_id).is_none()
        && let Some(name) = truthy(&explicit.expansion_name)
        && last == Some(name)
    {
        let parent = parts[..parts.len() - 1].join(":");
        return Some(parent).filter(|parent| !parent.is_empty());
    }
    kept()
}

/// `compactScope`: the members that say something.
fn compact<const N: usize>(members: [(&str, Option<&str>); N]) -> Value {
    let told = members
        .into_iter()
        .filter_map(|(name, text)| Some((name, text.filter(|text| !text.is_empty())?)));
    Value::Object(
        told.map(|(name, text)| (name.to_owned(), json!(text)))
            .collect::<Map<_, _>>(),
    )
}
