//! What Checkout asks Payments for while it answers a request of its own. The TypeScript asks this API's
//! routes over HTTP with the buyer's own credentials. Here it is one call, with the same answer.

use crate::{checkout, routes};
use chase_sets_api_mounts::{Answer, Caller, Failed, Hosted, Rule, Waits};
use chase_sets_event_store::Pool;

const PREVIEW: Rule = routes::read(routes::PREVIEW, routes::BUYER_OR_GUEST, Waits::All);

/// What it costs to pay, from the policy in force in Commercial Terms.
pub struct Fees(Pool);

impl Fees {
    /// # Panics
    /// When the host has no database of Commercial Terms, as [`Hosted::database`] says.
    pub fn new(hosted: &Hosted) -> Self {
        Self(hosted.database(routes::TERMS))
    }

    /// `GET /account/checkout/preview-status` for an amount in dollars that is paid by card, with nothing
    /// from a balance. What the route answers, a refusal too. Nothing it reads then is of a projection of
    /// Payments, so there is nothing to wait for.
    pub async fn by_card(&self, caller: &Caller, amount: &str) -> Result<Answer, Failed> {
        match PREVIEW.refuse(Some(caller)) {
            Some(refused) => Ok(refused),
            None => checkout::by_card(&self.0, amount).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::StatusCode;
    use std::time::Duration;

    #[tokio::test]
    async fn only_who_may_buy_is_told_what_it_costs() {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let fees = Fees(Pool::new("postgresql://nowhere.invalid/none", limits));
        let caller = |permission| Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec![permission],
        };
        let refused = fees.by_card(&caller("orders.manage"), "1.00").await;
        assert_eq!(refused.unwrap().status, StatusCode::FORBIDDEN);
        for permission in ["orders.view", "guest-checkout.manage"] {
            let caller = caller(permission);
            assert!(fees.by_card(&caller, "1.00").await.is_err());
            let refused = fees.by_card(&caller, "1.001").await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST);
        }
    }
}
