use crate::{FollowUp, Leave, Mail, Message, Outcome, render, retry_seconds, template::commercial};
use chase_sets_projection_runner::postgres::{
    Audit, Handler,
    append::{Context, Decided},
    job::Schedule,
    steps::{Steps, run_steps_fenced},
    sweeps::Failed,
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_ses_email::{Email, Ses};
use chrono::{DateTime, SecondsFormat, TimeDelta, Utc};
use std::{collections::HashMap, num::NonZeroU32, time::Duration};

const NOTIFICATIONS: &str = "notifications";
const FEEDBACK: &str = "customer-feedback";
const REPORTED: &str = "notifications.customer-feedback.delivery-reported";

const BATCH: i64 = 10;
/// `DEFAULT_CLAIM_TTL_MS`, renewed before each delivery.
pub(crate) const CLAIM: TimeDelta = TimeDelta::seconds(60);
/// No batch is claimed later in a pass than this,
pub(crate) const CLAIMING: Duration = Duration::from_secs(15);
/// and no delivery starts later than this, so one that takes its longest is
/// recorded before the pass ends.
pub(crate) const DELIVERING: Duration = Duration::from_secs(30);

/// The incumbent's outbox statements, each time and limit bound as its own type.
pub(crate) const CLAIM_DUE: &str = "WITH exhausted AS (
  SELECT outbox_id
  FROM notification_outbox
  WHERE status = 'sending'
    AND claimed_until <= $1::timestamptz
    AND attempt_count >= max_attempts
  ORDER BY claimed_until ASC, outbox_id ASC
  LIMIT $2
  FOR UPDATE SKIP LOCKED
),
recovered AS (
  UPDATE notification_outbox AS outbox
  SET status = 'failed',
      claim_owner_id = NULL,
      claimed_until = NULL,
      last_error = $5,
      updated_at = $1
  FROM exhausted
  WHERE outbox.outbox_id = exhausted.outbox_id
  RETURNING outbox.outbox_id
),
replayed AS (
  SELECT outbox_id
  FROM notification_outbox
  WHERE status = 'pending'
    AND next_attempt_at <= $1::timestamptz
    AND created_at >= source_occurred_at + $6::text::interval
  ORDER BY next_attempt_at ASC, outbox_id ASC
  LIMIT $2
  FOR UPDATE SKIP LOCKED
),
suppressed AS (
  UPDATE notification_outbox AS outbox
  SET status = 'failed',
      last_error = $7,
      updated_at = $1
  FROM replayed
  WHERE outbox.outbox_id = replayed.outbox_id
  RETURNING outbox.outbox_id
),
claimable AS (
  SELECT outbox_id
  FROM notification_outbox
  WHERE (
      (
        status = 'pending'
        AND next_attempt_at <= $1::timestamptz
        AND attempt_count < max_attempts
        AND created_at < source_occurred_at + $6::text::interval
      )
      OR (
        status = 'sending'
        AND claimed_until <= $1::timestamptz
        AND attempt_count < max_attempts
      )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM recovered
      WHERE recovered.outbox_id = notification_outbox.outbox_id
    )
  ORDER BY next_attempt_at ASC, outbox_id ASC
  LIMIT $2
  FOR UPDATE SKIP LOCKED
)
UPDATE notification_outbox AS outbox
SET status = 'sending',
    attempt_count = outbox.attempt_count + 1,
    claim_owner_id = $3,
    claimed_until = $4,
    updated_at = $1
FROM claimable
WHERE outbox.outbox_id = claimable.outbox_id
RETURNING
  outbox.outbox_id,
  outbox.delivery_id,
  outbox.message_json,
  outbox.channel_json,
  outbox.source_event_id,
  outbox.source_global_position,
  outbox.source_occurred_at,
  outbox.projection_name,
  outbox.status,
  outbox.attempt_count,
  outbox.max_attempts,
  outbox.created_at,
  outbox.updated_at,
  outbox.next_attempt_at,
  outbox.last_error";
pub(crate) const RENEW: &str = "UPDATE notification_outbox
SET claimed_until = $4,
    updated_at = $1
WHERE delivery_id = $2
  AND claim_owner_id = $3
  AND status = 'sending'
  AND claimed_until > $1::timestamptz";
pub(crate) const MARK_SENT: &str = "UPDATE notification_outbox
SET status = 'sent',
    provider_name = $2,
    provider_message_id = $3,
    accepted_at = $4,
    sent_at = $1,
    claim_owner_id = NULL,
    claimed_until = NULL,
    last_error = NULL,
    updated_at = $1
WHERE delivery_id = $5";
pub(crate) const MARK_FAILED: &str = "UPDATE notification_outbox
SET status = $2,
    claim_owner_id = NULL,
    claimed_until = NULL,
    next_attempt_at = COALESCE($3::timestamptz, next_attempt_at),
    last_error = $4,
    updated_at = $1
WHERE delivery_id = $5
  AND claim_owner_id = $6
  AND attempt_count = $7
  AND status = 'sending'";
/// Gives back claims whose delivery never started, with the attempt each counted.
const RELEASE: &str = "UPDATE notification_outbox
SET status = 'pending',
    attempt_count = attempt_count - 1,
    claim_owner_id = NULL,
    claimed_until = NULL,
    updated_at = $1
WHERE delivery_id = ANY($2)
  AND claim_owner_id = $3
  AND status = 'sending'";
/// The incumbent's `createPostgresWebNotificationAdapter`.
pub(crate) const SHOW: &str = "INSERT INTO web_notifications (
  delivery_id,
  user_id,
  account_id,
  message_type,
  criticality,
  title,
  body,
  action_href,
  correlation_id,
  source_idempotency_key,
  created_at
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
ON CONFLICT (delivery_id) DO NOTHING";
pub(crate) const PREFERENCES: &str = "SELECT preference_key, enabled
FROM notification_preferences
WHERE account_id = $1";

pub(crate) const STRANDED: &str = "attempts exhausted after crash";
pub(crate) const RETENTION: &str = "30 days";
pub(crate) const REPLAYED: &str = "not sent: created after the outbox retention horizon";

/// The context whose outbox holds waitlist emails.
const WAITLIST: &str = "public-presence";
/// The policy with our postal address.
pub(crate) const WAITLIST_POLICY: &str = "public-presence.waitlist-emails";
/// Its own `readWaitlistSend`, verbatim: whether the claim still holds and until when, what the address the email's
/// link belongs to chose, and our postal address as it is now, all at the same time and by the database's clock.
pub(crate) const WAITLIST_SEND: &str = "SELECT choice.link_key IS NOT NULL AS known, choice.stopped_at IS NOT NULL AS stopped,
             LEAST(outbox.claimed_until, policy.effective_until) AS valid_until, policy.postal_address
           FROM notification_outbox AS outbox
           LEFT JOIN LATERAL
             (SELECT effective_until, NULLIF(btrim(regexp_replace(value->>'postalAddress', '[[:space:]]+', ' ', 'g')), '') AS postal_address
                FROM platform_policy_documents
                WHERE policy_key = $4 AND status = 'active' AND effective_from <= clock_timestamp()
                  AND (effective_until IS NULL OR clock_timestamp() < effective_until)
                ORDER BY effective_from DESC, updated_at DESC, document_id DESC LIMIT 1) AS policy ON true
           LEFT JOIN public_presence_waitlist_email_choices AS choice
             ON choice.link_key = substring(outbox.channel_json::jsonb #>> '{templateData,unsubscribeLink}' FROM '[?]key=([0-9a-f]{64})$')
           WHERE outbox.delivery_id = $1 AND outbox.claim_owner_id = $2 AND outbox.attempt_count = $3
             AND outbox.status = 'sending' AND outbox.claimed_until > clock_timestamp()";
/// `WAITLIST_SEND_SUPPRESSED`: why one that was queued is not sent.
pub(crate) const NO_LINK: &str = "waitlist-emails-no-link";
pub(crate) const STOPPED: &str = "waitlist-emails-stopped";
pub(crate) const NO_POSTAL_ADDRESS: &str = "waitlist-emails-no-postal-address";
/// What its check logs for the last of these.
pub(crate) const UNADDRESSED: &str = "A waitlist email was not sent: the policy public-presence.waitlist-emails has no postal address.";

/// What `WAITLIST_SEND` tells of a claimed email.
pub(crate) struct Answer {
    pub(crate) known: bool,
    pub(crate) stopped: bool,
    /// When its claim runs out, or the policy with our postal address if that is sooner.
    pub(crate) until: DateTime<Utc>,
    pub(crate) address: Option<String>,
}

/// What the answer says of the email.
#[derive(Debug, PartialEq)]
pub(crate) enum Word {
    /// It goes, with our postal address of now.
    Goes(String),
    Ends(&'static str),
    /// Its claim is no longer this one, or what the answer says ran out before it was there.
    Lost,
}

/// `at` is when the answer was there.
pub(crate) fn word(delivery: &str, answer: Option<Answer>, at: DateTime<Utc>) -> Word {
    let Some(answer) = answer.filter(|answer| at < answer.until) else {
        return Word::Lost;
    };
    match answer.address {
        _ if !answer.known => Word::Ends(NO_LINK),
        _ if answer.stopped => Word::Ends(STOPPED),
        Some(address) => Word::Goes(address),
        None => {
            tracing::warn!(delivery_id = delivery, "{UNADDRESSED}");
            Word::Ends(NO_POSTAL_ADDRESS)
        }
    }
}

/// How the worker sends email.
#[derive(Clone, Copy)]
pub enum Mailer<'a> {
    /// Records each email as sent and sends none, as a worker without a provider
    /// does.
    Noop,
    Ses(&'a Ses),
}

/// The job that sends what `target`'s outbox holds. `name` is
/// `<target>.notification-dispatcher`.
pub const fn dispatcher(name: &'static str, target: &'static str) -> Schedule {
    Schedule {
        name,
        target,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    }
}

/// One leased pass of a dispatcher. The host must have named Notifications and
/// Customer Feedback beside the job's own context. `leave` asks a follow-up's
/// feedback case whether it may still be sent, in a transaction there.
///
/// Of the pass it returns, `due` counts the deliveries it tried, `ran` those
/// settled as sent or suppressed and `acted` those sent. The rest are in
/// `failed`, by their message's type.
pub async fn run_dispatcher(
    schedule: &Schedule,
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    mailer: Mailer<'_>,
    leave: impl AsyncFn(&Handler<'_>, &FollowUp<'_>) -> Result<bool, Error>,
) -> Result<Done, Error> {
    let dispatch = Dispatch {
        target: schedule.target,
        owner: format!("{owner}:{}:notifications", schedule.target),
        mailer,
        leave,
    };
    run_steps_fenced(
        schedule,
        interval_ms,
        target,
        control,
        owner,
        async |steps: &mut Steps<'_>| dispatch.pass(steps).await,
    )
    .await
}

struct Dispatch<'a, L> {
    target: &'static str,
    owner: String,
    mailer: Mailer<'a>,
    leave: L,
}

/// A claimed row.
struct Delivery {
    id: String,
    message: Option<Message>,
    attempt: i32,
    attempts: i32,
}

/// What each account chose, as far as the batch has asked.
type Chosen = HashMap<String, Vec<(String, bool)>>;

/// What became of a delivery.
enum Settled {
    Sent(&'static str, String),
    Suppressed(&'static str),
    Failed(String),
    /// No attempt can read it.
    Unreadable,
}

/// Why a delivery was not sent.
enum Fault {
    /// It failed, for a reason that is short and safe to store.
    Failed(String),
    /// Its claim is no longer this one, so whoever holds or ended it records it.
    Lost,
    /// The pass must end, and nothing was sent.
    Ends(Error),
}

fn failed(step: &'static str) -> impl Fn(Error) -> Fault {
    move |error| match error {
        Error::Lease | Error::Drain => Fault::Ends(error),
        Error::Handler | Error::State => Fault::Failed(format!("{step}-refused")),
        _ => Fault::Failed(format!("{step}-unavailable")),
    }
}

impl<L: AsyncFn(&Handler<'_>, &FollowUp<'_>) -> Result<bool, Error>> Dispatch<'_, L> {
    async fn pass(&self, steps: &mut Steps<'_>) -> Result<Done, Error> {
        let (mut due, mut ran, mut acted) = (0, 0, 0);
        let mut failed = Vec::new();
        'pass: while steps.elapsed() < CLAIMING {
            let batch = self.claim(steps).await?;
            let mut chosen = Chosen::new();
            for (at, delivery) in batch.iter().enumerate() {
                if steps.elapsed() >= DELIVERING {
                    self.release(steps, &batch[at..]).await;
                    break 'pass;
                }
                let settled = match self.attempt(steps, delivery, &mut chosen).await {
                    Ok(Some(settled)) => settled,
                    Ok(None) => continue,
                    Err(error) => {
                        if error != Error::Drain {
                            self.release(steps, &batch[at..]).await;
                        }
                        return Err(error);
                    }
                };
                due += 1;
                let recorded = match self.record(steps, delivery, &settled).await {
                    Ok(recorded) => recorded,
                    Err(error) => {
                        if error != Error::Drain {
                            self.release(steps, &batch[at + 1..]).await;
                        }
                        return Err(error);
                    }
                };
                let code = match settled {
                    // It stays claimed, and is delivered again once that runs out.
                    _ if !recorded => "not-reported".into(),
                    Settled::Sent(..) | Settled::Suppressed(_) => {
                        ran += 1;
                        acted += u64::from(matches!(settled, Settled::Sent(..)));
                        continue;
                    }
                    Settled::Failed(code) => code,
                    Settled::Unreadable => UNREADABLE.into(),
                };
                let item = delivery.message.as_ref().map_or("message", Message::label);
                failed.push(Failed {
                    item: item.to_owned(),
                    code: Some(code),
                });
            }
            if (batch.len() as i64) < BATCH {
                break;
            }
        }
        Ok(Done {
            pass: JobPass::Ran { due, ran, acted },
            failed,
            amounts: Vec::new(),
        })
    }

    async fn claim(&self, steps: &mut Steps<'_>) -> Result<Vec<Delivery>, Error> {
        let at = now();
        steps
            .on(self.target, async |handler: &mut Handler<'_>| {
                let claim = handler.prepare(CLAIM_DUE).await?;
                let until = at + CLAIM;
                handler
                    .query(
                        &claim,
                        &[
                            &at,
                            &BATCH,
                            &self.owner,
                            &until,
                            &STRANDED,
                            &RETENTION,
                            &REPLAYED,
                        ],
                    )
                    .await?
                    .iter()
                    .map(|row| {
                        let text = |name: &str| row.try_get(name).map_err(|_| Error::State);
                        let count = |name: &str| row.try_get(name).map_err(|_| Error::State);
                        let (message, channel): (String, String) =
                            (text("message_json")?, text("channel_json")?);
                        Ok(Delivery {
                            id: text("delivery_id")?,
                            message: Message::read(&message, &channel),
                            attempt: count("attempt_count")?,
                            attempts: count("max_attempts")?,
                        })
                    })
                    .collect()
            })
            .await
    }

    /// Gives back claims this pass will not deliver. One it cannot give back is
    /// claimed again once it runs out.
    async fn release(&self, steps: &mut Steps<'_>, batch: &[Delivery]) {
        let ids: Vec<&str> = batch.iter().map(|delivery| delivery.id.as_str()).collect();
        if ids.is_empty() {
            return;
        }
        let at = now();
        let _ = steps
            .settle(self.target, async |handler: &mut Handler<'_>| {
                let release = handler.prepare(RELEASE).await?;
                handler.execute(&release, &[&at, &ids, &self.owner]).await
            })
            .await;
    }

    /// Sends one delivery, unless something says not to. None when its claim is no
    /// longer this pass's. An error means nothing was sent.
    async fn attempt(
        &self,
        steps: &mut Steps<'_>,
        delivery: &Delivery,
        chosen: &mut Chosen,
    ) -> Result<Option<Settled>, Error> {
        let at = now();
        let until = at + CLAIM;
        let renewed = steps
            .on(self.target, async |handler: &mut Handler<'_>| {
                let renew = handler.prepare(RENEW).await?;
                handler
                    .execute(&renew, &[&at, &delivery.id, &self.owner, &until])
                    .await
            })
            .await?;
        if renewed == 0 {
            return Ok(None);
        }
        let Some(message) = &delivery.message else {
            return Ok(Some(Settled::Unreadable));
        };
        match self.deliver(steps, delivery, message, chosen).await {
            Ok(settled) => Ok(Some(settled)),
            Err(Fault::Failed(code)) => Ok(Some(Settled::Failed(code))),
            Err(Fault::Lost) => Ok(None),
            Err(Fault::Ends(error)) => Err(error),
        }
    }

    async fn deliver(
        &self,
        steps: &mut Steps<'_>,
        delivery: &Delivery,
        message: &Message,
        chosen: &mut Chosen,
    ) -> Result<Settled, Fault> {
        let id = delivery.id.as_str();
        let allowed = match message.leave() {
            Leave::NotNeeded => true,
            Leave::Refused => false,
            Leave::Asked(follow_up) => steps
                .on(FEEDBACK, async |handler: &mut Handler<'_>| {
                    (self.leave)(handler, &follow_up).await
                })
                .await
                .map_err(failed("case"))?,
        };
        if !allowed {
            return Ok(Settled::Suppressed("delivery-policy"));
        }
        let saved = match message.account().filter(|_| !message.mandatory()) {
            None => None,
            Some(account) => {
                if !chosen.contains_key(account) {
                    let saved = steps
                        .on(NOTIFICATIONS, async |handler: &mut Handler<'_>| {
                            preferences(handler, account).await
                        })
                        .await
                        .map_err(failed("preferences"))?;
                    chosen.insert(account.to_owned(), saved);
                }
                chosen.get(account).map(Vec::as_slice)
            }
        };
        if !message.wanted(saved) {
            return Ok(Settled::Suppressed("preference-filter"));
        }
        let refused = |code: &str| Fault::Failed(code.to_owned());
        let mut mail = (message.channel() == "email")
            .then(|| message.mail())
            .flatten();
        if let Some(mail) = &mut mail
            && self.target == WAITLIST
            && commercial(&mail.template_id)
            && let Some(reason) = self.waitlist(steps, delivery, mail).await?
        {
            return Ok(Settled::Suppressed(reason));
        }
        // Nothing is read or waited for from here to the first request.
        match (message.channel(), self.mailer) {
            ("web", _) => {
                let at = now();
                steps
                    .on(NOTIFICATIONS, async |handler: &mut Handler<'_>| {
                        show(handler, id, message, at).await
                    })
                    .await
                    .map_err(failed("feed"))?;
                Ok(Settled::Sent("web-notification-feed", id.to_owned()))
            }
            ("email", Mailer::Ses(ses)) => {
                let mail = mail.ok_or_else(|| refused("no-recipient"))?;
                let body = render(&mail).ok_or_else(|| refused("unrenderable"))?;
                let sent = ses
                    .send(&Email {
                        to: &mail.to,
                        cc: &mail.cc,
                        bcc: &mail.bcc,
                        subject: &mail.subject,
                        html: &body.html,
                        text: &body.text,
                        message_type: message.kind(),
                        template_id: &mail.template_id,
                        template_version: &mail.template_version,
                        criticality: message.criticality(),
                        idempotency_key: id,
                        correlation_id: message.correlation(),
                        unsubscribe_url: body.unsubscribe_url.as_deref(),
                    })
                    .await
                    .map_err(|error| Fault::Failed(error.to_string()))?;
                Ok(Settled::Sent("amazon-ses", sent.message_id))
            }
            ("email", Mailer::Noop) | ("sms" | "rcs", _) => {
                Ok(Settled::Sent("noop", format!("noop:{id}")))
            }
            _ => Err(refused("no-adapter")),
        }
    }

    /// The last word on a commercial waitlist email before its one request (`createWaitlistSendCheck`): why it may
    /// not go, or none, with our postal address brought up to date.
    async fn waitlist(
        &self,
        steps: &mut Steps<'_>,
        delivery: &Delivery,
        mail: &mut Mail,
    ) -> Result<Option<&'static str>, Fault> {
        let answer = steps
            .on(self.target, async |handler: &mut Handler<'_>| {
                let send = handler.prepare(WAITLIST_SEND).await?;
                let Delivery { id, attempt, .. } = delivery;
                handler
                    .query(&send, &[id, &self.owner, attempt, &WAITLIST_POLICY])
                    .await?
                    .pop()
                    .map(|row| {
                        let read = |_| Error::State;
                        Ok(Answer {
                            known: row.try_get(0).map_err(read)?,
                            stopped: row.try_get(1).map_err(read)?,
                            until: row.try_get(2).map_err(read)?,
                            address: row.try_get(3).map_err(read)?,
                        })
                    })
                    .transpose()
            })
            .await
            .map_err(failed("waitlist"))?;
        match word(&delivery.id, answer, now()) {
            Word::Lost => Err(Fault::Lost),
            Word::Ends(reason) => Ok(Some(reason)),
            Word::Goes(address) => {
                mail.data.insert("postalAddress".to_owned(), address.into());
                Ok(None)
            }
        }
    }

    /// Records what became of a delivery, whether or not the lease is still held.
    /// False when Customer Feedback could not be told, which leaves it claimed.
    async fn record(
        &self,
        steps: &mut Steps<'_>,
        delivery: &Delivery,
        settled: &Settled,
    ) -> Result<bool, Error> {
        let at = now();
        let retries = delivery.attempt < delivery.attempts;
        let outcome = match settled {
            Settled::Sent(..) => Outcome::Sent,
            Settled::Suppressed(_) => Outcome::Suppressed,
            Settled::Failed(_) if retries => Outcome::Failed,
            Settled::Failed(_) | Settled::Unreadable => Outcome::Exhausted,
        };
        if let Some(message) = &delivery.message {
            let told = self.tell(steps, message, delivery, outcome, at).await;
            match told {
                Ok(()) => {}
                Err(Error::Drain) => return Err(Error::Drain),
                Err(_) => return Ok(false),
            }
        }
        let retry = (outcome == Outcome::Failed)
            .then(|| at + TimeDelta::seconds(retry_seconds(delivery.attempt)));
        let suppressed = format!("suppressed:{}", delivery.id);
        steps
            .settle(self.target, async |handler: &mut Handler<'_>| {
                let id = &delivery.id;
                let (provider, receipt) = match settled {
                    Settled::Sent(provider, receipt) => (*provider, receipt),
                    Settled::Suppressed(provider) => (*provider, &suppressed),
                    Settled::Failed(code) => {
                        return self.mark_failed(handler, delivery, code, retry, at).await;
                    }
                    Settled::Unreadable => {
                        return self
                            .mark_failed(handler, delivery, UNREADABLE, None, at)
                            .await;
                    }
                };
                let sent = handler.prepare(MARK_SENT).await?;
                handler
                    .execute(&sent, &[&at, &provider, receipt, &at, id])
                    .await
                    .map(drop)
            })
            .await?;
        Ok(true)
    }

    /// Ends this claim's attempt. A claim that another worker has since taken over is left alone:
    /// that worker may have sent the delivery already.
    async fn mark_failed(
        &self,
        handler: &Handler<'_>,
        delivery: &Delivery,
        code: &str,
        retry: Option<DateTime<Utc>>,
        at: DateTime<Utc>,
    ) -> Result<(), Error> {
        let failed = handler.prepare(MARK_FAILED).await?;
        let status = if retry.is_some() { "pending" } else { "failed" };
        handler
            .execute(
                &failed,
                &[
                    &at,
                    &status,
                    &retry,
                    &code,
                    &delivery.id,
                    &self.owner,
                    &delivery.attempt,
                ],
            )
            .await
            .map(drop)
    }

    async fn tell(
        &self,
        steps: &mut Steps<'_>,
        message: &Message,
        delivery: &Delivery,
        outcome: Outcome,
        at: DateTime<Utc>,
    ) -> Result<(), Error> {
        let at = at.to_rfc3339_opts(SecondsFormat::Millis, true);
        let (attempt, attempts) = (delivery.attempt, delivery.attempts);
        let Some(report) = message.report(&delivery.id, outcome, attempt, attempts, &at) else {
            return Ok(());
        };
        steps
            .settle(NOTIFICATIONS, async |handler: &mut Handler<'_>| {
                // Its stream is this outcome of this attempt, so it is there already
                // when a pass ended before the row was marked.
                if !handler.target_stream(&report.stream).await?.is_empty() {
                    return Ok(());
                }
                let context = Context {
                    audit: Audit {
                        performed_by_user_id: "usr_notifications_delivery".into(),
                        for_account_id: report.account,
                        tenant_id: report.tenant,
                    },
                    trace_id: Some(report.trace),
                    span_id: None,
                    parent_span_id: None,
                    trace_state: None,
                };
                let event = Decided {
                    kind: REPORTED,
                    payload: report.payload,
                };
                handler
                    .append_at(&context, &report.stream, 0, Some(&at), &[event])
                    .await
            })
            .await
    }
}

/// Why no dispatcher can deliver a row.
const UNREADABLE: &str = "message-unreadable";

async fn preferences(handler: &Handler<'_>, account: &str) -> Result<Vec<(String, bool)>, Error> {
    let saved = handler.prepare(PREFERENCES).await?;
    handler
        .query(&saved, &[&account])
        .await?
        .iter()
        .map(|row| {
            let key = row.try_get(0).map_err(|_| Error::State)?;
            Ok((key, row.try_get(1).map_err(|_| Error::State)?))
        })
        .collect()
}

async fn show(
    handler: &Handler<'_>,
    id: &str,
    message: &Message,
    at: DateTime<Utc>,
) -> Result<(), Error> {
    let web = message.web().ok_or(Error::Handler)?;
    let show = handler.prepare(SHOW).await?;
    handler
        .execute(
            &show,
            &[
                &id,
                &web.user,
                &web.account,
                &message.kind(),
                &message.criticality(),
                &web.title,
                &web.body,
                &web.action,
                &message.correlation(),
                &message.idempotency_key(),
                &at,
            ],
        )
        .await
        .map(drop)
}

/// The time to the millisecond, as the incumbent writes it.
fn now() -> DateTime<Utc> {
    let now = Utc::now();
    DateTime::from_timestamp_millis(now.timestamp_millis()).unwrap_or(now)
}
