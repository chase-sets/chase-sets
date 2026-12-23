use crate::{LIMIT, Reason, direction, hold_stream, reveal, review_stream, role};
use chase_sets_marketplace_review_moderation_runner::Stop;
use chase_sets_marketplace_review_source_runner::{notify::REMINDER, postgres::invite};
use chase_sets_marketplace_review_support_runner::held_directions;
use chase_sets_projection_runner::postgres::{
    Handler,
    append::now,
    job::{Job, Write, run_job_fenced},
};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
};
use std::num::NonZeroU32;
use std::time::Duration;

/// `listPendingCounterpartPairs`.
pub(crate) const PAIRS: &str =
    "SELECT a.order_id, a.review_id AS review_id, b.review_id AS counterpart_review_id
     FROM marketplace_review_pages AS a
     INNER JOIN marketplace_review_pages AS b
       ON a.order_id = b.order_id
      AND a.author_account_id = b.subject_account_id
      AND a.subject_account_id = b.author_account_id
     WHERE a.status = 'active'
       AND a.revealed_at IS NULL
       AND a.held = false
       AND b.status = 'active'
       AND b.revealed_at IS NULL
       AND b.held = false
       AND a.review_id < b.review_id
     LIMIT $1";

/// `listPendingReviewsPastWindow`.
pub(crate) const EXPIRED: &str = "SELECT review_id, order_id, author_role
     FROM marketplace_review_pages
     WHERE status = 'active'
       AND revealed_at IS NULL
       AND held = false
       AND review_window_expires_at IS NOT NULL
       AND review_window_expires_at <= $1::text::timestamptz
     ORDER BY review_window_expires_at ASC, review_id ASC
     LIMIT $2";

/// `listReviewOpportunityReminderCandidates`.
pub(crate) const REMINDERS: &str = "SELECT
       eligibility.order_id,
       eligibility.author_account_id,
       eligibility.subject_account_id,
       eligibility.author_role,
       eligibility.eligible_at::text AS eligible_at
     FROM marketplace_review_eligibility_pages AS eligibility
     LEFT JOIN marketplace_review_pages AS active
       ON active.order_id = eligibility.order_id
      AND active.author_account_id = eligibility.author_account_id
      AND active.subject_account_id = eligibility.subject_account_id
      AND active.status = 'active'
     WHERE eligibility.reminder_notified_at IS NULL
       AND eligibility.submission_state = 'allowed'
       AND active.review_id IS NULL
       AND eligibility.reminder_armed_at + INTERVAL '7 days' <= $1::text::timestamptz
       AND eligibility.effective_deadline_at > $1::text::timestamptz
     ORDER BY eligibility.reminder_armed_at ASC, eligibility.order_id ASC
     LIMIT $2";

/// `markReviewOpportunityReminderNotified`.
pub(crate) const REMINDED: &str = "UPDATE marketplace_review_eligibility_pages
     SET reminder_notified_at = $4::text::timestamptz
     WHERE order_id = $1
       AND author_account_id = $2
       AND subject_account_id = $3";

const fn schedule(name: &'static str) -> Schedule {
    Schedule {
        name,
        target: "marketplace",
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(40),
    }
}

/// One leased pass of `marketplace.review-window-sweep`.
pub async fn run_window(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&Window, interval_ms, target, control, owner).await
}

/// One leased pass of `marketplace.review-opportunity-reminder-sweep`.
pub async fn run_reminders(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&Reminders, interval_ms, target, control, owner).await
}

/// What the window sweep found ready to be seen.
pub enum Ready {
    /// Both parties' reviews of an order.
    Pair { order: String, reviews: [String; 2] },
    /// One whose window passed by `now`, the one time the sweep runs at.
    Expired {
        order: String,
        review: String,
        role: String,
        now: String,
    },
}

/// Public so the host's registry reads its schedule.
pub struct Window;
impl Job for Window {
    const SCHEDULE: Schedule = schedule("marketplace.review-window-sweep");
    type Item = Ready;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Ready>, Error> {
        let now = now()?;
        let mut ready = Vec::new();
        let statement = handler.prepare(PAIRS).await?;
        for row in handler.query(&statement, &[&LIMIT]).await? {
            ready.push(Ready::Pair {
                order: row.try_get(0).map_err(|_| Error::State)?,
                reviews: [
                    row.try_get(1).map_err(|_| Error::State)?,
                    row.try_get(2).map_err(|_| Error::State)?,
                ],
            });
        }
        let statement = handler.prepare(EXPIRED).await?;
        for row in handler.query(&statement, &[&now, &LIMIT]).await? {
            ready.push(Ready::Expired {
                review: row.try_get(0).map_err(|_| Error::State)?,
                order: row.try_get(1).map_err(|_| Error::State)?,
                role: row.try_get(2).map_err(|_| Error::State)?,
                now: now.clone(),
            });
        }
        Ok(ready)
    }

    async fn run(&self, handler: &mut Handler<'_>, ready: &Ready) -> Result<bool, Error> {
        let (Ready::Pair { order, .. } | Ready::Expired { order, .. }) = ready;
        let hold = handler.target_stream(&hold_stream(order)).await?;
        let held = held_directions(&hold).map_err(|_| Error::State)?;
        let (reviews, reason, at) = match ready {
            Ready::Pair { reviews, .. } => {
                if !held.is_empty() {
                    return Ok(false);
                }
                (reviews.as_slice(), Reason::CounterpartSubmitted, now()?)
            }
            Ready::Expired {
                review, role, now, ..
            } => {
                if held.contains(&direction(role)) {
                    return Ok(false);
                }
                (
                    std::slice::from_ref(review),
                    Reason::WindowExpired,
                    now.clone(),
                )
            }
        };
        let mut writes = Vec::new();
        for review in reviews {
            let stream = review_stream(review);
            let history = handler.target_stream(&stream).await?;
            writes.push(Write {
                events: reveal(&history, reason, &at).map_err(stopped)?,
                length: history.len(),
                stream,
            });
        }
        handler.append_as_system(writes).await
    }
}

/// A party who may still review an order and has not.
pub struct Unwritten {
    order: String,
    author: String,
    subject: String,
    role: String,
    /// PostgreSQL's text of when the order became reviewable.
    eligible: String,
    /// The one time the sweep runs at.
    now: String,
}

/// Public so the host's registry reads its schedule.
pub struct Reminders;
impl Job for Reminders {
    const SCHEDULE: Schedule = schedule("marketplace.review-opportunity-reminder-sweep");
    type Item = Unwritten;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Unwritten>, Error> {
        let now = now()?;
        let statement = handler.prepare(REMINDERS).await?;
        let rows = handler.query(&statement, &[&now, &LIMIT]).await?;
        rows.iter()
            .map(|row| {
                Ok(Unwritten {
                    order: row.try_get(0).map_err(|_| Error::State)?,
                    author: row.try_get(1).map_err(|_| Error::State)?,
                    subject: row.try_get(2).map_err(|_| Error::State)?,
                    role: row.try_get(3).map_err(|_| Error::State)?,
                    eligible: row.try_get(4).map_err(|_| Error::State)?,
                    now: now.clone(),
                })
            })
            .collect()
    }

    async fn run(&self, handler: &mut Handler<'_>, item: &Unwritten) -> Result<bool, Error> {
        let Unwritten {
            order,
            author,
            subject,
            eligible,
            now,
            ..
        } = item;
        let role = role(&item.role).ok_or(Error::Handler)?;
        let party = (order.as_str(), author.as_str(), subject.as_str(), role);
        invite(handler, &REMINDER, party, eligible, now).await?;
        let statement = handler.prepare(REMINDED).await?;
        handler
            .execute(&statement, &[order, author, subject, now])
            .await?;
        Ok(true)
    }
}

fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Time => Error::State,
    }
}
