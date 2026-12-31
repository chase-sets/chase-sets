//! The routes themselves: who may call each, and the handler behind it.

use crate::{CATALOG, NAME, admission, detach, preview, reapply};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Mount, Refusals, Rule, Waits,
};
use chase_sets_catalog_api::requests::{Asked, Stop, any};
use chase_sets_event_store::{self as store, Pool, room::changes_only_databases};
use http::Method;
use std::sync::Arc;

const DETACH: &str = "/api/catalog/items/{id}/detach-promotion-target-references";
const PREVIEW: &str = "/api/catalog/source-observations/bulk-promote/preview";
/// What leaves a promotion to the workers. The host answers it only where `is_open` says so.
pub const ADMITTED: &str = "/api/catalog/source-observations/bulk-promote/jobs";
/// The same for what was promoted before.
pub const REAPPLY: &str = "/api/catalog/source-observations/reapply";

const fn post(path: &'static str) -> Rule {
    Rule {
        method: Method::POST,
        path,
        access: Access::Permission("catalog.manage"),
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
        rules: &[post(DETACH), post(PREVIEW), post(ADMITTED), post(REAPPLY)],
        relayed: &[],
        projections: &[],
    },
    reads: &[CATALOG],
    settings: &[],
    answers: |hosted| {
        Arc::new(Routes {
            catalog: hosted.database(CATALOG),
        })
    },
};

struct Routes {
    catalog: Pool,
}

impl Answers for Routes {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move {
            let answer = match rule.path {
                DETACH => self.detach(call).await,
                PREVIEW => self.preview(call).await,
                REAPPLY => self.reapply(call).await,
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

    #[test]
    fn only_who_may_change_the_catalog_takes_keys_from_an_item() {
        for rule in CONTEXT.mount.rules {
            assert_eq!(rule.access, Access::Permission("catalog.manage"));
        }
    }
}
