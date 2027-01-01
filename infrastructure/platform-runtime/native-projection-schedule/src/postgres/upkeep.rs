//! The upkeep of the tables that every context's projections share, and other reads beside the schedule:
//! on a connection of its own, which ends with it.
use super::{Address, Pooled, STEP_LIMIT, begin, is_plain};
use crate::Failure;
use tokio_postgres::{
    Row,
    types::{ToSql, Type},
};

/// How many are deleted in one transaction. A projection's own writes wait for none of them.
const BATCH: u64 = 10_000;

/// What was applied so long before the checkpoint that no repeated pass asks for it.
const COMPACT: &str = "DELETE FROM event_subscription_applications
WHERE (projection_key, event_id) IN (
  SELECT projection_key, event_id FROM event_subscription_applications
  WHERE projection_key = $1 AND status = 'applied' AND global_position <= (
    SELECT last_global_position - 10000 FROM event_subscription_checkpoints
    WHERE checkpoint_key = $1 AND last_global_position > 10000
  )
  LIMIT 10000
)";

/// A group's earlier rows may be read only for some time after it has moved to new ones.
const FORGET: &str = "UPDATE event_projection_group_generations
SET previous_generation = NULL,
    previous_generation_retain_until = NULL,
    updated_at = now()
WHERE previous_generation_retain_until IS NOT NULL
  AND previous_generation_retain_until <= now()";

/// One context's tables.
pub struct Upkeep<'a> {
    pooled: Pooled<'a>,
}

impl<'a> Upkeep<'a> {
    /// None when the schema cannot be written into a statement.
    pub fn new(address: Address<'a>) -> Option<Self> {
        is_plain(address.schema).then(|| Self {
            pooled: Pooled::new(address),
        })
    }

    /// Deletes what these checkpoints no longer need of the events they have applied. Each batch
    /// stays deleted, whatever comes of the next.
    pub async fn compact(&self, checkpoints: &[&str]) -> Result<(), Failure> {
        for checkpoint in checkpoints {
            while self.run(COMPACT, &[checkpoint]).await? >= BATCH {}
        }
        Ok(())
    }

    /// Forgets the earlier generations that nobody may read any more.
    pub async fn forget(&self) -> Result<(), Failure> {
        self.run(FORGET, &[]).await.map(drop)
    }

    /// What a question finds. It names no schema.
    pub async fn rows(&self, question: &'static str) -> Result<Vec<Row>, Failure> {
        self.pooled
            .with(STEP_LIMIT, async |db| {
                let found = db.client.query_typed(question, &[]);
                db.after(self.begin(), found).await
            })
            .await
    }

    async fn run(&self, sql: &'static str, of: &[&&str]) -> Result<u64, Failure> {
        let params: Vec<(&(dyn ToSql + Sync), Type)> =
            of.iter().map(|one| (*one as _, Type::TEXT)).collect();
        self.pooled
            .with(STEP_LIMIT, async |db| {
                let done = db.client.execute_typed(sql, &params);
                db.after(self.begin(), done).await
            })
            .await
    }

    fn begin(&self) -> String {
        let schema = self.pooled.address.schema;
        begin(STEP_LIMIT) + &format!("; SET LOCAL search_path=\"{schema}\"")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The parity spec compares what both leave.
    #[test]
    fn it_keeps_what_the_typescript_worker_keeps() {
        let words = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let groups = include_str!("../../../../bounded-context-runtime/projection-groups.ts");
        let table = "${PROJECTION_GROUP_GENERATIONS_TABLE}";
        let groups = words(&groups.replace(table, "event_projection_group_generations"));
        assert!(groups.contains(&words(FORGET)));
        let store = include_str!("../../../../bounded-context-runtime/subscription-store.ts");
        assert!(store.contains("_LEDGER_RETAIN_APPLIED_EVENTS = 10_000n;"));
        assert_eq!(COMPACT.matches(&format!("LIMIT {BATCH}\n")).count(), 1);
    }
}
