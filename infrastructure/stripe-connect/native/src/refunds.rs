//! What `createStripePaymentProcessorGateway` asks Stripe about the refunds of a payment, and
//! how it has Stripe make one. Nothing is asked twice: what came of a request whose answer
//! did not come is the caller's to look up.
use super::{Error, LIMIT, Stripe, creation::named, payments::text, whole};
use serde_json::Value;
use std::time::Duration;

/// The longest looking for a refund may take: no further page is asked for after `LIMIT`.
pub const LOOKUP: Duration = LIMIT.saturating_mul(2);

/// The largest whole number a JavaScript number holds exactly.
const LARGEST_AMOUNT: i64 = (1 << 53) - 1;

/// A refund to ask for (`createRefund`).
#[derive(Debug, Clone, Copy)]
pub struct NewRefund<'a> {
    /// The payment intent it is of.
    pub intent: &'a str,
    pub payment_id: &'a str,
    pub refund_id: &'a str,
    pub order_ids: &'a [&'a str],
    /// In minor units.
    pub amount: i64,
    pub reason: &'a str,
    pub purpose: Option<&'a str>,
    pub idempotency_key: &'a str,
}

/// A refund Stripe made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Made {
    pub reference: String,
    pub status: Status,
    /// Stripe's own word for its status.
    pub word: String,
    /// Why it failed or was cancelled.
    pub failure_reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Succeeded,
    Failed,
    Cancelled,
    Pending,
    Unknown,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Pending => "pending",
            Self::Unknown => "unknown",
        }
    }

    fn of(status: Option<&str>) -> Self {
        match status {
            Some("succeeded") => Self::Succeeded,
            Some("failed") => Self::Failed,
            Some("canceled" | "cancelled") => Self::Cancelled,
            Some("pending") => Self::Pending,
            _ => Self::Unknown,
        }
    }
}

/// Why a refund that was asked for did not come.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NotMade {
    /// Stripe answered with an error.
    Rejected(Box<Rejection>),
    /// Nothing says whether it was made.
    Unsure(Error),
}

/// The closed fields of Stripe's answer to a refund it did not make
/// (`ProcessorRefundRejection`). Its message is free text and left out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rejection {
    pub status: u16,
    pub request_id: Option<String>,
    pub kind: Option<String>,
    pub code: Option<String>,
    pub message_code: Option<String>,
    pub decline_code: Option<String>,
    pub param: Option<String>,
    pub refusal: Refusal,
}

/// What an answer says of the refund that was asked for (`createRefund`, and the category
/// `providerFailureCategory` puts it in, for which alone Stripe's message is read).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// Stripe holds the idempotency key for another request.
    KeyConflict,
    /// Stripe will never make it as it was asked for.
    Final,
    /// The account's key may not do this.
    Access,
    /// The account's balance does not cover it.
    Balance,
    Unavailable,
    Other,
}

/// `definitiveRefundRefusalCodes`.
const FINAL: [&str; 5] = [
    "charge_already_refunded",
    "charge_disputed",
    "charge_not_refundable",
    "refund_disputed_payment",
    "amount_too_large",
];
const KEY_CONFLICT: &str = "idempotency_error";

/// What looking for a refund came to (`ProcessorRefundLookup`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Lookup {
    Found(Refund),
    /// The whole list, read to its last page, does not have it.
    Absent {
        /// Stripe's id of the request for the last page.
        evidence: String,
        refunds: Vec<Listed>,
    },
    /// Nothing can be said of it.
    Unclear,
}

/// The refund that was looked for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refund {
    pub reference: String,
    /// In minor units.
    pub amount: i64,
    /// None for one that cannot be read.
    pub currency: Option<String>,
    pub status: Status,
    /// Why it failed.
    pub failure_reason: Option<String>,
    /// What gave its money back to the platform's balance once it failed.
    pub failure_transaction: Option<String>,
}

/// Any refund of the payment (`ProcessorListedRefund`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Listed {
    pub reference: String,
    /// Stripe's own word for it.
    pub status: String,
    pub refund_id: Option<String>,
    pub payment_id: Option<String>,
    pub purpose: Option<String>,
    /// In minor units. None for one that cannot be read.
    pub amount: Option<i64>,
    pub currency: Option<String>,
}

/// A refund that Stripe made of a payment and has neither failed nor cancelled.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Held {
    pub reference: String,
    /// The one it was asked for as, if it says so.
    pub refund_id: Option<String>,
    /// In minor units.
    pub amount: i64,
    /// None for one that cannot be read.
    pub currency: Option<String>,
    /// Stripe's own word for it.
    pub status: String,
}

impl Stripe {
    /// Asks for a refund.
    pub async fn refund(&self, refund: &NewRefund<'_>) -> Result<Made, NotMade> {
        let amount = refund.amount.to_string();
        let (orders, is_whole) = named(refund.order_ids);
        let mut form = vec![
            ("payment_intent", refund.intent),
            ("amount", &amount),
            ("reason", "requested_by_customer"),
            ("metadata[payment_id]", refund.payment_id),
            ("metadata[refund_id]", refund.refund_id),
            ("metadata[order_ids]", &orders),
        ];
        form.extend((!is_whole).then_some(("metadata[order_ids_truncated]", "true")));
        form.push(("metadata[refund_reason]", refund.reason));
        form.extend(refund.purpose.map(|purpose| ("metadata[purpose]", purpose)));
        let request = self.writing(&["refunds"]).map_err(NotMade::Unsure)?;
        let request = request
            .form(&form)
            .header("Idempotency-Key", refund.idempotency_key);
        let reply = self.ask(request).await.map_err(NotMade::Unsure)?;
        let status = reply.status();
        if !status.is_success() {
            let request_id = request_id(reply.headers());
            let error = whole(reply).await.unwrap_or_default();
            let rejection = rejection(status.as_u16(), request_id, &error["error"]);
            return Err(NotMade::Rejected(Box::new(rejection)));
        }
        let made = whole(reply).await.map_err(NotMade::Unsure)?;
        created(&made).map_err(NotMade::Unsure)
    }

    /// How the refund `refund_id` of the wallet funding `funding_id` stands
    /// (`retrieveWalletFundingRefund`): the one Stripe calls `reference` or, before that is
    /// known, the only one of the payment `intent` that was made with that id.
    pub async fn wallet_refund(
        &self,
        funding_id: &str,
        refund_id: &str,
        intent: &str,
        reference: Option<&str>,
    ) -> Lookup {
        let refund = match reference {
            Some(reference) => self.the_refund(reference).await,
            None => match self.refunds_of(intent, refund_id).await {
                Ok((mut own, ..)) if own.len() == 1 => Ok(own.remove(0)),
                Ok((own, Some(evidence), refunds)) if own.is_empty() => {
                    return Lookup::Absent { evidence, refunds };
                }
                Ok(_) => Err(Error::Unreadable),
                Err(error) => Err(error),
            },
        };
        refund
            .ok()
            .and_then(|refund| own(&refund, funding_id, refund_id, intent))
            .map_or(Lookup::Unclear, Lookup::Found)
    }

    /// The refund `refund_id` of the payment `payment_id` that Stripe holds for its payment
    /// `intent`, if any (`retrievePaymentRefunds`). One it failed or cancelled moved no
    /// money and is left out.
    pub async fn held_refund(
        &self,
        payment_id: &str,
        refund_id: &str,
        intent: &str,
    ) -> Result<Option<Refund>, Error> {
        let (own, _, all) = self.refunds_of(intent, refund_id).await?;
        let mut held = Vec::new();
        for refund in &own {
            match Status::of(refund["status"].as_str()) {
                Status::Failed | Status::Cancelled => {}
                _ if refund["metadata"]["payment_id"] != payment_id => {
                    return Err(Error::Unreadable);
                }
                _ => held.push(read(refund).ok_or(Error::Unreadable)?),
            }
        }
        if all.iter().any(|refund| refund.amount.is_none()) {
            return Err(Error::Unreadable);
        }
        Ok(held.into_iter().next())
    }

    /// Every refund Stripe holds of the payment `payment_id`, which it knows by `reference`,
    /// a payment intent or a Checkout Session (`retrievePaymentRefunds`). An error unless the
    /// whole list can be read, or when `refund_id` is there as another payment's.
    pub async fn refunds_held(
        &self,
        payment_id: &str,
        refund_id: &str,
        reference: &str,
    ) -> Result<Vec<Held>, Error> {
        let intent = match reference.starts_with("cs_") {
            true => self.intent_of(reference).await?.ok_or(Error::Unreadable)?,
            false => reference.to_owned(),
        };
        let query = [("payment_intent", &*intent)];
        let (refunds, _) = self.list(&["refunds"], &query).await?;
        let mut held = Vec::new();
        for refund in &refunds {
            let id = refund["id"].as_str().filter(|id| !id.is_empty());
            let status = refund["status"].as_str().filter(|of| !of.is_empty());
            let (Some(reference), Some(status), Some(amount)) = (id, status, amount(refund)) else {
                return Err(Error::Unreadable);
            };
            if matches!(Status::of(Some(status)), Status::Failed | Status::Cancelled) {
                continue;
            }
            let own = text(&refund["metadata"], "refund_id")?;
            if own == Some(refund_id) && refund["metadata"]["payment_id"] != payment_id {
                return Err(Error::Unreadable);
            }
            held.push(Held {
                reference: reference.to_owned(),
                refund_id: own.map(str::to_owned),
                amount,
                currency: currency(refund),
                status: status.to_owned(),
            });
        }
        Ok(held)
    }

    async fn the_refund(&self, reference: &str) -> Result<Value, Error> {
        self.send(self.reading(&["refunds", reference], &[])?).await
    }

    /// Every refund of the payment `intent`: those with `refund_id`, Stripe's id of the last
    /// request and all of them. An error if the list cannot be read to its end.
    async fn refunds_of(
        &self,
        intent: &str,
        refund_id: &str,
    ) -> Result<(Vec<Value>, Option<String>, Vec<Listed>), Error> {
        let (mut refunds, evidence) = self
            .list(&["refunds"], &[("payment_intent", intent)])
            .await?;
        let all: Option<Vec<Listed>> = refunds.iter().map(listed).collect();
        refunds.retain(|refund| refund["metadata"]["refund_id"] == refund_id);
        Ok((refunds, evidence, all.ok_or(Error::Unreadable)?))
    }
}

/// One without a status is pending.
fn created(refund: &Value) -> Result<Made, Error> {
    text(refund, "id")?.ok_or(Error::Unreadable)?;
    let word = match &refund["status"] {
        Value::Null => "pending",
        Value::String(status) => status.trim(),
        _ => return Err(Error::Unreadable),
    };
    let status = Status::of(Some(word));
    let failed = matches!(status, Status::Failed | Status::Cancelled);
    Ok(Made {
        reference: refund["id"].as_str().unwrap_or_default().to_owned(),
        status,
        word: word.to_owned(),
        failure_reason: code(&refund["failure_reason"]).filter(|_| failed),
    })
}

/// `refundCreateRejection`.
fn rejection(status: u16, request_id: Option<String>, error: &Value) -> Rejection {
    let of_param = |b: u8| b.is_ascii_alphanumeric() || b"_.[]".contains(&b);
    let param = error["param"]
        .as_str()
        .filter(|param| (1..=128).contains(&param.len()) && param.bytes().all(of_param));
    Rejection {
        status,
        request_id,
        kind: code(&error["type"]),
        code: code(&error["code"]),
        message_code: code(&error["message_code"]),
        decline_code: code(&error["decline_code"]),
        param: param.map(str::to_owned),
        refusal: refusal(status, error),
    }
}

fn refusal(status: u16, error: &Value) -> Refusal {
    // `stripeErrorCode`.
    let code = match &error["code"] {
        Value::Null => error["type"].as_str().filter(|kind| *kind == KEY_CONFLICT),
        code => code.as_str(),
    };
    match code {
        Some(KEY_CONFLICT) if status == 400 => return Refusal::KeyConflict,
        Some(code) if status == 400 && FINAL.contains(&code) => return Refusal::Final,
        _ => {}
    }
    let message = error["message"].as_str().unwrap_or_default().to_lowercase();
    let says = |words: &[&str]| words.iter().any(|word| message.contains(word));
    match status {
        _ if says(&["balance", "insufficient"]) => Refusal::Balance,
        _ if says(&["capability", "requirement"]) => Refusal::Other,
        _ if says(&["api key", "auth"]) => Refusal::Access,
        _ if says(&["config", "url"]) => Refusal::Other,
        401 | 403 => Refusal::Access,
        429 | 500.. => Refusal::Unavailable,
        _ => Refusal::Other,
    }
}

/// The refund if it is this one of the wallet funding's own.
fn own(refund: &Value, funding_id: &str, refund_id: &str, intent: &str) -> Option<Refund> {
    let kept = &refund["metadata"];
    let own = kept["payment_id"] == funding_id
        && kept["refund_id"] == refund_id
        && kept["purpose"] == "wallet-funding"
        && refund["payment_intent"] == intent
        && refund["currency"] == "usd";
    read(refund).filter(|_| own)
}

fn read(refund: &Value) -> Option<Refund> {
    let reference = refund["id"].as_str().filter(|id| !id.is_empty())?;
    Some(Refund {
        reference: reference.to_owned(),
        amount: amount(refund)?,
        currency: currency(refund),
        status: Status::of(refund["status"].as_str()),
        failure_reason: code(&refund["failure_reason"]),
        failure_transaction: object_id(&refund["failure_balance_transaction"], "txn"),
    })
}

/// None for one without an id or a status.
fn listed(refund: &Value) -> Option<Listed> {
    let kept = |field: &str| {
        let kept = refund["metadata"][field].as_str();
        kept.filter(|kept| (1..=200).contains(&kept.encode_utf16().count()))
            .map(str::to_owned)
    };
    let reference = refund["id"].as_str().filter(|id| !id.is_empty())?;
    refund["status"].as_str()?;
    Some(Listed {
        reference: reference.to_owned(),
        status: code(&refund["status"]).unwrap_or_else(|| "unknown".to_owned()),
        refund_id: kept("refund_id"),
        payment_id: kept("payment_id"),
        purpose: kept("purpose"),
        amount: amount(refund),
        currency: currency(refund),
    })
}

/// `listedCurrency`.
fn currency(refund: &Value) -> Option<String> {
    let currency = refund["currency"].as_str();
    currency
        .filter(|of| of.len() == 3 && of.bytes().all(|b| b.is_ascii_lowercase()))
        .map(str::to_owned)
}

fn amount(refund: &Value) -> Option<i64> {
    let cents = refund["amount"].as_i64();
    cents.filter(|cents| (1..=LARGEST_AMOUNT).contains(cents))
}

/// `closedCode`: `^[a-z][a-z0-9_]{0,127}$`.
fn code(value: &Value) -> Option<String> {
    let of_code = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_';
    let code = value.as_str().filter(|code| {
        (1..=128).contains(&code.len())
            && code.as_bytes()[0].is_ascii_lowercase()
            && code.bytes().all(of_code)
    });
    code.map(str::to_owned)
}

/// `closedReference` of a field, whose object may have come whole.
fn object_id(value: &Value, prefix: &str) -> Option<String> {
    let id = if value.is_object() {
        &value["id"]
    } else {
        value
    };
    id.as_str().and_then(|id| closed_id(id, prefix))
}

pub(crate) fn request_id(headers: &reqwest::header::HeaderMap) -> Option<String> {
    closed_id(headers.get("Request-Id")?.to_str().ok()?, "req")
}

/// An id of `prefix`, an underscore and up to 128 letters and digits.
fn closed_id(id: &str, prefix: &str) -> Option<String> {
    let own = id.strip_prefix(prefix)?.strip_prefix('_')?;
    let plain = (1..=128).contains(&own.len()) && own.bytes().all(|b| b.is_ascii_alphanumeric());
    plain.then(|| id.to_owned())
}
