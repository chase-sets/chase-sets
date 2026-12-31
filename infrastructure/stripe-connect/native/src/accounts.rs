//! What `createStripeConnectMoneyMovementGateway` asks Stripe about a seller's payout account. An answer is given as
//! Stripe wrote it: what it means is for the caller to say.
use super::{Error, Stripe};
use serde_json::Value;

/// Which of Stripe's two interfaces payout accounts are kept with: `StripeConnectAccountsApi`. An account is read
/// by the one it was created with.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum AccountsApi {
    V1,
    #[default]
    V2,
}

impl AccountsApi {
    pub fn named(name: &str) -> Option<Self> {
        match name {
            "v1" => Some(Self::V1),
            "v2" => Some(Self::V2),
            _ => None,
        }
    }
}

/// The parts of an account that the second interface tells only when it is asked for them.
const PARTS: [(&str, &str); 3] = [
    ("include[0]", "configuration.recipient"),
    ("include[1]", "requirements"),
    ("include[2]", "defaults"),
];

impl Stripe {
    /// The same account, whose payout accounts are kept with `accounts`.
    pub fn with_accounts(self, accounts: AccountsApi) -> Self {
        Self { accounts, ..self }
    }

    pub fn accounts(&self) -> AccountsApi {
        self.accounts
    }

    /// The payout account `reference` (`retrieveAccount`).
    pub async fn account(&self, reference: &str) -> Result<Value, Error> {
        let url = match self.accounts {
            AccountsApi::V1 => self.address(&["v1", "accounts", reference])?,
            AccountsApi::V2 => {
                let mut url = self.address(&["v2", "core", "accounts", reference])?;
                url.query_pairs_mut().extend_pairs(PARTS);
                url
            }
        };
        self.send(self.client.get(url)).await
    }
}
