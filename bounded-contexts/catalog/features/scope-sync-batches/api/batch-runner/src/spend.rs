//! What a scope may still ask of a provider whose requests are paid for, without a database.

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
            return Some(
                "How many Scrydex requests this import takes is not known. Count the set, then confirm a new batch."
                    .into(),
            );
        };
        let Some(asked) = self.asked else {
            return Some("How many Scrydex requests this batch has made is not known.".into());
        };
        let limit = self.limit;
        if asked.checked_add(needs).is_none_or(|all| all > limit) {
            return Some(format!(
                "This import takes {needs} Scrydex requests. The batch may make {limit} and has used {asked}."
            ));
        }
        let Some(left) = self.left else {
            return Some(
                "How many Scrydex credits are left this month is not known. Preview the batch again to read them."
                    .into(),
            );
        };
        let left = left.max(0);
        (left < i128::from(needs)).then(|| {
            format!("This import takes {needs} Scrydex requests, and {left} are left this month.")
        })
    }
}
