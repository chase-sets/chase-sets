//! One run: the list a seller asked for, the labels they confirmed, or the file eBay has
//! (`work`, `list`, `send` and `follow`).
use super::{
    Halt, on,
    read::{self, ATTEMPTS, current},
    settle, standing,
    store::{CONFIRMED_SECONDS, Claim, Outcome, Stage},
};
use crate::{
    Reason,
    feed::{Asking, Failed},
    file::{self, Answer},
    labels::{Choice, MOST},
};
use chase_sets_channels_ebay::{PROVIDER, postgres::grant};
use chase_sets_channels_ebay_listing_check_runner::postgres::{Pass, budget};
use chase_sets_channels_outbound_operations_runner::postgres::{
    held::{self, Cutover},
    writers::ConnectionHealth,
};
use chase_sets_projection_runner::{
    notes,
    postgres::{Error, Handler, append},
};
use std::time::Duration;
use tokio::time::Instant;
use zeroize::Zeroizing;

/// Confirmed labels are sent in the pass that read the listings again until it is this old.
/// Otherwise the next pass sends them, which goes by the same read.
pub(crate) const SENT: Duration = Duration::from_secs(20);
/// No upload starts after this, so that what eBay answers is recorded within the pass.
pub(crate) const UPLOADED: Duration = Duration::from_secs(45);
/// eBay is asked about a file until the pass is this old.
pub(crate) const ASKED: Duration = Duration::from_secs(65);
/// eBay takes a file within an hour of making its task, so a task without one after this
/// never gets it. In seconds, as the ones below.
pub(crate) const UPLOAD_WINDOW: f64 = 65.0 * 60.0;
/// eBay works through a small file in minutes. After this its answer no longer counts as on
/// its way.
pub(crate) const ANSWERED: f64 = 24.0 * 3600.0;
/// eBay's words for a task it has no file for, one it is working on and one with a result
/// file.
const WITHOUT_FILE: &str = "CREATED";
const WORKING: [&str; 2] = ["QUEUED", "IN_PROCESS"];
const DONE: [&str; 3] = ["COMPLETED", "COMPLETED_WITH_ERROR", "PARTIALLY_PROCESSED"];

/// Does the one thing that has waited longest. False when nothing has.
pub(super) async fn work(pass: &Pass<'_, '_>, enabled: bool) -> Result<bool, Error> {
    let environment = pass.ebay.environment().as_str();
    let claimed = on(pass, async |handler: &mut Handler<'_>| {
        Ok(Claim::take(handler, environment, enabled).await?)
    });
    let Some(claim) = claimed.await.map_err(Halt::error)? else {
        return Ok(false);
    };
    let came = match claim.stage {
        Stage::Reading => list(pass, &claim).await,
        Stage::Confirmed => send(pass, &claim).await,
        Stage::Sent => follow(pass, &claim).await,
    };
    let came = match came {
        Ok(came) => Ok(came),
        Err(Halt::Failed(error)) => Err(error),
        Err(_) => Ok(false),
    };
    pass.note(format!("label run {}", claim.connection), came);
    Ok(true)
}

async fn list(pass: &Pass<'_, '_>, claim: &Claim) -> Result<bool, Halt> {
    let Some(mut found) = read::listings(pass, claim).await? else {
        return Ok(false);
    };
    found.list.choices.truncate(MOST);
    on(pass, async |handler: &mut Handler<'_>| {
        claim.finish_list(handler, &found.list).await?;
        if let Some(reservation) = &found.reservation {
            budget::settle(handler, reservation).await?;
        }
        Ok(())
    })
    .await?;
    Ok(true)
}

/// Has the run tried again after `seconds`. It came to nothing yet.
async fn later(
    pass: &Pass<'_, '_>,
    claim: &Claim,
    seconds: f64,
    uncounted: bool,
) -> Result<bool, Halt> {
    settle(pass, async |handler: &mut Handler<'_>| {
        claim.postpone(handler, seconds, uncounted).await
    })
    .await?;
    Ok(false)
}

/// Ends a run of which nothing was sent.
async fn give_up(pass: &Pass<'_, '_>, claim: &Claim, choices: &[Choice]) -> Result<bool, Halt> {
    settle(pass, async |handler: &mut Handler<'_>| {
        claim.write(handler, choices, "not-sent").await?;
        claim.finish(handler, &[], "not-sent").await?;
        if let Some(reservation) = &claim.reservation {
            budget::settle(handler, reservation).await?;
        }
        Ok(())
    })
    .await?;
    Ok(false)
}

/// Ends a confirmed run whose stored choices cannot be read, so that the seller can ask for a
/// new list. Nothing was sent of it.
async fn unreadable(pass: &Pass<'_, '_>, claim: &Claim) -> Result<bool, Halt> {
    settle(pass, async |handler: &mut Handler<'_>| {
        claim.fail(handler, Reason::Incomplete.as_str()).await?;
        if let Some(reservation) = &claim.reservation {
            budget::settle(handler, reservation).await?;
        }
        Ok(())
    })
    .await?;
    Ok(false)
}

/// Whether an operator or the connection's health holds changes to this seller's eBay back.
async fn holds(handler: &mut Handler<'_>, claim: &Claim) -> Result<bool, Error> {
    let at = append::now()?;
    let killed = held::kill_switch(handler, &at).await?;
    let held = held::sources(
        handler,
        &mut ConnectionHealth,
        Cutover::Read,
        killed.as_ref(),
        (&claim.connection, PROVIDER),
        &at,
    )
    .await?;
    Ok(!held.is_empty())
}

/// What eBay is asked with. None when the seller's access cannot be used right now, which a
/// later try may find fixed.
async fn token(pass: &Pass<'_, '_>, claim: &Claim) -> Result<Option<Zeroizing<String>>, Halt> {
    on(pass, async |handler: &mut Handler<'_>| {
        let grant = grant(handler, pass.custody, &claim.account, &claim.connection).await?;
        Ok(grant.map(|grant| grant.access_token))
    })
    .await
}

async fn send(pass: &Pass<'_, '_>, claim: &Claim) -> Result<bool, Halt> {
    let Ok(choices) = &claim.choices() else {
        return unreadable(pass, claim).await;
    };
    if claim.confirmed.is_some_and(|age| age > CONFIRMED_SECONDS) {
        return give_up(pass, claim, choices).await;
    }
    let free = on(pass, async |handler: &mut Handler<'_>| {
        let grant = grant(handler, pass.custody, &claim.account, &claim.connection).await?;
        Ok(grant.is_some() && !holds(handler, claim).await?)
    });
    if !free.await? {
        return later(pass, claim, 120.0, true).await;
    }
    let Some(found) = read::listings(pass, claim).await? else {
        return Ok(false);
    };
    let (choices, changed) = current(choices, &found.list);
    on(pass, async |handler: &mut Handler<'_>| {
        claim.write(handler, &changed, "changed").await?;
        if let Some(reservation) = &found.reservation {
            budget::settle(handler, reservation).await?;
        }
        if choices.is_empty() {
            claim.finish(handler, &[], "not-sent").await
        } else {
            claim.end_check(handler, &choices).await
        }
    })
    .await?;
    if choices.is_empty() {
        return Ok(true);
    }
    if Instant::now() > pass.at(SENT) {
        return later(pass, claim, 0.0, true).await;
    }

    let document = file::document(&choices).ok_or(Error::State)?;
    let Some(token) = token(pass, claim).await? else {
        return later(pass, claim, 60.0, false).await;
    };
    let asking = |token| Asking {
        ebay: pass.ebay,
        token,
        until: pass.at(ASKED),
    };
    let task = match asking(&token).create().await {
        Ok(task) => task,
        Err(failed) => {
            warn(claim, claim.task.as_deref(), &failed);
            // Without a file eBay did nothing, so the next try starts with a new task.
            if failed.refused || claim.attempts >= ATTEMPTS {
                return give_up(pass, claim, &choices).await;
            }
            return later(pass, claim, 60.0 * f64::from(claim.attempts), false).await;
        }
    };
    on(pass, async |handler: &mut Handler<'_>| {
        claim.save_task(handler, &task).await
    })
    .await?;
    let token = match upload(pass, claim, &choices).await? {
        Upload::Held => return later(pass, claim, 120.0, false).await,
        Upload::Late => return give_up(pass, claim, &choices).await,
        Upload::Started(token) => token,
    };
    if let Err(failed) = asking(&token).upload(&task, &document).await {
        warn(claim, Some(&task), &failed);
        if failed.refused {
            return finish(pass, claim, &[], "not-sent").await;
        }
    }
    later(pass, claim, 10.0, false).await?;
    Ok(true)
}

enum Upload {
    /// Not now: the seller's access or setup, a hold, or the time that is left.
    Held,
    /// The seller confirmed too long ago.
    Late,
    /// The labels may now be on their way.
    Started(Zeroizing<String>),
}

/// The last look at the connection, the hold and the age of the confirmation. The upload
/// follows at once.
async fn upload(pass: &Pass<'_, '_>, claim: &Claim, choices: &[Choice]) -> Result<Upload, Halt> {
    let started = on(pass, async |handler: &mut Handler<'_>| {
        let state = standing(pass, handler, claim.seller()).await?;
        if holds(handler, claim).await? || Instant::now() > pass.at(UPLOADED) {
            return Ok(Upload::Held);
        }
        let started = claim.start_upload(handler, choices).await?;
        Ok(if started {
            Upload::Started(state.token)
        } else {
            Upload::Late
        })
    });
    match started.await {
        Err(Halt::For(_)) => Ok(Upload::Held),
        started => started,
    }
}

async fn finish(
    pass: &Pass<'_, '_>,
    claim: &Claim,
    answers: &[Outcome],
    otherwise: &str,
) -> Result<bool, Halt> {
    settle(pass, async |handler: &mut Handler<'_>| {
        claim.finish(handler, answers, otherwise).await
    })
    .await?;
    Ok(true)
}

/// Finds out what became of a file eBay has, or may have. Never sends it again.
async fn follow(pass: &Pass<'_, '_>, claim: &Claim) -> Result<bool, Halt> {
    let (Some(task), Some(uploaded)) = (claim.task.as_deref(), claim.uploaded) else {
        return Err(Error::State.into());
    };
    if let Some(token) = token(pass, claim).await? {
        let asking = Asking {
            ebay: pass.ebay,
            token: &token,
            until: pass.at(ASKED),
        };
        match answer(claim, &asking, task, uploaded).await {
            Ok(Followed::Answered(answers)) => {
                return finish(pass, claim, &answers, "unknown").await;
            }
            Ok(Followed::Ended(otherwise)) => return finish(pass, claim, &[], otherwise).await,
            Ok(Followed::Working) => {}
            Err(failed) => {
                warn(claim, Some(task), &failed);
                // Once the task or its file stays gone, only the listings themselves can
                // still tell.
                if failed.refused && uploaded > CONFIRMED_SECONDS {
                    return finish(pass, claim, &[], "unknown").await;
                }
            }
        }
    }
    if uploaded > ANSWERED {
        return finish(pass, claim, &[], "unknown").await;
    }
    later(pass, claim, pause(claim.attempts), false).await
}

/// The wait before eBay is asked about a file again, in seconds.
pub(crate) fn pause(attempts: i32) -> f64 {
    (10.0 * 2f64.powi(attempts.min(6))).min(600.0)
}

enum Followed {
    Answered(Vec<Outcome>),
    /// Without answers, so every label is this now.
    Ended(&'static str),
    Working,
}

async fn answer(
    claim: &Claim,
    asking: &Asking<'_>,
    task: &str,
    uploaded: f64,
) -> Result<Followed, Failed> {
    let status = asking.status(task).await?;
    let (status, tasked) = (status.as_str(), claim.tasked.unwrap_or(0.0));
    let connection = &claim.connection;
    notes::info(format_args!(
        "[channels] eBay's status for a label file connection={connection} task={task} status={status} seconds_since_task={tasked:.0} seconds_since_upload={uploaded:.0}"
    ));
    if DONE.contains(&status) {
        let file = asking.result(task).await?;
        let Some(answers) = file::answers(&file, &claim.listings()) else {
            notes::warn(format_args!(
                "[channels] eBay's answers to a label file could not be read connection={connection} task={task}"
            ));
            return Ok(Followed::Ended("unknown"));
        };
        let answers = answers.into_iter().map(|(listing_id, answer)| {
            let (status, message) = match answer {
                Answer::Accepted => ("accepted", None),
                Answer::Refused(message) => ("refused", message),
            };
            Outcome {
                listing_id,
                status,
                message,
            }
        });
        return Ok(Followed::Answered(answers.collect()));
    }
    if status == WITHOUT_FILE {
        return Ok(if tasked > UPLOAD_WINDOW {
            Followed::Ended("not-sent")
        } else {
            Followed::Working
        });
    }
    if WORKING.contains(&status) {
        return Ok(Followed::Working);
    }
    notes::warn(format_args!(
        "[channels] eBay ended a label file without answers connection={connection} task={task} status={status}"
    ));
    Ok(Followed::Ended("unknown"))
}

/// Says which step did not work, in our words and eBay's numbers only.
fn warn(claim: &Claim, task: Option<&str>, failed: &Failed) {
    let status = failed.status.map(|status| status.to_string());
    let ids: Vec<String> = failed.ids.iter().map(i64::to_string).collect();
    notes::warn(format_args!(
        "[channels] a step of an eBay label file did not work connection={} task={} step={} kind={} status={} error_ids={}",
        claim.connection,
        task.unwrap_or("none"),
        failed.step.as_str(),
        if failed.refused {
            "refused"
        } else {
            "unavailable"
        },
        status.as_deref().unwrap_or("none"),
        ids.join(","),
    ));
}
