//! Commercial Terms' fee policies: what each says at launch, how a stored value is read, and the fresh
//! owner windows of the published ones. Does not calculate a quote or charge.

mod policy;

use chase_sets_native_fresh_policy_window::{
    ACTIVE_ORDERED_SQL, ActivePolicyRow, FreshWindow, OrderedActiveDocuments, WindowError,
    resolve_fresh_window,
};
pub use policy::{DecodeError, Policy};
use serde_json::Value;
use std::future::Future;

pub struct FeePolicyRead(Policy);

impl FeePolicyRead {
    pub fn statement(&self) -> &'static str {
        ACTIVE_ORDERED_SQL
    }

    pub fn policy_key(&self) -> &'static str {
        self.0.key()
    }
}

pub trait CommercialTermsFeeDocuments: Sync {
    type Error: Send;

    /// Execute exactly this statement with its fixed key on the Commercial Terms owner
    /// pool and return the rows in database order.
    fn select(
        &self,
        read: FeePolicyRead,
    ) -> impl Future<Output = Result<Vec<ActivePolicyRow<Value>>, Self::Error>> + Send;
}

struct Bound<'a, S>(&'a S, Policy);

impl<S: CommercialTermsFeeDocuments> OrderedActiveDocuments for Bound<'_, S> {
    type Raw = Value;
    type Error = S::Error;

    async fn read_active(&self) -> Result<Vec<ActivePolicyRow<Value>>, S::Error> {
        self.0.select(FeePolicyRead(self.1)).await
    }
}

pub async fn read<S: CommercialTermsFeeDocuments>(
    source: &S,
    policy: Policy,
    at: &str,
) -> Result<FreshWindow<Value>, WindowError<S::Error, DecodeError>> {
    resolve_fresh_window(
        &Bound(source, policy),
        at,
        || policy.launch(),
        |raw| policy.decode(raw),
    )
    .await
}
