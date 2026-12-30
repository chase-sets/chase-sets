//! `applyKeptWalletFundingFacts` for a scheduled job of Settlement's, which has no source
//! session: it reads Payments in a step of its own.
use super::*;
use chase_sets_projection_runner::postgres::steps::Steps;
use std::time::Duration;

const SETTLEMENT: &str = "settlement";
const PAYMENTS: &str = "payments";
/// How often an account is taken when another writer moves its wallet or adds a fact
/// meanwhile.
const TRIES: usize = 3;
/// How long after its `until` a pass still takes the account it is at once more, or asks
/// Payments for it.
const OVERTIME: Duration = Duration::from_secs(2);

/// What came of one account that was due.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CaughtUp {
    /// Its facts are applied. Whether there still were any.
    Applied(bool),
    /// A fact of it is now held for an operator. The others are applied, or one of them
    /// waits as in `Waits`.
    Held,
    /// A fact of it could not be applied. It waits, and the later ones behind it.
    Waits,
    /// It could not be settled, nor could that be recorded. The next pass takes it again.
    Unavailable,
}

/// The waiting facts of up to `limit` accounts, each account in a transaction of its own.
/// No account is begun once the pass has run for `until`. While added funds are off
/// nothing is read. An error other than of the pass itself never leaves here: `Err` ends
/// the pass.
///
/// The answer names each account with what came of it. One entry without an account says
/// that the accounts could not be listed.
pub async fn catch_up_kept(
    steps: &mut Steps<'_>,
    limit: &'static str,
    until: Duration,
) -> Result<Vec<(Option<String>, CaughtUp)>, Error> {
    if !*PREPAID.get().ok_or(Error::State)? {
        return Ok(Vec::new());
    }
    let due = async |handler: &mut Handler<'_>| {
        let due = rows(handler, sql::DUE, [limit, &now()?]).await?;
        let accounts = due.iter().map(|row| text(row, "account_id"));
        accounts.map(|id| id.map(str::to_owned)).collect()
    };
    let accounts: Vec<String> = match ended(steps.on(SETTLEMENT, due).await)? {
        Some(accounts) => accounts,
        None => return Ok(vec![(None, CaughtUp::Unavailable)]),
    };
    let mut settled = Vec::new();
    let mut asks = true;
    for account in accounts {
        if steps.elapsed() >= until {
            break;
        }
        let came = catch_up_account(steps, &account, until + OVERTIME, &mut asks).await?;
        settled.push((Some(account), came));
    }
    Ok(settled)
}

/// Settles one account, and tries again only before `last`. `asks` says whether Payments
/// can still be asked in this pass: after one read that failed it is not asked again.
async fn catch_up_account(
    steps: &mut Steps<'_>,
    account: &str,
    last: Duration,
    asks: &mut bool,
) -> Result<CaughtUp, Error> {
    for attempt in 0..TRIES {
        if attempt > 0 && steps.elapsed() >= last {
            break;
        }
        let failures = async |handler: &mut Handler<'_>| failed_refunds(handler, account).await;
        let Some(failures) = ended(steps.on(SETTLEMENT, failures).await)? else {
            continue;
        };
        let mut answers = Answers::default();
        for (event, stream) in failures {
            answers.asked.insert(event);
            // The facts that need a stream that is not read wait, as when the incumbent
            // cannot ask.
            if !*asks || answers.histories.contains_key(&stream) || steps.elapsed() >= last {
                continue;
            }
            let read = async |handler: &mut Handler<'_>| handler.stored_stream(&stream).await;
            let history = match steps.on(PAYMENTS, read).await {
                Ok(history) => Some(history),
                Err(Error::Handler) => None,
                Err(error) => {
                    ended::<()>(Err(error))?;
                    *asks = false;
                    continue;
                }
            };
            answers.histories.insert(stream, history);
        }
        let settle = async |handler: &mut Handler<'_>| {
            let mut tally = Tally::default();
            let payments = Payments::Read(&answers);
            let came = match settle(handler, payments, account, None, &mut tally).await {
                Ok(()) => CaughtUp::Applied(tally.applied > 0),
                Err(Halted::Waiting(why)) => {
                    failed(handler, account, why).await?;
                    CaughtUp::Waits
                }
                // Nothing arrives here.
                Err(Halted::Arriving) => return Err(Error::State),
                Err(Halted::Ends(error)) => return Err(error),
            };
            // A later pass finds what is held no more, but takes what waits again.
            Ok(if tally.held > 0 { CaughtUp::Held } else { came })
        };
        if let Some(came) = ended(steps.on(SETTLEMENT, settle).await)? {
            return Ok(came);
        }
    }
    // Like the incumbent's, whatever stopped it: the account waits longer each time and
    // an operator sees it.
    let record = async |handler: &mut Handler<'_>| failed(handler, account, UNSETTLED).await;
    let recorded = ended(steps.on(SETTLEMENT, record).await)?;
    Ok(recorded.map_or(CaughtUp::Unavailable, |()| CaughtUp::Waits))
}

/// The account's waiting refund failures in the order they came, each with the stream of
/// its funding in Payments.
async fn failed_refunds(
    handler: &Handler<'_>,
    account: &str,
) -> Result<Vec<(String, String)>, Error> {
    let mut failures = Vec::new();
    for row in rows(handler, sql::WAITING, [account]).await? {
        let Received { fact, .. } = received(row.get("fact"))?;
        if fact.failed_refund().map_err(stopped)?.is_some() {
            let stream = funding_stream(&fact.funding);
            failures.push((fact.event, stream));
        }
    }
    Ok(failures)
}

/// What a step did, or none when only the step failed. An error that ends the pass is one.
fn ended<T>(step: Result<T, Error>) -> Result<Option<T>, Error> {
    match step {
        Ok(done) => Ok(Some(done)),
        Err(error @ (Error::Lease | Error::Drain)) => Err(error),
        Err(_) => Ok(None),
    }
}
