//! What `createStripePaymentProcessorGateway` asks Stripe about the refunds of a payment
//! that added funds to a wallet, and how it has Stripe make one. Nothing is asked twice:
//! what came of a request whose answer did not come is the caller's to look up.
use super::{Error, LIMIT, Stripe, payments::text, whole};
use serde_json::Value;
use std::time::{Duration, Instant};

/// The most pages of a payment's refunds that are read.
const PAGES: usize = 10;

/// The longest `wallet_refund` may take: no further page is asked for after `LIMIT`.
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
    /// In minor units.
    pub amount: i64,
    pub reason: &'a str,
    pub purpose: &'a str,
    pub idempotency_key: &'a str,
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
}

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

impl Stripe {
    /// Asks for a refund. The reference it got and how it stands.
    pub async fn refund(&self, refund: &NewRefund<'_>) -> Result<(String, Status), NotMade> {
        let amount = refund.amount.to_string();
        let form = [
            ("payment_intent", refund.intent),
            ("amount", &amount),
            ("reason", "requested_by_customer"),
            ("metadata[payment_id]", refund.payment_id),
            ("metadata[refund_id]", refund.refund_id),
            ("metadata[order_ids]", ""),
            ("metadata[refund_reason]", refund.reason),
            ("metadata[purpose]", refund.purpose),
        ];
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
                Ok((Some(refund), ..)) => Ok(refund),
                Ok((None, Some(evidence), refunds)) => return Lookup::Absent { evidence, refunds },
                Ok((None, None, _)) => Err(Error::Unreadable),
                Err(error) => Err(error),
            },
        };
        refund
            .ok()
            .and_then(|refund| own(&refund, funding_id, refund_id, intent))
            .map_or(Lookup::Unclear, Lookup::Found)
    }

    async fn the_refund(&self, reference: &str) -> Result<Value, Error> {
        self.send(self.reading(&["refunds", reference], &[])?).await
    }

    /// Every refund of the payment `intent`: the only one with `refund_id`, Stripe's id of
    /// the last request and all of them. An error if the list cannot be read to its end or
    /// has two of that id.
    async fn refunds_of(
        &self,
        intent: &str,
        refund_id: &str,
    ) -> Result<(Option<Value>, Option<String>, Vec<Listed>), Error> {
        let started = Instant::now();
        let (mut all, mut wanted) = (Vec::new(), None);
        let mut last: Option<String> = None;
        for _ in 0..PAGES {
            if started.elapsed() >= LIMIT {
                return Err(Error::Unreachable);
            }
            let mut query = vec![("payment_intent", intent), ("limit", "100")];
            query.extend(last.as_deref().map(|last| ("starting_after", last)));
            let reply = self.ask(self.reading(&["refunds"], &query)?).await?;
            if !reply.status().is_success() {
                return Err(Error::Refused(reply.status().as_u16()));
            }
            let evidence = request_id(reply.headers());
            let page = whole(reply).await?;
            let (Some(refunds), Some(more)) = (page["data"].as_array(), page["has_more"].as_bool())
            else {
                return Err(Error::Unreadable);
            };
            for refund in refunds {
                all.push(listed(refund).ok_or(Error::Unreadable)?);
                if refund["metadata"]["refund_id"] == refund_id
                    && wanted.replace(refund.clone()).is_some()
                {
                    return Err(Error::Unreadable);
                }
            }
            if !more {
                return Ok((wanted, evidence, all));
            }
            let next = refunds.last().and_then(|refund| refund["id"].as_str());
            if next.is_none() || next == last.as_deref() {
                return Err(Error::Unreadable);
            }
            last = next.map(str::to_owned);
        }
        Err(Error::Unreadable)
    }
}

/// The reference a refund got and how it stands. One without a status is pending.
fn created(refund: &Value) -> Result<(String, Status), Error> {
    text(refund, "id")?.ok_or(Error::Unreadable)?;
    let reference = refund["id"].as_str().unwrap_or_default().to_owned();
    let status = match &refund["status"] {
        Value::Null => Status::Pending,
        Value::String(status) => Status::of(Some(status.trim())),
        _ => return Err(Error::Unreadable),
    };
    Ok((reference, status))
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
    let reference = refund["id"].as_str().filter(|id| own && !id.is_empty())?;
    Some(Refund {
        reference: reference.to_owned(),
        amount: amount(refund)?,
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
    let currency = refund["currency"].as_str();
    let currency =
        currency.filter(|of| of.len() == 3 && of.bytes().all(|b| b.is_ascii_lowercase()));
    let reference = refund["id"].as_str().filter(|id| !id.is_empty())?;
    refund["status"].as_str()?;
    Some(Listed {
        reference: reference.to_owned(),
        status: code(&refund["status"]).unwrap_or_else(|| "unknown".to_owned()),
        refund_id: kept("refund_id"),
        payment_id: kept("payment_id"),
        purpose: kept("purpose"),
        amount: amount(refund),
        currency: currency.map(str::to_owned),
    })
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

fn request_id(headers: &reqwest::header::HeaderMap) -> Option<String> {
    closed_id(headers.get("Request-Id")?.to_str().ok()?, "req")
}

/// An id of `prefix`, an underscore and up to 128 letters and digits.
fn closed_id(id: &str, prefix: &str) -> Option<String> {
    let own = id.strip_prefix(prefix)?.strip_prefix('_')?;
    let plain = (1..=128).contains(&own.len()) && own.bytes().all(|b| b.is_ascii_alphanumeric());
    plain.then(|| id.to_owned())
}
