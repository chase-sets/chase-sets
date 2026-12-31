//! What Checkout asks Inventory for while it answers a request of its own. The TypeScript asks this API's
//! routes over HTTP with the buyer's own credentials. Here it is one call, with the same answers.

use crate::{
    NAME, attempts,
    checkouts::Asking,
    digest,
    mutations::{self, Attempt},
    routes,
};
use chase_sets_api_mounts::{Answer, Caller, Commits, Failed, Hosted, Rule};
use chase_sets_event_store::{Pool, Trace};
use http::{Method, StatusCode};
use serde_json::json;

const FAMILY: &str = "hold-release";
const RELEASE: Rule = routes::change(Method::POST, routes::CHECKOUT_RELEASE, routes::BUYING);

/// What a checkout keeps of sellers' stock.
pub struct Holds {
    db: Pool,
    marketplace: Pool,
    checkout: Pool,
}

impl Holds {
    /// # Panics
    /// When the host has no database of Inventory, Marketplace or Checkout, as
    /// [`Hosted::database`] says.
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            marketplace: hosted.database(routes::MARKETPLACE),
            checkout: hosted.database(routes::CHECKOUT),
        }
    }

    /// `POST /checkout-reservations/{id}/release`, as a checkout that ends asks for it: once for each
    /// hold, however often it is asked. What the route answers, a refusal too. A failure is told only when
    /// the attempt has no receipt either, so nobody knows whether the hold was let go.
    ///
    /// Its events are not among those of the request, as they are not in what the TypeScript answers.
    pub async fn release(
        &self,
        caller: &Caller,
        trace: Option<Trace>,
        session: &str,
        hold: &str,
    ) -> Result<Answer, Failed> {
        if let Some(refused) = RELEASE.refuse(Some(caller)) {
            return Ok(refused);
        }
        let id = attempt_of(session, hold);
        let attempt = named(&id)?;
        let asking = Asking {
            dbs: [&self.db, &self.marketplace],
            checkout: &self.checkout,
            caller,
            trace,
            commits: &Commits::default(),
        };
        let body = json!({ "checkoutSessionId": session });
        let failed = match asking.release(&attempt, &body, hold).await {
            Ok(answer) if !is_unsure(answer.status) => return Ok(answer),
            Ok(answer) => Failed(format!("a hold's release was answered {}", answer.status)),
            Err(failed) => failed,
        };
        // `recoverCheckoutInventoryWrite`
        match attempts::known(&self.db, caller, &id).await {
            Ok(Some(mut receipt)) if receipt["family"] == FAMILY => {
                Ok(Answer::ok(receipt["result"].take()))
            }
            _ => Err(failed),
        }
    }
}

/// An answer that leaves open whether it was done.
fn is_unsure(status: StatusCode) -> bool {
    status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT
}

/// `inventoryMutationAttemptFromSource`
fn attempt_of(session: &str, hold: &str) -> String {
    let source = json!([session, hold]);
    let of = format!("inventory-source-attempt/v1\n{source}\ncheckout-reservation-release");
    format!("iat_{}", digest(&of))
}

fn named(id: &str) -> Result<Attempt, Failed> {
    let attempt = mutations::attempt(Some(id.to_owned()));
    attempt.ok_or(Failed("a derived attempt is no name of one".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn holds() -> Holds {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        Holds {
            db: pool.clone(),
            marketplace: pool.clone(),
            checkout: pool,
        }
    }

    async fn asked(permissions: Vec<&'static str>) -> Result<Answer, Failed> {
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions,
        };
        holds().release(&caller, None, "chk_1", "hld_1").await
    }

    #[tokio::test]
    async fn only_who_may_buy_lets_a_hold_go() {
        let refused = asked(vec!["orders.view"]).await.unwrap();
        assert_eq!(refused.status, StatusCode::FORBIDDEN);
        assert_eq!(refused.body["error"]["message"], "Forbidden.");
        // It is not known what came of one that no database answers for.
        for permission in ["orders.manage", "guest-checkout.manage"] {
            assert!(asked(vec![permission]).await.is_err());
        }
    }

    /// The text is the one `inventoryMutationAttemptFromSource` hashes.
    #[test]
    fn a_hold_is_let_go_in_one_attempt_however_often_it_is_asked() {
        let of = "inventory-source-attempt/v1\n[\"chk_1\",\"hld_1\"]\ncheckout-reservation-release";
        let id = attempt_of("chk_1", "hld_1");
        assert_eq!(id, format!("iat_{}", digest(of)));
        assert!(named(&id).is_ok());
    }
}
