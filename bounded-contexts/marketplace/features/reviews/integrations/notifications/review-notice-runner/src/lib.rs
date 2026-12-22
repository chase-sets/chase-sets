//! The leased Marketplace review reveal notice replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored reveal of a review that is in
//! Marketplace's review pages and not held becomes the outbox rows of the
//! incumbent `buildReviewNotificationProjectionHandlers`: the notification
//! `mapReviewRevealedToNotification` builds for the review's subject, one row
//! for each of its channels. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "marketplace.marketplace-review-notification-projection";
pub const PROJECTION: &str = "marketplace-review-notification-projection";
pub const CHECKPOINT: &str = "marketplace-review-notification-projection:marketplace:v1";
pub const LEASE: &str = "projection-group:marketplace.marketplace-review-notification-projection";
pub const REVEALED: &str = "marketplace.review.revealed";
/// The worker graph's event types, which the event page binds.
pub const EVENT_TYPES: [&str; 1] = [REVEALED];
/// The handler set's own `streamPrefixes`.
pub const STREAM_PREFIXES: &[&str] = &["marketplace.review-"];
/// The outbox's `DEFAULT_MAX_ATTEMPTS`; the handler passes none.
pub const MAX_ATTEMPTS: &str = "5";
pub const CRITICALITY: &str = "operational";
/// The English templates of the notice.
pub const TITLE: &str = "A review on order {orderReference} is now visible";
pub const BODY: &str = "{authorLabel} left you a review. You can now view it and respond.";
/// Marketplace's own routes that share the review page's path shape, which
/// the link builder refuses as a review id.
pub const OTHER_ROUTES: [&str; 2] = ["received", "written"];
/// `DISPLAY_REFERENCE_PREFIX_BY_TYPED_ID_PREFIX`.
pub const DISPLAY_PREFIXES: [(&str, &str); 5] = [
    ("ord", "ORD"),
    ("shp", "SHP"),
    ("pyo", "PYO"),
    ("sup", "SUP"),
    ("wad", "WAD"),
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "marketplace",
    target: "marketplace",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "marketplace review notice mutation rejected",
    interrupted: "marketplace review notice transaction interrupted",
};

/// The handler's read of the revealed review and its author's name, which it
/// runs on the context pool inside its transaction.
pub const REVIEW_SQL: &str = r#"SELECT
       page.order_id,
       page.author_role,
       page.subject_account_id,
       page.held,
       subject_author.display_name AS author_display_name
     FROM marketplace_review_pages AS page
     LEFT JOIN marketplace_review_account_sources AS subject_author
       ON subject_author.account_id = page.author_account_id
     WHERE page.review_id = $1"#;

/// `getReviewOrderBuyerEmail`.
pub const EMAIL_SQL: &str = r#"SELECT buyer_email
     FROM marketplace_review_order_sources
     WHERE order_id = $1"#;

/// `createPostgresNotificationOutbox`'s enqueue over the default table.
pub const ENQUEUE_SQL: &str = r#"INSERT INTO notification_outbox (
             delivery_id,
             idempotency_key,
             channel,
             message_type,
             criticality,
             correlation_id,
             message_json,
             channel_json,
             source_event_id,
             source_global_position,
             source_occurred_at,
             projection_name,
             status,
             attempt_count,
             max_attempts,
             next_attempt_at,
             created_at,
             updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::bigint, $11, $12, 'pending', 0, $13, $14, $15, $15)
           ON CONFLICT (delivery_id) DO UPDATE SET
             message_type = EXCLUDED.message_type,
             criticality = EXCLUDED.criticality,
             correlation_id = EXCLUDED.correlation_id,
             message_json = CASE
               WHEN notification_outbox.status = 'sent' THEN notification_outbox.message_json
               ELSE EXCLUDED.message_json
             END,
             channel_json = CASE
               WHEN notification_outbox.status = 'sent' THEN notification_outbox.channel_json
               ELSE EXCLUDED.channel_json
             END,
             source_event_id = EXCLUDED.source_event_id,
             source_global_position = EXCLUDED.source_global_position,
             source_occurred_at = EXCLUDED.source_occurred_at,
             projection_name = EXCLUDED.projection_name,
             max_attempts = GREATEST(notification_outbox.max_attempts, EXCLUDED.max_attempts),
             next_attempt_at = CASE
               WHEN notification_outbox.status = 'sent' THEN notification_outbox.next_attempt_at
               ELSE LEAST(notification_outbox.next_attempt_at, EXCLUDED.next_attempt_at)
             END,
             updated_at = EXCLUDED.updated_at"#;

/// One enqueue's binds, each the text node-postgres sends for the incumbent's
/// value.
pub type Enqueue = [String; 15];

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream.
    Poison(&'static str),
    /// An object or array review id, which node-postgres renders into text
    /// this port does not build. The group stalls until an operator hands it
    /// back to the incumbent.
    Unrendered(&'static str),
}

/// The review id the incumbent's read binds for a stored fact, or `None` where
/// it reads no row: another type, or an absent or null id, which it binds as
/// NULL.
pub fn lookup(row: &Fact) -> Result<Option<String>, Stop> {
    if row.kind != REVEALED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    match data.get("reviewId") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(id)) => Ok(Some(id.clone())),
        Some(id @ (Value::Number(_) | Value::Bool(_))) => Ok(Some(js::stringify(id))),
        Some(Value::Array(_) | Value::Object(_)) => Err(Stop::Unrendered("reviewId")),
    }
}

/// The columns of a review the handler goes on with: one that is not held.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Review {
    pub order_id: String,
    pub author_role: String,
    pub subject_account_id: String,
    pub author_display_name: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Buyer,
    Seller,
}

/// `counterpartRole(normalizeReviewRole(author_role))`: the subject's own role
/// in the order. An unknown author role throws.
pub fn subject_role(author_role: &str) -> Result<Role, Stop> {
    match js::trim(author_role) {
        "buyer" => Ok(Role::Seller),
        "seller" => Ok(Role::Buyer),
        _ => Err(Stop::Poison("author_role")),
    }
}

/// The incumbent's enqueues for a revealed review, in its channel order.
/// `buyer_email` is the order's stored email, read only for a buyer. `now` is
/// the outbox clock's `toISOString()`, which stamps every row of the message.
pub fn plan(
    row: &Fact,
    review: &Review,
    subject: Role,
    buyer_email: Option<&str>,
    now: &str,
) -> Result<Vec<Enqueue>, Stop> {
    let message = message(row, review, subject, buyer_email)?;
    Ok(message
        .deliveries
        .iter()
        .map(|delivery| {
            [
                delivery.id.clone(),
                message.idempotency_key.clone(),
                delivery.channel.to_owned(),
                REVEALED.to_owned(),
                CRITICALITY.to_owned(),
                message.correlation_id.clone(),
                message.message_json.clone(),
                delivery.channel_json.clone(),
                row.id.clone(),
                row.position.to_string(),
                row.occurred_at.clone(),
                PROJECTION.to_owned(),
                MAX_ATTEMPTS.to_owned(),
                now.to_owned(),
                now.to_owned(),
            ]
        })
        .collect())
}

/// One channel's row.
#[derive(Debug, PartialEq, Eq)]
pub struct Delivery {
    pub id: String,
    pub channel: &'static str,
    pub channel_json: String,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Message {
    pub idempotency_key: String,
    pub correlation_id: String,
    pub message_json: String,
    pub deliveries: Vec<Delivery>,
}

/// `mapReviewRevealedToNotification`, as `JSON.stringify` writes it.
pub fn message(
    row: &Fact,
    review: &Review,
    subject: Role,
    buyer_email: Option<&str>,
) -> Result<Message, Stop> {
    // The link builder takes only a safe string that is the review page's own.
    let id = match row.payload.get("reviewId") {
        Some(Value::String(id)) if linkable(id) => id,
        _ => return Err(Stop::Poison("reviewId")),
    };
    let account = &review.subject_account_id;
    let reference = display_reference(&review.order_id);
    let href = format!("/account/reviews/{}", encode_component(id));
    let author = review
        .author_display_name
        .as_deref()
        .unwrap_or(match subject {
            Role::Buyer => "the seller",
            Role::Seller => "the buyer",
        });
    let idempotency_key = format!("notifications:marketplace:review_revealed:{id}");
    let correlation_id = row.trace_id.clone().unwrap_or_else(|| row.id.clone());
    let email = match subject {
        Role::Buyer => buyer_email.map(js::trim).filter(|e| !e.is_empty()),
        Role::Seller => None,
    };
    let mut channels: Vec<(&'static str, String)> = Vec::new();
    if let Some(email) = email {
        channels.push((
            "email",
            object(&[
                ("channel", text("email")),
                ("to", format!("[{}]", object(&[("email", text(email))]))),
            ]),
        ));
    }
    channels.push((
        "web",
        object(&[
            ("channel", text("web")),
            ("recipient", object(&[("accountId", text(account))])),
            ("actionHref", text(&href)),
        ]),
    ));
    let rendered: Vec<&str> = channels.iter().map(|(_, json)| json.as_str()).collect();
    let message_json = object(&[
        ("messageType", text(REVEALED)),
        ("criticality", text(CRITICALITY)),
        (
            "title",
            text(&TITLE.replace("{orderReference}", &reference)),
        ),
        ("body", text(&BODY.replace("{authorLabel}", author))),
        ("actionHref", text(&href)),
        ("templateId", text("review_revealed")),
        ("templateVersion", "1".to_owned()),
        ("locale", text("en")),
        (
            "templateData",
            object(&[
                ("reviewId", text(id)),
                ("orderId", text(&review.order_id)),
                ("orderReference", text(&reference)),
                ("actionHref", text(&href)),
            ]),
        ),
        ("channels", format!("[{}]", rendered.join(","))),
        ("idempotencyKey", text(&idempotency_key)),
        ("correlationId", text(&correlation_id)),
        (
            "actor",
            object(&[("userId", "null".to_owned()), ("accountId", text(account))]),
        ),
    ]);
    // `createNotificationDeliveryId`: email is never a message's only channel
    // here, so every delivery takes the encoded form.
    let deliveries = channels
        .into_iter()
        .enumerate()
        .map(|(index, (channel, channel_json))| Delivery {
            id: format!(
                "notification-delivery:v1:{}:{channel}:{}",
                encode_component(&idempotency_key),
                index + 1
            ),
            channel,
            channel_json,
        })
        .collect();
    Ok(Message {
        idempotency_key,
        correlation_id,
        message_json,
        deliveries,
    })
}

/// Whether the link builder makes the review page's link from this id: its
/// `safeValue`, and no other route of Marketplace's taking the path. Routes
/// match without regard to ASCII case.
pub fn linkable(id: &str) -> bool {
    !id.is_empty()
        && js::length(id) <= 256
        && !id
            .chars()
            .any(|c| c <= '\u{20}' || c == '\u{7f}' || "\\/%?#".contains(c))
        && id != "."
        && id != ".."
        && !OTHER_ROUTES
            .iter()
            .any(|route| id.eq_ignore_ascii_case(route))
}

/// `encodeURIComponent` of well-formed text.
pub fn encode_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `deriveDisplayReferenceOrRaw` with the default suffix of eight.
pub fn display_reference(id: &str) -> String {
    let parts: Vec<&str> = id.split('_').collect();
    let [prefix, ulid] = parts.as_slice() else {
        return id.to_owned();
    };
    let Some((_, display)) = DISPLAY_PREFIXES.iter().find(|(p, _)| p == prefix) else {
        return id.to_owned();
    };
    let upper = ulid.to_uppercase();
    let crockford = |b: u8| b.is_ascii_digit() || (b.is_ascii_uppercase() && !b"ILOU".contains(&b));
    if upper.len() != 26 || !upper.bytes().all(crockford) {
        return id.to_owned();
    }
    format!("{display}-{}", &upper[18..])
}

fn text(s: &str) -> String {
    js::stringify(&Value::String(s.to_owned()))
}

/// `JSON.stringify` of an object literal in its member order.
fn object(fields: &[(&str, String)]) -> String {
    let body: Vec<String> = fields
        .iter()
        .map(|(k, v)| format!("{}:{v}", text(k)))
        .collect();
    format!("{{{}}}", body.join(","))
}
