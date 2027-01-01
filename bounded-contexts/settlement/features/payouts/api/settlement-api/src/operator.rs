//! Who changes wallets and what waits for them.

use crate::{memberships, wallet};
use chase_sets_api_mounts::{Call, Caller, Commits, Failed};
use chase_sets_event_store::{Pool, Trace};
use chase_sets_policy_documents::Maker;
use chase_sets_settlement_fulfillment_source_runner::wallet::Wallet;
use serde_json::{Map, Value, json};

/// An operator at work.
pub struct Operator {
    /// Each statement has a connection for itself alone.
    pub db: Pool,
    /// Knows which accounts are theirs.
    pub identity: Pool,
    pub user: String,
    /// The account they are signed in to.
    pub account: String,
    /// Stores what they do in their own name, and for that account.
    pub maker: Maker,
    /// The same as a job keeps it, for the events its worker appends.
    pub context: Value,
}

/// An `EventStoreContext`.
fn context(caller: &Caller, trace: Option<&Trace>) -> Value {
    let trace = trace.into_iter().flat_map(|trace| {
        [
            ("traceId", Some(&trace.trace_id)),
            ("spanId", trace.span_id.as_ref()),
            ("parentSpanId", trace.parent_span_id.as_ref()),
            ("traceState", trace.trace_state.as_ref()),
        ]
    });
    let trace: Map<String, Value> = trace
        .filter_map(|(name, value)| Some((name.to_owned(), value?.as_str().into())))
        .collect();
    json!({
        "tenantId": caller.tenant_id,
        "audit": {
            "performedByUserId": caller.user_id,
            "forAccountId": caller.account_id,
        },
        "trace": trace,
    })
}

impl Operator {
    pub fn of(call: &Call, db: Pool, identity: Pool) -> Result<Self, Failed> {
        let caller = call.signed_in()?;
        let (trace, commits) = (call.trace.clone(), call.commits.clone());
        Ok(Self::new(caller, trace, commits, db, identity))
    }

    /// One whose agent acts for them. As in `createActorEventStoreContext`, what it stores has no trace, and it is
    /// told of no commit.
    pub fn through_an_agent(caller: &Caller, db: Pool, identity: Pool) -> Self {
        Self::new(caller, None, Commits::default(), db, identity)
    }

    fn new(
        caller: &Caller,
        trace: Option<Trace>,
        commits: Commits,
        db: Pool,
        identity: Pool,
    ) -> Self {
        Self {
            db,
            identity,
            user: caller.user_id.clone(),
            account: caller.account_id.clone(),
            context: context(caller, trace.as_ref()),
            maker: Maker::new(caller, trace, commits),
        }
    }

    /// Every account they belong to, or none while that cannot be told.
    pub async fn accounts(&self) -> Option<Vec<String>> {
        memberships::of(&self.identity, &self.user, Some(&self.account)).await
    }

    /// A wallet as its own stream has it, with the version of its last event.
    pub async fn wallet(&self, account: &str) -> Result<(Wallet, i64), Failed> {
        let mut session = self.db.session().await?;
        Ok(wallet::folded(&mut session, account).await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_job_keeps_who_asked_and_what_is_known_of_the_trace() {
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: Vec::new(),
        };
        let audit = json!({ "performedByUserId": "usr_1", "forAccountId": "acc_1" });
        let whole = |trace| json!({ "tenantId": "tnt_1", "audit": audit, "trace": trace });
        assert_eq!(context(&caller, None), whole(json!({})));
        let trace = Trace {
            trace_id: "1".into(),
            span_id: Some("2".into()),
            ..Trace::default()
        };
        let told = whole(json!({ "traceId": "1", "spanId": "2" }));
        assert_eq!(context(&caller, Some(&trace)), told);
    }
}
