//! Who changes wallets and what waits for them.

use crate::wallet;
use chase_sets_api_mounts::{Call, Failed};
use chase_sets_event_store::Pool;
use chase_sets_policy_documents::Maker;
use chase_sets_settlement_fulfillment_source_runner::wallet::Wallet;

/// An operator at work.
pub struct Operator {
    /// Each statement has a connection for itself alone.
    pub db: Pool,
    pub user: String,
    /// Stores what they do in their own name, and for the account they are signed in to.
    pub maker: Maker,
}

impl Operator {
    pub fn of(call: &Call, db: Pool) -> Result<Self, Failed> {
        let caller = call.signed_in()?;
        Ok(Self {
            db,
            user: caller.user_id.clone(),
            maker: Maker::new(caller, call.trace.clone(), call.commits.clone()),
        })
    }

    /// A wallet as its own stream has it, with the version of its last event.
    pub async fn wallet(&self, account: &str) -> Result<(Wallet, i64), Failed> {
        let mut session = self.db.session().await?;
        Ok(wallet::folded(&mut session, account).await?)
    }
}
