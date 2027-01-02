//! Asks Stripe how a seller's payout account is, and stores what it says: `recordProviderAnswer` of
//! `payout-readiness/api/runtime.ts`, for `refreshProviderReadiness` and for what Stripe tells of an account by itself,
//! `recordProviderReadinessFromWebhook`.
//!
//! Stripe's reports and sellers' requests overtake each other. So what Stripe says is stored only if it was asked after
//! everything that is on record, and asked again otherwise. No connection to the database waits for it.

use crate::{
    account::{Account, Kept, is_same_destination},
    notice,
    readiness::{self, Readiness},
    reported::{self, Books, TRIES, Write},
    signals::Signal,
};
use chase_sets_event_store::{DbError, Pool, Stored, Type, column, now};
use chase_sets_policy_documents::{self as documents, Stop};
use chase_sets_projection_runner::js;
use chase_sets_stripe::Error;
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
    pub account: &'a str,
    pub books: Books<'a>,
}

/// What Stripe is asked about a seller's payout account.
#[derive(Clone, Copy)]
pub struct Question<'a> {
    pub account: &'a str,
    /// What Stripe calls it by the seller's own record. Without it one is made for them.
    pub recorded: Option<&'a str>,
    /// Where the seller is reached now.
    pub email: Option<&'a str>,
    /// Whether the answer may only be of the account that is on record.
    pub is_exact: bool,
}

/// What Stripe said, now that it is stored.
pub struct Answered {
    pub told: Account,
    pub readiness: Readiness,
    /// How many events the setup has with this one.
    pub version: i64,
}

/// Why a setup could not be checked.
#[derive(Debug, PartialEq, Eq)]
pub enum Trouble {
    Stripe(Error),
    /// Stripe did not say where the account can be paid out to.
    Unsaid,
    /// Stripe has another account for its owner.
    Owner,
    /// Stripe may have an account for the seller already, and which one cannot be told.
    Unclear,
    /// It is not the account that is on record.
    Moved,
    /// The database did not take it.
    Unstored(reported::Trouble),
    Other,
}

impl From<Error> for Trouble {
    fn from(error: Error) -> Self {
        Self::Stripe(error)
    }
}

impl From<DbError> for Trouble {
    fn from(error: DbError) -> Self {
        Self::Unstored(error.into())
    }
}

impl From<reported::Trouble> for Trouble {
    fn from(trouble: reported::Trouble) -> Self {
        Self::Unstored(trouble)
    }
}

impl From<Stop> for Trouble {
    fn from(_: Stop) -> Self {
        Self::Other
    }
}

impl From<Trouble> for reported::Trouble {
    fn from(trouble: Trouble) -> Self {
        match trouble {
            Trouble::Unstored(trouble) => trouble,
            trouble => Self::Other(trouble.category()),
        }
    }
}

/// `payoutReconciliationErrorCode` of an answer without the bank accounts and cards of an account.
pub const UNSAID: &str = "provider:provider_unavailable";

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
            Self::Unclear => "provider_account_owner_unclear",
            Self::Moved | Self::Stripe(Error::Refused(400 | 409)) => "provider_validation",
            Self::Stripe(Error::Refused(401 | 403)) => "provider_authentication",
            Self::Stripe(Error::Refused(429)) => "provider_rate_limited",
            Self::Stripe(Error::Refused(500..)) => "provider_unavailable",
            Self::Stripe(Error::Unreachable) => "provider_timeout",
            Self::Stripe(error) => return category(*error),
            Self::Unsaid => UNSAID,
            Self::Unstored(_) | Self::Other => "internal",
        };
        known.into()
    }
}

/// Where payouts went by what was on record before, if anywhere.
fn known_destination(before: &Readiness) -> Option<&str> {
    let known = before.get("payout_destination_fingerprint").as_str();
    known.map(js::trim).filter(|known| !known.is_empty())
}

/// Whether payouts go somewhere else than before. The first destination is no change, and neither is what Stripe thinks
/// of the same one.
fn has_moved(told: &Account, before: &Readiness) -> bool {
    let (known, now) = (known_destination(before), told.destination.as_deref());
    known
        .zip(now)
        .is_some_and(|(known, now)| !is_same_destination(known, now))
}

/// Where the seller is reached: as Stripe says, else at the address they have now, which is not made up for by the one
/// on record where it is empty.
fn reached<'a>(
    told: &'a Account,
    before: &'a Readiness,
    given: Option<&'a str>,
) -> Option<&'a str> {
    let told = told.contact_email.as_deref();
    told.or(given).or(before.get("contact_email").as_str())
}

/// `payoutDestinationChange`: what is stored beside what Stripe said, by what was on record `before`.
fn kept(told: &Account, before: &Readiness, email: Option<&str>, at: &str) -> Kept {
    let email = email.map(js::trim).filter(|email| !email.is_empty());
    let known = || known_destination(before).map(str::to_owned);
    let changed_at = if has_moved(told, before) {
        Some(at)
    } else {
        before.get("payout_destination_changed_at").as_str()
    };
    Kept {
        contact_email: email.map(str::to_owned),
        destination: told.destination.clone().or_else(known),
        destination_changed_at: changed_at.map(str::to_owned),
    }
}

/// Whether what Stripe said is of an account of nobody else, of the one it was asked for where it has to be, and that
/// one the seller's.
fn fits(told: &Account, question: &Question<'_>) -> Result<(), Trouble> {
    let is_others = |owner: &String| owner != question.account;
    if told.owner.as_ref().is_some_and(is_others) {
        return Err(Trouble::Owner);
    }
    let is_another = |recorded: &str| recorded != told.reference;
    if question.is_exact && question.recorded.is_some_and(is_another) {
        return Err(Trouble::Moved);
    }
    is_sellers(told, question.account, question.recorded)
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
    /// How the setup is now, or why that could not be found out or stored. `known` is what the caller was
    /// told before: the account at Stripe has to be the same as then.
    pub async fn check(&self, known: &Readiness) -> Result<Readiness, Trouble> {
        self.counted(self.checked(known).await)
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
        let own = own(self.books.db, self.account).await?;
        // Which account is asked for is decided by the seller's own record alone.
        let recorded = own.provider_account();
        if recorded.is_none() {
            return Err(Trouble::Other);
        }
        if known.provider_account() != recorded {
            return Err(Trouble::Moved);
        }
        let question = Question {
            account: self.account,
            recorded,
            email: None,
            is_exact: true,
        };
        Ok(self.books.record(question, None).await?.readiness)
    }
}

/// `ownRecordedReadiness`: the page, or the account's own events while the page names no account at Stripe.
pub async fn own(db: &Pool, account: &str) -> Result<Readiness, Trouble> {
    let page = readiness::read(&mut db.session().await?, account).await?;
    if page.provider_account().is_some() {
        return Ok(page);
    }
    let history = documents::history(db, &readiness::stream(account)).await?;
    let own = latest(account, &history)?;
    Ok(if own.provider_account().is_some() {
        own
    } else {
        page
    })
}

/// How a setup is by its own events.
fn latest(account: &str, history: &[Stored]) -> Result<Readiness, Trouble> {
    let Some(last) = history.last() else {
        return Ok(Readiness::none(account));
    };
    let fact = stored(&last.kind, &last.payload)?;
    Ok(Readiness::recorded(account, fact))
}

/// The status of a setup before its next event.
fn status(history: &[Stored]) -> Result<&str, Trouble> {
    history.last().map_or(Ok("not-started"), |last| {
        let status = stored(&last.kind, &last.payload)?["status"].as_str();
        status.ok_or(Trouble::Other)
    })
}

impl Books<'_> {
    /// How Stripe says the payout account `reference` is.
    pub async fn look(&self, reference: &str) -> Result<Account, Trouble> {
        let answer = self.stripe.account(reference).await?;
        self.read(&answer.ok_or(Trouble::Unsaid)?)
    }

    pub fn read(&self, answer: &Value) -> Result<Account, Trouble> {
        Account::read(answer, self.stripe.accounts())
            .map_err(|_| Trouble::Stripe(Error::Unreadable))
    }

    /// `askProvider`, and whether what it says is of the right account.
    async fn ask(&self, question: &Question<'_>) -> Result<Account, Trouble> {
        let told = match question.recorded {
            Some(reference) => self.look(reference).await?,
            None => self.open(question.account, question.email).await?,
        };
        fits(&told, question)?;
        Ok(told)
    }

    /// `recordProviderAnswer`: stores what Stripe says of a seller's payout account, and tells them where payouts go
    /// somewhere else than before, both or neither. `known` is what it said after so many events of the setup, which
    /// saves asking while that is all there are.
    pub async fn record(
        &self,
        question: Question<'_>,
        known: Option<(i64, Account)>,
    ) -> Result<Answered, Trouble> {
        let account = question.account;
        let stream = readiness::stream(account);
        let (mut known, mut tries) = (known, 0);
        loop {
            tries += 1;
            let history = documents::history(self.db, &stream).await?;
            let version = history.len() as i64;
            let told = match known.take() {
                Some((at, told)) if at == version => told,
                _ => self.ask(&question).await?,
            };
            let at = now();
            let before = latest(account, &history)?;
            let email = reached(&told, &before, question.email);
            let kept = kept(&told, &before, email, &at);
            let has_moved = has_moved(&told, &before);
            let write = Write {
                stream: stream.clone(),
                version,
                events: vec![(RECORDED, told.fact(account, status(&history)?, &kept, &at))],
            };
            let mut db = self.db.session().await?;
            db.begin().await?;
            let stored = match self.append(&mut db, vec![write]).await {
                Err(reported::Trouble::Overtaken) if tries < TRIES => continue,
                stored => stored?,
            };
            if has_moved {
                let email = email.filter(|email| !email.is_empty());
                notice::send(&mut db, account, email, &at).await?;
            }
            db.commit().await?;
            self.tell(&stored);
            if has_moved {
                Signal::DestinationChanged.record(Some(account), None);
            }
            return Ok(Answered {
                readiness: Readiness::of(told.page(account, &kept, &at)),
                told,
                version: version + 1,
            });
        }
    }

    /// `recordProviderReadinessFromWebhook`: stores how the account is that Stripe has news of. `owner` is whose it is
    /// there. False where that is somebody else than who has it on record. The news only say that something changed:
    /// Stripe is asked once more, because they come in any order.
    pub async fn set_up(
        &self,
        owner: Option<&str>,
        reference: &str,
    ) -> Result<bool, reported::Trouble> {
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

        let question = Question {
            account,
            recorded: Some(reference),
            email: None,
            is_exact: false,
        };
        let answered = self.record(question, None).await?;
        let status = answered.told.status();
        Signal::SetupReported.record_with(Some(account), None, Some(status));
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
        let fits = |owner, recorded, is_exact| {
            let question = Question {
                account: "acc_1",
                recorded,
                email: None,
                is_exact,
            };
            fits(&told(owner, None), &question)
        };
        for (owner, recorded, right) in [
            (Some("acc_1"), Some("acct_1"), Ok(())),
            (None, Some("acct_1"), Ok(())),
            (Some("acc_2"), Some("acct_1"), Err(Trouble::Owner)),
            (Some("acc_2"), Some("acct_2"), Err(Trouble::Owner)),
            (Some("acc_1"), Some("acct_2"), Err(Trouble::Moved)),
            (None, Some("acct_2"), Err(Trouble::Moved)),
            // One that was just made has to say whose it is.
            (Some("acc_1"), None, Ok(())),
            (None, None, Err(Trouble::Owner)),
        ] {
            assert_eq!(fits(owner, recorded, true), right);
        }
        // Where Stripe has news of one, or shows a form for it, it may answer by another name.
        for (owner, recorded, right) in [
            (Some("acc_1"), None, Ok(())),
            (Some("acc_1"), Some("acct_2"), Ok(())),
            (None, Some("acct_1"), Ok(())),
            (None, Some("acct_2"), Err(Trouble::Owner)),
            (None, None, Err(Trouble::Owner)),
            (Some("acc_2"), Some("acct_1"), Err(Trouble::Owner)),
        ] {
            assert_eq!(fits(owner, recorded, false), right);
        }
    }

    #[test]
    fn a_seller_is_reached_where_stripe_says_then_where_they_are_now() {
        let own = Readiness::example(json!({ "contact_email": " old@example.test " }));
        let mut told = told(None, None);
        let email = |told: &Account, given| {
            kept(told, &own, reached(told, &own, given), "now").contact_email
        };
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
        let verified = card("1").replace(":1:unknown", ":1:verified");
        for (before, last4, after, changed_at) in [
            (json!(card("1")), Some("1"), Some(card("1")), "then"),
            (json!(verified), Some("1"), Some(card("1")), "then"),
            (json!(card("1")), Some("2"), Some(card("2")), "now"),
            (json!(card("1")), None, Some(card("1")), "then"),
            (json!(" "), Some("2"), Some(card("2")), "then"),
            (Value::Null, None, None, "then"),
        ] {
            let (told, before) = (told(None, last4), own(before));
            let kept = kept(&told, &before, reached(&told, &before, None), "now");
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
        assert_eq!(Trouble::Unsaid.category(), UNSAID);
        assert_eq!(Trouble::Owner.category(), "provider_account_owner_mismatch");
        assert_eq!(Trouble::Other.category(), "internal");
    }
}
