//! What Checkout asks Settlement while it answers a request of its own: whether anything is held against a
//! seller. The TypeScript does it in the same process too (`createSellerCheckoutRiskReader`).

use crate::NAME;
use chase_sets_api_mounts::Hosted;
use chase_sets_event_store::{DbError, Pool, Type, column};
use serde_json::{Value, json};

/// The largest integer that JavaScript has exactly.
const SAFE: i64 = 9_007_199_254_740_991;

const SOURCE: &str = concat!(
    "SELECT revision::bigint, ",
    iso!("updated_at"),
    " FROM settlement_account_risk_sources WHERE account_id = $1"
);

/// What is held against sellers.
pub struct Risks(Pool);

impl Risks {
    /// # Panics
    /// When the host has no database of Settlement, as [`Hosted::database`] says.
    pub fn new(hosted: &Hosted) -> Self {
        Self(hosted.database(NAME))
    }

    /// Whether the seller of a Sell List may sell, for an account or the name of a guest's list. A guest has
    /// nothing on record. What cannot be read is no answer, and the seller is not clear then.
    pub async fn of(&self, seller: &str) -> Value {
        match owner(seller) {
            Some(Owner::Guest) => absent(),
            Some(Owner::Account) => match self.source(seller).await {
                Ok(source) => told(source),
                Err(error) => {
                    tracing::warn!("what is held against a seller could not be read: {error}");
                    unavailable()
                }
            },
            None => unavailable(),
        }
    }

    async fn source(&self, account: &str) -> Result<Option<Source>, DbError> {
        let mut db = self.0.session().await?;
        let rows = db.query(SOURCE, &[(&account, Type::TEXT)]).await?;
        let source = |row| Ok(Source(column(row, 0)?, column(row, 1)?));
        rows.first().map(source).transpose()
    }
}

/// The revision of what is known of an account, and when it was last changed.
struct Source(Option<i64>, Option<String>);

#[derive(Debug, PartialEq)]
enum Owner {
    Account,
    Guest,
}

/// `ownerOf`, which takes fewer names than Checkout does.
fn owner(seller: &str) -> Option<Owner> {
    let is_id = |id: &str| {
        let is_known = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
        !id.is_empty() && id.bytes().all(is_known)
    };
    if seller.strip_prefix("anon_").is_some_and(is_id) {
        return Some(Owner::Guest);
    }
    let is_account = seller.strip_prefix("acc_").is_some_and(is_id);
    (is_account && seller != "acc_anonymous_sell_list").then_some(Owner::Account)
}

fn told(source: Option<Source>) -> Value {
    match source {
        None => absent(),
        // `evaluateSellerCheckoutRisk`: nothing of what is known holds a sale up.
        Some(Source(Some(revision @ 0..=SAFE), Some(at))) => {
            risk("clear", None, Some(revision), Some(&at), "present")
        }
        Some(_) => unavailable(),
    }
}

fn absent() -> Value {
    risk("clear", None, Some(0), None, "absent")
}

fn unavailable() -> Value {
    risk(
        "not-clear",
        Some("risk-not-clear"),
        None,
        None,
        "unavailable",
    )
}

/// `SellerCheckoutRiskResult`
fn risk(
    status: &str,
    reason: Option<&str>,
    revision: Option<i64>,
    at: Option<&str>,
    row: &str,
) -> Value {
    json!({
        "schemaVersion": "settlement.seller-checkout-risk.v1",
        "status": status,
        "reasonCode": reason,
        "policyRevision": "seller-checkout-risk-v1",
        "sourceRevision": revision,
        "sourceTimestamp": at,
        "rowState": row,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn only_a_seller_with_a_readable_row_or_none_is_clear() {
        let at = || Some("2026-12-31T10:00:00.000Z".to_owned());
        let said = |source| {
            let told = told(source);
            ["status", "sourceRevision", "sourceTimestamp", "rowState"]
                .map(|name| told[name].clone())
        };
        let unavailable = [
            json!("not-clear"),
            json!(null),
            json!(null),
            json!("unavailable"),
        ];
        assert_eq!(
            said(None),
            [json!("clear"), json!(0), json!(null), json!("absent")]
        );
        assert_eq!(
            said(Some(Source(Some(3), at()))),
            [json!("clear"), json!(3), json!(at()), json!("present")]
        );
        for source in [
            Source(None, at()),
            Source(Some(-1), at()),
            Source(Some(SAFE + 1), at()),
            Source(Some(3), None),
        ] {
            assert_eq!(said(Some(source)), unavailable);
        }
    }

    #[tokio::test]
    async fn nobody_is_clear_when_the_database_does_not_answer() {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let risks = Risks(Pool::new("postgresql://nowhere.invalid/none", limits));
        for (seller, row) in [
            ("anon_1", "absent"),
            ("acc_1", "unavailable"),
            ("acc_anonymous_sell_list", "unavailable"),
            ("acc_1-2", "unavailable"),
            ("anon_1-2", "unavailable"),
            ("acc_", "unavailable"),
            ("usr_1", "unavailable"),
        ] {
            assert_eq!(risks.of(seller).await["rowState"], row, "{seller}");
        }
    }
}
