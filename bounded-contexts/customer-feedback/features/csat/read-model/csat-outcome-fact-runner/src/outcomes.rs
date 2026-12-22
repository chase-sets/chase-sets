//! Each stored fact's outcome row, as the nine incumbent handler sets build
//! it, with node-postgres's binds over the passthrough payload.
use crate::{
    ITEM_ADJUSTED, ITEM_CREATED, LISTING_PUBLISHED, OFFER_ACCEPTED, ONBOARDING_COMPLETED,
    PAYMENT_CAPTURED, PAYOUT_COMPLETED, REGISTRATION_COMPLETED, REVIEW_SUBMITTED, SEARCH_STARTED,
    SESSION_STARTED, SHIPMENT_DELIVERED, SUPPORT_RESOLVED,
};
use chase_sets_projection_runner::{
    Fact, js,
    time::{self, Parsed},
};
use serde_json::{Map, Value};

type Data = Map<String, Value>;

/// `upsertOutcomeFact`'s insert. A key already stored keeps its row.
pub const INSERT_SQL: &str = r#"INSERT INTO customer_feedback_csat_outcome_facts
      (idempotency_key, outcome_code, source_context, subject_account_id, subject_kind,
       subject_entity_type, subject_entity_id, outcome_occurred_at, source_event_id,
       performed_by_user_id, authentication_method, reason_code)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (idempotency_key) DO NOTHING"#;
pub const PLACEHOLDERS: usize = 12;

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its member stalls on it.
    Data,
    /// The incumbent handler throws (a `TypeError` reading `resolvedAt` of a
    /// missing or null `resolution`), so the stream is quarantined on both
    /// sides.
    Poison,
    /// An array or object the incumbent turns into text, in a key or as a
    /// bind. This port does not build that text; the member stalls.
    Coercion(&'static str),
    /// A legacy outcome time in a form this port does not judge as
    /// `Date.parse` does. The member stalls rather than write or skip it.
    Time,
}

/// Whose account the outcome is about.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Account {
    /// The payload's, as bound.
    Payload(Option<String>),
    /// The stored event's own `audit.forAccountId`.
    Audited,
}

/// An outcome row before the event's stored audit completes it. `None` is
/// SQL NULL; otherwise the text node-postgres sends.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Outcome {
    pub key: Option<String>,
    pub code: &'static str,
    pub source: &'static str,
    pub account: Account,
    pub kind: Option<String>,
    pub entity_type: &'static str,
    pub entity: Option<String>,
    pub occurred_at: Option<String>,
    pub event: String,
    pub authentication: Option<String>,
    pub reason: Option<String>,
}

impl Outcome {
    /// The insert's binds, for the stored event's actor and account.
    pub fn binds(
        self,
        performed_by: String,
        for_account: String,
    ) -> [Option<String>; PLACEHOLDERS] {
        let account = match self.account {
            Account::Payload(account) => account,
            Account::Audited => Some(for_account),
        };
        [
            self.key,
            Some(self.code.into()),
            Some(self.source.into()),
            account,
            self.kind,
            Some(self.entity_type.into()),
            self.entity,
            self.occurred_at,
            Some(self.event),
            Some(performed_by),
            self.authentication,
            self.reason,
        ]
    }
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
fn bind(data: &Data, name: &'static str) -> Result<Option<String>, Stop> {
    match data.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => scalar(value, name).map(Some),
    }
}

/// A template literal's text of a payload member.
fn text(data: &Data, name: &'static str) -> Result<String, Stop> {
    match data.get(name) {
        None => Ok("undefined".into()),
        Some(Value::Null) => Ok("null".into()),
        Some(value) => scalar(value, name),
    }
}

fn scalar(value: &Value, name: &'static str) -> Result<String, Stop> {
    match value {
        Value::String(text) => Ok(text.clone()),
        Value::Bool(value) => Ok(value.to_string()),
        Value::Number(_) => Ok(js::stringify(value)),
        _ => Err(Stop::Coercion(name)),
    }
}

/// JavaScript truthiness of a payload member.
fn truthy(data: &Data, name: &str) -> bool {
    match data.get(name) {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64() != Some(0.0),
        Some(Value::String(value)) => !value.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

fn is(data: &Data, name: &str, expected: &str) -> bool {
    data.get(name).and_then(Value::as_str) == Some(expected)
}

/// A string member with something but whitespace in it, as stored.
fn worded<'a>(data: &'a Data, name: &str) -> Option<&'a str> {
    data.get(name)?
        .as_str()
        .filter(|text| !js::trim(text).is_empty())
}

/// The row a legacy listing's embedded `csatOutcomeFact` makes: `None` unless
/// every member the incumbent checks holds. Its time is judged last, as the
/// incumbent's `&&` chain does.
fn legacy_listing(data: &Data, event: &str) -> Result<Option<Outcome>, Stop> {
    let Some(fact) = data.get("csatOutcomeFact").and_then(Value::as_object) else {
        return Ok(None);
    };
    let subject = fact.get("subject").and_then(Value::as_object);
    let (Some(account), Some(entity), Some(key), Some(at)) = (
        worded(fact, "subjectAccountId"),
        subject
            .filter(|subject| is(subject, "entityType", "listing"))
            .and_then(|subject| worded(subject, "entityId")),
        worded(fact, "idempotencyKey"),
        fact.get("outcomeOccurredAt").and_then(Value::as_str),
    ) else {
        return Ok(None);
    };
    if !is(fact, "outcomeCode", "listing.published")
        || !is(fact, "sourceContext", "marketplace")
        || !is(fact, "subjectKind", "seller")
    {
        return Ok(None);
    }
    match time::parse(at) {
        Parsed::NaN => return Ok(None),
        Parsed::Unknown => return Err(Stop::Time),
        Parsed::Ms(_) => {}
    }
    Ok(Some(Outcome {
        key: Some(key.to_owned()),
        account: Account::Payload(Some(account.to_owned())),
        entity: Some(entity.to_owned()),
        occurred_at: Some(at.to_owned()),
        ..listing(event)
    }))
}

/// A published listing's fixed columns.
fn listing(event: &str) -> Outcome {
    Outcome {
        key: None,
        code: "listing.published",
        source: "marketplace",
        account: Account::Payload(None),
        kind: Some("seller".into()),
        entity_type: "listing",
        entity: None,
        occurred_at: None,
        event: event.to_owned(),
        authentication: None,
        reason: None,
    }
}

/// The outcome a stored fact records, `None` when the incumbent writes none.
pub fn plan(row: &Fact) -> Result<Option<Outcome>, Stop> {
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let recorded = || Some(row.recorded_at.clone());
    let occurred = || Some(row.occurred_at.clone());
    // Most outcomes: a key over one payload member, the account and entity
    // two members name, and no method or reason.
    let outcome = |code, source, kind: &str, entity_type, key: String, account, entity, at| {
        Ok::<_, Stop>(Outcome {
            key: Some(key),
            code,
            source,
            account: Account::Payload(bind(data, account)?),
            kind: Some(kind.to_owned()),
            entity_type,
            entity: bind(data, entity)?,
            occurred_at: at,
            event: row.id.clone(),
            authentication: None,
            reason: None,
        })
    };
    let planned = match row.kind.as_str() {
        SESSION_STARTED => Outcome {
            authentication: bind(data, "authenticationMethod")?,
            ..outcome(
                "authentication.completed",
                "auth",
                "account",
                "session",
                format!("auth:authentication:{}", text(data, "sessionId")?),
                "accountId",
                "sessionId",
                recorded(),
            )?
        },
        REGISTRATION_COMPLETED => outcome(
            "registration.completed",
            "identity",
            "account",
            "account",
            format!("identity:registration:{}", text(data, "accountId")?),
            "accountId",
            "accountId",
            recorded(),
        )?,
        ONBOARDING_COMPLETED => {
            let invited = is(data, "onboardingPath", "invitation");
            let (path, by, entity_type) = if invited {
                ("invitation", "invitationId", "invitation")
            } else {
                ("guest-account", "accountId", "account")
            };
            // `invitationId ?? accountId`, whichever path was taken.
            let entity = match data.get("invitationId") {
                None | Some(Value::Null) => "accountId",
                Some(_) => "invitationId",
            };
            outcome(
                "onboarding.completed",
                "identity",
                "account",
                entity_type,
                format!(
                    "identity:onboarding:{path}:{}:{}",
                    text(data, by)?,
                    text(data, "userId")?
                ),
                "accountId",
                entity,
                recorded(),
            )?
        }
        SEARCH_STARTED => outcome(
            "discovery.search-completed",
            "discovery",
            "account",
            "session",
            format!("discovery:search-session:{}", text(data, "sessionId")?),
            "accountId",
            "sessionId",
            recorded(),
        )?,
        SHIPMENT_DELIVERED => outcome(
            "order.delivered",
            "fulfillment",
            "buyer",
            "order",
            format!("order:{}:delivered", text(data, "orderId")?),
            "buyerAccountId",
            "orderId",
            bind(data, "deliveredAt")?,
        )?,
        PAYMENT_CAPTURED => {
            // `Object.hasOwn`: a stored null counts.
            let Some(source) = data.get("sourceContext") else {
                return Ok(None);
            };
            let code = if source.as_str() == Some("checkout-recovery") {
                "checkout.recovered"
            } else {
                "checkout.completed"
            };
            outcome(
                code,
                "checkout",
                "buyer",
                "payment",
                format!("payment:{}:{code}", text(data, "paymentId")?),
                "buyerAccountId",
                "paymentId",
                bind(data, "capturedAt")?,
            )?
        }
        PAYOUT_COMPLETED => outcome(
            "payout.completed",
            "settlement",
            "seller",
            "payout",
            format!("settlement:payout.completed:{}", text(data, "payoutId")?),
            "accountId",
            "payoutId",
            bind(data, "completedAt")?,
        )?,
        SUPPORT_RESOLVED => {
            // `resolution.resolvedAt` throws ahead of any text or bind.
            let at = match data.get("resolution") {
                None | Some(Value::Null) => return Err(Stop::Poison),
                Some(Value::Object(resolution)) => bind(resolution, "resolvedAt"),
                Some(_) => Ok(None),
            };
            let (code, entity_type) = if is(data, "flowType", "return-request") {
                ("return.resolved", "return")
            } else {
                ("support.request-resolved", "support-request")
            };
            outcome(
                code,
                "platform-operations",
                "buyer",
                entity_type,
                format!(
                    "support-request:{}:resolved",
                    text(data, "supportRequestId")?
                ),
                "buyerAccountId",
                "supportRequestId",
                at?,
            )?
        }
        LISTING_PUBLISHED => {
            let native = ["listingId", "sellerAccountId", "publishedAt"]
                .iter()
                .all(|name| truthy(data, name));
            if !native {
                return legacy_listing(data, &row.id);
            }
            Outcome {
                key: Some(format!(
                    "marketplace:listing.published:{}",
                    text(data, "listingId")?
                )),
                account: Account::Payload(bind(data, "sellerAccountId")?),
                entity: bind(data, "listingId")?,
                occurred_at: bind(data, "publishedAt")?,
                ..listing(&row.id)
            }
        }
        OFFER_ACCEPTED => outcome(
            "offer.accepted",
            "marketplace",
            "seller",
            "offer",
            format!("marketplace:offer.accepted:{}", text(data, "offerId")?),
            "sellerAccountId",
            "offerId",
            bind(data, "acceptedAt")?,
        )?,
        REVIEW_SUBMITTED => Outcome {
            kind: bind(data, "authorRole")?,
            ..outcome(
                "reputation.review-received",
                "marketplace",
                "",
                "review",
                format!("review:{}:received", text(data, "reviewId")?),
                "authorAccountId",
                "reviewId",
                bind(data, "submittedAt")?,
            )?
        },
        ITEM_CREATED | ITEM_ADJUSTED => {
            let adjusted = row.kind == ITEM_ADJUSTED;
            Outcome {
                key: Some(format!("inventory:item.adjusted:{}", row.id)),
                code: "inventory.item-adjusted",
                source: "inventory",
                account: if adjusted {
                    Account::Audited
                } else {
                    Account::Payload(bind(data, "accountId")?)
                },
                kind: Some("seller".into()),
                entity_type: "inventory-item",
                entity: bind(data, "itemId")?,
                occurred_at: occurred(),
                event: row.id.clone(),
                authentication: None,
                reason: if adjusted {
                    bind(data, "reasonCode")?
                } else {
                    None
                },
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(planned))
}
