//! Creates the records of many proposed sets, once TCGdex has said what their proposals lack. The
//! Catalog's own crate does the rest, and its `creating.rs` says how.

use crate::{
    CATALOG,
    routes::{needs_permits, set},
    tcgdex::{self, Tcgdex},
};
use chase_sets_api_mounts::{Answer, Call, Commits, Hosted};
use chase_sets_catalog_api::{
    creating::{self, Creating, Item, LIMIT, unclear},
    requests::{Stop, any},
};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::rollout::Controls;
use chase_sets_event_store::{Context, Pool, room::changes_only_databases};
use serde_json::Value;
use std::time::Instant;

/// A plain HTTP address on this machine that is asked instead of TCGdex, for a test.
pub const STAND_IN: &str = "NATIVE_TCGDEX_API_BASE_URL";

/// What a process needs for it.
pub struct Desk {
    pub catalog: Pool,
    pub controls: Controls,
    pub tcgdex: Tcgdex,
}

impl Desk {
    /// None with a setting that cannot be read, and where a request to a provider needs a permit.
    pub fn of(hosted: &Hosted) -> Option<Self> {
        let setting = |name: &str| hosted.setting(name).map(str::to_owned);
        if needs_permits(setting) {
            return None;
        }
        Some(Self {
            controls: Controls::read(setting).ok()?,
            tcgdex: Tcgdex::new(set(setting, STAND_IN).as_deref())?,
            catalog: hosted.database(CATALOG),
        })
    }

    /// TCGdex is asked before the lease is taken, so that nobody else waits for it.
    pub async fn create(
        &self,
        context: Context,
        commits: &Commits,
        items: &[Item],
    ) -> Result<Value, Stop> {
        let since = Instant::now();
        let proposals = creating::proposals(&self.catalog, items).await?;
        let said = tcgdex::ask(self, &proposals, since + tcgdex::LIMIT).await;
        let creating = Creating {
            db: &self.catalog,
            context,
            commits,
        };
        creating.all(items, &proposals, &said, since + LIMIT).await
    }
}

/// The route.
pub async fn asked(desk: &Desk, call: Call) -> Result<Answer, Stop> {
    // TCGdex is only read from, so another host may ask it again.
    changes_only_databases();
    let caller = call.signed_in()?;
    let context = Context {
        tenant_id: caller.tenant_id.clone(),
        performed_by_user_id: caller.user_id.clone(),
        for_account_id: caller.account_id.clone(),
        trace: call.trace.clone(),
    };
    let sent = any(call.body).await?.unwrap_or_default();
    let items = Item::sent(&sent).ok_or_else(|| Stop::Told(unclear()))?;
    let created = desk.create(context, &call.commits, &items).await?;
    Ok(Answer::ok(created))
}
