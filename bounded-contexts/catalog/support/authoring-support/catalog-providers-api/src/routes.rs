//! The routes themselves: who may call each, and the handler behind it.

use crate::{
    CATALOG, NAME, batches, confirm, counts, ledger, overview, queue, refresh,
    scrydex::Scrydex,
    sets, units,
    usage::Account,
    workbench::{self, IMPORT_PREVIEW, SOURCE_OPTIONS, SURFACE},
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Refusals,
    Relayed, Rule, Setting, Waits,
    sites::{Sites, TRUSTS_PROXY},
};
use chase_sets_catalog_api::{
    PROJECTIONS, SEND_WINDOW, dates,
    requests::{ATTENTION_QUEUE, Stop, any},
};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::rollout::{Controls, EVIDENCE_SETTINGS};
use chase_sets_catalog_provider_scope_refresh_runner::{http::Providers, postgres::Settings};
use chase_sets_event_store::{Pool, room::changes_only_databases};
use chase_sets_projection_runner::{js, time};
use http::Method;
use serde_json::Value;
use std::sync::Arc;

const READINESS: &str = "/api/catalog/source-observations/integration-control-plane/readiness";
pub const PREVIEW: &str = "/api/catalog/scope-sync-batches/preview";
pub const CONFIRM: &str = "/api/catalog/scope-sync-batches/confirm";
const QUOTE: &str = "/api/catalog/scope-sync-batches/counts/quote";
const QUOTED: &str = "/api/catalog/scope-sync-batches/counts/quote/{quoteId}";
const ACQUIRE: &str = "/api/catalog/scope-sync-batches/counts/acquire";
pub const CREATE: &str =
    "/api/catalog/provider-scope-discovery/canonical-scope-record-proposals/create";
pub const REFRESH: &str =
    "/api/catalog/provider-scope-discovery/refresh-schedule/{providerKey}/run";
const OVERVIEW: &str = "/api/catalog/source-observations/integration-control-plane/overview";

/// What is told of counts, which nobody in between keeps.
const COUNTS: [&str; 3] = [QUOTE, QUOTED, ACQUIRE];
const UNKEPT: &[(&str, &str)] = &[("cache-control", "no-store")];

const KEY: &str = "SCRYDEX_API_KEY";
const TEAM: &str = "SCRYDEX_TEAM_ID";
/// A plain HTTP address on this machine that is asked instead of Scrydex, for a test.
const STAND_IN: &str = "NATIVE_SCRYDEX_ACCOUNT_BASE_URL";
/// The same in front of the providers that cost nothing. It answers for `https://host/path` at
/// `<address>/host/path`.
const PROVIDERS_STAND_IN: &str = "NATIVE_CATALOG_PROVIDERS_BASE_URL";
const OWN: [&str; 6] = [
    KEY,
    TEAM,
    STAND_IN,
    PROVIDERS_STAND_IN,
    SEND_WINDOW,
    TRUSTS_PROXY.name,
];

/// Each may be missing, which has a meaning of its own.
const SETTINGS: [Setting; EVIDENCE_SETTINGS.len() + OWN.len()] = {
    let mut settings = [Setting {
        name: "",
        is_needed: false,
    }; EVIDENCE_SETTINGS.len() + OWN.len()];
    let mut at = 0;
    while at < settings.len() {
        settings[at].name = if at < EVIDENCE_SETTINGS.len() {
            EVIDENCE_SETTINGS[at]
        } else {
            OWN[at - EVIDENCE_SETTINGS.len()]
        };
        at += 1;
    }
    settings
};

const fn of_an_operator(path: &'static str, waits: Waits) -> Rule {
    rule(Method::GET, path, "catalog.view", waits)
}

const fn rule(method: Method, path: &'static str, permission: &'static str, waits: Waits) -> Rule {
    Rule {
        method,
        path,
        access: Access::Permission(permission),
        refusals: Refusals {
            signed_out: Some("Authentication required."),
            forbidden: Some("Forbidden."),
        },
        waits,
    }
}

const fn of_the_typescript(path: &'static str) -> Relayed {
    Relayed {
        method: Method::GET,
        path,
        asked: None,
    }
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            // No event changes what these two tell.
            of_an_operator(READINESS, Waits::None),
            of_an_operator(OVERVIEW, Waits::None),
            of_an_operator(ATTENTION_QUEUE, Waits::All),
            of_an_operator(SURFACE, Waits::All),
            of_an_operator(SOURCE_OPTIONS, Waits::All),
            of_an_operator(IMPORT_PREVIEW, Waits::All),
            rule(Method::POST, PREVIEW, "catalog.manage", Waits::None),
            rule(Method::POST, CONFIRM, "catalog.manage", Waits::None),
            rule(Method::POST, QUOTE, "catalog.manage", Waits::None),
            rule(Method::POST, ACQUIRE, "catalog.manage", Waits::None),
            rule(Method::POST, CREATE, "catalog.manage", Waits::None),
            rule(Method::POST, REFRESH, "catalog.manage", Waits::None),
            of_an_operator(QUOTED, Waits::All),
        ],
        relayed: &[
            // The Catalog's other context answers it.
            of_the_typescript("/api/catalog/source-observations/workbench-surfaces/evidence"),
        ],
        projections: PROJECTIONS,
    },
    reads: &[CATALOG],
    settings: &SETTINGS,
    answers: |hosted| Arc::new(Routes(asking(hosted))),
};

/// One for the routes and for agents, who share the check of Scrydex's account. None where the TypeScript
/// API answers.
pub fn asking(hosted: &Hosted) -> Arc<Option<Asking>> {
    hosted.shared(|| Asking::of(hosted))
}

struct Routes(Arc<Option<Asking>>);

/// What a process needs to ask providers for the Catalog.
pub struct Asking {
    pub catalog: Pool,
    /// Whose counts of a provider's sets are read.
    pub environment: String,
    pub controls: Controls,
    /// When the settings were read.
    since: String,
    pub account: Arc<Account>,
    pub tcgdex: Providers,
    /// How the providers that cost nothing are asked what they list.
    pub discovery: Arc<Settings>,
    sites: Sites,
}

impl Asking {
    /// None without a key and a team, with a setting that cannot be read, where a check may not be kept,
    /// and where a request to a provider needs a permit.
    fn of(hosted: &Hosted) -> Option<Self> {
        let set = |name: &str| {
            let value = js::trim(hosted.setting(name)?);
            (!value.is_empty()).then(|| value.to_owned())
        };
        if set(SEND_WINDOW).is_some_and(|value| value != "false") {
            return None;
        }
        let environment = set("DEPLOYMENT_ENVIRONMENT").or_else(|| set("NODE_ENV"))?;
        let slot = ledger::slot(&environment)?;
        let scrydex = Scrydex::new(&set(KEY)?, &set(TEAM)?, set(STAND_IN).as_deref())?;
        let stand_in = set(PROVIDERS_STAND_IN);
        let tcgdex = Providers::below(sets::HOST, stand_in.as_deref())?;
        let variable = |name: &str| hosted.setting(name).map(str::to_owned);
        let discovery = Settings::read(variable, stand_in.as_deref()).ok()?;
        let discovery = discovery.with_lists_of(refresh::LONGEST_LIST);
        let catalog = hosted.database(CATALOG);
        Some(Self {
            controls: Controls::read(|name| hosted.setting(name).map(str::to_owned)).ok()?,
            since: time::iso(dates::now())?,
            account: Arc::new(Account::new(scrydex, slot, catalog.clone())),
            catalog,
            environment,
            tcgdex,
            discovery: Arc::new(discovery),
            sites: Sites::of(hosted),
        })
    }

    /// The whole document.
    pub async fn readiness(&self) -> Result<Value, Failed> {
        let versions = units::versions(&self.catalog).await?;
        units::check(&versions)?;
        let usage = self.account.usage().await?;
        units::told(&versions, &self.controls, &usage, (&self.since, &now()?))
    }

    /// What is asked of the counts of sets, by an administrator of the platform and from its own pages.
    async fn counts(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Failed> {
        if !counts::is_admitted(&rule.method, &call, acting.as_ref(), self.sites) {
            return Ok(counts::forbidden());
        }
        let caller = call.signed_in()?.clone();
        let answer = if rule.path == QUOTED {
            counts::quoted(self, &caller, call.params.get("quoteId"), &call.query).await
        } else {
            match any(call.body).await {
                Ok(sent) => {
                    let sent = sent.unwrap_or_default();
                    if rule.path == ACQUIRE {
                        counts::acquired(self, &caller, &sent).await
                    } else {
                        counts::quote(self, &caller, &sent).await
                    }
                }
                Err(stop) => Err(stop),
            }
        };
        told(answer)
    }
}

/// The answer to a request, whatever it came to.
fn told(answer: Result<Answer, Stop>) -> Result<Answer, Failed> {
    match answer {
        Ok(answer) | Err(Stop::Told(answer)) => Ok(answer),
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

pub fn now() -> Result<String, Failed> {
    time::iso(dates::now()).ok_or_else(|| Failed("no time".into()))
}

impl Answers for Routes {
    /// Scrydex is asked for one set after the other, and each may take a second or more. Sets are made one
    /// after the other as well, once TCGdex was asked about them. A provider's lists take as long as it likes.
    fn is_slow(&self, rule: &Rule) -> bool {
        [ACQUIRE, CREATE, REFRESH].contains(&rule.path)
    }

    fn always(&self, rule: &Rule) -> &'static [(&'static str, &'static str)] {
        if COUNTS.contains(&rule.path) {
            UNKEPT
        } else {
            &[]
        }
    }

    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        self.answer_acting(rule, call, None)
    }

    fn answer_acting(
        self: Arc<Self>,
        rule: &'static Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Answering {
        Box::pin(async move {
            let Some(asking) = &*self.0 else {
                if rule.method == Method::POST {
                    // Nothing is changed here, and what was sent goes along.
                    changes_only_databases();
                    if let Err(answer) = call.body.read().await {
                        return Ok(answer);
                    }
                }
                return Ok(Answer::relayed());
            };
            if COUNTS.contains(&rule.path) {
                return asking.counts(rule, call, acting).await;
            }
            match (rule.path, &call.caller) {
                (READINESS, _) => asking.readiness().await.map(Answer::ok),
                (OVERVIEW, Some(caller)) => overview::told(asking, caller, &call.query).await,
                (ATTENTION_QUEUE, Some(caller)) => queue::told(asking, caller, &call.query).await,
                (SURFACE, Some(caller)) => {
                    let acting = acting.as_ref();
                    workbench::told(asking, caller, acting, &call.params, &call.query).await
                }
                (SOURCE_OPTIONS, Some(caller)) => {
                    workbench::source_options(asking, caller, &call.query).await
                }
                (IMPORT_PREVIEW, Some(caller)) => {
                    workbench::import_preview(asking, caller, &call.query).await
                }
                (CREATE, Some(caller)) => {
                    let trace = call.trace.as_ref();
                    let answer = match any(call.body).await {
                        Ok(sent) => {
                            let sent = sent.unwrap_or_default();
                            sets::create(asking, caller, trace, &call.commits, &sent).await
                        }
                        Err(stop) => Err(stop),
                    };
                    told(answer)
                }
                (REFRESH, Some(caller)) => {
                    let named = call.params.get("providerKey");
                    let Some(provider) = refresh::free(named) else {
                        changes_only_databases();
                        if let Err(answer) = call.body.read().await {
                            return Ok(answer);
                        }
                        return Ok(Answer::relayed());
                    };
                    let trace = call.trace.as_ref();
                    refresh::run(asking, caller, trace, &call.commits, provider).await
                }
                (PREVIEW | CONFIRM, Some(caller)) => {
                    let trace = call.trace.as_ref();
                    let answer = match any(call.body).await {
                        Ok(sent) if rule.path == PREVIEW => {
                            batches::preview(asking, &sent.unwrap_or_default()).await
                        }
                        Ok(sent) => {
                            confirm::confirm(asking, caller, trace, &sent.unwrap_or_default()).await
                        }
                        Err(stop) => Err(stop),
                    };
                    told(answer)
                }
                _ => Err(Failed("no handler for this route".into())),
            }
        })
    }
}
