//! What `createStripeConnectMoneyMovementGateway` asks Stripe to pay a seller out: the
//! transfer to their connected account, the payout from it to their bank, and the return
//! of a transfer. Nothing is asked for twice here. Where an earlier answer never came,
//! the caller looks for what was made before it has anything made again.
use super::{Error, Fault, LATE, LIMIT, Stripe, read};
use reqwest::{RequestBuilder, StatusCode, Url};
use serde_json::Value;
use std::time::{Duration, Instant};

/// The most pages of an account's payouts that are searched for one.
const PAGES: usize = 10;

/// The longest `earlier_payout` may take: it asks for no further page after `LIMIT`.
pub const PAYOUT_LOOKUP: Duration = LIMIT.saturating_mul(2);

/// A payout to send, or one whose transfer is to come back.
#[derive(Debug, Clone, Copy)]
pub struct Sending<'a> {
    pub payout_id: &'a str,
    pub account_id: &'a str,
    /// The seller's connected account.
    pub connected: &'a str,
    /// In minor units.
    pub amount: i64,
    pub currency: &'a str,
}

/// What Stripe made for a payout.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Made {
    pub reference: String,
    pub status: String,
}

/// Why Stripe is not known to have made something.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unmade {
    /// It will not, for a reason only the seller can change. Its own words are for the
    /// record only, never for a log.
    Refused(String),
    /// A later try may do, or this one did and nobody heard.
    Failed(Fault),
}

impl From<Fault> for Unmade {
    fn from(fault: Fault) -> Self {
        Self::Failed(fault)
    }
}

impl From<Error> for Unmade {
    fn from(error: Error) -> Self {
        Self::Failed(error.into())
    }
}

/// What Stripe has of something an earlier try may have made (`ProviderCreationLookup`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Earlier {
    Nothing,
    Found(Made),
    /// Its records do not settle that, for this reason. Nothing more may be made.
    Unclear(&'static str),
}

/// A transfer that is to come back, as Stripe has it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Transfer {
    /// In minor units.
    pub amount: Option<i64>,
    /// How much of it came back, in minor units.
    pub returned: i64,
    /// The latest return of it, or the transfer itself when Stripe names none.
    pub return_reference: String,
}

/// Why a transfer did not come back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stuck {
    /// It was made for another amount.
    OtherAmount,
    Fault(Fault),
}

impl From<Fault> for Stuck {
    fn from(fault: Fault) -> Self {
        Self::Fault(fault)
    }
}

/// A payout from a connected account to its bank, as Stripe has it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Payout {
    pub reference: String,
    /// `pending` when Stripe names none.
    pub status: String,
    /// The payout it was created for, which Stripe keeps in its metadata.
    pub payout_id: Option<String>,
    /// In minor units.
    pub amount: Option<i64>,
    pub currency: Option<String>,
    pub failure_code: Option<String>,
    /// Stripe's own words. For the record only, never for a log.
    pub failure_message: Option<String>,
}

impl Stripe {
    /// Moves a payout's money from the platform's balance to the seller's connected
    /// account (`transferPlatformBalanceToConnectedAccount`).
    pub async fn transfer_out(&self, sending: &Sending<'_>, key: &str) -> Result<Made, Unmade> {
        let form = [
            ("amount", &*sending.amount.to_string()),
            ("currency", sending.currency),
            ("destination", sending.connected),
            ("transfer_group", &group(sending.payout_id)),
            ("metadata[funds_strategy]", STRATEGY),
            ("metadata[payout_id]", sending.payout_id),
            ("metadata[account_id]", sending.account_id),
            ("metadata[source_balance]", "platform"),
        ];
        let answer = self.make(&["transfers"], &form, key, None).await?;
        Ok(made(&answer, TRANSFERRED)?)
    }

    /// The transfer an earlier try made for a payout (`findPlatformTransferForPayout`).
    pub async fn earlier_transfer(&self, sending: &Sending<'_>) -> Result<Earlier, Fault> {
        let group = group(sending.payout_id);
        let query = [("transfer_group", &*group), ("limit", ONE_PAGE)];
        let page = self.page(&["transfers"], &query, None).await?;
        let (Some(listed), Some(false)) = (page["data"].as_array(), page["has_more"].as_bool())
        else {
            let why = "Stripe's list of transfers for the payout is incomplete.";
            return Ok(Earlier::Unclear(why));
        };
        Ok(match &**listed {
            [] => Earlier::Nothing,
            [transfer] => transferred(transfer, sending),
            _ => Earlier::Unclear("Stripe has more than one transfer for the payout."),
        })
    }

    /// How much of the transfer Stripe calls `reference` came back, as
    /// `reversePlatformTransfer` first asks.
    pub async fn transfer(&self, reference: &str) -> Result<Transfer, Fault> {
        let path = ["transfers", reference];
        let found = self.read_as(&path, &[], None).await?;
        if text(&found, "id")? != Some(reference) {
            return Err(Error::Unreadable.into());
        }
        let latest = text(&found["reversals"]["data"][0], "id")?;
        Ok(Transfer {
            amount: found["amount"].as_i64(),
            returned: found["amount_reversed"].as_i64().unwrap_or(0),
            return_reference: latest.unwrap_or(reference).to_owned(),
        })
    }

    /// Has the transfer of a payout come back, unless it is back already (`reversePlatformTransfer`). The
    /// reference of its return. An answer that never comes does not return it twice, as long as the same is asked
    /// again.
    pub async fn bring_back(
        &self,
        reference: &str,
        sending: &Sending<'_>,
        key: &str,
    ) -> Result<String, Stuck> {
        let found = self.transfer(reference).await?;
        if found.amount != Some(sending.amount) {
            return Err(Stuck::OtherAmount);
        }
        if found.returned >= sending.amount {
            return Ok(found.return_reference);
        }
        Ok(self.return_transfer(reference, sending, key).await?)
    }

    /// Brings a payout's transfer back to the platform's balance. The reference of its
    /// return. Ask for the transfer first: it may be back already.
    pub async fn return_transfer(
        &self,
        reference: &str,
        sending: &Sending<'_>,
        key: &str,
    ) -> Result<String, Fault> {
        let form = [
            ("amount", &*sending.amount.to_string()),
            ("metadata[payout_id]", sending.payout_id),
            ("metadata[account_id]", sending.account_id),
        ];
        let path = ["transfers", reference, "reversals"];
        let answer = self.done(self.post(&path, &form, key, None)?).await?;
        Ok(made(&answer, "")?.reference)
    }

    /// Pays a connected account's balance out to its bank, once that account pays out only
    /// when asked (`createConnectedAccountPayout`). Two calls.
    pub async fn pay_out(&self, sending: &Sending<'_>, key: &str) -> Result<Made, Unmade> {
        let connected = Some(sending.connected);
        let manual = [("payments[payouts][schedule][interval]", "manual")];
        let setting = format!("{key}:manual-payouts");
        // What Stripe says of a setting that it took is not read.
        let _ = self
            .taken(&["balance_settings"], &manual, &setting, connected)
            .await?;
        let form = [
            ("amount", &*sending.amount.to_string()),
            ("currency", sending.currency),
            ("metadata[funds_strategy]", STRATEGY),
            ("metadata[transfer_group]", &group(sending.payout_id)),
            ("metadata[payout_id]", sending.payout_id),
            ("metadata[account_id]", sending.account_id),
        ];
        let answer = self.make(&["payouts"], &form, key, connected).await?;
        Ok(made(&answer, SENT)?)
    }

    /// The payout an earlier try made from the connected account since `since`, in seconds
    /// of Unix time (`findConnectedAccountPayoutForPayout`).
    pub async fn earlier_payout(
        &self,
        sending: &Sending<'_>,
        since: i64,
    ) -> Result<Earlier, Fault> {
        self.search(sending, since, LIMIT).await
    }

    /// `earlier_payout`, which asks for no further page after `limit`.
    pub(crate) async fn search(
        &self,
        sending: &Sending<'_>,
        since: i64,
        limit: Duration,
    ) -> Result<Earlier, Fault> {
        let started = Instant::now();
        let since = since.to_string();
        let mut own = Vec::new();
        let mut last: Option<String> = None;
        for _ in 0..PAGES {
            if started.elapsed() >= limit {
                return Err(Fault::late());
            }
            let mut query = vec![("created[gte]", &*since), ("limit", ONE_PAGE)];
            query.extend(last.as_deref().map(|last| ("starting_after", last)));
            let connected = Some(sending.connected);
            let page = self.page(&["payouts"], &query, connected).await?;
            let (Some(listed), Some(more)) = (page["data"].as_array(), page["has_more"].as_bool())
            else {
                break;
            };
            let marked = |payout: &&Value| payout["metadata"]["payout_id"] == sending.payout_id;
            own.extend(listed.iter().filter(marked).cloned());
            if !more {
                return Ok(match &*own {
                    [] => Earlier::Nothing,
                    [payout] => sent(payout, sending),
                    _ => Earlier::Unclear(
                        "Stripe has more than one payout carrying this payout's marker.",
                    ),
                });
            }
            last = listed.last().and_then(id).map(str::to_owned);
            if last.is_none() {
                break;
            }
        }
        let why = "Stripe's list of payouts for the account is incomplete.";
        Ok(Earlier::Unclear(why))
    }

    /// How the payout Stripe calls `reference` stands (`retrieveConnectedAccountPayout`).
    pub async fn payout(&self, connected: &str, reference: &str) -> Result<Payout, Fault> {
        let path = ["payouts", reference];
        let found = payout(&self.read_as(&path, &[], Some(connected)).await?)?;
        if found.reference != reference {
            return Err(Error::Unreadable.into());
        }
        Ok(found)
    }

    async fn read_as(
        &self,
        path: &[&str],
        query: &[(&str, &str)],
        connected: Option<&str>,
    ) -> Result<Value, Fault> {
        let mut url = at(self, path)?;
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        self.done(on(self.client.get(url), connected)).await
    }

    /// Sends a request and reads what Stripe did.
    async fn done(&self, request: RequestBuilder) -> Result<Value, Fault> {
        match self.answer(request).await? {
            (status, answer) if status.is_success() => Ok(answer),
            (status, answer) => Err(Fault::refused(status.as_u16(), &answer["error"])),
        }
    }

    /// Sends a request and reads the whole reply. Null for a refusal that cannot be read,
    /// whose status says enough.
    async fn answer(&self, request: RequestBuilder) -> Result<(StatusCode, Value), Fault> {
        let (status, answer) = self.replied(request).await?;
        let answer = if status.is_success() {
            answer?
        } else {
            answer.unwrap_or_default()
        };
        Ok((status, answer))
    }

    /// Stripe's status, and what it says if that can be read. A reply that is not whole in time is none.
    async fn replied(
        &self,
        request: RequestBuilder,
    ) -> Result<(StatusCode, Result<Value, Fault>), Fault> {
        let reply = self.sent(request).await?;
        let status = reply.status();
        match read(reply).await {
            Err(fault) if fault.class == LATE => Err(fault),
            answer => Ok((status, answer)),
        }
    }

    /// A page of a list. Null for one that cannot be read, which is no whole list either.
    async fn page(
        &self,
        path: &[&str],
        query: &[(&str, &str)],
        connected: Option<&str>,
    ) -> Result<Value, Fault> {
        match self.read_as(path, query, connected).await {
            Err(fault) if fault.error == Error::Unreadable => Ok(Value::Null),
            page => page,
        }
    }

    /// Has Stripe make something. Its last word is told apart from an answer that a later
    /// try may change (`stripeAdapterError`).
    async fn make(
        &self,
        path: &[&str],
        form: &[(&str, &str)],
        key: &str,
        connected: Option<&str>,
    ) -> Result<Value, Unmade> {
        Ok(self.taken(path, form, key, connected).await??)
    }

    /// The same, with whatever Stripe says of what it did.
    async fn taken(
        &self,
        path: &[&str],
        form: &[(&str, &str)],
        key: &str,
        connected: Option<&str>,
    ) -> Result<Result<Value, Fault>, Unmade> {
        let request = self.post(path, form, key, connected)?;
        let (status, answer) = self.replied(request).await?;
        if status.is_success() {
            return Ok(answer);
        }
        let answer = answer.unwrap_or_default();
        let error = &answer["error"];
        let last = match status {
            StatusCode::BAD_REQUEST => last_word(error),
            _ => None,
        };
        Err(last.map_or_else(
            || Fault::refused(status.as_u16(), error).into(),
            Unmade::Refused,
        ))
    }

    fn post(
        &self,
        path: &[&str],
        form: &[(&str, &str)],
        key: &str,
        connected: Option<&str>,
    ) -> Result<RequestBuilder, Error> {
        let request = self.client.post(at(self, path)?).form(form);
        Ok(on(request.header("Idempotency-Key", key), connected))
    }
}

const STRATEGY: &str = "platform-held-on-demand-payout";
/// The most Stripe lists at once.
const ONE_PAGE: &str = "100";
/// How a transfer or a payout stands when Stripe does not say. It never does of a transfer.
const TRANSFERRED: &str = "created";
const SENT: &str = "pending";

/// What only the seller can change about their account
/// (`STRIPE_CODES_ONLY_THE_SELLER_CAN_RESOLVE`).
const FINAL: [&str; 3] = [
    "bank_account_unusable",
    "insufficient_capabilities_for_transfer",
    "payouts_not_allowed",
];

/// What Stripe wrote of an error with status 400, if it will keep refusing what it was
/// asked.
fn last_word(error: &Value) -> Option<String> {
    let named = FINAL.iter().any(|code| error["code"] == *code);
    let said = error["message"].as_str();
    let said = said.unwrap_or("Stripe request failed with status 400.");
    (named && error["type"] == "invalid_request_error").then(|| said.to_owned())
}

fn group(payout_id: &str) -> String {
    format!("payout:{payout_id}")
}

/// The address of a path under `/v1`, whose every part is one segment.
fn at(stripe: &Stripe, path: &[&str]) -> Result<Url, Error> {
    if path.iter().any(|part| matches!(*part, "" | "." | "..")) {
        return Err(Error::Unreadable);
    }
    let mut url = stripe.base.clone();
    url.path_segments_mut()
        .map_err(|()| Error::Unreadable)?
        .pop_if_empty()
        .push("v1")
        .extend(path);
    Ok(url)
}

/// The request as the connected account's own, when one is named.
fn on(request: RequestBuilder, connected: Option<&str>) -> RequestBuilder {
    match connected {
        Some(connected) => request.header("Stripe-Account", connected),
        None => request,
    }
}

/// What a reply says was made.
fn made(answer: &Value, unsaid: &str) -> Result<Made, Error> {
    Ok(Made {
        reference: text(answer, "id")?.ok_or(Error::Unreadable)?.to_owned(),
        status: text(answer, "status")?.unwrap_or(unsaid).to_owned(),
    })
}

/// The only transfer of a payout's group, if it is the payout's whole transfer.
fn transferred(listed: &Value, sending: &Sending<'_>) -> Earlier {
    let destination = match &listed["destination"] {
        Value::String(account) => Some(&**account),
        account => account["id"].as_str(),
    };
    let own = listed["metadata"]["payout_id"] == sending.payout_id
        && destination == Some(sending.connected)
        && worth(listed, sending);
    let Some(reference) = id(listed).filter(|_| own) else {
        return Earlier::Unclear("Stripe's transfer for the payout does not match it.");
    };
    if listed["reversed"] != false || listed["amount_reversed"] != 0 {
        return Earlier::Unclear("Stripe's transfer for the payout was returned.");
    }
    Earlier::Found(Made {
        reference: reference.to_owned(),
        status: TRANSFERRED.to_owned(),
    })
}

/// The only payout that carries a payout's id, if it sends the same money.
fn sent(listed: &Value, sending: &Sending<'_>) -> Earlier {
    match made(listed, SENT) {
        Ok(made) if worth(listed, sending) => Earlier::Found(made),
        _ => Earlier::Unclear("Stripe's payout carrying this payout's marker does not match it."),
    }
}

/// Whether it moves the same amount of the same currency.
fn worth(listed: &Value, sending: &Sending<'_>) -> bool {
    let currency = listed["currency"].as_str();
    listed["amount"] == sending.amount
        && currency.is_some_and(|currency| currency.eq_ignore_ascii_case(sending.currency))
}

fn id(listed: &Value) -> Option<&str> {
    text(listed, "id").ok().flatten()
}

/// `normalizeOptionalText`: a field's text without the space around it. None when it is
/// absent, null or blank.
fn text<'a>(of: &'a Value, field: &str) -> Result<Option<&'a str>, Error> {
    match &of[field] {
        Value::Null => Ok(None),
        Value::String(text) => Ok(Some(text.trim()).filter(|text| !text.is_empty())),
        _ => Err(Error::Unreadable),
    }
}

fn payout(found: &Value) -> Result<Payout, Error> {
    let kept = |field| -> Result<_, Error> { Ok(text(found, field)?.map(str::to_owned)) };
    Ok(Payout {
        reference: kept("id")?.ok_or(Error::Unreadable)?,
        status: kept("status")?.unwrap_or_else(|| SENT.to_owned()),
        payout_id: text(&found["metadata"], "payout_id")?.map(str::to_owned),
        amount: found["amount"].as_i64(),
        currency: kept("currency")?,
        failure_code: kept("failure_code")?,
        failure_message: kept("failure_message")?,
    })
}
