//! Who changes wallets and what waits for them, and how such a change is stored. Each statement has a connection
//! for itself alone.

use crate::{NAME, wallet};
use chase_sets_api_mounts::{Call, Commits, Failed};
use chase_sets_event_store::{Append, Context, Expected, NewEvent, Pool, StoreError, append_all};
use chase_sets_settlement_fulfillment_source_runner::wallet::Wallet;

/// An operator at work.
pub struct Operator {
    pub db: Pool,
    /// Who the operator is, and the account they are signed in to.
    context: Context,
    commits: Commits,
}

impl Operator {
    pub fn of(call: &Call, db: Pool) -> Result<Self, Failed> {
        let caller = call.signed_in()?;
        let context = Context {
            tenant_id: caller.tenant_id.clone(),
            performed_by_user_id: caller.user_id.clone(),
            for_account_id: caller.account_id.clone(),
            trace: call.trace.clone(),
        };
        Ok(Self {
            db,
            context,
            commits: call.commits.clone(),
        })
    }

    pub fn user(&self) -> &str {
        &self.context.performed_by_user_id
    }

    /// A wallet as its own stream has it, with the version of its last event.
    pub async fn wallet(&self, account: &str) -> Result<(Wallet, i64), Failed> {
        let mut session = self.db.session().await?;
        Ok(wallet::folded(&mut session, account).await?)
    }

    /// Whether the events are stored. They are not where another writer was first.
    pub async fn append(
        &self,
        stream: &str,
        version: i64,
        events: &[NewEvent],
    ) -> Result<bool, Failed> {
        let append = Append {
            stream,
            expected: Expected::Version(version),
            context: &self.context,
            events,
        };
        let mut session = self.db.session().await?;
        match append_all(&mut session, &[append]).await {
            Ok(stored) => {
                stored
                    .iter()
                    .for_each(|stored| self.commits.record(NAME, stored));
                Ok(true)
            }
            Err(StoreError::Conflict) => Ok(false),
            Err(error) => Err(error.into()),
        }
    }
}
