//! What `createStripeConnectMoneyMovementGateway` asks Stripe about a seller's payout account. An answer is given as
//! Stripe wrote it: what it means is for the caller to say.
use super::{Error, Stripe, take, trim};
use serde_json::{Value, json};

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

/// How many pages of 100 bank accounts and cards are read. A seller has not made more than that by hand.
const PAGES: usize = 5;

/// `isPayoutDefault`: payouts are in US dollars, so they go to the default for that currency.
pub fn is_payout_default(destination: &Value) -> Result<bool, Error> {
    if destination["default_for_currency"] != true {
        return Ok(false);
    }
    match &destination["currency"] {
        Value::Null => Ok(false),
        Value::String(currency) => Ok(currency.eq_ignore_ascii_case("usd")),
        _ => Err(Error::Unreadable),
    }
}

/// `isWholeDestination`: whether Stripe named everything that tells one bank account or card from another.
fn is_whole(destination: &Value) -> bool {
    let named = |name: &str| {
        let part = destination.get(name).and_then(Value::as_str);
        part.is_some_and(|part| !trim(part).is_empty())
    };
    let is_card = match destination["object"].as_str() {
        Some("bank_account") => false,
        Some("card") => true,
        _ => return named("id") && named("object"),
    };
    let has_no_country = destination.get("country") == Some(&Value::Null);
    named("id")
        && named("currency")
        && named("last4")
        && (named("country") || (is_card && has_no_country))
}

impl Stripe {
    /// The same account, whose payout accounts are kept with `accounts`.
    pub fn with_accounts(self, accounts: AccountsApi) -> Self {
        Self { accounts, ..self }
    }

    pub fn accounts(&self) -> AccountsApi {
        self.accounts
    }

    /// The payout account `reference` (`retrieveAccount`), with the bank accounts and cards it can be paid out to.
    /// None where Stripe did not say which those are: that is no account without any.
    pub async fn account(&self, reference: &str) -> Result<Option<Value>, Error> {
        if self.accounts == AccountsApi::V1 {
            let url = self.address(&["v1", "accounts", reference])?;
            return self.send(self.client.get(url)).await.map(Some);
        }
        let mut url = self.address(&["v2", "core", "accounts", reference])?;
        url.query_pairs_mut().extend_pairs(PARTS);
        let mut account = self.send(self.client.get(url)).await?;
        if account.is_null() {
            return Err(Error::Unreadable);
        }
        // A closed one is paid out to no more, so what Stripe says of its bank accounts must not get in the way.
        if account["closed"] == true {
            return Ok(Some(account));
        }
        let Some(destinations) = self.destinations(reference).await? else {
            return Ok(None);
        };
        let parts = account.as_object_mut().ok_or(Error::Unreadable)?;
        parts.insert("external_accounts".into(), json!({ "data": destinations }));
        Ok(Some(account))
    }

    /// `listExternalAccounts`: an account of the second interface does not have them, and the first one lists them for
    /// accounts of both.
    async fn destinations(&self, reference: &str) -> Result<Option<Vec<Value>>, Error> {
        let mut all: Vec<Value> = Vec::new();
        for _ in 0..PAGES {
            let mut url = self.address(&["v1", "accounts", reference, "external_accounts"])?;
            url.query_pairs_mut().append_pair("limit", "100");
            if let Some(last) = all.last().and_then(|last| last["id"].as_str()) {
                url.query_pairs_mut()
                    .append_pair("starting_after", trim(last));
            }
            let mut listed = self.send(self.client.get(url)).await?;
            let (page, has_more) = (take(&mut listed, "data"), take(&mut listed, "has_more"));
            let (Value::Array(page), Value::Bool(has_more)) = (page, has_more) else {
                return Ok(None);
            };
            if !page.iter().all(is_whole) {
                return Ok(None);
            }
            let is_empty = page.is_empty();
            all.extend(page);
            // Nothing after the default for US dollars matters.
            for destination in &all {
                if is_payout_default(destination)? {
                    return Ok(Some(all));
                }
            }
            if !has_more {
                // The others are ranked by whether they are a default, which has to be said of each.
                let is_said = |one: &Value| one.get("default_for_currency").is_some();
                let is_ranked = all.len() < 2 || all.iter().all(is_said);
                return Ok(is_ranked.then_some(all));
            }
            if is_empty {
                break;
            }
        }
        Ok(None)
    }
}
