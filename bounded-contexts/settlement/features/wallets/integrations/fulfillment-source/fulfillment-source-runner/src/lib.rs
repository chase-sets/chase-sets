//! The leased Settlement fulfillment source projection replay pass, its
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! readiness or serving change. A stored shipment fact becomes the statements of
//! the incumbent `buildSettlementFulfillmentSourceProjectionHandlers`. A
//! marketplace label's postage is also debited from its seller's wallet once,
//! and credited back once when the label is refunded. See the README for what
//! it does not cover.
use chase_sets_projection_runner::{
    Cascades, Fact, Replay, js,
    time::{self, Parsed},
};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::fmt::Write;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;
use wallet::{Posting, Prepaid};

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
pub mod wallet;

pub const SUBSCRIPTION: &str = "settlement.fulfillment-source-projection";
pub const PROJECTION: &str = "settlement-fulfillment-source-projection";
pub const CHECKPOINT: &str = "settlement-fulfillment-source-projection:fulfillment:v2";
pub const LEASE: &str = "projection-group:settlement.settlement-fulfillment-source-projection";
pub const CREATED: &str = "fulfillment.shipment.created";
pub const LABEL_ATTACHED: &str = "fulfillment.shipment.label-attached";
pub const LABEL_VOIDED: &str = "fulfillment.shipment.label-voided";
pub const LABEL_REFUND: &str = "fulfillment.shipment.label-refund-status-recorded";
pub const DISPATCHED: &str = "fulfillment.shipment.dispatched";
pub const DELIVERED: &str = "fulfillment.shipment.delivered";
pub const RETURNED: &str = "fulfillment.shipment.returned";
pub const EXCEPTION_RAISED: &str = "fulfillment.shipment.exception-raised";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 8] = [
    CREATED,
    LABEL_ATTACHED,
    LABEL_VOIDED,
    LABEL_REFUND,
    DISPATCHED,
    DELIVERED,
    RETURNED,
    EXCEPTION_RAISED,
];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &[
    "settlement_order_fulfillment_sources",
    "settlement_marketplace_label_postage",
];
/// `MARKETPLACE_LABEL_POSTAGE_POLICY_VERSION`.
pub const POLICY: &str = "marketplace-label-postage-v1";
/// The kind of entry a label's debit and refund post.
const PURCHASE: &str = "platform-purchase";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "fulfillment",
    target: "settlement",
    version: 2,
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
    rejected: "settlement fulfillment source mutation rejected",
    interrupted: "settlement fulfillment source transaction interrupted",
};

// The incumbent's statements, byte for byte.
/// A shipment, or a newer fact for the same one.
pub const CREATED_SQL: &str = r#"INSERT INTO settlement_order_fulfillment_sources (
           shipment_id,
           order_id,
           buyer_account_id,
           seller_account_id,
           status,
           tracking_identifier,
           created_at,
           updated_at,
           dispatched_at,
           delivered_at,
           returned_at,
           exception_raised_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, 'created', $5, $6, $6, NULL, NULL, NULL, NULL, $7)
         ON CONFLICT (shipment_id) DO UPDATE SET
           order_id = EXCLUDED.order_id,
           buyer_account_id = EXCLUDED.buyer_account_id,
           seller_account_id = EXCLUDED.seller_account_id,
           status = EXCLUDED.status,
           tracking_identifier = EXCLUDED.tracking_identifier,
           updated_at = EXCLUDED.updated_at,
           last_stream_version = EXCLUDED.last_stream_version
         WHERE settlement_order_fulfillment_sources.last_stream_version < EXCLUDED.last_stream_version"#;
/// A shipment on its way.
pub const DISPATCHED_SQL: &str = r#"UPDATE settlement_order_fulfillment_sources
         SET status = 'dispatched',
             dispatched_at = $2,
             updated_at = $2,
             last_stream_version = $3
         WHERE shipment_id = $1
           AND last_stream_version < $3"#;
/// A delivered shipment.
pub const DELIVERED_SQL: &str = r#"UPDATE settlement_order_fulfillment_sources
         SET status = 'delivered',
             tracking_identifier = COALESCE($2, tracking_identifier),
             delivered_at = $3,
             updated_at = $3,
             last_stream_version = $4
         WHERE shipment_id = $1
           AND last_stream_version < $4"#;
/// A returned shipment.
pub const RETURNED_SQL: &str = r#"UPDATE settlement_order_fulfillment_sources
         SET status = 'returned',
             returned_at = $2,
             updated_at = $2,
             last_stream_version = $3
         WHERE shipment_id = $1
           AND last_stream_version < $3"#;
/// A shipment with an exception.
pub const EXCEPTION_SQL: &str = r#"UPDATE settlement_order_fulfillment_sources
         SET status = 'exception',
             exception_raised_at = $2,
             updated_at = $2,
             last_stream_version = $3
         WHERE shipment_id = $1
           AND last_stream_version < $3"#;
/// When marketplace label postage started, which the worker records once.
pub const ACTIVATION_SQL: &str = r#"SELECT policy_version, activated_at
     FROM settlement_marketplace_label_postage_activation
     WHERE singleton = true"#;
/// A label's shipment.
pub const SOURCE_SQL: &str = r#"SELECT order_id, seller_account_id
     FROM settlement_order_fulfillment_sources
     WHERE shipment_id = $1"#;
/// A label's postage, recorded once.
pub const LABEL_SQL: &str = r#"INSERT INTO settlement_marketplace_label_postage (
       shipment_id, label_identity, postage_provider_label_id, source_event_id,
       order_id, seller_account_id, postage_amount_cents, postage_currency,
       outcome, refusal_reason, operator_review_required, debit_ledger_entry_id,
       refund_ledger_entry_id, refund_reference, refund_status, policy_version,
       source_recorded_at, label_attached_at, refunded_at,
       last_stream_version, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
       NULL, NULL, NULL, $13, $14, $15, NULL, $16, $15
     )
     ON CONFLICT DO NOTHING
     RETURNING shipment_id"#;
/// The postage already recorded for a label or its fact.
pub const RECORDED_SQL: &str = r#"SELECT * FROM settlement_marketplace_label_postage
       WHERE (shipment_id = $1 AND label_identity = $2) OR source_event_id = $3
       FOR UPDATE"#;
/// A second fact that disagrees with the recorded one.
pub const CONFLICT_SQL: &str = r#"UPDATE settlement_marketplace_label_postage
           SET operator_review_required = true,
               refusal_reason = 'conflicting-label-fact',
               last_stream_version = $3,
               updated_at = $4
           WHERE shipment_id = $1
             AND label_identity = $2
             AND last_stream_version < $3"#;
/// The label a refund status names.
pub const REFUND_LABEL_SQL: &str = r#"SELECT * FROM settlement_marketplace_label_postage
     WHERE shipment_id = $1
       AND postage_provider_label_id = $2
     FOR UPDATE"#;
/// A refund already linked to its entry.
pub const LINKED_SQL: &str = r#"UPDATE settlement_marketplace_label_postage
       SET last_stream_version = $3,
           updated_at = $4
       WHERE shipment_id = $1
         AND label_identity = $2
         AND last_stream_version < $3"#;
/// A refund status that moves no money.
pub const STATUS_SQL: &str = r#"UPDATE settlement_marketplace_label_postage
       SET refund_status = $3,
           last_stream_version = $4,
           updated_at = $5
       WHERE shipment_id = $1
         AND label_identity = $2
         AND last_stream_version < $4"#;
/// A refund linked to the entry it posted.
pub const REFUNDED_SQL: &str = r#"UPDATE settlement_marketplace_label_postage
     SET refund_ledger_entry_id = $3,
         refund_reference = COALESCE($4, refund_reference),
         refund_status = 'refunded',
         refunded_at = $5,
         last_stream_version = $6,
         updated_at = $5
     WHERE shipment_id = $1
       AND label_identity = $2
       AND refund_ledger_entry_id IS NULL
       AND last_stream_version < $6"#;

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not apply.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object, which the incumbent's page read
    /// refuses before any handler runs, or a stored wallet fact has a member in
    /// a shape Settlement never writes. The group stalls.
    Data,
    /// The incumbent's handler or command throws, which quarantines the stream.
    Poison,
    /// An array or object where the incumbent binds or renders a scalar. The
    /// group stalls rather than guess its text.
    Coercion,
    /// A time `Date.parse` might read and this port does not evaluate. The
    /// group stalls.
    Time,
}

/// The incumbent's step for a stored fact.
#[derive(Debug, PartialEq)]
pub enum Step<'a> {
    /// The void fact names no label, so it changes nothing.
    Nothing,
    Row(Statement),
    /// `recordLabelAttached`.
    Attached(&'a Map<String, Value>),
    /// `recordLabelRefundStatus`.
    Refund(&'a Map<String, Value>),
}

/// The incumbent's step for a handled fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Step<'_>>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let of = |name: &str| bind(data.get(name));
    let version = Some(row.version.to_string());
    let step = |sql, at: &str| -> Result<_, Stop> {
        let values = vec![of("shipmentId")?, of(at)?, version.clone()];
        Ok(Step::Row(Statement { sql, values }))
    };
    Ok(Some(match kind {
        CREATED => Step::Row(Statement {
            sql: CREATED_SQL,
            values: vec![
                of("shipmentId")?,
                of("orderId")?,
                of("buyerAccountId")?,
                of("sellerAccountId")?,
                None,
                of("createdAt")?,
                version,
            ],
        }),
        DELIVERED => Step::Row(Statement {
            sql: DELIVERED_SQL,
            values: vec![
                of("shipmentId")?,
                of("trackingIdentifier")?,
                of("deliveredAt")?,
                version,
            ],
        }),
        DISPATCHED => step(DISPATCHED_SQL, "dispatchedAt")?,
        RETURNED => step(RETURNED_SQL, "returnedAt")?,
        EXCEPTION_RAISED => step(EXCEPTION_SQL, "raisedAt")?,
        LABEL_ATTACHED => Step::Attached(data),
        LABEL_REFUND => Step::Refund(data),
        _ => Step::Nothing,
    }))
}

/// `decodeMarketplaceLabelPostageActivation`: when postage started. The
/// incumbent reads it before it builds its runner and does not start without
/// it, so the group stalls.
pub fn activated(row: Option<&Map<String, Value>>) -> Result<i64, Stop> {
    let row = row.ok_or(Stop::Data)?;
    if row.get("policy_version").and_then(Value::as_str) != Some(POLICY) {
        return Err(Stop::Data);
    }
    let at = row.get("activated_at").and_then(Value::as_str);
    instant(at.ok_or(Stop::Data)?)
}

fn instant(text: &str) -> Result<i64, Stop> {
    match time::parse(text) {
        Parsed::Ms(ms) => Ok(ms),
        Parsed::NaN | Parsed::Unknown => Err(Stop::Data),
    }
}

/// `MarketplaceLabelPostageOutcome`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// Debited, in cents.
    Posted(i64),
    Historical,
    NullAmount,
    MissingLabel,
    InvalidAmount,
    CurrencyMismatch,
}

impl Outcome {
    pub fn name(self) -> &'static str {
        match self {
            Self::Posted(_) => "debit-posted",
            Self::Historical => "skipped-historical",
            Self::NullAmount => "skipped-null-amount",
            Self::MissingLabel => "refused-missing-provider-label-id",
            Self::InvalidAmount => "refused-invalid-amount",
            Self::CurrencyMismatch => "refused-currency-mismatch",
        }
    }
    fn reason(self) -> Option<&'static str> {
        Some(match self {
            Self::Posted(_) => return None,
            Self::Historical => "historical",
            Self::NullAmount => "null-amount",
            Self::MissingLabel => "missing-provider-label-id",
            Self::InvalidAmount => "invalid-amount",
            Self::CurrencyMismatch => "currency-mismatch",
        })
    }
    /// Only a refusal needs an operator.
    fn review(self) -> bool {
        matches!(
            self,
            Self::MissingLabel | Self::InvalidAmount | Self::CurrencyMismatch
        )
    }
}

/// An attached label as `recordLabelAttached` reads it, with its shipment's
/// order and seller.
pub struct Label<'a> {
    event: &'a Fact,
    shipment: Option<&'a Value>,
    amount: Option<&'a Value>,
    at: Option<&'a Value>,
    provider: Option<&'a str>,
    currency: Option<String>,
    order: String,
    pub seller: String,
    historical: bool,
}

impl<'a> Label<'a> {
    pub fn read(
        event: &'a Fact,
        data: &'a Map<String, Value>,
        source: &Map<String, Value>,
        activated: i64,
    ) -> Result<Self, Stop> {
        let provider = trimmed(data.get("postageProviderLabelId"))?.filter(|id| !id.is_empty());
        let currency = trimmed(data.get("postageCurrency"))?
            .map(str::to_lowercase)
            .filter(|currency| !currency.is_empty());
        Ok(Self {
            event,
            shipment: data.get("shipmentId"),
            amount: data.get("postageAmountCents"),
            at: data.get("attachedAt"),
            provider,
            currency,
            order: column(source, "order_id")?.into(),
            seller: column(source, "seller_account_id")?.into(),
            historical: instant(&event.recorded_at)? < activated,
        })
    }

    /// `decideMarketplaceLabelPostageDebit` up to the wallet's currency: the
    /// outcome that needs no wallet, or the cents to debit.
    pub fn cents(&self) -> Result<i64, Outcome> {
        if self.historical {
            return Err(Outcome::Historical);
        }
        if self.amount == Some(&Value::Null) {
            return Err(Outcome::NullAmount);
        }
        if self.provider.is_none() {
            return Err(Outcome::MissingLabel);
        }
        self.amount
            .and_then(safe_integer)
            .filter(|cents| *cents > 0)
            .ok_or(Outcome::InvalidAmount)
    }

    /// Its last check, against the currency of the seller's wallet.
    pub fn outcome(&self, cents: i64, wallet: &str) -> Result<Outcome, Stop> {
        if self.currency.as_deref() != Some(wallet) {
            return Ok(Outcome::CurrencyMismatch);
        }
        // `centsToMoneyAmount` throws on an amount it cannot hold.
        wallet::amount(cents)?;
        Ok(Outcome::Posted(cents))
    }

    fn identity(&self) -> String {
        match self.provider {
            Some(provider) => format!("provider:{provider}"),
            None => format!("event:{}", self.event.id),
        }
    }

    pub fn insert(&self, outcome: Outcome) -> Result<Statement, Stop> {
        let debit = match outcome {
            Outcome::Posted(_) => Some(self.entry()?),
            _ => None,
        };
        Ok(Statement {
            sql: LABEL_SQL,
            values: vec![
                bind(self.shipment)?,
                Some(self.identity()),
                self.provider.map(str::to_owned),
                Some(self.event.id.clone()),
                Some(self.order.clone()),
                Some(self.seller.clone()),
                bind(self.amount)?,
                self.currency.clone(),
                Some(outcome.name().into()),
                outcome.reason().map(str::to_owned),
                Some(outcome.review().to_string()),
                debit,
                Some(POLICY.into()),
                Some(self.event.recorded_at.clone()),
                bind(self.at)?,
                Some(self.event.version.to_string()),
            ],
        })
    }

    /// The row that kept this one out.
    pub fn recorded(&self) -> Result<Statement, Stop> {
        let values = vec![
            bind(self.shipment)?,
            Some(self.identity()),
            Some(self.event.id.clone()),
        ];
        Ok(Statement {
            sql: RECORDED_SQL,
            values,
        })
    }

    /// Nothing when the recorded row says the same (`sameLabelFact`), and
    /// otherwise the mark an operator looks for.
    pub fn conflict(
        &self,
        row: Option<&Map<String, Value>>,
        outcome: Outcome,
    ) -> Result<Option<Statement>, Stop> {
        let row = row.ok_or(Stop::Poison)?;
        let of = |name: &str| row.get(name).unwrap_or(&Value::Null);
        // A missing amount is stored as NULL, which it does not equal.
        let amount = match (of("postage_amount_cents"), self.amount) {
            (_, None) => false,
            (stored, Some(sent @ Value::Number(_))) => stored.as_f64() == sent.as_f64(),
            (stored, Some(sent)) => stored == sent,
        };
        let same = amount
            && of("order_id") == self.order.as_str()
            && of("seller_account_id") == self.seller.as_str()
            && of("postage_currency").as_str() == self.currency.as_deref()
            && of("outcome") == outcome.name()
            && of("policy_version") == POLICY;
        if same {
            return Ok(None);
        }
        let values = vec![
            Some(column(row, "shipment_id")?.into()),
            Some(column(row, "label_identity")?.into()),
            Some(self.event.version.to_string()),
            Some(self.event.recorded_at.clone()),
        ];
        Ok(Some(Statement {
            sql: CONFLICT_SQL,
            values,
        }))
    }

    fn entry(&self) -> Result<String, Stop> {
        let provider = self.provider.ok_or(Stop::Poison)?;
        Ok(entry_id("debit", &text(self.shipment)?, provider))
    }

    pub fn debit(&self, cents: i64) -> Result<Posting<'a>, Stop> {
        let shipment = text(self.shipment)?;
        Ok(Posting {
            account: self.seller.clone(),
            entry: self.entry()?,
            kind: PURCHASE,
            credit: false,
            cents,
            pending: false,
            order: Some(self.order.clone()),
            payment: None,
            description: format!("Marketplace label postage for shipment {shipment}"),
            overdraw: true,
            prepaid: Prepaid::Spends,
            at: self.at,
        })
    }
}

/// A refund status as `recordLabelRefundStatus` reads it.
#[derive(Debug, PartialEq)]
pub struct Refund<'a> {
    version: i64,
    shipment: Option<&'a Value>,
    provider: &'a str,
    status: String,
    reference: Option<&'a Value>,
    at: Option<&'a Value>,
}

/// What a refund status does to its label.
#[derive(Debug, PartialEq)]
pub enum Settled<'a> {
    /// The refund is already linked, and its entry has to match.
    Linked(Posting<'a>, Statement),
    /// No money moves.
    Status(Statement),
    /// The postage is credited back, then linked.
    Credit(Posting<'a>, Statement),
}

impl<'a> Refund<'a> {
    pub fn read(event: &Fact, data: &'a Map<String, Value>) -> Result<Self, Stop> {
        let status = trimmed(data.get("refundStatus"))?.ok_or(Stop::Poison)?;
        let provider = trimmed(data.get("postageProviderLabelId"))?
            .filter(|id| !id.is_empty())
            .ok_or(Stop::Poison)?;
        Ok(Self {
            version: event.version,
            shipment: data.get("shipmentId"),
            provider,
            status: status.to_lowercase(),
            reference: data.get("refundReference"),
            at: data.get("resolvedAt"),
        })
    }

    pub fn label(&self) -> Result<Statement, Stop> {
        Ok(Statement {
            sql: REFUND_LABEL_SQL,
            values: vec![bind(self.shipment)?, Some(self.provider.to_owned())],
        })
    }

    pub fn settle(&self, row: Option<&Map<String, Value>>) -> Result<Settled<'a>, Stop> {
        let row = row.ok_or(Stop::Poison)?;
        let of = |name: &str| row.get(name).and_then(Value::as_str);
        if of("refund_status").is_some_and(|status| status != self.status) {
            return Err(Stop::Poison);
        }
        let shipment = column(row, "shipment_id")?;
        let key = [shipment, column(row, "label_identity")?].map(|key| Some(key.to_owned()));
        let version = Some(self.version.to_string());
        let refunded = self.status == "refunded" && of("outcome") == Some("debit-posted");
        let linked = of("refund_ledger_entry_id");
        if !refunded {
            if linked.is_some() {
                return Err(Stop::Poison);
            }
            let mut values = key.to_vec();
            values.extend([Some(self.status.clone()), version, bind(self.at)?]);
            return Ok(Settled::Status(Statement {
                sql: STATUS_SQL,
                values,
            }));
        }
        let provider = of("postage_provider_label_id").filter(|id| !id.is_empty());
        let cents = row.get("postage_amount_cents").and_then(Value::as_i64);
        let (Some(provider), Some(cents), Some("usd")) = (provider, cents, of("postage_currency"))
        else {
            return Err(Stop::Poison);
        };
        let entry = entry_id("refund", shipment, provider);
        let debit = of("debit_ledger_entry_id");
        // What the label took of added funds goes back to them, not to earnings.
        let prepaid = match debit {
            Some(debit) if !debit.is_empty() => Prepaid::Returns(debit.into()),
            _ => Prepaid::Untouched,
        };
        let debit = debit.unwrap_or("null");
        let posting = Posting {
            account: column(row, "seller_account_id")?.into(),
            entry: entry.clone(),
            kind: PURCHASE,
            credit: true,
            cents,
            pending: false,
            order: Some(column(row, "order_id")?.into()),
            payment: None,
            description: format!(
                "Refund of marketplace label postage for shipment {shipment}; reverses {debit}"
            ),
            overdraw: false,
            prepaid,
            at: self.at,
        };
        let mut values = key.to_vec();
        if let Some(linked) = linked {
            if linked != entry {
                return Err(Stop::Poison);
            }
            values.extend([version, bind(self.at)?]);
            let sql = LINKED_SQL;
            return Ok(Settled::Linked(posting, Statement { sql, values }));
        }
        // The row's own check refuses a refund without its time.
        let at = bind(self.at)?.ok_or(Stop::Poison)?;
        values.extend([Some(entry), bind(self.reference)?, Some(at), version]);
        let sql = REFUNDED_SQL;
        Ok(Settled::Credit(posting, Statement { sql, values }))
    }
}

/// `stableLedgerEntryId`.
pub fn entry_id(kind: &str, shipment: &str, provider: &str) -> String {
    let digest = Sha256::digest(format!("{shipment}\0{provider}"));
    let mut id = format!("led_postage_{kind}_");
    for byte in &digest[..13] {
        let _ = write!(id, "{byte:02x}");
    }
    id
}

/// `value?.trim()`: only text has one.
fn trimmed(value: Option<&Value>) -> Result<Option<&str>, Stop> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(js::trim(text))),
        Some(_) => Err(Stop::Poison),
    }
}

/// `Number.isSafeInteger`.
fn safe_integer(value: &Value) -> Option<i64> {
    const MAX: f64 = 9_007_199_254_740_991.0;
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= MAX).then_some(number as i64)
}

/// A NOT NULL text column.
fn column<'a>(row: &'a Map<String, Value>, name: &str) -> Result<&'a str, Stop> {
    row.get(name).and_then(Value::as_str).ok_or(Stop::Data)
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
pub fn bind(value: Option<&Value>) -> Result<Option<String>, Stop> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(_) => text(value).map(Some),
    }
}

/// `String(value)` of a payload member. An array or object is refused.
pub fn text(value: Option<&Value>) -> Result<String, Stop> {
    Ok(match value {
        None => "undefined".to_owned(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion),
        Some(scalar) => js::stringify(scalar),
    })
}
