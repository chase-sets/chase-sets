//! Asks Stripe again how a seller's payout account is, and stores what it says: `refreshProviderReadiness` of
//! `payout-readiness/api/runtime.ts`, for an account that is on record already. None is created here.

use crate::{
    NAME,
    account::{Account, Kept},
    readiness::{self, Readiness},
    signals::Signal,
};
use chase_sets_event_store::{DbError, NewEvent, Pool, now};
use chase_sets_policy_documents::{self as documents, Maker, Stop};
use chase_sets_projection_runner::js;
use chase_sets_stripe::{Error, Stripe};
use serde_json::Value;

const RECORDED: &str = "settlement.payout-readiness.recorded";

/// A seller whose setup is looked at.
pub struct Seller<'a> {
    pub db: &'a Pool,
    pub stripe: &'a Stripe,
    pub account: &'a str,
    pub maker: &'a Maker,
}

/// Why a setup could not be checked.
#[derive(Debug, PartialEq, Eq)]
enum Trouble {
    Stripe(Error),
    /// Stripe has another account for its owner.
    Owner,
    /// It is not the account that is on record.
    Moved,
    Other,
}

impl From<Error> for Trouble {
    fn from(error: Error) -> Self {
        Self::Stripe(error)
    }
}

impl From<DbError> for Trouble {
    fn from(_: DbError) -> Self {
        Self::Other
    }
}

impl From<Stop> for Trouble {
    fn from(_: Stop) -> Self {
        Self::Other
    }
}

/// `payoutReconciliationErrorCode` of what went wrong at Stripe. Only its status says what kind it is, and never
/// its words.
pub fn category(error: Error) -> String {
    let status = match error {
        Error::Unreachable => return "provider:timeout".into(),
        Error::Unreadable => return "internal".into(),
        Error::Refused(status) => status,
    };
    let kind = match status {
        401 | 403 => "authentication",
        400 | 404 => "configuration",
        402 => "provider_declined",
        409 => "capability_missing",
        429 | 500.. => "provider_unavailable",
        _ => "unknown",
    };
    format!("provider:{kind}:{status}")
}

impl Trouble {
    /// `setupFailureCategory`
    fn category(self) -> String {
        let known = match self {
            Self::Owner => "provider_account_owner_mismatch",
            Self::Moved | Self::Stripe(Error::Refused(400 | 409)) => "provider_validation",
            Self::Stripe(Error::Refused(401 | 403)) => "provider_authentication",
            Self::Stripe(Error::Refused(429)) => "provider_rate_limited",
            Self::Stripe(Error::Refused(500..)) => "provider_unavailable",
            Self::Stripe(Error::Unreachable) => "provider_timeout",
            Self::Stripe(error) => return category(error),
            Self::Other => "internal",
        };
        known.into()
    }
}

/// `payoutDestinationChange`: what is stored beside what Stripe said, by what was on record before.
fn kept(told: &Account, own: &Readiness, at: &str) -> Kept {
    let text = |name: &str| own.get(name).as_str().map(str::to_owned);
    let before = text("payout_destination_fingerprint");
    let before = before.map(|before| js::trim(&before).to_owned());
    let before = before.filter(|before| !before.is_empty());
    let has_changed = before.is_some() && told.destination.is_some() && before != told.destination;
    Kept {
        contact_email: told.contact_email.clone().or_else(|| {
            let email = text("contact_email")?;
            let email = js::trim(&email);
            (!email.is_empty()).then(|| email.to_owned())
        }),
        destination: told.destination.clone().or(before),
        destination_changed_at: if has_changed {
            Some(at.to_owned())
        } else {
            text("payout_destination_changed_at")
        },
    }
}

/// Whether what Stripe said is of the account that is on record, and that one the seller's: `retrieveOwnReadiness`
/// and `canonicalProviderReference`.
fn is_own(told: &Account, account: &str, reference: &str) -> Result<(), Trouble> {
    if told.owner.as_ref().is_some_and(|owner| owner != account) {
        Err(Trouble::Owner)
    } else if told.reference == reference {
        Ok(())
    } else {
        Err(Trouble::Moved)
    }
}

impl Seller<'_> {
    /// How the setup is now, or None when that could not be found out or stored. `known` is what the caller was
    /// told before: the account at Stripe has to be the same as then.
    pub async fn check(&self, known: &Readiness) -> Option<Readiness> {
        match self.checked(known).await {
            Ok(now) => {
                let status = now.get("status").as_str();
                Signal::SetupChecked.record_with(Some(self.account), None, status);
                Some(now)
            }
            Err(trouble) => {
                let category = trouble.category();
                Signal::SetupNotChecked.record(Some(self.account), Some(&category));
                None
            }
        }
    }

    async fn checked(&self, known: &Readiness) -> Result<Readiness, Trouble> {
        let own = self.own().await?;
        // Which account is asked for is decided by the seller's own record alone.
        let reference = own.provider_account().ok_or(Trouble::Other)?;
        if known.provider_account() != Some(reference) {
            return Err(Trouble::Moved);
        }
        let answer = self.stripe.account(reference).await?;
        let told = Account::read(&answer, self.stripe.accounts())
            .map_err(|_| Trouble::Stripe(Error::Unreadable))?;
        is_own(&told, self.account, reference)?;

        let at = now();
        let kept = kept(&told, &own, &at);
        let stream = readiness::stream(self.account);
        let history = documents::history(self.db, &stream).await?;
        let previous = match history.last() {
            None => "not-started",
            Some(last) => stored(&last.kind, &last.payload)?["status"]
                .as_str()
                .ok_or(Trouble::Other)?,
        };
        let event = NewEvent {
            kind: RECORDED,
            payload: told.fact(self.account, previous, &kept, &at),
            metadata: Value::Null,
        };
        let events = [(stream.as_str(), history.len(), event)];
        self.maker.append(self.db, NAME, &events).await?;
        Ok(Readiness::of(told.page(self.account, &kept, &at)))
    }

    /// `ownRecordedReadiness`: the page, or the account's own events while the page names no account at Stripe.
    async fn own(&self) -> Result<Readiness, Trouble> {
        let page = readiness::read(&mut self.db.session().await?, self.account).await?;
        if page.provider_account().is_some() {
            return Ok(page);
        }
        let history = documents::history(self.db, &readiness::stream(self.account)).await?;
        let Some(last) = history.last() else {
            return Ok(page);
        };
        let own = Readiness::recorded(self.account, stored(&last.kind, &last.payload)?);
        Ok(if own.provider_account().is_some() {
            own
        } else {
            page
        })
    }
}

/// The payload of the only kind of event there is.
fn stored<'a>(kind: &str, payload: &'a Value) -> Result<&'a Value, Trouble> {
    (kind == RECORDED).then_some(payload).ok_or(Trouble::Other)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_stripe::accounts::AccountsApi;
    use serde_json::json;

    fn told(owner: Option<&str>, last4: Option<&str>) -> Account {
        let destination = last4
            .map(|last4| json!({ "data": [{ "object": "card", "id": "card_1", "last4": last4 }] }));
        let account = json!({
            "id": "acct_1",
            "metadata": { "chase_sets_account_id": owner },
            "external_accounts": destination,
        });
        Account::read(&account, AccountsApi::V2).unwrap()
    }

    #[test]
    fn an_account_is_the_one_on_record_and_nobody_else_s() {
        for (owner, reference, right) in [
            (Some("acc_1"), "acct_1", Ok(())),
            (None, "acct_1", Ok(())),
            (Some("acc_2"), "acct_1", Err(Trouble::Owner)),
            (Some("acc_2"), "acct_2", Err(Trouble::Owner)),
            (Some("acc_1"), "acct_2", Err(Trouble::Moved)),
            (None, "acct_2", Err(Trouble::Moved)),
        ] {
            assert_eq!(is_own(&told(owner, None), "acc_1", reference), right);
        }
    }

    #[test]
    fn another_destination_is_one_since_it_was_seen() {
        let card = |last4: &str| format!("card_1:card:unknown:unknown:{last4}:unknown");
        let own = |fingerprint: Value| {
            Readiness::example(json!({
                "payout_destination_fingerprint": fingerprint,
                "payout_destination_changed_at": "then",
                "contact_email": " a@example.test ",
            }))
        };
        for (before, last4, after, changed_at) in [
            (json!(card("1")), Some("1"), Some(card("1")), "then"),
            (json!(card("1")), Some("2"), Some(card("2")), "now"),
            (json!(card("1")), None, Some(card("1")), "then"),
            (json!(" "), Some("2"), Some(card("2")), "then"),
            (Value::Null, None, None, "then"),
        ] {
            let kept = kept(&told(None, last4), &own(before), "now");
            assert_eq!(kept.destination, after);
            assert_eq!(kept.destination_changed_at.as_deref(), Some(changed_at));
            assert_eq!(kept.contact_email.as_deref(), Some("a@example.test"));
        }
    }

    #[test]
    fn what_went_wrong_is_one_of_a_few_words() {
        for (error, of_setup, of_balance) in [
            (Error::Unreachable, "provider_timeout", "provider:timeout"),
            (Error::Unreadable, "internal", "internal"),
            (
                Error::Refused(403),
                "provider_authentication",
                "provider:authentication:403",
            ),
            (
                Error::Refused(400),
                "provider_validation",
                "provider:configuration:400",
            ),
            (
                Error::Refused(404),
                "provider:configuration:404",
                "provider:configuration:404",
            ),
            (
                Error::Refused(402),
                "provider:provider_declined:402",
                "provider:provider_declined:402",
            ),
            (
                Error::Refused(409),
                "provider_validation",
                "provider:capability_missing:409",
            ),
            (
                Error::Refused(429),
                "provider_rate_limited",
                "provider:provider_unavailable:429",
            ),
            (
                Error::Refused(503),
                "provider_unavailable",
                "provider:provider_unavailable:503",
            ),
        ] {
            assert_eq!(category(error), of_balance);
            assert_eq!(Trouble::Stripe(error).category(), of_setup);
        }
        assert_eq!(Trouble::Moved.category(), "provider_validation");
        assert_eq!(Trouble::Owner.category(), "provider_account_owner_mismatch");
        assert_eq!(Trouble::Other.category(), "internal");
    }
}
