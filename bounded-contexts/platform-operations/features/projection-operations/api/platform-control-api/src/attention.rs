//! What waits for an operator, the most pressing first: `operations-attention-queue`, with what it reads of
//! Ordering and Payments.

use crate::{
    groups::{Groups, whole},
    routes::MAY_VIEW,
    status,
    wakes::{self, at},
};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Hosted, Query, coerce,
    rows::{self, Bind, unread},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_platform_operations_api::{platform_feedback, reported_content, waiting_cases};
use chase_sets_projection_runner::{js, time};
use serde_json::{Map, Value, json};
use std::cmp::Reverse;

const MINUTE: i64 = 60_000;
const DAY: i64 = 24 * 60 * MINUTE;
/// How many cases, orders and notes are read. Ordering settles most late orders within minutes.
const MOST: i64 = 100;
const SETTLING: i64 = 15 * MINUTE;
const ORDER_IS_CRITICAL: i64 = DAY;
/// Ordering cancels most orders whose payment was lost within minutes. What is left needs a person.
const LOST_SETTLING: i64 = 60 * MINUTE;
/// How long a warning of fraud and an open review are told, and how long there may be time to stop a
/// shipment.
const SIGNALS: i64 = 14 * DAY;
const REVIEWS: i64 = 90 * DAY;
const SIGNAL_IS_CRITICAL: i64 = 3 * DAY;
const OF_EACH_KIND: i64 = 200;

/// `listOrdersPastPaymentDeadline`
const LATE: &str = "SELECT page.order_id, page.display_reference, \
      COALESCE(payment_deadline.payment_deadline_at, page.payment_deadline_at) AS payment_deadline_at \
    FROM ordering_order_pages AS page \
    LEFT JOIN ordering_payment_deadline_inputs AS payment_deadline \
      ON payment_deadline.order_id = page.order_id \
    WHERE page.status = 'pending-payment' \
      AND COALESCE(payment_deadline.payment_deadline_at, page.payment_deadline_at) <= $1::timestamptz \
    ORDER BY COALESCE(payment_deadline.payment_deadline_at, page.payment_deadline_at), page.order_id \
    LIMIT $2";

/// `listOrdersHeldAfterLostDispute`
const LOST: &str = "SELECT page.order_id, page.display_reference, dispute.lost_at AS dispute_lost_at \
    FROM ( \
      SELECT order_id, MIN(COALESCE(ended_at, reported_at)) FILTER (WHERE state = 'lost') AS lost_at \
      FROM ordering_order_payment_disputes \
      GROUP BY order_id \
      HAVING bool_or(state = 'lost') AND NOT bool_or(state = 'open') \
    ) AS dispute \
    JOIN ordering_order_pages AS page ON page.order_id = dispute.order_id \
    LEFT JOIN ordering_fulfillment_cancellation_inputs AS shipment ON shipment.order_id = dispute.order_id \
    WHERE page.status = 'ready-for-fulfillment' \
      AND shipment.shipment_status IS DISTINCT FROM 'dispatched' \
      AND dispute.lost_at <= $1::timestamptz \
    ORDER BY dispute.lost_at, page.order_id \
    LIMIT $2";

/// What a processor says of a payment, and what an item of it is called.
const KINDS: [(&str, &str); 3] = [
    (WARNED, "fraudWarning"),
    ("payments.payment-fraud-review-opened", "fraudReviewOpened"),
    (CLOSED, "fraudReviewClosed"),
];
const WARNED: &str = "payments.payment-fraud-warning-received";
const CLOSED: &str = "payments.payment-fraud-review-closed";

/// `listPaymentFraudSignals`, whose first part is there for each kind. Each is written out, so that
/// PostgreSQL reads it by its index.
const SIGNALLED: &str = "SELECT signal.event_id, signal.event_type, \
      signal.payload -> 'paymentId' AS payment_id, signal.payload -> 'orderIds' AS order_ids, \
      signal.occurred_at, signal.place \
    FROM ({KINDS}) AS signal \
    WHERE (NOT isfinite(signal.occurred_at) \
        OR signal.occurred_at >= CASE signal.event_type \
          WHEN 'payments.payment-fraud-review-opened' THEN $2::timestamptz ELSE $1::timestamptz END) \
      AND (signal.place > $3 OR signal.event_type <> 'payments.payment-fraud-review-opened' \
        OR NOT EXISTS (SELECT 1 FROM event_store_events AS closed \
          WHERE closed.stream_id = signal.stream_id AND closed.stream_version > signal.stream_version \
            AND closed.event_type = 'payments.payment-fraud-review-closed' \
            AND closed.payload ->> 'providerReviewId' = signal.payload ->> 'providerReviewId')) \
    ORDER BY signal.global_position DESC";

#[derive(Clone, Copy, Debug, PartialEq)]
enum Origin {
    Reported,
    Poison,
    Blocked,
    Wakes,
    Cases,
    Orders,
    Lost,
    Fraud,
    Feedback,
}

/// Where items come from: `OPERATIONS_ATTENTION_SOURCES` with the priority of each.
struct Source {
    of: Origin,
    id: &'static str,
    entity: &'static str,
    surface: &'static str,
    permission: &'static str,
    priority: u8,
}

const fn source(
    of: Origin,
    [id, entity, surface, permission]: [&'static str; 4],
    priority: u8,
) -> Source {
    Source {
        of,
        id,
        entity,
        surface,
        permission,
        priority,
    }
}

const PROJECTIONS: &str = "projection-operations";
const REFERENCES: &str = "support-reference-lookup";
const SUPPORT: &str = "support.platform.manage";

const SOURCES: [Source; 9] = [
    source(
        Origin::Reported,
        [
            "reported-content-response",
            "reported-content",
            "reported-content",
            "reported-content.view",
        ],
        6,
    ),
    source(
        Origin::Poison,
        [
            "projection-poison-event",
            "poison-event",
            PROJECTIONS,
            MAY_VIEW,
        ],
        9,
    ),
    source(
        Origin::Blocked,
        [
            "projection-blocked-stream",
            "blocked-stream",
            PROJECTIONS,
            MAY_VIEW,
        ],
        8,
    ),
    source(
        Origin::Wakes,
        ["wake-stalled-job", "wake-job", PROJECTIONS, MAY_VIEW],
        7,
    ),
    source(
        Origin::Cases,
        [
            "support-request-deadline",
            "support-request",
            "support-operations",
            SUPPORT,
        ],
        4,
    ),
    source(
        Origin::Orders,
        ["order-payment-overdue", "order", REFERENCES, SUPPORT],
        2,
    ),
    source(
        Origin::Lost,
        ["order-dispute-lost", "order", REFERENCES, SUPPORT],
        3,
    ),
    source(
        Origin::Fraud,
        ["payment-fraud-signal", "payment", REFERENCES, SUPPORT],
        5,
    ),
    source(
        Origin::Feedback,
        [
            "platform-feedback-unreviewed",
            "platform-feedback",
            "platform-feedback",
            "platform-feedback.view",
        ],
        1,
    ),
];

type Row = Map<String, Value>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Severity {
    Info,
    Warning,
    Critical,
}

impl Severity {
    /// Critical where something is so, and else a warning.
    fn of(is_critical: bool) -> Self {
        if is_critical {
            Self::Critical
        } else {
            Self::Warning
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Critical => "critical",
            Self::Warning => "warning",
            Self::Info => "info",
        }
    }
}

/// The time all of one answer is told of.
struct Now {
    text: String,
    ms: i64,
}

impl Now {
    fn before(&self, ms: i64) -> Result<String, Failed> {
        time::iso(self.ms - ms).ok_or_else(unread)
    }

    /// `isoOrNull`, and now where there is no time.
    fn unless<'a>(&'a self, value: Option<&'a Value>) -> &'a str {
        date(value).map_or(&self.text, |(_, text)| text)
    }
}

/// A time with its milliseconds, as whoever stored it wrote it.
fn date(value: Option<&Value>) -> Option<(i64, &str)> {
    let value = value?;
    at(value).zip(value.as_str())
}

/// One thing to do.
struct Item {
    id: String,
    severity: Severity,
    code: &'static str,
    params: Value,
    href: String,
    count: Option<Value>,
    due: Option<String>,
    observed: String,
}

impl Item {
    fn told(self, source: &Source) -> Value {
        let mut told = json!({
            "id": format!("{}:{}", source.id, self.id),
            "source": source.id,
            "entity": source.entity,
            "severity": self.severity.name(),
            "summary": { "code": self.code, "params": self.params },
            "deepLink": { "surface": source.surface, "href": self.href },
        });
        if let Some(count) = self.count {
            told["count"] = count;
        }
        told["dueAt"] = self.due.into();
        told["observedAt"] = self.observed.into();
        told
    }

    /// `compareOperationsAttentionItems`
    fn place(&self, source: &Source) -> impl Ord + use<> {
        let of = |text: &str| at(&text.into());
        let due = self.due.as_deref().and_then(of);
        (
            Reverse(self.severity),
            due.is_none(),
            due,
            Reverse(source.priority),
            of(&self.observed).unwrap_or(0),
        )
    }
}

/// Why a source has no items to give: in the words the queue has for it, and as the log tells it.
#[derive(Debug)]
struct Lost {
    reason: &'static str,
    why: Failed,
}

/// `OperationsAttentionSourceReason`. It also has words for a host without a source's database and for one
/// without the state of the wakes. This one does not start without them.
const UNAVAILABLE: &str = "source unavailable";
const MISSHAPEN: &str = "source returned a non-conforming item";

impl From<Failed> for Lost {
    fn from(why: Failed) -> Self {
        Self {
            reason: UNAVAILABLE,
            why,
        }
    }
}

/// Of a row that gives no item, because nothing names it.
fn misshapen() -> Lost {
    Lost {
        reason: MISSHAPEN,
        why: Failed(MISSHAPEN.into()),
    }
}

/// The items of a source, and how many it has if it knows.
struct Loaded(Vec<Item>, Option<usize>);

impl Loaded {
    /// Of a list that says how many rows there are beyond those it gave.
    fn of(items: Vec<Item>, total: i64, rows: usize) -> Self {
        let total = usize::try_from(total).ok().filter(|total| *total <= rows);
        Self(items, total)
    }
}

/// What it is put together from beside the state of the projections.
pub struct Attention {
    own: Pool,
    ordering: Pool,
    payments: Pool,
}

impl Attention {
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            own: hosted.database("platform-operations"),
            ordering: hosted.database("ordering"),
            payments: hosted.database("payments"),
        }
    }

    /// `GET /operations-attention`. A source that cannot be read says so and hides none of the others.
    pub async fn queue(
        &self,
        control: &Pool,
        groups: &Groups,
        caller: &Caller,
    ) -> Result<Answer, Failed> {
        let now = clock()?;
        let mut stuck = None;
        let (mut items, mut sources) = (Vec::new(), Vec::new());
        for source in SOURCES
            .iter()
            .filter(|source| caller.may(source.permission))
        {
            let loaded = match source.of {
                Origin::Poison | Origin::Blocked => {
                    if stuck.is_none() {
                        stuck = Some(status::blocked(control, groups).await.map(|all| all.stuck));
                    }
                    match (&stuck, source.of) {
                        (Some(Ok(stuck)), Origin::Poison) => poison(stuck, &now),
                        (Some(Ok(stuck)), _) => blocked(stuck, &now),
                        (Some(Err(Failed(why))), _) => Err(Failed(why.clone()).into()),
                        (None, _) => Err(unread().into()),
                    }
                    .map(|items| Loaded(items, None))
                }
                Origin::Wakes => stalled(control, &now).await.map_err(Lost::from),
                Origin::Reported => Ok(self.reported(&now).await),
                Origin::Cases => self.cases(&now).await,
                Origin::Orders => self.orders(LATE, SETTLING, &now, late).await,
                Origin::Lost => self.orders(LOST, LOST_SETTLING, &now, lost).await,
                Origin::Fraud => self.fraud(&now).await,
                Origin::Feedback => self.feedback(&now).await,
            };
            sources.push(health(source, &loaded));
            if let Ok(Loaded(loaded, _)) = loaded {
                items.extend(loaded.into_iter().map(|item| (source, item)));
            }
        }
        Ok(Answer::ok(told(items, sources)))
    }

    /// `mapReportedContentToItems`. What cannot be read of it waits for an operator too.
    async fn reported(&self, now: &Now) -> Loaded {
        let incomplete = || Item {
            id: "incomplete".into(),
            severity: Severity::Critical,
            code: "reportedContentIncomplete",
            params: json!({}),
            href: "/support/reported-content".into(),
            count: None,
            due: None,
            observed: now.text.clone(),
        };
        let query = Query::parse(Some("attentionOnly=true&limit=200&offset=0"));
        let read = reported_content(&self.own, &query).await;
        let read = read.and_then(|answer| {
            let (rows, total) = listed(&answer)?;
            let items = rows.iter().filter_map(|row| report(row, now).transpose());
            Ok((items.collect::<Result<Vec<_>, _>>()?, rows.len(), total))
        });
        match read {
            Ok((items, rows, total)) => {
                let total = usize::try_from(total).ok();
                match total.filter(|total| (items.len()..=rows).contains(total)) {
                    Some(total) => Loaded(items, Some(total)),
                    None => {
                        let items = items.into_iter().chain([incomplete()]);
                        Loaded(items.collect(), None)
                    }
                }
            }
            Err(why) => {
                log("reported-content-response", &why);
                Loaded(vec![incomplete()], None)
            }
        }
    }

    /// `mapSupportRequestsToItems`
    async fn cases(&self, now: &Now) -> Result<Loaded, Lost> {
        let (rows, total) = waiting_cases(&self.own, &now.text, MOST).await?;
        let items = rows.iter().map(|row| case(row, now));
        let items = items.collect::<Result<_, Lost>>()?;
        Ok(Loaded::of(items, total, rows.len()))
    }

    /// The orders of a list that had its time to settle, each as `told` words it.
    async fn orders(
        &self,
        list: &str,
        settling: i64,
        now: &Now,
        told: fn(&Row, &Now) -> Result<Item, Lost>,
    ) -> Result<Loaded, Lost> {
        let before = now.before(settling)?;
        let binds = [Bind::Text(&before), Bind::Whole(MOST + 1)];
        let mut rows = rows::all(&self.ordering, list, &binds).await?;
        let is_all = rows.len() as i64 <= MOST;
        rows.truncate(MOST as usize);
        let items = rows.iter().map(|row| told(row, now));
        let items = items.collect::<Result<Vec<_>, _>>()?;
        let total = is_all.then_some(items.len());
        Ok(Loaded(items, total))
    }

    /// `mapPaymentFraudSignalsToItems`
    async fn fraud(&self, now: &Now) -> Result<Loaded, Lost> {
        let since = [now.before(SIGNALS)?, now.before(REVIEWS)?];
        let binds = [
            Bind::Text(&since[0]),
            Bind::Text(&since[1]),
            Bind::Whole(OF_EACH_KIND),
        ];
        let rows = rows::all(&self.payments, &signalled(), &binds).await?;
        let is_read = |row: &&Row| whole(&row["place"]).is_some_and(|place| place <= OF_EACH_KIND);
        let read: Vec<&Row> = rows.iter().filter(is_read).collect();
        let items = read.iter().map(|row| signal(row, now));
        let mut items = items.collect::<Result<Vec<_>, _>>()?;
        if read.len() == rows.len() {
            let total = items.len();
            return Ok(Loaded(items, Some(total)));
        }
        items.push(Item {
            id: ":incomplete".into(),
            severity: Severity::Warning,
            code: "fraudSignalsIncomplete",
            params: json!({}),
            href: referred(""),
            count: None,
            due: None,
            observed: now.text.clone(),
        });
        Ok(Loaded(items, None))
    }

    /// `mapPlatformFeedbackToItems`
    async fn feedback(&self, now: &Now) -> Result<Loaded, Lost> {
        let query = format!("status=new&limit={MOST}&offset=0");
        let answer = platform_feedback(&self.own, &Query::parse(Some(&query))).await?;
        let (rows, total) = listed(&answer)?;
        let items = rows.iter().map(|row| {
            let id = row["feedback_id"].as_str().ok_or_else(misshapen)?;
            Ok(Item {
                id: id.into(),
                severity: Severity::Info,
                code: "feedbackUnreviewed",
                params: json!({ "topic": row["topic"] }),
                href: page("/support/platform-feedback/", id),
                count: None,
                due: None,
                observed: now.unless(row.get("submitted_at")).into(),
            })
        });
        let items = items.collect::<Result<_, Lost>>()?;
        Ok(Loaded::of(items, total, rows.len()))
    }
}

fn clock() -> Result<Now, Failed> {
    let text = now();
    let ms = at(&text.as_str().into()).ok_or_else(unread)?;
    Ok(Now { text, ms })
}

/// The rows of a list this context tells operators, and how many there are.
fn listed(answer: &Answer) -> Result<(&[Value], i64), Failed> {
    let rows = answer.body["items"].as_array();
    let total = answer.body["total"].as_i64();
    rows.map(Vec::as_slice).zip(total).ok_or_else(unread)
}

fn page(of: &str, id: &str) -> String {
    format!("{of}{}", coerce::encode_uri_component(id))
}

/// Where a reference is looked up, or the page to look one up.
fn referred(reference: &str) -> String {
    if reference.is_empty() {
        return "/support/reference-lookup".into();
    }
    page("/support/reference-lookup?reference=", reference)
}

/// `mapPoisonEventsToItems`
fn poison(stuck: &[Value], now: &Now) -> Result<Vec<Item>, Lost> {
    let events = stuck.iter().flat_map(|one| {
        let events = one["poisonEvents"].as_array().into_iter().flatten();
        events.map(|event| (&one["projectionKey"], event))
    });
    let items = events.map(|(key, event)| {
        Ok(Item {
            id: event["eventId"].as_str().ok_or_else(misshapen)?.into(),
            severity: Severity::Critical,
            code: "poisonEvent",
            params: json!({
                "eventType": event["eventType"],
                "projectionKey": key,
                "retryCount": event["retryCount"],
            }),
            href: "/platform/projections?tab=blocked".into(),
            count: None,
            due: None,
            observed: now.unless(event.get("firstSeenAt")).into(),
        })
    });
    items.collect()
}

/// `mapBlockedStreamsToItems`. Nothing says since when a stream is stuck.
fn blocked(stuck: &[Value], now: &Now) -> Result<Vec<Item>, Lost> {
    let streams = stuck.iter().flat_map(|one| {
        let streams = one["blockedStreams"].as_array().into_iter().flatten();
        streams.map(|stream| (&one["projectionKey"], stream))
    });
    let items = streams.map(|(key, stream)| {
        let name = key.as_str().zip(stream["streamId"].as_str());
        let (projection, id) = name.ok_or_else(misshapen)?;
        Ok(Item {
            id: format!("{projection}:{id}"),
            severity: Severity::Warning,
            code: "blockedStream",
            params: json!({
                "projectionKey": key,
                "deferredEventCount": stream["deferredEventCount"],
            }),
            href: "/platform/projections?tab=blocked".into(),
            count: None,
            due: None,
            observed: now.text.clone(),
        })
    });
    items.collect()
}

/// `mapWakeStoreToItems`
async fn stalled(control: &Pool, now: &Now) -> Result<Loaded, Failed> {
    let intents = wakes::intents(&mut control.session().await?).await?;
    let since = [
        intents.get("oldest_claimed_at"),
        intents.get("oldest_queued_at"),
    ];
    let since = since.into_iter().find_map(date);
    let observed = since.map_or(now.text.as_str(), |(_, text)| text);
    let items = [
        (
            "failed_count",
            "failed-intents",
            Severity::Critical,
            "wakeFailed",
        ),
        (
            "stale_claim_count",
            "stale-claims",
            Severity::Warning,
            "wakeStaleClaims",
        ),
        (
            "expired_count",
            "expired-intents",
            Severity::Warning,
            "wakeExpired",
        ),
    ];
    let items = items
        .into_iter()
        .filter_map(|(column, id, severity, code)| {
            let count = &intents[column];
            (count.as_i64() > Some(0)).then(|| Item {
                id: id.into(),
                severity,
                code,
                params: json!({ "count": count }),
                href: "/platform/projections?tab=wake".into(),
                count: Some(count.clone()),
                due: None,
                observed: observed.into(),
            })
        });
    Ok(Loaded(items.collect(), None))
}

/// A target with reports. One that is not late, grave or without a rule waits for no operator yet.
fn report(row: &Value, now: &Now) -> Result<Option<Item>, Failed> {
    if row["response_open"] != true {
        return Ok(None);
    }
    let due = [row.get("acknowledge_due_at"), row.get("disposition_due_at")];
    let due = due.into_iter().filter_map(date).min_by_key(|(at, _)| *at);
    let is_late = due.is_some_and(|(at, _)| at <= now.ms);
    let has_rule = row["policy_code"]
        .as_str()
        .is_some_and(|code| !code.is_empty());
    let severity = &row["severity"];
    if !is_late && severity == "standard" && !has_rule {
        return Ok(None);
    }
    let of = row["target_type"].as_str().zip(row["target_id"].as_str());
    let (kind, id) = of.ok_or_else(unread)?;
    let id = format!("{kind}:{id}");
    let parts = id.split(':').map(coerce::encode_uri_component);
    let href = format!(
        "/support/reported-content/{}",
        parts.collect::<Vec<_>>().join("/")
    );
    Ok(Some(Item {
        severity: Severity::of(is_late || severity == "critical" || has_rule),
        code: "reportedContent",
        params: json!({ "severity": severity, "role": row["accountable_role"] }),
        href,
        count: None,
        due: due.map(|(_, text)| text.into()),
        observed: now.unless(row.get("updated_at")).into(),
        id,
    }))
}

fn case(row: &Row, now: &Now) -> Result<Item, Lost> {
    let due = [
        row.get("seller_response_due_at"),
        row.get("support_review_due_at"),
        row.get("seller_condition_attestation_due_at"),
    ];
    let due = due.into_iter().filter_map(date).min_by_key(|(at, _)| *at);
    let is_late = due.is_some_and(|(at, _)| at <= now.ms);
    let presentation = row.get("case_presentation").and_then(Value::as_str);
    let id = row["support_request_id"].as_str().ok_or_else(misshapen)?;
    Ok(Item {
        id: id.into(),
        severity: Severity::of(is_late || presentation == Some("action-required")),
        code: "supportRequest",
        params: json!({ "reference": row["display_reference"] }),
        href: page("/support/requests?requestId=", id),
        count: None,
        due: due.map(|(_, text)| text.into()),
        observed: now.unless(row.get("updated_at")).into(),
    })
}

/// An order that waits since the time in `column`.
fn order(row: &Row, now: &Now, column: &str, code: &'static str) -> Result<Item, Lost> {
    let id = row["order_id"].as_str().ok_or_else(misshapen)?;
    let reference = row["display_reference"].as_str().unwrap_or_default();
    // One without a readable time fails the source, as in the TypeScript API.
    let (since, text) = date(row.get(column)).ok_or_else(unread)?;
    Ok(Item {
        id: id.into(),
        severity: Severity::of(now.ms - since >= ORDER_IS_CRITICAL),
        code,
        params: json!({ "reference": if reference.is_empty() { id } else { reference } }),
        href: referred(id),
        count: None,
        due: None,
        observed: text.into(),
    })
}

/// `mapOrdersPastPaymentDeadlineToItems`
fn late(row: &Row, now: &Now) -> Result<Item, Lost> {
    let item = order(row, now, "payment_deadline_at", "orderPaymentOverdue")?;
    Ok(Item {
        due: Some(item.observed.clone()),
        ..item
    })
}

/// `mapOrdersHeldAfterLostDisputeToItems`
fn lost(row: &Row, now: &Now) -> Result<Item, Lost> {
    order(row, now, "dispute_lost_at", "orderDisputeLost")
}

/// What a signal says of a payment and its orders. None where it does not hold all of it.
fn of_payment(row: &Row) -> Option<(&'static str, &str, Vec<&str>)> {
    let filled = |value: &'_ Value| {
        value
            .as_str()
            .is_some_and(|text| !js::trim(text).is_empty())
    };
    date(row.get("occurred_at"))?;
    let (_, code) = KINDS.iter().find(|(kind, _)| row["event_type"] == *kind)?;
    let orders = row["order_ids"].as_array()?;
    let is_whole = filled(&row["payment_id"]) && orders.iter().all(filled);
    let orders = orders.iter().filter_map(Value::as_str).collect();
    is_whole.then_some((*code, row["payment_id"].as_str()?, orders))
}

fn signal(row: &Row, now: &Now) -> Result<Item, Lost> {
    let event = row["event_id"].as_str().ok_or_else(misshapen)?;
    let received = date(row.get("occurred_at"));
    let is_recent = received.is_none_or(|(at, _)| now.ms - at < SIGNAL_IS_CRITICAL);
    let observed = now.unless(row.get("occurred_at")).into();
    let Some((code, payment, orders)) = of_payment(row) else {
        // It may be a warning, so it is as pressing as one, and nothing it holds is told.
        return Ok(Item {
            id: format!(":{event}"),
            severity: Severity::of(is_recent),
            code: "fraudSignalUnreadable",
            params: json!({ "event": event }),
            href: referred(""),
            count: None,
            due: None,
            observed,
        });
    };
    let first = orders.first().copied().unwrap_or_default();
    let named = orders.join(", ");
    let severity = match row["event_type"].as_str() {
        Some(CLOSED) => Severity::Info,
        kind => Severity::of(kind == Some(WARNED) && is_recent),
    };
    Ok(Item {
        id: format!("{first}:{event}"),
        severity,
        code,
        params: json!({
            "payment": payment,
            "orders": if named.is_empty() { "none" } else { &named },
        }),
        href: referred(first.split(':').next().unwrap_or_default()),
        count: None,
        due: None,
        observed,
    })
}

fn signalled() -> String {
    let kinds = KINDS.map(|(kind, _)| {
        format!(
            "(SELECT event.*, row_number() OVER (ORDER BY event.global_position DESC) AS place \
            FROM event_store_events AS event WHERE event.event_type = '{kind}' \
            ORDER BY event.global_position DESC LIMIT $3 + 1)"
        )
    });
    SIGNALLED.replace("{KINDS}", &kinds.join(" UNION ALL "))
}

/// What is told of a source: how many items it has, or in fixed words that it has none to give. The log says
/// why.
fn health(source: &Source, loaded: &Result<Loaded, Lost>) -> Value {
    match loaded {
        Ok(Loaded(items, total)) => json!({
            "id": source.id,
            "status": "available",
            "itemCount": items.len(),
            "total": total.map_or_else(|| "unknown".into(), Value::from),
        }),
        Err(Lost { reason, why }) => {
            log(source.id, why);
            json!({
                "id": source.id,
                "status": "unavailable",
                "itemCount": 0,
                "total": "unknown",
                "reason": reason,
            })
        }
    }
}

fn log(source: &str, why: &Failed) {
    tracing::warn!(
        r#type = "operations_attention.source_unavailable",
        source,
        error = %why,
        "A source of what waits for operators could not be read."
    );
}

/// `aggregateOperationsAttentionQueue`
fn told(mut items: Vec<(&'static Source, Item)>, sources: Vec<Value>) -> Value {
    items.sort_by_cached_key(|(source, item)| item.place(source));
    let by = |severity| {
        items
            .iter()
            .filter(|(_, item)| item.severity == severity)
            .count()
    };
    let of = SOURCES.iter().map(|source| {
        let count = items.iter().filter(|(one, _)| one.of == source.of).count();
        (source.id.to_owned(), Value::from(count))
    });
    let rollup = json!({
        "total": items.len(),
        "bySeverity": {
            "critical": by(Severity::Critical),
            "warning": by(Severity::Warning),
            "info": by(Severity::Info),
        },
        "bySource": of.collect::<Map<_, _>>(),
    });
    let is_degraded = sources.iter().any(|one| one["status"] == "unavailable");
    let items = items.into_iter().map(|(source, item)| item.told(source));
    json!({
        "items": items.collect::<Vec<_>>(),
        "rollup": rollup,
        "sources": sources,
        "degraded": is_degraded,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-07-14T12:00:00.000Z";

    fn at_noon() -> Now {
        Now {
            text: NOW.into(),
            ms: at(&NOW.into()).unwrap(),
        }
    }

    fn row(value: Value) -> Row {
        value.as_object().unwrap().clone()
    }

    fn of(origin: Origin) -> &'static Source {
        SOURCES.iter().find(|source| source.of == origin).unwrap()
    }

    fn item(id: &str, severity: Severity, due: Option<&str>, observed: &str) -> Item {
        Item {
            id: id.into(),
            severity,
            code: "code",
            params: json!({}),
            href: "/".into(),
            count: None,
            due: due.map(Into::into),
            observed: observed.into(),
        }
    }

    #[test]
    fn the_most_pressing_comes_first() {
        let early = "2026-07-14T01:00:00.000Z";
        let later = "2026-07-14T05:00:00.000Z";
        let items = vec![
            (of(Origin::Feedback), item("7", Severity::Info, None, early)),
            (
                of(Origin::Blocked),
                item("6", Severity::Warning, None, later),
            ),
            (
                of(Origin::Blocked),
                item("5", Severity::Warning, None, early),
            ),
            (
                of(Origin::Wakes),
                item("4", Severity::Critical, None, early),
            ),
            (
                of(Origin::Poison),
                item("3", Severity::Critical, None, later),
            ),
            (
                of(Origin::Cases),
                item("2", Severity::Critical, Some(later), early),
            ),
            (
                of(Origin::Orders),
                item("1", Severity::Critical, Some(early), later),
            ),
        ];
        let told = told(items, vec![json!({"status": "available"})]);
        let ids = told["items"].as_array().unwrap().iter();
        let ids = ids.map(|item| item["id"].as_str().unwrap().rsplit(':').next().unwrap());
        assert_eq!(ids.collect::<Vec<_>>(), ["1", "2", "3", "4", "5", "6", "7"]);
        assert_eq!(told["rollup"]["total"], 7);
        assert_eq!(
            told["rollup"]["bySeverity"],
            json!({"critical": 4, "warning": 2, "info": 1})
        );
        assert_eq!(told["rollup"]["bySource"]["projection-blocked-stream"], 2);
        assert_eq!(told["rollup"]["bySource"]["payment-fraud-signal"], 0);
        assert_eq!(told["degraded"], false);
    }

    #[test]
    fn a_source_that_cannot_be_read_says_no_reason() {
        let failed = health(of(Origin::Orders), &Err(Failed("a secret".into()).into()));
        assert_eq!(failed["status"], "unavailable");
        assert_eq!(failed["reason"], "source unavailable");
        assert_eq!(told(Vec::new(), vec![failed])["degraded"], true);
        let one = || vec![item("1", Severity::Info, None, NOW)];
        let health = |loaded| health(of(Origin::Cases), &Ok(loaded))["total"].clone();
        assert_eq!(health(Loaded::of(one(), 1, 1)), 1);
        assert_eq!(health(Loaded::of(one(), 2, 1)), "unknown");
    }

    #[test]
    fn a_row_that_names_nothing_is_told_apart_from_a_source_that_cannot_be_read() {
        let now = at_noon();
        let stuck = [json!({
            "projectionKey": "orders:ordering",
            "poisonEvents": [{}],
            "blockedStreams": [{}],
        })];
        let unnamed = row(json!({
            "support_request_id": null,
            "order_id": null,
            "event_id": null,
            "payment_deadline_at": NOW,
            "dispute_lost_at": NOW,
        }));
        for (origin, lost) in [
            (Origin::Poison, poison(&stuck, &now).err()),
            (Origin::Blocked, blocked(&stuck, &now).err()),
            (Origin::Cases, case(&unnamed, &now).err()),
            (Origin::Orders, late(&unnamed, &now).err()),
            (Origin::Lost, super::lost(&unnamed, &now).err()),
            (Origin::Fraud, signal(&unnamed, &now).err()),
        ] {
            let told = health(of(origin), &Err(lost.unwrap()));
            assert_eq!(told["status"], "unavailable", "{origin:?}");
            assert_eq!(
                told["reason"], "source returned a non-conforming item",
                "{origin:?}"
            );
        }
        // An order whose time nobody can read fails as it is read, before there is an item.
        let timeless = row(json!({
            "order_id": "ord_1",
            "display_reference": "ORD-1",
            "payment_deadline_at": "infinity",
        }));
        let lost = late(&timeless, &now).err().unwrap();
        assert_eq!(lost.reason, "source unavailable");
    }

    #[test]
    fn a_count_is_told_only_where_there_is_one() {
        let source = of(Origin::Wakes);
        let told = item("a", Severity::Info, None, NOW).told(source);
        assert!(told.get("count").is_none());
        assert_eq!(told["dueAt"], Value::Null);
        assert_eq!(told["id"], "wake-stalled-job:a");
        let mut counted = item("a", Severity::Info, None, NOW);
        counted.count = Some(json!(3));
        assert_eq!(counted.told(source)["count"], 3);
    }

    #[test]
    fn a_report_waits_when_it_is_late_grave_or_has_a_rule() {
        let report = |change: Value| {
            let mut told = json!({
                "target_type": "listing",
                "target_id": "lst:1/2",
                "response_open": true,
                "severity": "standard",
                "policy_code": null,
                "accountable_role": "trust",
                "acknowledge_due_at": "2026-07-14T12:00:00.001Z",
                "disposition_due_at": "2026-07-15T12:00:00.000Z",
                "updated_at": "2026-07-13T12:00:00.000Z",
            });
            for (name, value) in change.as_object().unwrap() {
                told[name] = value.clone();
            }
            super::report(&told, &at_noon()).unwrap()
        };
        assert!(report(json!({})).is_none());
        assert!(report(json!({"policy_code": ""})).is_none());
        assert!(report(json!({"response_open": false, "severity": "critical"})).is_none());
        let late = report(json!({"acknowledge_due_at": NOW})).unwrap();
        assert_eq!(late.severity, Severity::Critical);
        assert_eq!(late.due.as_deref(), Some(NOW));
        assert_eq!(late.id, "listing:lst:1/2");
        assert_eq!(late.href, "/support/reported-content/listing/lst/1%2F2");
        assert_eq!(late.observed, "2026-07-13T12:00:00.000Z");
        let ruled = report(json!({"policy_code": "counterfeit"})).unwrap();
        assert_eq!(ruled.severity, Severity::Critical);
        let high = report(json!({"severity": "high"})).unwrap();
        assert_eq!(high.severity, Severity::Warning);
        assert_eq!(high.due.as_deref(), Some("2026-07-14T12:00:00.001Z"));
    }

    #[test]
    fn a_case_is_critical_when_late_or_waiting_for_an_action() {
        let case = |due: Value, presentation: &str| {
            let row = row(json!({
                "support_request_id": "sup_1",
                "display_reference": "SUP-1",
                "case_presentation": presentation,
                "seller_response_due_at": "2026-07-20T00:00:00.000Z",
                "support_review_due_at": due,
                "seller_condition_attestation_due_at": null,
                "updated_at": null,
            }));
            super::case(&row, &at_noon()).unwrap()
        };
        let waiting = case(json!(null), "waiting");
        assert_eq!(waiting.severity, Severity::Warning);
        assert_eq!(waiting.due.as_deref(), Some("2026-07-20T00:00:00.000Z"));
        assert_eq!(waiting.observed, NOW);
        assert_eq!(waiting.href, "/support/requests?requestId=sup_1");
        assert_eq!(case(json!(NOW), "waiting").severity, Severity::Critical);
        assert_eq!(
            case(json!(null), "action-required").severity,
            Severity::Critical
        );
    }

    #[test]
    fn an_order_is_critical_after_a_day_without_its_payment() {
        let late = |since: &str, reference: Value| {
            let row = row(json!({
                "order_id": "ord_1",
                "display_reference": reference,
                "payment_deadline_at": since,
            }));
            super::late(&row, &at_noon())
        };
        let day = late("2026-07-13T12:00:00.000Z", json!("ORD-1")).unwrap();
        assert_eq!(day.severity, Severity::Critical);
        assert_eq!(day.params, json!({"reference": "ORD-1"}));
        assert_eq!(day.due.as_deref(), Some(day.observed.as_str()));
        let less = late("2026-07-13T12:00:00.001Z", json!("")).unwrap();
        assert_eq!(less.severity, Severity::Warning);
        assert_eq!(less.params, json!({"reference": "ord_1"}));
        assert_eq!(less.href, "/support/reference-lookup?reference=ord_1");
        assert!(late("infinity", json!(null)).is_err());
    }

    #[test]
    fn an_order_held_by_a_lost_dispute_has_no_due_date() {
        let lost = |since: &str| {
            let row = row(json!({
                "order_id": "ord_1",
                "display_reference": "ORD-1",
                "dispute_lost_at": since,
            }));
            super::lost(&row, &at_noon()).unwrap()
        };
        let day = lost("2026-07-13T12:00:00.000Z");
        assert_eq!((day.severity, day.due), (Severity::Critical, None));
        assert_eq!(day.observed, "2026-07-13T12:00:00.000Z");
        assert_eq!(day.code, "orderDisputeLost");
        let less = lost("2026-07-13T12:00:00.001Z");
        assert_eq!(less.severity, Severity::Warning);
    }

    #[test]
    fn a_warning_of_fraud_is_critical_for_three_days() {
        let signal = |kind: &str, received: &str, payment: Value, orders: Value| {
            let row = row(json!({
                "event_id": "evt_1",
                "event_type": kind,
                "payment_id": payment,
                "order_ids": orders,
                "occurred_at": received,
            }));
            super::signal(&row, &at_noon()).unwrap()
        };
        let old = "2026-07-11T12:00:00.000Z";
        let recent = "2026-07-11T12:00:00.001Z";
        let opened = KINDS[1].0;
        let (paid, orders) = (json!("pay_1"), json!(["ord_1", "ord_2"]));
        for (kind, received, severity) in [
            (WARNED, recent, Severity::Critical),
            (WARNED, old, Severity::Warning),
            (opened, recent, Severity::Warning),
            (CLOSED, recent, Severity::Info),
        ] {
            let told = signal(kind, received, paid.clone(), orders.clone());
            assert_eq!(told.severity, severity, "{kind} {received}");
            assert_eq!(told.id, "ord_1:evt_1");
            assert_eq!(
                told.params,
                json!({"payment": "pay_1", "orders": "ord_1, ord_2"})
            );
            assert_eq!(told.href, "/support/reference-lookup?reference=ord_1");
        }
        let none = signal(WARNED, recent, paid.clone(), json!([]));
        assert_eq!(none.params["orders"], "none");
        assert_eq!(none.id, ":evt_1");
        assert_eq!(none.href, "/support/reference-lookup");
    }

    #[test]
    fn a_signal_nobody_can_read_is_as_pressing_as_a_warning() {
        let whole = json!({
            "event_id": "evt_1",
            "event_type": WARNED,
            "payment_id": "pay_1",
            "order_ids": ["ord_1"],
            "occurred_at": "2026-07-14T11:00:00.000Z",
        });
        for (name, value) in [
            ("payment_id", json!(" ")),
            ("payment_id", json!(7)),
            ("order_ids", json!(null)),
            ("order_ids", json!(["ord_1", ""])),
            ("occurred_at", json!("infinity")),
        ] {
            let mut damaged = row(whole.clone());
            damaged[name] = value;
            let told = signal(&damaged, &at_noon()).unwrap();
            assert_eq!(told.code, "fraudSignalUnreadable", "{name}");
            assert_eq!(told.severity, Severity::Critical, "{name}");
            assert_eq!(told.params, json!({"event": "evt_1"}), "{name}");
        }
    }

    #[test]
    fn what_stops_a_projection_is_told_of_each_event_and_stream() {
        let stuck = [json!({
            "projectionKey": "orders:ordering",
            "poisonEvents": [{
                "eventId": "evt_1",
                "eventType": "ordering.order-created",
                "retryCount": 3,
                "firstSeenAt": "2026-07-14T10:00:00.000Z",
            }],
            "blockedStreams": [{"streamId": "ordering:ord_1", "deferredEventCount": 4}],
        })];
        let events = poison(&stuck, &at_noon()).unwrap();
        assert_eq!(events[0].id, "evt_1");
        assert_eq!(events[0].observed, "2026-07-14T10:00:00.000Z");
        assert_eq!(events[0].params["projectionKey"], "orders:ordering");
        let streams = blocked(&stuck, &at_noon()).unwrap();
        assert_eq!(streams[0].id, "orders:ordering:ordering:ord_1");
        assert_eq!(streams[0].severity, Severity::Warning);
        assert_eq!(streams[0].params["deferredEventCount"], 4);
        assert_eq!(streams[0].observed, NOW);
        assert!(poison(&[json!({"poisonEvents": [{}]})], &at_noon()).is_err());
    }

    #[test]
    fn each_kind_of_signal_is_read_by_its_index() {
        let sql = signalled();
        assert!(!sql.contains('{'));
        for (kind, _) in KINDS {
            assert!(sql.contains(&format!("event.event_type = '{kind}'")));
        }
    }
}
