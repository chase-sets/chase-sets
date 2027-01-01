//! What the changes of a wallet funding read and record: its own events, with `command` of
//! `wallet-funding/api/runtime.ts`, and the account's wallet at Settlement, with `prepaid-refund-authority.ts`
//! there. Whatever another writer got in the way of is decided again on what that one left.

use crate::{
    NAME,
    availability::{AGREES_AT, NOT_AGREED},
    payments::MOST_EVENTS,
};
use chase_sets_api_mounts::{Answer, Commits, Failed};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Pool, Session, StoreError, Stored, Type, append,
    fold_stream, now, read_stream,
};
use chase_sets_payments_wallet_funding_outcome_runner::{Funding, Refused, asked::Wrong};
use chase_sets_payments_wallet_funding_runner::FUNDING_STREAM;
use chase_sets_settlement_fulfillment_source_runner::{
    Stop,
    wallet::{self, Wallet},
};
use http::StatusCode;
use serde_json::Value;

const SETTLEMENT: &str = "settlement";

/// How often a decision is made on a funding, and on a wallet.
const TRIES: usize = 6;
const WALLET_TRIES: usize = 5;

/// `releaseWalletFundingCreation`
pub const RELEASE: &str = "UPDATE payments_wallet_funding_creation_reservations SET released = true WHERE funding_id = $1";

/// `restoreWalletFundingCreation`
pub const RESTORE: &str = "UPDATE payments_wallet_funding_creation_reservations SET released = false WHERE funding_id = $1 AND released";

/// Why a request is not answered as it was asked.
#[derive(Debug, Eq, PartialEq)]
pub enum Halt {
    /// A rule is against it, by its code.
    Rule(&'static str),
    /// Others wrote to it each time.
    Overtaken,
    /// Nobody can say what was done. The reason is logged and not told.
    Failed(String),
}

impl Halt {
    /// `failure` of `route.ts`: only a 4xx may be read as a refusal.
    pub fn answer(self, code: &str) -> Answer {
        match self {
            Self::Rule(rule) => {
                let message = (rule == NOT_AGREED).then_some(AGREES_AT);
                Answer::refused(StatusCode::BAD_REQUEST, rule, message)
            }
            other => {
                let Failed(why) = other.into();
                tracing::warn!(%why, "A wallet funding request failed.");
                Answer::refused(StatusCode::INTERNAL_SERVER_ERROR, code, None)
            }
        }
    }
}

impl From<Wrong> for Halt {
    fn from(wrong: Wrong) -> Self {
        match wrong {
            Wrong::Rule(rule) => Self::Rule(rule),
            Wrong::Unreadable => {
                Self::Failed("a wallet funding's events do not fit together".into())
            }
        }
    }
}

impl From<Refused> for Halt {
    fn from(refused: Refused) -> Self {
        Wrong::from(refused).into()
    }
}

impl From<Failed> for Halt {
    fn from(Failed(why): Failed) -> Self {
        Self::Failed(why)
    }
}

impl From<StoreError> for Halt {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => Self::Overtaken,
            error => Self::Failed(error.to_string()),
        }
    }
}

impl From<DbError> for Halt {
    fn from(error: DbError) -> Self {
        Self::Failed(error.to_string())
    }
}

impl From<Halt> for Failed {
    fn from(halt: Halt) -> Self {
        Self(match halt {
            Halt::Rule(rule) => rule.to_owned(),
            Halt::Overtaken => StoreError::Conflict.to_string(),
            Halt::Failed(why) => why,
        })
    }
}

/// `fundingRule`
pub fn rule(is_kept: bool, code: &'static str) -> Result<(), Halt> {
    is_kept.then_some(()).ok_or(Halt::Rule(code))
}

/// The events of one funding.
#[derive(Clone, Copy)]
pub struct Books<'a> {
    pub payments: &'a Pool,
    pub context: &'a Context,
    pub commits: &'a Commits,
    pub id: &'a str,
}

impl Books<'_> {
    pub async fn read(&self) -> Result<Funding, Halt> {
        let mut db = self.payments.session().await?;
        Ok(self.load(&mut db).await?.0)
    }

    async fn load(&self, db: &mut Session) -> Result<(Funding, i64), Halt> {
        let stream = format!("{FUNDING_STREAM}{}", self.id);
        let history = read_stream(db, &stream, MOST_EVENTS).await?;
        let facts = history.iter().map(|it| (&*it.kind, &it.payload));
        let version = history.last().map_or(0, |event| event.version);
        Ok((Funding::of(facts)?, version))
    }

    /// Records what `decide` makes of the funding, and that its amount stops or starts again to count against its
    /// account's limit where it does. The funding with it, and what `decide` answered.
    pub async fn record<T>(
        &self,
        mut decide: impl FnMut(&mut Funding) -> Result<T, Wrong>,
    ) -> Result<(Funding, T), Halt> {
        let mut tries = 0;
        loop {
            tries += 1;
            // Nothing is kept of one that failed, whose connection may be what did.
            let mut db = self.payments.session().await?;
            let (mut funding, version) = self.load(&mut db).await?;
            let told = decide(&mut funding)?;
            match self.keep(&mut db, &mut funding, version).await {
                Ok(stored) => {
                    self.commits.record(NAME, &stored);
                    return Ok((funding, told));
                }
                Err(StoreError::Conflict) if tries < TRIES => {}
                Err(error) => return Err(error.into()),
            }
        }
    }

    async fn keep(
        &self,
        db: &mut Session,
        funding: &mut Funding,
        version: i64,
    ) -> Result<Vec<Stored>, StoreError> {
        let events = std::mem::take(&mut funding.decided);
        if events.is_empty() && !funding.freed && !funding.restored {
            return Ok(Vec::new());
        }
        let stream = format!("{FUNDING_STREAM}{}", self.id);
        db.begin().await?;
        let stored = store(db, &stream, version, self.context, events).await?;
        count_again(db, self.id, funding).await?;
        db.commit().await?;
        Ok(stored)
    }
}

/// Whether the funding's amount counts against its account's limit from now on, where that was decided.
pub async fn count_again(db: &mut Session, id: &str, funding: &Funding) -> Result<(), DbError> {
    for (is, sql) in [(funding.restored, RESTORE), (funding.freed, RELEASE)] {
        if is {
            db.execute(sql, &[(&id, Type::TEXT)]).await?;
        }
    }
    Ok(())
}

async fn store(
    db: &mut Session,
    stream: &str,
    version: i64,
    context: &Context,
    events: Vec<(&'static str, Value)>,
) -> Result<Vec<Stored>, StoreError> {
    let events: Vec<_> = events
        .into_iter()
        .map(|(kind, payload)| NewEvent {
            kind,
            payload,
            metadata: Value::Null,
        })
        .collect();
    let new = Append {
        stream,
        expected: Expected::Version(version),
        context,
        events: &events,
    };
    append(db, new).await
}

/// `refundContext`: Settlement writes its wallets for itself, whoever asks.
fn system(account: &str) -> Context {
    Context {
        tenant_id: "tnt_identity".into(),
        performed_by_user_id: "usr_identity_system".into(),
        for_account_id: account.into(),
        trace: None,
    }
}

/// One command on the account's wallet, and Settlement's answer read from the wallet with it. Everything that is asked
/// of it here is done once however often it is asked. None when Settlement could not be asked or refuses to answer,
/// which is logged.
pub async fn settlement<T>(
    (settlement, commits): (&Pool, &Commits),
    account: &str,
    decide: impl Fn(&Wallet, Option<&Value>) -> Result<Vec<wallet::Event>, Stop>,
    answer: impl Fn(&Wallet) -> Result<T, Stop>,
) -> Option<T> {
    let mut tries = 0;
    loop {
        tries += 1;
        let why = match asked(settlement, account, &decide, &answer).await {
            Ok((told, stored)) => {
                commits.record(SETTLEMENT, &stored);
                return Some(told);
            }
            Err(StoreError::Conflict) if tries < WALLET_TRIES => continue,
            Err(error) => error,
        };
        tracing::warn!(%why, "Settlement did not answer for a wallet funding's refund.");
        return None;
    }
}

/// An account's wallet as its own stream has it, with the version of its last event.
pub async fn folded(db: &mut Session, account: &str) -> Result<(Wallet, i64), StoreError> {
    let mut wallet = Wallet::default();
    let stream = wallet::stream(account);
    let version = fold_stream(db, &stream, |kind, payload| {
        wallet.apply(kind, payload).map_err(|_| StoreError::History)
    });
    let version = version.await.map_err(StoreError::Db)??;
    Ok((wallet, version))
}

async fn asked<T>(
    settlement: &Pool,
    account: &str,
    decide: impl Fn(&Wallet, Option<&Value>) -> Result<Vec<wallet::Event>, Stop>,
    answer: impl Fn(&Wallet) -> Result<T, Stop>,
) -> Result<(T, Vec<Stored>), StoreError> {
    let refused = |_: Stop| StoreError::History;
    let stream = wallet::stream(account);
    let mut db = settlement.session().await.map_err(StoreError::Db)?;
    let (mut wallet, version) = folded(&mut db, account).await?;
    let events = decide(&wallet, Some(&now().into())).map_err(refused)?;
    wallet.record(&events).map_err(refused)?;
    let told = answer(&wallet).map_err(refused)?;
    let stored = store(&mut db, &stream, version, &system(account), events).await?;
    Ok((told, stored))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_rule_is_told_as_a_refusal() {
        let told = Halt::Rule("funding_not_found").answer("funding_request_failed");
        assert_eq!(told.status, StatusCode::BAD_REQUEST);
        assert_eq!(
            told.body.to_string(),
            r#"{"error":{"code":"funding_not_found"}}"#
        );
        for halt in [
            Halt::from(StoreError::Conflict),
            Halt::from(StoreError::TooLong),
            Halt::from(DbError::Lost),
            Halt::from(Refused),
            Halt::from(Wrong::Unreadable),
            Halt::from(Failed("why".into())),
        ] {
            let told = halt.answer("funding_request_failed");
            assert_eq!(told.status, StatusCode::INTERNAL_SERVER_ERROR);
            assert_eq!(
                told.body.to_string(),
                r#"{"error":{"code":"funding_request_failed"}}"#
            );
        }
    }
}
