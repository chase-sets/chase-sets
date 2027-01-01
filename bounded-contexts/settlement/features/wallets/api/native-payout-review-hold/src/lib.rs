//! Whether an account's payouts are held for review is decided here, for Settlement's own page and for a risk alert of
//! Platform Operations: `payout-review-hold-runtime.ts`, `payout-review-hold-port.ts` and `payout-review-hold.ts`.

#[cfg(test)]
mod incumbent_tests;
pub mod memberships;

use chase_sets_event_store::{NewEvent, Pool};
use chase_sets_policy_documents::{self as documents, Maker, Stop};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// The context, as events and logs name it.
const NAME: &str = "settlement";

const PLACED: &str = "settlement.payout-review-hold.placed";
const RELEASED: &str = "settlement.payout-review-hold.released";
/// How often a decision is made anew because somebody else decided first.
const ATTEMPTS: usize = 4;
pub const LONGEST_REASON: usize = 500;

/// `payoutReviewHoldStreamId`. None where no account is named.
pub fn stream(account: &str) -> Option<String> {
    let account = js::trim(account);
    (!account.is_empty()).then(|| format!("settlement.payout-review-hold-{account}"))
}

/// What is wanted of a hold.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Decision {
    Place,
    Release,
}

/// Where somebody decides.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Source {
    Operator,
    RiskAlert,
}

impl Source {
    const fn name(self) -> &'static str {
        match self {
            Self::Operator => "operator",
            Self::RiskAlert => "risk-alert",
        }
    }
}

/// Who decides.
pub struct Decider<'a> {
    /// Settlement's database. Each statement has a connection for itself alone.
    pub settlement: &'a Pool,
    /// Knows which accounts are theirs.
    pub identity: &'a Pool,
    pub user: &'a str,
    /// The account they are signed in to.
    pub account: &'a str,
    /// Stores what they do in their own name.
    pub maker: &'a Maker,
}

/// What became of it, with the version the hold has now.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Told {
    Placed(usize),
    Released(usize),
    /// It was so already.
    Unchanged(usize),
    /// They belong to the account.
    OwnAccount,
    /// Nobody can say which accounts they belong to.
    AccountsUnread,
}

/// The last fact of a hold's stream, as far as a decision looks at it.
#[derive(Debug)]
struct Last<'a> {
    kind: &'a str,
    account: Option<&'a Value>,
}

impl Decision {
    /// `decidePayoutReviewHold`: what is stored, or nothing where it is so already. The first release of an account
    /// nobody has held is stored too, so that nothing older than it can hold the account.
    fn of(
        self,
        last: Option<&Last<'_>>,
        account: &str,
        source: Source,
        words: &Value,
    ) -> Result<Option<(&'static str, Value)>, Stop> {
        let is_of_another = last.is_some_and(|last| match last.account {
            Some(Value::Null) => false,
            of => of.and_then(Value::as_str) != Some(account),
        });
        if is_of_another {
            return Err(Stop::refused(
                "Payout review hold stream account does not match command.",
            ));
        }
        let payload = fact(account, source, words)?;
        let is_active = last.is_some_and(|last| last.kind == PLACED);
        Ok(match self {
            Self::Place if !is_active => Some((PLACED, payload)),
            Self::Release if is_active || last.is_none() => Some((RELEASED, payload)),
            _ => None,
        })
    }
}

/// `normalizePayoutReviewHoldPayload` of the `reason` and the `sourceReference` in somebody's words.
fn fact(account: &str, source: Source, words: &Value) -> Result<Value, Stop> {
    let text = |name: &str| words.get(name).and_then(Value::as_str).map(js::trim);
    let reason = text("reason").unwrap_or_default();
    if reason.is_empty() || js::length(reason) > LONGEST_REASON {
        return Err(Stop::refused(
            "Payout review hold reason must be 1\u{2013}500 characters.",
        ));
    }
    let reference = match words.get("sourceReference") {
        None | Some(Value::Null) => None,
        Some(_) => match text("sourceReference") {
            Some(reference) if !reference.is_empty() => Some(reference),
            _ => {
                return Err(Stop::refused(
                    "Payout review hold sourceReference is invalid.",
                ));
            }
        },
    };
    Ok(json!({
        "factSchemaVersion": 1,
        "accountId": js::trim(account),
        "reason": reason,
        "source": source.name(),
        "sourceReference": reference,
    }))
}

impl Decider<'_> {
    /// `requireOtherAccount`: what is said to a person who belongs to the account, whichever one they are signed
    /// in to, and while that cannot be told.
    async fn may_not(&self, account: &str) -> Option<Told> {
        if account == self.account {
            return Some(Told::OwnAccount);
        }
        let accounts = memberships::of(self.identity, self.user, Some(self.account)).await;
        let Some(accounts) = accounts else {
            return Some(Told::AccountsUnread);
        };
        let is_own = accounts.iter().any(|own| own == account);
        is_own.then_some(Told::OwnAccount)
    }

    /// Holds an account or releases it. `words` says why.
    pub async fn decide(
        &self,
        account: &str,
        decision: Decision,
        source: Source,
        words: &Value,
    ) -> Result<Told, Stop> {
        // The stream is named after the trimmed id, so that is the account to look at and to decide about.
        let account = js::trim(account);
        if let Some(refused) = self.may_not(account).await {
            return Ok(refused);
        }
        let mut attempt = 1;
        loop {
            match self.decided(account, decision, source, words).await {
                Err(Stop::Overtaken) if attempt < ATTEMPTS => attempt += 1,
                told => break told,
            }
        }
    }

    async fn decided(
        &self,
        account: &str,
        decision: Decision,
        source: Source,
        words: &Value,
    ) -> Result<Told, Stop> {
        let stream = stream(account)
            .ok_or_else(|| Stop::refused("Payout review hold stream requires an account id."))?;
        let history = documents::history(self.settlement, &stream).await?;
        let last = history.last().map(|event| Last {
            kind: &event.kind,
            account: event.payload.get("accountId"),
        });
        let version = history.len();
        let Some((kind, payload)) = decision.of(last.as_ref(), account, source, words)? else {
            return Ok(Told::Unchanged(version));
        };
        let event = NewEvent {
            kind,
            payload,
            metadata: Value::Null,
        };
        let events = [(stream.as_str(), version, event)];
        self.maker.append(self.settlement, NAME, &events).await?;
        Ok(match decision {
            Decision::Place => Told::Placed(version + 1),
            Decision::Release => Told::Released(version + 1),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told(refused: Result<impl std::fmt::Debug, Stop>) -> String {
        match refused {
            Err(Stop::Refused(message)) => message,
            other => panic!("it is {other:?}"),
        }
    }

    #[test]
    fn a_hold_is_changed_once() {
        let words = json!({ "reason": " Look. " });
        let own = json!("acc_1");
        let last = |kind| Last {
            kind,
            account: Some(&own),
        };
        for (decision, last, kind) in [
            (Decision::Place, None, Some(PLACED)),
            (Decision::Place, Some(last(RELEASED)), Some(PLACED)),
            (Decision::Place, Some(last(PLACED)), None),
            (Decision::Release, None, Some(RELEASED)),
            (Decision::Release, Some(last(PLACED)), Some(RELEASED)),
            (Decision::Release, Some(last(RELEASED)), None),
        ] {
            for source in [Source::Operator, Source::RiskAlert] {
                let stored = decision.of(last.as_ref(), "acc_1", source, &words).unwrap();
                assert_eq!(stored.map(|(kind, _)| kind), kind, "{decision:?} {last:?}");
            }
        }
    }

    #[test]
    fn a_stream_of_another_account_is_not_decided_about() {
        let mismatch = "Payout review hold stream account does not match command.";
        let nobody = Value::Null;
        let own = json!("acc_1");
        let of = |account| {
            let last = Last {
                kind: RELEASED,
                account,
            };
            // It is found before anything is said of the words.
            Decision::Place.of(Some(&last), " acc_1", Source::Operator, &json!({}))
        };
        assert_eq!(told(of(Some(&own))), mismatch);
        assert_eq!(told(of(None)), mismatch);
        assert_ne!(told(of(Some(&nobody))), mismatch);
    }

    #[test]
    fn a_fact_says_why_in_words_without_the_spaces_around_them() {
        let longest = "\u{1f409}".repeat(250);
        for (words, source, reason, reference) in [
            (
                json!({ "reason": "\u{a0}Look.\n" }),
                "operator",
                "Look.",
                Value::Null,
            ),
            (
                json!({ "reason": "Look.", "sourceReference": null }),
                "operator",
                "Look.",
                Value::Null,
            ),
            (
                json!({ "reason": longest, "sourceReference": " case 1 ", "source": "operator" }),
                "risk-alert",
                longest.as_str(),
                json!("case 1"),
            ),
        ] {
            let stored = json!({
                "factSchemaVersion": 1,
                "accountId": "acc_1",
                "reason": reason,
                "source": source,
                "sourceReference": reference,
            });
            let source = match source {
                "operator" => Source::Operator,
                _ => Source::RiskAlert,
            };
            assert_eq!(fact(" acc_1 ", source, &words), Ok(stored));
        }
        for words in [
            json!({}),
            json!([]),
            json!("Look."),
            json!({ "reason": 5 }),
            json!({ "reason": " \t" }),
            json!({ "reason": format!("{longest}."), "sourceReference": "" }),
        ] {
            let said = told(fact("acc_1", Source::Operator, &words));
            assert_eq!(
                said,
                "Payout review hold reason must be 1\u{2013}500 characters."
            );
        }
        for reference in [json!(""), json!(" "), json!(5), json!(["x"]), json!(false)] {
            let words = json!({ "reason": "Look.", "sourceReference": reference });
            let said = told(fact("acc_1", Source::Operator, &words));
            assert_eq!(said, "Payout review hold sourceReference is invalid.");
        }
    }
}
