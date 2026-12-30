//! What a scope may still ask of a provider whose requests are paid for, without a database.
use catalog_source_observation_run_status::import_credits::{
    ASKED_UNKNOWN, COST_UNKNOWN, MONTH_UNKNOWN, over_batch, over_month,
};

/// An import that is about to be asked for. What is not known refuses it.
#[derive(Debug, Clone, Copy)]
pub struct Import {
    /// The requests that it takes: the larger of what is counted now and what the operator confirmed.
    pub needs: Option<u64>,
    /// The requests that the operator allowed the batch.
    pub limit: u64,
    /// The requests that the batch's imports took or may take so far.
    pub asked: Option<u64>,
    /// What the month still has for the batch, without this import.
    pub left: Option<i128>,
}

impl Import {
    /// Why it may not be asked for, for the operator.
    pub fn refusal(&self) -> Option<String> {
        let Some(needs) = self.needs else {
            return Some(COST_UNKNOWN.into());
        };
        let Some(asked) = self.asked else {
            return Some(ASKED_UNKNOWN.into());
        };
        if asked.checked_add(needs).is_none_or(|all| all > self.limit) {
            return Some(over_batch(needs, self.limit, asked));
        }
        let Some(left) = self.left else {
            return Some(MONTH_UNKNOWN.into());
        };
        // More than the number holds is more than any import takes.
        let left = u64::try_from(left.max(0)).unwrap_or(u64::MAX);
        (left < needs).then(|| over_month(needs, left))
    }
}
