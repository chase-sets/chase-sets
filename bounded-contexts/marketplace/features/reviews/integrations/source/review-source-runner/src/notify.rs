//! `mapReviewOpportunityToNotification`, `mapReviewReminderToNotification` and
//! the outbox's per-channel rows, rendered as the incumbent's
//! `JSON.stringify` writes them.
use chase_sets_projection_runner::js;
use serde_json::Value;

pub const CRITICALITY: &str = "operational";
/// `DEFAULT_MAX_ATTEMPTS`.
pub const MAX_ATTEMPTS: &str = "5";

/// What asks an account to review its counterpart, and what it is filed under.
#[derive(Debug, PartialEq, Eq)]
pub struct Notice {
    pub message_type: &'static str,
    /// The template's id, which also names the notice in its idempotency key.
    pub template: &'static str,
    /// The English templates.
    pub title: &'static str,
    pub body: &'static str,
    /// The outbox row's source projection.
    pub projection: &'static str,
    /// What its source event and correlation ids start with.
    source: &'static str,
    /// Whether the correlation id also carries the idempotency key's time.
    timed: bool,
}

/// `mapReviewOpportunityToNotification` as `MarketplaceReviewEligibilityNotify`
/// files it.
pub const OPPORTUNITY: Notice = Notice {
    message_type: "marketplace.review.opportunity",
    template: "review_opportunity",
    title: "You can now review order {orderReference}",
    body: "Your order is delivered -- leave a review for {subjectLabel}.",
    projection: "marketplace-review-eligibility-notify",
    source: "marketplace-review-eligibility",
    timed: true,
};
/// `mapReviewReminderToNotification` as the reminder sweep files it.
pub const REMINDER: Notice = Notice {
    message_type: "marketplace.review.opportunity-reminder",
    template: "review_opportunity_reminder",
    title: "Reminder: review order {orderReference}",
    body: "You still have time to leave a review for {subjectLabel}.",
    projection: "marketplace-review-opportunity-reminder-sweep",
    source: "marketplace-review-opportunity-reminder-sweep",
    timed: false,
};
/// `DISPLAY_REFERENCE_PREFIX_BY_TYPED_ID_PREFIX`.
pub const DISPLAY_PREFIXES: [(&str, &str); 5] = [
    ("ord", "ORD"),
    ("shp", "SHP"),
    ("pyo", "PYO"),
    ("sup", "SUP"),
    ("wad", "WAD"),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Buyer,
    Seller,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Buyer => "buyer",
            Role::Seller => "seller",
        }
    }
}

/// One outbox row's own values.
#[derive(Debug, PartialEq, Eq)]
pub struct Delivery {
    pub delivery_id: String,
    pub channel: &'static str,
    pub channel_json: String,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Message {
    pub idempotency_key: String,
    pub correlation_id: String,
    pub source_event_id: String,
    pub message_json: String,
    pub deliveries: Vec<Delivery>,
}

fn text(s: &str) -> String {
    js::stringify(&Value::String(s.to_owned()))
}

/// `JSON.stringify` of an object literal, in its key order.
fn object(fields: &[(&str, String)]) -> String {
    let body: Vec<String> = fields
        .iter()
        .map(|(k, v)| format!("{}:{v}", text(k)))
        .collect();
    format!("{{{}}}", body.join(","))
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

/// The link builder's `safeValue` for a path parameter.
pub fn safe_value(value: &str) -> bool {
    !value.is_empty()
        && js::length(value) <= 256
        && !value
            .chars()
            .any(|c| c <= '\u{20}' || c == '\u{7f}' || "\\/%?#".contains(c))
        && value != "."
        && value != ".."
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

/// The notification for a direction its author may review, or `None` where the
/// link builder refuses the order id (the incumbent throws). `at` is the time
/// that tells one notice of the same kind from the next.
pub fn message(
    notice: &Notice,
    order_id: &str,
    author: &str,
    role: Role,
    subject_display_name: Option<&str>,
    buyer_email: Option<&str>,
    at: &str,
) -> Option<Message> {
    if !safe_value(order_id) {
        return None;
    }
    let reference = display_reference(order_id);
    let href = match role {
        Role::Buyer => format!("/account/purchases/{}/review", encode_component(order_id)),
        Role::Seller => format!("/account/sales/{}/review", encode_component(order_id)),
    };
    let subject = subject_display_name.unwrap_or(match role {
        Role::Buyer => "the seller",
        Role::Seller => "the buyer",
    });
    let title = notice.title.replace("{orderReference}", &reference);
    let body = notice.body.replace("{subjectLabel}", subject);
    let idempotency_key = format!(
        "notifications:marketplace:{}:{order_id}:{author}:{at}",
        notice.template
    );
    let source_event_id = format!("{}:{order_id}:{author}", notice.source);
    let correlation_id = if notice.timed {
        format!("{source_event_id}:{at}")
    } else {
        source_event_id.clone()
    };
    let web = object(&[
        ("channel", text("web")),
        ("recipient", object(&[("accountId", text(author))])),
        ("actionHref", text(&href)),
    ]);
    let email = match role {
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
    channels.push(("web", web));
    let message_json = object(&[
        ("messageType", text(notice.message_type)),
        ("criticality", text(CRITICALITY)),
        ("title", text(&title)),
        ("body", text(&body)),
        ("actionHref", text(&href)),
        ("templateId", text(notice.template)),
        ("templateVersion", "1".into()),
        ("locale", text("en")),
        (
            "templateData",
            object(&[
                ("orderId", text(order_id)),
                ("orderReference", text(&reference)),
                ("authorRole", text(role.as_str())),
                ("actionHref", text(&href)),
            ]),
        ),
        (
            "channels",
            format!(
                "[{}]",
                channels
                    .iter()
                    .map(|(_, j)| j.as_str())
                    .collect::<Vec<_>>()
                    .join(",")
            ),
        ),
        ("idempotencyKey", text(&idempotency_key)),
        ("correlationId", text(&correlation_id)),
        (
            "actor",
            object(&[("userId", "null".into()), ("accountId", text(author))]),
        ),
    ]);
    // createNotificationDeliveryId: email is never the only channel here.
    let deliveries = channels
        .into_iter()
        .enumerate()
        .map(|(i, (channel, channel_json))| Delivery {
            delivery_id: format!(
                "notification-delivery:v1:{}:{}:{}",
                encode_component(&idempotency_key),
                channel,
                i + 1
            ),
            channel,
            channel_json,
        })
        .collect();
    Some(Message {
        source_event_id,
        idempotency_key,
        correlation_id,
        message_json,
        deliveries,
    })
}
