//! What an operator can choose a provider's scope from (`primary-workbench-source-options.ts`), and
//! the fields to choose it with (`api/admin/primary-workbench-import-scope-controls.ts`). The daily
//! page tells which lists there are and where each is read, and a part of it that is read by itself
//! what is on them. `lists.rs` tells one list.

use chase_sets_projection_runner::js;
use serde_json::{Value, json};

use crate::{
    context::{Context, Params},
    lists::{List, STALE, label, language, page},
    page::Core,
    scope::{self, Row, Scope},
    selection::{self, Input},
    support::{Names, action_state, is, is_stop_blocker, list, plain, pointer, text, texts},
    surface::Unfit,
    truthy,
};

const ROUTE: &str = "/api/catalog/source-observations/integration-options";
/// `SOURCE_OPTION_PAGE_LIMIT`
pub(crate) const LISTED: usize = 25;
pub(crate) const LANGUAGE: &str = "language";
pub(crate) const LINE: &str = "product-line/category";
pub(crate) const SET_NAME: &str = "set-name";
const CARD: &str = "product/card";

/// `scopeQueryFields`: the fields of a request that a kind of option fills, by its scope.
const FIELDS: [(&str, &str, Option<&str>); 6] = [
    ("product", "productId", None),
    (LANGUAGE, "languageCode", None),
    (LINE, "productLineId", Some("productLineName")),
    ("series", "seriesId", Some("seriesName")),
    ("expansion", "expansionId", Some("expansionName")),
    (SET_NAME, "expansionId", Some("expansionName")),
];

/// `sourceOptions` of a page.
pub(crate) struct Options {
    pub status: &'static str,
    pub told: Value,
}

/// What was chosen of one kind.
#[derive(Clone, Debug)]
struct Chosen {
    value: String,
    label: String,
}

type Chosens = Vec<(String, Chosen)>;

fn chosen<'a>(chosens: &'a Chosens, scope: &str) -> Option<&'a Chosen> {
    let found = chosens.iter().find(|(known, _)| known == scope);
    found.map(|(_, chosen)| chosen)
}

/// A kind of option as a profile declares it, with what follows for its parent
/// (`normalizedSourceOptionKind`).
pub(crate) struct Kind<'a> {
    own: &'a Value,
    pub query: &'a str,
    pub name: &'a str,
    pub scope: &'a str,
    pub parent: Option<&'a str>,
    /// How a parent is named, and what is said where it is missing. Null where none is required.
    parent_kind: Value,
    pub diagnostic: Option<String>,
}

impl<'a> Kind<'a> {
    fn all(profile: Option<&'a Value>) -> Vec<Self> {
        let kinds = profile.map_or(&[][..], |profile| list(profile, "sourceOptionKinds"));
        kinds.iter().map(Self::of).collect()
    }

    fn of(own: &'a Value) -> Self {
        let scope = plain(own, "scope");
        let name = plain(own, "displayName");
        let is_required = is(own, "parentRequired");
        let inferred = (is_required && scope == SET_NAME).then_some(LINE);
        let parent = text(own, "parentScope").or(inferred);
        let required = parent.filter(|parent| is_required && !parent.is_empty());
        let parent_kind = required.map_or(Value::Null, |parent| match &own["parentValueKind"] {
            Value::Null if parent == LINE => json!("product-line-id"),
            given => given.clone(),
        });
        let diagnostic = required.map(|parent| {
            let own = text(own, "parentDiagnosticText").map(str::to_owned);
            own.unwrap_or_else(|| format!("Select a {parent} value before loading {name}."))
        });
        Self {
            own,
            query: plain(own, "queryKind"),
            name,
            scope,
            parent,
            parent_kind,
            diagnostic,
        }
    }

    fn is_required(&self) -> bool {
        self.diagnostic.is_some()
    }
}

/// `CatalogPrimaryWorkbenchSourceOptionRequest`
pub(crate) struct Request<'a> {
    pub kind: Kind<'a>,
    pub provider: &'a str,
    pub profile: &'a Value,
    parent: Option<String>,
    parent_label: Option<String>,
    pub language: String,
    /// The parent as the list is asked by it: a language is named by itself.
    pub parent_value: Option<String>,
    pub query: String,
    pub refresh: String,
}

impl Request<'_> {
    /// `sourceOptionRequestKey`
    fn key(&self) -> String {
        let of_profile = |name: &str| plain(self.profile, name);
        let folded = |text: &str| js::trim(text).to_lowercase();
        [
            self.provider,
            of_profile("profileKey"),
            of_profile("profileVersion"),
            of_profile("ingestionUnitKey"),
            self.kind.query,
            &folded(&self.language),
            &folded(self.parent_value.as_deref().unwrap_or_default()),
        ]
        .join("|")
    }

    pub fn is_missing_parent(&self) -> bool {
        self.kind.is_required() && truthy(&self.parent).is_none()
    }

    /// `sourceOptionKindReadModel`. `declared` is the first kind that is asked for by its name.
    fn told(&self, declared: &Kind<'_>) -> Value {
        let parent = self.kind.parent;
        let is_missing = declared.is_required() && truthy(&self.parent).is_none();
        let synonyms = &declared.own["queryKeySynonyms"];
        json!({
            "queryKind": self.kind.query,
            "queryKeySynonyms": if synonyms.is_null() { json!([]) } else { synonyms.clone() },
            "displayName": self.kind.name,
            "scope": self.kind.scope,
            "parentScope": parent,
            "parent": {
                "scope": parent,
                "required": declared.is_required(),
                "valueKind": declared.parent_kind,
                "diagnosticText": declared.diagnostic,
                "selectedValue": self.parent,
                "selectedLabel": self.parent_label,
                "missing": is_missing,
            },
        })
    }
}

/// `sourceOptionContext`, and `selectedSourceOptionProfile` of it.
struct Asked<'a> {
    provider: Option<&'a str>,
    scope: Scope,
    profile: Option<&'a Value>,
    takes_first: bool,
}

impl<'a> Asked<'a> {
    fn of(input: &Input<'a>, context: &'a Context, active: Option<&'a Value>) -> Self {
        let profiles = input.profiles;
        let provider_of = |profile: &'a Value| text(profile, "providerKey");
        let in_force = || profiles.iter().find(|profile| is(profile, "active"));
        let first = input.scopes.first().map(|row| row.provider_key.as_str());
        let provider = context.provider_key.as_deref().or(first);
        let provider = provider.or_else(|| in_force().and_then(provider_of));
        let provider = provider.or_else(|| profiles.first().and_then(provider_of));

        let unit = truthy(&context.unit_key);
        let own = selection::active_profile(profiles, provider, unit);
        let profile = if let Some(version) = truthy(&context.profile_version) {
            selection::selected_profile(profiles, provider, Some(version), unit, None).or(own)
        } else if unit.is_some() && own.is_some() {
            own
        } else if unit.is_none() && selection::has_several_units(profiles, provider) {
            None
        } else {
            let fits = |profile: &&Value| {
                provider.is_none_or(|key| text(profile, "providerKey") == Some(key))
                    && unit.is_none_or(|unit| text(profile, "ingestionUnitKey") == Some(unit))
            };
            active.filter(fits).or_else(|| own.filter(fits))
        };

        let is_named = context.scope.as_ref().is_some_and(Scope::is_concrete);
        let takes_first = unit.is_none() || truthy(&context.import_scope).is_some() || is_named;
        let import_scope = if is_named {
            None
        } else {
            let mut rows = input.scopes.iter().filter(|_| takes_first);
            let row = rows.find(|row| provider.is_none_or(|key| row.provider_key == key));
            context
                .import_scope
                .clone()
                .or_else(|| row.map(scope::row_key))
        };
        let scope = Scope::of_context(&Context {
            provider_key: provider.map(str::to_owned),
            import_scope,
            ..context.clone()
        });
        Self {
            provider,
            scope,
            profile,
            takes_first,
        }
    }

    /// `sourceOptionSelections`
    fn chosen(&self, profile: &Value, kinds: &[Kind<'_>], rows: &[Row]) -> Chosens {
        let scope = &self.scope;
        let is_named = scope.is_concrete();
        let mut rows = rows
            .iter()
            .filter(|row| self.takes_first && Some(row.provider_key.as_str()) == self.provider);
        let row = rows.find(|row| !is_named || scope.holds(row));
        let named = above(kinds, scope);
        let mut chosens = Chosens::new();
        if let Some(row) = row {
            let key = scope::row_key(row);
            let either = |one: &'_ str, other: &'_ str| {
                (if one.is_empty() { other } else { one }).to_owned()
            };
            let set = either(&row.expansion_name, &row.expansion_id);
            let of_row = [
                (
                    LANGUAGE,
                    row.language_code.clone(),
                    row.language_code.clone(),
                ),
                (
                    LINE,
                    row.product_line_id.clone(),
                    row.product_line_name.clone(),
                ),
                ("series", row.series_id.clone(), row.series_name.clone()),
                (
                    "expansion",
                    either(&row.expansion_id, &row.expansion_name),
                    set.clone(),
                ),
                (SET_NAME, set.clone(), set),
                (CARD, key, row.expansion_name.clone()),
            ];
            for (kind, value, label) in of_row {
                if !is_named || named.has(kind) {
                    choose(&mut chosens, kind, Some(&value), Some(&label));
                }
            }
        }
        let of_row = row.filter(|_| !is_named).map(Scope::of_row);
        if let Some(scope) = of_row.as_ref().or(is_named.then_some(scope)) {
            let [language, line, series, product, set] = [
                &scope.language_code,
                &scope.product_line_id,
                &scope.series_id,
                &scope.product_id,
                &scope.expansion_id,
            ]
            .map(Option::as_deref);
            let set_name = scope.expansion_name.as_deref().or(set);
            choose(&mut chosens, LANGUAGE, language, language);
            let name = scope.product_line_name.as_deref();
            choose(&mut chosens, LINE, line, name.or(line));
            let name = scope.series_name.as_deref();
            choose(&mut chosens, "series", series, name.or(series));
            choose(&mut chosens, "product", product, product);
            choose(&mut chosens, "expansion", set, set_name);
            choose(&mut chosens, SET_NAME, set_name, set_name);
        }
        let first = texts(profile, "languageOptions").first().copied();
        choose(
            &mut chosens,
            LANGUAGE,
            first.or(Some("en")),
            first.or(Some("en")),
        );
        chosens
    }

    /// `buildCatalogPrimaryWorkbenchSourceOptionRequests`
    fn requests(&self, context: &Context, rows: &[Row]) -> Vec<Request<'a>> {
        let (Some(profile), Some(provider)) = (self.profile, self.provider) else {
            return Vec::new();
        };
        let kinds = Kind::all(self.profile);
        let chosens = self.chosen(profile, &kinds, rows);
        let first = texts(profile, "languageOptions").first().copied();
        let first = first.map(js::trim).filter(|language| !language.is_empty());
        let language = chosen(&chosens, LANGUAGE).map(|chosen| js::trim(&chosen.value));
        let language = language.filter(|language| !language.is_empty());
        let offers_languages = kinds.iter().any(|kind| kind.scope == LANGUAGE);
        let language = match (language, first) {
            (Some(language), _) if offers_languages => language,
            (_, Some(first)) => first,
            (language, None) => language.unwrap_or("en"),
        }
        .to_owned();
        let has_unit = text(profile, "ingestionUnitKey") == context.unit_key.as_deref();
        let is_asked = |kind: &Kind<'_>| match kind.scope {
            "product" => has_unit && selection::imports_products(Some(profile)),
            LANGUAGE | LINE | "series" | "expansion" | SET_NAME | CARD => true,
            _ => false,
        };
        let request = |kind: Kind<'a>| {
            let (parent, parent_label) = match kind.parent {
                Some(SET_NAME) if kind.scope == CARD => {
                    let set = self.scope.expansion_id.clone();
                    let name = self.scope.expansion_name.clone();
                    (set.clone(), name.or(set))
                }
                Some(parent) => chosen(&chosens, parent)
                    .map(|chosen| (chosen.value.clone(), chosen.label.clone()))
                    .unzip(),
                None => (None, None),
            };
            let parent_value = parent.clone().filter(|_| kind.parent != Some(LANGUAGE));
            let mut params = Params::default();
            params.set("providerKey", provider);
            params.set("queryKind", kind.query);
            params.set("limit", &LISTED.to_string());
            for (name, value) in [
                ("profileKey", text(profile, "profileKey")),
                ("ingestionUnitKey", text(profile, "ingestionUnitKey")),
                ("languageCode", Some(language.as_str())),
                ("parentValue", parent_value.as_deref()),
            ] {
                if let Some(value) = value.filter(|value| !value.is_empty()) {
                    params.set(name, value);
                }
            }
            let query = params.query();
            Request {
                provider,
                profile,
                parent,
                parent_label,
                language: language.clone(),
                parent_value,
                query: format!("{ROUTE}?{query}&cacheOnly=true"),
                refresh: format!("{ROUTE}?{query}&forceRefresh=true"),
                kind,
            }
        };
        kinds.into_iter().filter(is_asked).map(request).collect()
    }
}

/// `addSelection`: the first that says something stays.
fn choose(chosens: &mut Chosens, scope: &str, value: Option<&str>, label: Option<&str>) {
    let value = js::trim(value.unwrap_or_default());
    if value.is_empty() || chosen(chosens, scope).is_some() {
        return;
    }
    let label = js::trim(label.unwrap_or_default());
    let label = if label.is_empty() { value } else { label };
    let label = if scope == LANGUAGE {
        language(value, label)
    } else {
        label
    };
    let chosen = Chosen {
        value: value.to_owned(),
        label: label.to_owned(),
    };
    chosens.push((scope.to_owned(), chosen));
}

/// `sourceOptionSelectedContextScopes`: the kinds a request names, and those above them.
fn above(kinds: &[Kind<'_>], scope: &Scope) -> Names {
    let mut named = Names::default();
    for kind in kinds {
        let is_named = match kind.scope {
            "product" => truthy(&scope.product_id).is_some(),
            LANGUAGE => truthy(&scope.language_code).is_some(),
            LINE => truthy(&scope.product_line_id)
                .or(truthy(&scope.product_line_name))
                .is_some(),
            "series" => truthy(&scope.series_id)
                .or(truthy(&scope.series_name))
                .is_some(),
            "expansion" | SET_NAME => truthy(&scope.expansion_id)
                .or(truthy(&scope.expansion_name))
                .is_some(),
            _ => false,
        };
        let mut next = is_named.then_some(kind.scope);
        while let Some(scope) = next.filter(|scope| !scope.is_empty() && !named.has(scope)) {
            named.add(scope);
            next = kinds
                .iter()
                .rfind(|kind| kind.scope == scope)
                .and_then(|kind| kind.parent);
        }
    }
    named
}

/// A list that is to be read for a page.
pub struct Wanted {
    key: String,
    /// How it is asked for, as the query of `GET /source-observations/integration-options`.
    pub query: String,
    pub kind: String,
}

/// `selectedProviderSourceOptionPages`: the lists the selection of an address is chosen from. A list
/// under a parent that is not chosen yet is not among them. None where the address asks for one of
/// them as the provider has it now.
pub fn wanted(input: &Input<'_>, context: &Context) -> Option<Vec<Wanted>> {
    let params = Params::of(input.url.query());
    let action = params.get("sourceOptionAction").unwrap_or_default();
    let is_new = action == "force-refresh";
    let of_kind = params.trimmed("sourceOptionQueryKind");
    let of_kind = of_kind.filter(|_| is_new || action == "reload");
    let asked = Asked::of(input, context, None);
    let mut wanted = Vec::new();
    for request in asked.requests(context, input.scopes) {
        let kind = request.kind.query;
        if of_kind.as_ref().is_some_and(|only| only != kind) || request.is_missing_parent() {
            continue;
        }
        let is_of_all = action == "force-refresh-all" && request.kind.scope != CARD;
        if is_of_all || (is_new && of_kind.is_some()) {
            return None;
        }
        let query = request.query.split_once('?').map_or("", |(_, query)| query);
        wanted.push(Wanted {
            key: request.key(),
            query: query.to_owned(),
            kind: kind.to_owned(),
        });
    }
    Some(wanted)
}

/// `buildCatalogPrimaryWorkbenchDeferredSourceOptions`: the `sourceOptions` of a page with what came
/// of the lists. `context` is what the page selects, whose own address is read here once more.
pub fn listed(
    input: &Input<'_>,
    context: &Context,
    lists: &[(Wanted, List)],
    now: &str,
) -> Result<Value, Unfit> {
    let url = input.url.join(&context.own_href()).map_err(|_| Unfit)?;
    let input = Input {
        url: &url,
        overview_failed: false,
        ..*input
    };
    let core = Core::of(&input).map_err(|_| Unfit)?;
    let generated_at = json!(text(input.overview, "generatedAt").unwrap_or(now));
    let active = core.selection.active;
    let blockers = &core.blockers;
    let options = told(
        &input,
        core.context(),
        active,
        blockers,
        &generated_at,
        lists,
    );
    Ok(options.told)
}

/// `buildCatalogPrimaryWorkbenchSourceOptions`. A list that is not among `lists` was not read.
pub(crate) fn told(
    input: &Input<'_>,
    context: &Context,
    active: Option<&Value>,
    blockers: &Names,
    generated_at: &Value,
    lists: &[(Wanted, List)],
) -> Options {
    let asked = Asked::of(input, context, active);
    let requests = asked.requests(context, input.scopes);
    let declared = Kind::all(asked.profile);
    let kinds: Vec<Value> = requests
        .iter()
        .map(|request| {
            let mut declared = declared.iter();
            let declared = declared.find(|kind| kind.query == request.kind.query);
            request.told(declared.unwrap_or(&request.kind))
        })
        .collect();
    let pages: Vec<Value> = requests
        .iter()
        .map(|request| {
            let key = request.key();
            let list = lists.iter().rfind(|(wanted, _)| wanted.key == key);
            page(request, list.map(|(_, list)| list), input.scopes)
        })
        .collect();

    // A list of cards does not count: nobody has to choose from it.
    let is_counted = |scope: &str| scope != CARD;
    let counted = pages.iter().filter(|page| is_counted(plain(page, "scope")));
    let counted: Vec<&Value> = counted.collect();
    let count = |is_one: &dyn Fn(&Value) -> bool| {
        let pages = counted.iter().filter(|page| is_one(page));
        pages.count()
    };
    let in_state = |state: &str| count(&|page| text(page, "state") == Some(state));
    let stale = in_state("stale");
    let loaded = in_state("cached") + stale;
    let unavailable = in_state("unavailable");
    let missing = in_state("not-requested");
    let degraded = count(&|page| is(page, "degraded"));
    let stop = blockers.iter().find(|blocker| is_stop_blocker(blocker));
    let status = if counted.is_empty() {
        "unavailable"
    } else if stop.is_some() {
        "blocked"
    } else if unavailable > 0 && loaded == 0 {
        "unavailable"
    } else if degraded > 0 {
        "degraded"
    } else {
        "ready"
    };
    let freshness = match status {
        "unavailable" | "blocked" => "unavailable",
        _ if stale > 0 => "stale",
        _ if unavailable + missing > 0 => "partial",
        _ => "fresh",
    };
    let refused = if !input.can_manage {
        Some("permission-denied")
    } else if asked.profile.is_none() {
        Some("missing-active-profile")
    } else if requests.is_empty() {
        Some("read-model-unavailable")
    } else {
        let mut of_pages = counted.iter().flat_map(|page| texts(page, "blockers"));
        stop.or_else(|| of_pages.find(|blocker| *blocker != STALE))
    };
    let refused: Names = refused.into_iter().collect();
    let open = if input.can_manage {
        "available"
    } else {
        "denied"
    };
    let mut refreshed = requests.iter();
    let refreshed = refreshed.find(|request| is_counted(request.kind.scope));
    let refresh_all = refreshed.filter(|_| refused.is_empty());
    let told = json!({
        "status": status,
        "freshness": freshness,
        "generatedAt": generated_at,
        "selectedProviderKey": context.provider_key,
        "selectedUnitKey": context.unit_key,
        "selectedProfile": pointer(asked.profile),
        "summary": {
            "declaredKinds": pages.len(),
            "loadedPages": loaded,
            "availableOptions": counted.iter().map(|page| list(page, "items").len()).sum::<usize>(),
            "stalePages": stale,
            "degradedPages": degraded,
            "unavailablePages": unavailable,
            "rolloutBlockedPages": 0,
            "blockedPages": count(&|page| text(page, "actionState") == Some("blocked")),
            "missingParentPages": missing,
            "hasMorePages": 0,
        },
        "optionKinds": kinds,
        "pages": pages,
        "guidedFields": fields(context, &kinds, &pages),
        "freeTextApplicable": !requests.iter().any(|request| field_of(request.kind.scope).is_some()),
        "contextSummary": summary(context),
        "refresh": {
            "state": action_state(&refused, open),
            "blockers": refused.clone().told(),
            "refreshAllHref": refresh_all.map(|request| &request.refresh),
            "cacheOnly": true,
            "forceRefreshSupported": true,
        },
    });
    Options { status, told }
}

fn field_of(scope: &str) -> Option<(&'static str, Option<&'static str>)> {
    let found = FIELDS.iter().find(|(known, ..)| *known == scope);
    found.map(|(_, name, label)| (*name, *label))
}

/// `buildCatalogPrimaryWorkbenchImportScopeControls`: the fields, each with what was chosen.
fn fields(context: &Context, kinds: &[Value], pages: &[Value]) -> Vec<Value> {
    let chosens = selected(context, kinds);
    let told = pages.iter().filter_map(|page| {
        let scope = plain(page, "scope");
        let (name, label_name) = field_of(scope)?;
        let kind = kinds.iter().rfind(|kind| kind["queryKind"] == page["queryKind"])?;
        let parent = &kind["parent"];
        let chosen = chosen(&chosens, scope);
        let value = chosen.map_or("", |chosen| &chosen.value);
        let label = chosen.map_or("", |chosen| &chosen.label);
        let of_parent = text(parent, "scope").and_then(|scope| self::chosen(&chosens, scope));
        let of_parent = of_parent.map_or("", |chosen| &chosen.value);
        let provider = plain(&page["request"], "providerKey");
        let items = list(page, "items").iter();
        let items = items.filter(|item| fits(provider, plain(item, "parentValue"), of_parent));
        let items: Vec<&Value> = items.collect();
        let mut options: Vec<Value> = items
            .iter()
            .map(|item| {
                json!({
                    "value": item["value"],
                    "label": item["label"],
                    "description": item["description"],
                    "parentValue": item["parentValue"],
                })
            })
            .collect();
        if !value.is_empty() && !options.iter().any(|option| option["value"] == value) {
            let own = json!({
                "value": value,
                "label": self::label(plain(page, "queryKind"), scope, value, value, &[]),
                "description": null,
                "parentValue": null,
            });
            options.insert(0, own);
        }
        // The provider's name of a set is told, unless it was named by its name alone.
        let is_by_key = name == "expansionId" && value != label;
        let selected_label = is_by_key
            .then(|| label_of(items.iter().copied(), value))
            .flatten()
            .or_else(|| (!label.is_empty()).then(|| label.to_owned()))
            .or_else(|| label_of(options.iter(), value))
            .unwrap_or_else(|| value.to_owned());
        let is_missing = is(parent, "missing");
        Some(json!({
            "queryKind": page["queryKind"],
            "scope": scope,
            "label": page["displayName"],
            "fieldName": name,
            "labelFieldName": label_name,
            "options": options,
            "selectedValue": value,
            "selectedLabel": selected_label,
            "parentMissing": is_missing,
            "parentScope": parent["scope"],
            "parentDiagnostic": if is_missing { parent["diagnosticText"].clone() } else { Value::Null },
        }))
    });
    told.collect()
}

/// What an option of this value is called, if anything.
fn label_of<'a>(mut options: impl Iterator<Item = &'a Value>, value: &str) -> Option<String> {
    let option = options.find(|option| text(option, "value") == Some(value))?;
    let label = plain(option, "label");
    (!label.is_empty()).then(|| label.to_owned())
}

/// `matchesParent`: whether an option is one of the chosen parent's, or of none.
fn fits(provider: &str, parent: &str, chosen: &str) -> bool {
    let comparable = |text: &str| {
        let text = js::trim(text);
        if provider == "tcgdex" {
            text.to_lowercase()
        } else {
            text.to_owned()
        }
    };
    parent.is_empty() || chosen.is_empty() || comparable(parent) == comparable(chosen)
}

/// `selectedScopeValues`
fn selected(context: &Context, kinds: &[Value]) -> Chosens {
    let scope = json!(Scope::of_context(context));
    let mut chosens = Chosens::new();
    for (kind, name, label) in FIELDS {
        let label = label.map_or("", |label| plain(&scope, label));
        let value = plain(&scope, name);
        let value = if value.is_empty() { label } else { value };
        if !value.is_empty() {
            let (value, label) = (value.to_owned(), label.to_owned());
            chosens.push((kind.to_owned(), Chosen { value, label }));
        }
    }
    let own: Vec<String> = chosens.iter().map(|(kind, _)| kind.clone()).collect();
    let parent_of = |scope: &str| {
        let kind = kinds
            .iter()
            .rfind(|kind| text(kind, "scope") == Some(scope))?;
        text(kind, "parentScope").filter(|parent| !parent.is_empty())
    };
    let is_above = |wanted: &str| {
        own.iter().any(|kind| {
            let mut seen = Names::default();
            let mut parent = parent_of(kind);
            while let Some(scope) = parent.filter(|scope| !seen.has(scope)) {
                if scope == wanted {
                    return true;
                }
                seen.add(scope);
                parent = parent_of(scope);
            }
            false
        })
    };
    for kind in kinds {
        let parent = &kind["parent"];
        let (scope, value) = (plain(parent, "scope"), plain(parent, "selectedValue"));
        if !scope.is_empty()
            && !value.is_empty()
            && chosen(&chosens, scope).is_none()
            && is_above(scope)
        {
            let of_parent = Chosen {
                value: value.to_owned(),
                label: String::new(),
            };
            chosens.push((scope.to_owned(), of_parent));
        }
    }
    chosens
}

/// `contextSummary`
fn summary(context: &Context) -> Option<String> {
    let scope = context.scope.clone().unwrap_or_default();
    let set = scope.expansion_id.or(scope.expansion_name);
    let levels = [
        scope.language_code,
        scope.product_line_id,
        scope.series_id,
        set,
        scope.product_id,
    ];
    let levels: Vec<&str> = levels.iter().filter_map(truthy).collect();
    let label = if levels.is_empty() {
        truthy(&context.import_scope)?.to_owned()
    } else {
        levels.join("/")
    };
    let version = truthy(&context.profile_version).map(|version| format!("profile {version}"));
    let parts = [
        truthy(&context.provider_key),
        truthy(&context.unit_key),
        Some(label.as_str()),
        version.as_deref(),
    ];
    Some(
        parts
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" \u{b7} "),
    )
}
