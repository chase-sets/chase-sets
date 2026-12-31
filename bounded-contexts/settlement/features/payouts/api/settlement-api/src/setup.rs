//! Asks Stripe again how a seller's payout account is, and stores what it says: `refreshProviderReadiness` of
//! `payout-readiness/api/runtime.ts`, for an account that is on record already. None is created here. The same for
//! what Stripe tells of an account by itself: `recordProviderReadinessFromWebhook`.

use crate::{
    NAME,
    account::{Account, Kept},
    notice,
    readiness::{self, Readiness},
    reported::{self, Books, Write},
    signals::Signal,
};
use chase_sets_event_store::{DbError, NewEvent, Pool, Stored, Type, column, now};
use chase_sets_policy_documents::{self as documents, Maker, Stop};
use chase_sets_projection_runner::js;
use chase_sets_stripe::{Error, Stripe};
use serde_json::Value;

const RECORDED: &str = "settlement.payout-readiness.recorded";

/// `findCommittedPayoutReadinessByProviderReference`: the last event of each setup, of those that name an account at
/// Stripe the one that began first.
const LAST_OF_PROVIDER_ACCOUNT: &str = "SELECT last.payload FROM ( \
        SELECT DISTINCT ON (stream_id) stream_id, payload FROM event_store_events \
        WHERE event_type = $2 AND starts_with(stream_id, 'settlement.payout-readiness-') \
        ORDER BY stream_id, stream_version DESC \
    ) last WHERE last.payload->>'providerReference' = $1 \
    ORDER BY (SELECT min(global_position) FROM event_store_events first \
        WHERE first.stream_id = last.stream_id AND first.event_type = $2) LIMIT 1";

/// A seller whose setup is looked at.
pub struct Seller<'a> {
    pub db: &'a Pool,
    pub stripe: &'a Stripe,
    pub account: &'a str,
    pub maker: &'a Maker,
}

/// Why a setup could not be checked.
#[derive(Debug, PartialEq, Eq)]
pub enum Trouble {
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

impl From<Trouble> for reported::Trouble {
    fn from(trouble: Trouble) -> Self {
        Self::Other(trouble.category())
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
    pub fn category(&self) -> String {
        let known = match self {
            Self::Owner => "provider_account_owner_mismatch",
            Self::Moved | Self::Stripe(Error::Refused(400 | 409)) => "provider_validation",
            Self::Stripe(Error::Refused(401 | 403)) => "provider_authentication",
            Self::Stripe(Error::Refused(429)) => "provider_rate_limited",
            Self::Stripe(Error::Refused(500..)) => "provider_unavailable",
            Self::Stripe(Error::Unreachable) => "provider_timeout",
            Self::Stripe(error) => return category(*error),
            Self::Other => "internal",
        };
        known.into()
    }
}

/// Where payouts went by what was on record before, if anywhere.
fn known_destination(own: &Readiness) -> Option<&str> {
    let before = own.get("payout_destination_fingerprint").as_str();
    before.map(js::trim).filter(|before| !before.is_empty())
}

/// Whether payouts go somewhere else than before. The first destination is no change.
fn has_moved(told: &Account, own: &Readiness) -> bool {
    let (before, now) = (known_destination(own), told.destination.as_deref());
    before.is_some() && now.is_some() && before != now
}

/// `payoutDestinationChange`: what is stored beside what Stripe said, by what was on record before. `given` is the
/// address the seller has now. One without a letter is none, and is not made up for by the one on record.
fn kept(told: &Account, own: &Readiness, given: Option<&str>, at: &str) -> Kept {
    let text = |name: &str| own.get(name).as_str().map(str::to_owned);
    Kept {
        contact_email: told.contact_email.clone().or_else(|| {
            let email = js::trim(given.or(own.get("contact_email").as_str())?);
            (!email.is_empty()).then(|| email.to_owned())
        }),
        destination: told
            .destination
            .clone()
            .or_else(|| known_destination(own).map(str::to_owned)),
        destination_changed_at: if has_moved(told, own) {
            Some(at.to_owned())
        } else {
            text("payout_destination_changed_at")
        },
    }
}

/// Whether what Stripe said is of the account that is on record, and that one the seller's: `retrieveOwnReadiness`
/// and `canonicalProviderReference`.
fn is_own(told: &Account, account: &str, reference: &str) -> Result<(), Trouble> {
    if told.reference != reference {
        Err(Trouble::Moved)
    } else {
        is_sellers(told, account, Some(reference))
    }
}

/// `requireProviderAccountOwner`: an account at Stripe that names nobody is the seller's when they have it on record.
pub fn is_sellers(told: &Account, account: &str, recorded: Option<&str>) -> Result<(), Trouble> {
    let is_theirs = match &told.owner {
        Some(owner) => owner == account,
        None => recorded == Some(&*told.reference),
    };
    is_theirs.then_some(()).ok_or(Trouble::Owner)
}

impl Seller<'_> {
    /// How the setup is now, or None when that could not be found out or stored. `known` is what the caller was
    /// told before: the account at Stripe has to be the same as then.
    pub async fn check(&self, known: &Readiness) -> Option<Readiness> {
        self.counted(self.checked(known).await).ok()
    }

    /// Counts what came of asking Stripe how the setup is.
    pub fn counted(&self, told: Result<Readiness, Trouble>) -> Result<Readiness, Trouble> {
        match &told {
            Ok(now) => {
                let status = now.get("status").as_str();
                Signal::SetupChecked.record_with(Some(self.account), None, status);
            }
            Err(trouble) => {
                let category = trouble.category();
                Signal::SetupNotChecked.record(Some(self.account), Some(&category));
            }
        }
        told
    }

    async fn checked(&self, known: &Readiness) -> Result<Readiness, Trouble> {
        let own = own(self.db, self.account).await?;
        // Which account is asked for is decided by the seller's own record alone.
        let reference = own.provider_account().ok_or(Trouble::Other)?;
        if known.provider_account() != Some(reference) {
            return Err(Trouble::Moved);
        }
        let told = self.ask(reference).await?;
        is_own(&told, self.account, reference)?;
        self.keep(&told, reference, &own, None).await
    }

    /// How Stripe says the payout account `reference` is.
    pub async fn ask(&self, reference: &str) -> Result<Account, Trouble> {
        let answer = self.stripe.account(reference).await?;
        Account::read(&answer, self.stripe.accounts())
            .map_err(|_| Trouble::Stripe(Error::Unreadable))
    }

    /// Stores what Stripe says of the seller's payout account, which it was asked for as `reference`. `own` is what was
    /// on record when the request came.
    pub async fn keep(
        &self,
        told: &Account,
        reference: &str,
        own: &Readiness,
        given: Option<&str>,
    ) -> Result<Readiness, Trouble> {
        let at = now();
        let kept = kept(told, own, given, &at);
        let stream = readiness::stream(self.account);
        let history = documents::history(self.db, &stream).await?;
        let previous = status(&history)?;
        let mut payload = told.fact(self.account, previous, &kept, &at);
        payload["providerReference"] = reference.into();
        let event = NewEvent {
            kind: RECORDED,
            payload,
            metadata: Value::Null,
        };
        let events = [(stream.as_str(), history.len(), event)];
        self.maker.append(self.db, NAME, &events).await?;
        Ok(Readiness::of(told.page(self.account, &kept, &at)))
    }
}

/// `ownRecordedReadiness`: the page, or the account's own events while the page names no account at Stripe.
pub async fn own(db: &Pool, account: &str) -> Result<Readiness, Trouble> {
    let page = readiness::read(&mut db.session().await?, account).await?;
    if page.provider_account().is_some() {
        return Ok(page);
    }
    let history = documents::history(db, &readiness::stream(account)).await?;
    let Some(last) = history.last() else {
        return Ok(page);
    };
    let own = Readiness::recorded(account, stored(&last.kind, &last.payload)?);
    Ok(if own.provider_account().is_some() {
        own
    } else {
        page
    })
}

/// How a setup was before its next event.
fn status(history: &[Stored]) -> Result<&str, Trouble> {
    history.last().map_or(Ok("not-started"), |last| {
        let status = stored(&last.kind, &last.payload)?["status"].as_str();
        status.ok_or(Trouble::Other)
    })
}

impl Books<'_> {
    /// `recordProviderReadinessFromWebhook`: stores how Stripe says the account with this name is there. False where
    /// that is somebody else's than who has it on record.
    pub async fn set_up(
        &self,
        told: &Account,
        reference: &str,
        at: &str,
    ) -> Result<bool, reported::Trouble> {
        let owner = told.owner.as_deref();
        let Some(own) = self.setup_of(owner, reference).await? else {
            let category = "missing_provider_account";
            Signal::SetupReportIgnored.record(None, Some(category));
            return Err(reported::Trouble::of(category));
        };
        let account = own.get("account_id").as_str();
        let account = account.ok_or(Trouble::Other)?;
        if owner.is_some_and(|owner| owner != account) {
            let category = Trouble::Owner.category();
            Signal::SetupReportRefused.record(Some(account), Some(&category));
            return Ok(false);
        }

        let kept = kept(told, &own, None, at);
        let has_moved = has_moved(told, &own);
        let stream = readiness::stream(account);
        let history = documents::history(self.db, &stream)
            .await
            .map_err(Trouble::from)?;
        let fact = told.fact(account, status(&history)?, &kept, at);
        let mut db = self.db.session().await?;
        db.begin().await?;
        if has_moved {
            notice::send(&mut db, account, kept.contact_email.as_deref(), at).await?;
        }
        let write = Write {
            stream,
            version: history.len() as i64,
            events: vec![(RECORDED, fact)],
        };
        self.commit(&mut db, vec![write]).await?;
        if has_moved {
            Signal::DestinationChanged.record(Some(account), None);
        }
        Signal::SetupReported.record_with(Some(account), None, Some(told.status()));
        Ok(true)
    }

    /// Whose setup a report is of. Who Stripe names as the owner comes first, where they have the account on record,
    /// whoever else has it too.
    async fn setup_of(
        &self,
        owner: Option<&str>,
        reference: &str,
    ) -> Result<Option<Readiness>, reported::Trouble> {
        if let Some(owner) = owner {
            let own = own(self.db, owner).await?;
            if own.get("provider_reference") == reference {
                return Ok(Some(own));
            }
        }
        let mut db = self.db.session().await?;
        if let Some(page) = readiness::of_provider_account(&mut db, reference).await? {
            return Ok(Some(page));
        }
        let params = [(&reference as _, Type::TEXT), (&RECORDED as _, Type::TEXT)];
        let rows = db.query(LAST_OF_PROVIDER_ACCOUNT, &params).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let fact: Value = column(row, 0)?;
        let account = fact["accountId"].as_str().ok_or(Trouble::Other)?;
        Ok(Some(Readiness::recorded(account, &fact)))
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
            (Some("acc_2"), "acct_2", Err(Trouble::Moved)),
            (Some("acc_1"), "acct_2", Err(Trouble::Moved)),
            (None, "acct_2", Err(Trouble::Moved)),
        ] {
            assert_eq!(is_own(&told(owner, None), "acc_1", reference), right);
        }
        // One that was just made, or that a page was shown for.
        for (owner, recorded, right) in [
            (Some("acc_1"), None, Ok(())),
            (Some("acc_1"), Some("acct_2"), Ok(())),
            (None, Some("acct_1"), Ok(())),
            (None, Some("acct_2"), Err(Trouble::Owner)),
            (None, None, Err(Trouble::Owner)),
            (Some("acc_2"), Some("acct_1"), Err(Trouble::Owner)),
        ] {
            assert_eq!(is_sellers(&told(owner, None), "acc_1", recorded), right);
        }
    }

    #[test]
    fn a_seller_is_reached_where_stripe_says_then_where_they_are_now() {
        let own = Readiness::example(json!({ "contact_email": " old@example.test " }));
        let mut told = told(None, None);
        let email = |told: &Account, given| kept(told, &own, given, "now").contact_email;
        assert_eq!(email(&told, None).as_deref(), Some("old@example.test"));
        assert_eq!(
            email(&told, Some(" a@b.test ")).as_deref(),
            Some("a@b.test")
        );
        assert_eq!(email(&told, Some(" ")), None);
        told.contact_email = Some("stripe@example.test".into());
        let known = email(&told, Some("a@b.test"));
        assert_eq!(known.as_deref(), Some("stripe@example.test"));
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
            let kept = kept(&told(None, last4), &own(before), None, "now");
            assert_eq!(kept.destination, after);
            assert_eq!(kept.destination_changed_at.as_deref(), Some(changed_at));
            assert_eq!(kept.contact_email.as_deref(), Some("a@example.test"));
        }
    }

    #[test]
    fn only_another_destination_than_the_known_one_is_a_move() {
        let own = |fingerprint: Value| {
            Readiness::example(json!({ "payout_destination_fingerprint": fingerprint }))
        };
        for (before, last4, moved) in [
            (
                json!("card_1:card:unknown:unknown:1:unknown"),
                Some("1"),
                false,
            ),
            (
                json!("card_1:card:unknown:unknown:1:unknown"),
                Some("2"),
                true,
            ),
            (json!("card_1:card:unknown:unknown:1:unknown"), None, false),
            (json!(" "), Some("2"), false),
            (Value::Null, Some("2"), false),
        ] {
            assert_eq!(has_moved(&told(None, last4), &own(before)), moved);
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
