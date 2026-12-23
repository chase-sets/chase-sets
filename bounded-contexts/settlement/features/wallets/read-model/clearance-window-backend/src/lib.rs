//! Settlement's public clearance-policy read. The private query binds the
//! owner policy key. Hosting must still supply a Settlement-only read capability.

mod policy;

use std::future::Future;

use chase_sets_native_fresh_policy_window::{
    ACTIVE_ORDERED_SQL, ActivePolicyRow, FreshWindow, OrderedActiveDocuments, WindowError,
    resolve_fresh_window,
};
pub use policy::{ClearancePolicy, DecodeError, decode, number};
use serde_json::Value;

pub const POLICY_KEY: &str = "settlement.clearance-window";

/// Only this crate constructs the read; the adapter executes the statement with
/// exactly its one positional parameter, returning rows in PostgreSQL order.
pub struct ClearanceDocumentsRead {
    _fixed: (),
}

impl ClearanceDocumentsRead {
    pub fn sql(&self) -> &'static str {
        ACTIVE_ORDERED_SQL
    }

    pub fn policy_key(&self) -> &'static str {
        POLICY_KEY
    }
}

pub trait SettlementClearanceDocuments: Sync {
    type Error: Send;

    fn select(
        &self,
        read: ClearanceDocumentsRead,
    ) -> impl Future<Output = Result<Vec<ActivePolicyRow<Value>>, Self::Error>> + Send;
}

struct BoundDocuments<'a, S>(&'a S);

impl<S: SettlementClearanceDocuments> OrderedActiveDocuments for BoundDocuments<'_, S> {
    type Raw = Value;
    type Error = S::Error;

    async fn read_active(&self) -> Result<Vec<ActivePolicyRow<Value>>, S::Error> {
        self.0.select(ClearanceDocumentsRead { _fixed: () }).await
    }
}

pub async fn read_public_clearance_window<S: SettlementClearanceDocuments>(
    documents: &S,
    at: &str,
) -> Result<FreshWindow<ClearancePolicy>, WindowError<S::Error, DecodeError>> {
    resolve_fresh_window(
        &BoundDocuments(documents),
        at,
        ClearancePolicy::launch,
        decode,
    )
    .await
}
