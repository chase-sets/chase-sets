//! The routes themselves: who may call each, and the handler behind it.

use crate::{
    CATALOG, NAME, ledger, overview, queue,
    scrydex::Scrydex,
    units,
    usage::Account,
    workbench::{self, SOURCE_OPTIONS, SURFACE},
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Call, Context, Failed, Hosted, Mount, Refusals,
    Relayed, Rule, Setting, Waits,
};
use chase_sets_catalog_api::{PROJECTIONS, SEND_WINDOW, dates, requests::ATTENTION_QUEUE};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::rollout::{Controls, EVIDENCE_SETTINGS};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::{js, time};
use http::Method;
use serde_json::Value;
use std::sync::Arc;

const READINESS: &str = "/api/catalog/source-observations/integration-control-plane/readiness";
const OVERVIEW: &str = "/api/catalog/source-observations/integration-control-plane/overview";

const KEY: &str = "SCRYDEX_API_KEY";
const TEAM: &str = "SCRYDEX_TEAM_ID";
/// A plain HTTP address on this machine that is asked instead of Scrydex, for a test.
const STAND_IN: &str = "NATIVE_SCRYDEX_ACCOUNT_BASE_URL";
const OWN: [&str; 4] = [KEY, TEAM, STAND_IN, SEND_WINDOW];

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
    Rule {
        method: Method::GET,
        path,
        access: Access::Permission("catalog.view"),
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
        ],
        relayed: &[
            // The Catalog's other context answers it.
            of_the_typescript("/api/catalog/source-observations/workbench-surfaces/evidence"),
        ],
        projections: PROJECTIONS,
    },
    reads: &[CATALOG],
    settings: &SETTINGS,
    answers: |hosted| Arc::new(Routes(Asking::of(hosted))),
};

/// None where the TypeScript API answers.
struct Routes(Option<Asking>);

/// What a process needs to ask Scrydex for the Catalog.
pub struct Asking {
    pub catalog: Pool,
    /// Whose counts of a provider's sets are read.
    pub environment: String,
    pub controls: Controls,
    /// When the settings were read.
    since: String,
    pub account: Arc<Account>,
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
        let catalog = hosted.database(CATALOG);
        Some(Self {
            controls: Controls::read(|name| hosted.setting(name).map(str::to_owned)).ok()?,
            since: time::iso(dates::now())?,
            account: Arc::new(Account::new(scrydex, slot, catalog.clone())),
            catalog,
            environment,
        })
    }

    /// The whole document.
    pub async fn readiness(&self) -> Result<Value, Failed> {
        let versions = units::versions(&self.catalog).await?;
        units::check(&versions)?;
        let usage = self.account.usage().await?;
        units::told(&versions, &self.controls, &usage, (&self.since, &now()?))
    }
}

pub fn now() -> Result<String, Failed> {
    time::iso(dates::now()).ok_or_else(|| Failed("no time".into()))
}

impl Answers for Routes {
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
            let Some(asking) = &self.0 else {
                return Ok(Answer::relayed());
            };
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
                _ => Err(Failed("no handler for this route".into())),
            }
        })
    }
}
