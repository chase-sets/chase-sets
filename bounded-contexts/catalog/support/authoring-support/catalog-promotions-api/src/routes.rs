//! The routes themselves: who may call each, and the handler behind it.

use crate::{
    CATALOG, NAME, activation, admission, detach, evidence, options, preview, reapply,
    starts::{self, QUEUED, SYNCED},
};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Mount, Refusals, Rule, Waits,
};
use chase_sets_catalog_api::requests::{Asked, Stop, any};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::rollout::Controls;
use chase_sets_catalog_scope_sync_batch_runner::postgres::Settings;
use chase_sets_event_store::{self as store, Pool, room::changes_only_databases};
use http::Method;
use serde_json::Value;
use std::sync::Arc;

pub(crate) const DETACH: &str = "/api/catalog/items/{id}/detach-promotion-target-references";
const PREVIEW: &str = "/api/catalog/source-observations/bulk-promote/preview";
/// What leaves a promotion to the workers. The host answers it only where `is_open` says so.
pub const ADMITTED: &str = "/api/catalog/source-observations/bulk-promote/jobs";
/// The same for what was promoted before.
pub const REAPPLY: &str = "/api/catalog/source-observations/reapply";

/// What puts a profile version in force. The host answers it only where nothing stops that.
pub const ACTIVATED: &str =
    "/api/catalog/source-observations/provider-profiles/{providerKey}/{profileVersion}/activate";

/// What an operator checks of a deployment.
const EVIDENCE: &str =
    "/api/catalog/source-observations/integration-control-plane/rollout-evidence";

/// What a provider has that can be imported.
const OPTIONS: &str = "/api/catalog/source-observations/integration-options";

const fn post(path: &'static str) -> Rule {
    rule(Method::POST, path, "catalog.manage")
}

/// It waits for nothing: no event changes what the two reads tell.
const fn rule(method: Method, path: &'static str, permission: &'static str) -> Rule {
    Rule {
        method,
        path,
        access: Access::Permission(permission),
        refusals: Refusals {
            signed_out: Some("Authentication required."),
            forbidden: Some("Forbidden."),
        },
        waits: Waits::None,
    }
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            post(DETACH),
            post(PREVIEW),
            post(ADMITTED),
            post(REAPPLY),
            post(ACTIVATED),
            post(SYNCED),
            post(QUEUED),
            rule(Method::GET, EVIDENCE, "catalog.view"),
            rule(Method::GET, OPTIONS, "catalog.view"),
        ],
        relayed: &[],
        projections: &[],
    },
    reads: &[CATALOG],
    settings: &evidence::SETTINGS,
    answers: |hosted| {
        Arc::new(Routes {
            catalog: hosted.database(CATALOG),
            evidence: evidence::of(hosted),
            controls: evidence::controls(hosted),
            imports: evidence::imports(hosted),
        })
    },
};

struct Routes {
    catalog: Pool,
    /// As the settings were when the process began.
    evidence: Option<Value>,
    controls: Option<Controls>,
    /// None where they do not let the worker of the batches start either.
    imports: Option<Settings>,
}

impl Answers for Routes {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move {
            let answer = match rule.path {
                DETACH => self.detach(call).await,
                PREVIEW => self.preview(call).await,
                REAPPLY => self.reapply(call).await,
                ACTIVATED => self.activate(call).await,
                SYNCED | QUEUED => self.start(rule.path == SYNCED, call).await,
                EVIDENCE => evidence::answer(self.evidence.as_ref()).map_err(Stop::Failed),
                OPTIONS => {
                    let controls = self.controls.as_ref();
                    let answer = options::answer(&self.catalog, controls, &call.query).await;
                    answer.map_err(Stop::Failed)
                }
                _ => self.admit(call).await,
            };
            match answer {
                Ok(answer) | Err(Stop::Told(answer)) => Ok(answer),
                Err(Stop::Failed(failed)) => Err(failed),
            }
        })
    }
}

impl Routes {
    async fn detach(&self, call: Call) -> Result<Answer, Stop> {
        let caller = call.signed_in()?.clone();
        let context = store::Context {
            tenant_id: caller.tenant_id,
            performed_by_user_id: caller.user_id,
            for_account_id: caller.account_id,
            trace: call.trace.clone(),
        };
        let asked = detach::Asked::read(call.params.get("id"), call.body).await?;
        changes_only_databases();
        let (answer, stored) = detach::carry_out(&self.catalog, &context, &asked).await?;
        call.commits.record(CATALOG, &stored);
        Ok(Answer::ok(answer))
    }

    async fn preview(&self, call: Call) -> Result<Answer, Stop> {
        let sent = any(call.body).await?.unwrap_or_default();
        changes_only_databases();
        Ok(Answer::ok(preview::told(&self.catalog, &sent).await?))
    }

    async fn admit(&self, call: Call) -> Result<Answer, Stop> {
        let caller = call.signed_in()?.clone();
        let sent = any(call.body).await?.unwrap_or_default();
        changes_only_databases();
        admission::answer(&self.catalog, &caller, call.trace.as_ref(), &sent).await
    }

    /// It has no use for a body.
    async fn activate(&self, call: Call) -> Result<Answer, Stop> {
        let caller = call.signed_in()?.clone();
        changes_only_databases();
        activation::answer(&self.catalog, &caller, &call.params, &call.query).await
    }

    /// The sync of a scope, or one job by itself.
    async fn start(&self, is_sync: bool, call: Call) -> Result<Answer, Stop> {
        let caller = call.signed_in()?.clone();
        let sent = any(call.body).await?.unwrap_or_default();
        changes_only_databases();
        let Some(settings) = &self.imports else {
            return Ok(Answer::relayed());
        };
        let of = Asked {
            db: &self.catalog,
            caller: &caller,
            trace: call.trace.as_ref(),
        };
        if is_sync {
            starts::sync(&of, settings, &sent).await
        } else {
            starts::queue(&of, &sent).await
        }
    }

    async fn reapply(&self, call: Call) -> Result<Answer, Stop> {
        let caller = call.signed_in()?.clone();
        let sent = any(call.body).await?;
        changes_only_databases();
        let of = Asked {
            db: &self.catalog,
            caller: &caller,
            trace: call.trace.as_ref(),
        };
        reapply::answer(&of, sent).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_catalog_bulk_review_jobs_runner::promotion::rollout;

    #[test]
    fn only_who_may_change_the_catalog_asks_for_a_change() {
        for rule in CONTEXT.mount.rules {
            let needed = match rule.path {
                EVIDENCE | OPTIONS => "catalog.view",
                _ => "catalog.manage",
            };
            assert_eq!(rule.access, Access::Permission(needed));
        }
    }

    #[test]
    fn the_host_is_asked_for_every_setting_that_is_shown() {
        let names = CONTEXT.settings.iter().map(|setting| setting.name);
        assert_eq!(names.collect::<Vec<_>>(), rollout::EVIDENCE_SETTINGS);
    }
}
