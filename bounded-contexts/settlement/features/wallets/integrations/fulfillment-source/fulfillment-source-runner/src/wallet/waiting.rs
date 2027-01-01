//! Asks Payments when each of a wallet's lots can first be spent (`prepaidSpendRuleFor` of `api/runtime.ts`).
//! Payments owns the rule, because the wait depends on how the money was paid in; the wallet decides every spend
//! with the answer.
use super::{Funding, Rule};
use chase_sets_payments_account_limits::spendable_at;
pub use chase_sets_payments_account_limits::{Reads, Rows, Unread};

const AGE: &str = "[payments] an account's age could not be read, so the added money that depends on it must wait";
const UNREAD: &str =
    "[settlement] when added money can be spent could not be read, so none of it can be for now";

impl Rule {
    /// The rule at a moment for the lots of `Wallet::fundings`, `fundings_past` or `fundings_of`. Nobody is asked
    /// about none. Where nobody can say, all added money waits, or only the lots whose wait depends on the
    /// account's age, and the rest of the wallet works as it did; `warn` gets a line that says who did not answer,
    /// and not for whom they were asked.
    pub async fn asked(
        reads: &mut impl Reads,
        account: &str,
        at: &str,
        fundings: &[Funding],
        warn: impl FnOnce(&str),
    ) -> Self {
        if fundings.is_empty() {
            return Self::default();
        }
        let of = fundings.iter();
        let of: Vec<_> = of.map(|own| (&*own.id, &*own.captured)).collect();
        match spendable_at(reads, account, at, &of).await {
            Ok(spendable) => {
                if let Some(why) = spendable.unread {
                    warn(&format!("{AGE} ({why})"));
                }
                Self::new(at, spendable.from)
            }
            Err(why) => {
                warn(&format!("{UNREAD} ({why})"));
                Self::default()
            }
        }
    }
}
