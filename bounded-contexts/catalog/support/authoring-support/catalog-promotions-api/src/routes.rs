//! The routes themselves: who may call each, and the handler behind it.

use crate::{CATALOG, NAME, detach};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Mount, Refusals, Rule, Waits,
};
use chase_sets_catalog_api::requests::Stop;
use chase_sets_event_store::{self as store, Pool, room::changes_only_databases};
use http::Method;
use std::sync::Arc;

const DETACH: &str = "/api/catalog/items/{id}/detach-promotion-target-references";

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
        rules: &[post(DETACH)],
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
    fn answer(self: Arc<Self>, _rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move {
            match self.detach(call).await {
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
