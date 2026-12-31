//! `POST /payment-methods/:instrumentId/default`: the method an account pays with from now on.
//! `setSavedCheckoutInstrumentDefault` of `runtime.ts`, with the statement behind it. The payment provider has no
//! part in it.
//!
//! The change, what is told of it and the end of its attempt are stored together, under the locks that everybody takes
//! who changes the account's methods. So the same request twice, also at two hosts, makes one change.
//!
//! The answer names none of the events that were stored, as in TypeScript: the methods it is about are read from their
//! own rows, and no projection is behind them.

use crate::{
    Row, affordances,
    attempts::{Attempt, Change, Come},
    changes::{Admitted, Asked, Changer, Stop, come, grant, told, unconfirmed},
    keeping::{self, Note},
    methods,
};
use chase_sets_api_mounts::{Acting, Answer, Call, Failed};
use chase_sets_event_store::{Append, Expected, Param, Pool, Session, Type, append_all, now};

const CHOOSE: &str = "\
UPDATE payments_saved_checkout_instruments
SET is_default = instrument_id = $2,
    updated_at = $3::text::timestamptz
WHERE account_id = $1
  AND readiness <> 'removed'";

pub async fn choose(db: &Pool, call: Call, acting: Option<&Acting>) -> Result<Answer, Failed> {
    let changer = Changer::of(db, &call)?;
    let body = match changer.read(call.body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let asked = Asked::new(call.params.get("instrumentId"), &body, grant(acting));
    Ok(told(match asked {
        Ok(asked) => changer.choose(asked).await,
        Err(stop) => Err(stop),
    }))
}

fn is_usable(row: &Row) -> bool {
    row["readiness"] != "removed"
}

impl Changer<'_> {
    /// The method as it is once it is chosen. None where the account has no such method to pay with.
    async fn choose(&self, asked: Asked<'_>) -> Result<Option<Row>, Stop> {
        let Asked { method, id, grant } = asked;
        let attempt = self.attempt(grant, Change::Default { method }, id);
        let mut session = self.db.session().await?;
        let admitted = self.admitted(&mut session, &attempt, method, is_usable);
        match admitted.await? {
            Admitted::Told(row) => Ok(row),
            Admitted::Begun { .. } => self.apply(&mut session, &attempt, method).await,
        }
    }

    /// Makes the change, unless the same request has made it since. An error leaves the transaction open, and dropping
    /// its session ends it.
    async fn apply(
        &self,
        session: &mut Session,
        attempt: &Attempt<'_>,
        method: &str,
    ) -> Result<Option<Row>, Stop> {
        session.begin().await?;
        keeping::lock(session, &attempt.stream).await?;
        keeping::lock_account(session, self.account()).await?;
        let row = match come(session, attempt).await? {
            Come::Done(_) => Some(self.done(session, method).await?),
            Come::Nowhere => return Err(unconfirmed("the attempt that was begun has no history")),
            Come::New(_) | Come::Begun(_) => {
                match self.fitting(session, method, is_usable).await? {
                    Some(_) => {
                        self.change(session, attempt, method).await?;
                        methods::one(session, self.account(), method).await?
                    }
                    None => None,
                }
            }
        };
        session.commit().await?;
        Ok(row)
    }

    async fn change(
        &self,
        session: &mut Session,
        attempt: &Attempt<'_>,
        method: &str,
    ) -> Result<(), Stop> {
        let account = self.account();
        let at = now();
        let of: [Param<'_>; 3] = [
            (&account, Type::TEXT),
            (&method, Type::TEXT),
            (&at, Type::TEXT),
        ];
        session.execute(CHOOSE, &of).await?;
        let note = Note {
            id: attempt.audit.clone(),
            method,
            account,
            action: "set-default",
            reason: None,
            at: &at,
        };
        keeping::note(session, note).await?;
        let published = keeping::published(session, account).await?;
        let stream = affordances::stream(account);
        let appends = [
            Append {
                stream: &stream,
                expected: Expected::Any,
                context: &self.context,
                events: &published,
            },
            Append {
                stream: &attempt.stream,
                expected: Expected::Version(1),
                context: &self.context,
                events: &[attempt.completed(method, true)],
            },
        ];
        append_all(session, &appends).await?;
        Ok(())
    }
}
