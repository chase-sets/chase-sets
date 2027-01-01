//! Why a batch did not ask a paid provider for an import, in the words its operator reads.

pub const COST_UNKNOWN: &str = "How many Scrydex requests this import takes is not known. Count the set, then confirm a new batch.";
pub const ASKED_UNKNOWN: &str = "How many Scrydex requests this batch has made is not known.";
pub const MONTH_UNKNOWN: &str = "How many Scrydex credits are left this month is not known. Preview the batch again to read them.";
pub const NOT_CONFIRMED: &str =
    "The set's sources changed after this batch was confirmed. Confirm a new batch to ask Scrydex.";

/// An import of so many requests would pass the limit of its batch.
pub fn over_batch(needs: u64, limit: u64, asked: u64) -> String {
    format!(
        "This import takes {needs} Scrydex requests. The batch may make {limit} and has used {asked}."
    )
}

/// An import of so many requests would pass what the month has left.
pub fn over_month(needs: u64, left: u64) -> String {
    format!("This import takes {needs} Scrydex requests, and {left} are left this month.")
}

/// Whether a stored reason is one of these: the provider was not asked, so it did not fail either.
pub fn is_refusal(reason: &str) -> bool {
    [COST_UNKNOWN, ASKED_UNKNOWN, MONTH_UNKNOWN, NOT_CONFIRMED].contains(&reason)
        || is_over(reason).is_some()
}

fn is_over(reason: &str) -> Option<()> {
    let number = |text: &str| {
        let is_number = !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
        is_number.then_some(())
    };
    let (needs, rest) = reason
        .strip_prefix("This import takes ")?
        .split_once(" Scrydex requests")?;
    number(needs)?;
    if let Some(left) = rest.strip_prefix(", and ") {
        return number(left.strip_suffix(" are left this month.")?);
    }
    let (limit, asked) = rest
        .strip_prefix(". The batch may make ")?
        .strip_suffix('.')?
        .split_once(" and has used ")?;
    number(limit)?;
    number(asked)
}
