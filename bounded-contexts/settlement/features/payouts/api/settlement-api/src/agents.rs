//! What agents read of an account's money, and operators of everybody's, at `/mcp`, and what they change of it: the
//! `mcp.ts` of wallets, of payouts and of the payout setup, and `support-hold-operator-release-mcp.ts`. Each change is
//! made as its route makes it. The host keeps their keys.

use crate::{
    NAME, Stop, attention, kept,
    onboarding::{self, Applicant, Asked, Onward},
    operator::Operator,
    payouts,
    reported::Books,
    request::{self, Requester},
    routes::{
        ATTENTION, ENTRIES, IDENTITY, PAYOUT, PAYOUTS, PREPAID_BALANCE, PUT_BACK, REFRESH, RELEASE,
        SET_ASIDE, SUPPORT_HOLDS, WALLET, stripe,
    },
    setup::{Seller, Trouble},
    support_holds, wallet,
};
use chase_sets_api_mounts::{
    Caller, Commits, Failed, Page,
    agent_tools::{KEY, NotWhole, Running, Runs, Stopped, Tool, ToolCall, Tools},
    coerce, rows,
};
use chase_sets_event_store::{Context, Pool, Session, create_id, room};
use chase_sets_projection_runner::js;
use http::Method;
use serde_json::{Map, Value, json};
use std::sync::Arc;
use url::Url;

const GET_WALLET: &str = "settlement.get-wallet";
const LIST_ENTRIES: &str = "settlement.list-ledger-entries";
const LIST_PAYOUTS: &str = "settlement.list-payouts";
const GET_PAYOUT: &str = "settlement.get-payout";
const LIST_ATTENTION: &str = "settlement.list-prepaid-attention";
const LIST_HOLDS: &str = "settlement.list-support-holds";
const HOLD_FACT: &str = "settlement.set-aside-kept-funding-fact";
const RETURN_FACTS: &str = "settlement.return-kept-funding-facts";
const RELEASE_HOLD: &str = "settlement.release-support-hold";
const REQUEST_PAYOUT: &str = "settlement.request-payout";
const REFRESH_SETUP: &str = "settlement.refresh-readiness";
const OPEN_PAGE: &str = "settlement.create-payout-onboarding-link";
const A_WALLET: &str = "chase-sets://settlement/{accountId}/wallet";
const A_PAYOUT: &str = "chase-sets://settlement/{accountId}/payouts/{payoutId}";

const SIGNED_OUT: &str = "An account-scoped actor is required.";
const NO_DRY_PAYOUT: &str = "dryRun is not supported for settlement payout MCP writes yet.";
const NO_DRY_SETUP: &str = "dryRun is not supported for settlement payout setup MCP writes yet.";
/// `COMMAND_KEY_MAX_LENGTH`
const LONGEST_KEY: usize = 200;

const fn read(name: &'static str, path: &'static str) -> Tool {
    Tool {
        name,
        same_as: (Method::GET, path),
        answers_once: false,
        reads_too: &[],
    }
}

const fn change(name: &'static str, path: &'static str) -> Tool {
    Tool {
        name,
        same_as: (Method::POST, path),
        answers_once: false,
        reads_too: &[],
    }
}

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[
        read(GET_WALLET, WALLET),
        read(A_WALLET, WALLET),
        read(LIST_ENTRIES, ENTRIES),
        read(LIST_PAYOUTS, PAYOUTS),
        read(GET_PAYOUT, PAYOUT),
        read(A_PAYOUT, PAYOUT),
        read(LIST_ATTENTION, ATTENTION),
        read(LIST_HOLDS, SUPPORT_HOLDS),
        change(HOLD_FACT, SET_ASIDE),
        change(RETURN_FACTS, PUT_BACK),
        change(RELEASE_HOLD, RELEASE),
        change(REQUEST_PAYOUT, PAYOUTS),
        change(REFRESH_SETUP, REFRESH),
        // No route opens Stripe's own page. Whoever may do this one may have it opened.
        Tool {
            name: OPEN_PAGE,
            same_as: (Method::POST, REFRESH),
            // The page opens once, and closes within minutes.
            answers_once: true,
            reads_too: &[],
        },
    ],
    runs: |hosted| {
        Arc::new(Money {
            db: hosted.database(NAME),
            identity: hosted.database(IDENTITY),
            is_prepaid_on: hosted.setting(PREPAID_BALANCE) == Some("true"),
        })
    },
};

struct Money {
    db: Pool,
    /// Knows which accounts an operator belongs to.
    identity: Pool,
    is_prepaid_on: bool,
}

impl Runs for Money {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move {
            match call.tool.name {
                HOLD_FACT | RETURN_FACTS => self.settle(&call).await,
                RELEASE_HOLD => self.release(&call).await,
                REQUEST_PAYOUT | REFRESH_SETUP | OPEN_PAGE => self.asks_stripe(&call).await,
                _ => self.reads(&call).await,
            }
        })
    }
}

impl Money {
    /// The host has seen that the caller may, and that an account they name is their own unless the tool is
    /// an operator's. Everything that is asked is looked at before a connection is taken.
    async fn reads(&self, call: &ToolCall) -> Result<Value, Stopped> {
        match call.tool.name {
            LIST_ATTENTION => {
                let asked = attention::Asked::of(
                    from_one(call, "limit")?,
                    [
                        from_none(call, "offset")?,
                        from_none(call, "heldOffset")?,
                        from_none(call, "failingOffset")?,
                        from_none(call, "actionsOffset")?,
                    ],
                );
                let asked = asked.ok_or_else(rows::unread)?;
                let mut session = self.session().await?;
                let told = attention::own(&mut session, self.is_prepaid_on, &asked).await?;
                return Ok(told);
            }
            LIST_HOLDS => {
                let account = needed(call, "accountId")?;
                let mut session = self.session().await?;
                let holds = support_holds::all(&mut session, &account).await;
                return Ok(holds.map_err(Failed::from)?);
            }
            _ => {}
        }
        let caller = call.caller.as_ref().ok_or_else(|| told(SIGNED_OUT))?;
        let account = caller.account_id.as_str();
        match call.tool.name {
            A_WALLET if names_nothing(call) => {
                Err(told("Unsupported settlement wallet resource URI."))
            }
            A_PAYOUT if names_nothing(call) => {
                Err(told("Unsupported settlement payout resource URI."))
            }
            GET_WALLET => {
                let wallet = self.wallet(account).await?;
                Ok(of(account, [("wallet", wallet)]))
            }
            A_WALLET => self.wallet(account).await,
            LIST_ENTRIES => {
                let page = page(call)?;
                let mut session = self.session().await?;
                let entries = wallet::own_entries(&mut session, account, page).await;
                let mut entries = entries.map_err(Failed::from)?;
                let count = entries["items"].as_array().map_or(0, Vec::len);
                entries["count"] = count.into();
                Ok(with(account, entries))
            }
            LIST_PAYOUTS => {
                let page = page(call)?;
                let mut session = self.session().await?;
                let payouts = payouts::all(&mut session, account, page, may_request(caller)).await;
                Ok(with(account, payouts.map_err(Failed::from)?))
            }
            GET_PAYOUT => {
                let payout = self.payout(account, &call.id("payoutId", "pyo")?).await?;
                Ok(of(account, [("payout", payout)]))
            }
            _ => {
                let named = call.arguments.get("payoutId").and_then(Value::as_str);
                self.payout(account, named.unwrap_or_default()).await
            }
        }
    }

    fn operator(&self, call: &ToolCall) -> Result<Operator, Stopped> {
        let caller = call.caller.as_ref().ok_or_else(|| told(SIGNED_OUT))?;
        let (db, identity) = (self.db.clone(), self.identity.clone());
        Ok(Operator::through_an_agent(caller, db, identity))
    }

    /// What becomes of a fact about added funds that waits to be applied.
    async fn settle(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let operator = self.operator(call)?;
        let event = needed(call, "eventId")?;
        let reason = needed(call, "reason")?;
        if js::length(&reason) > kept::LONGEST_REASON {
            return Err(told(
                "reason is required and must be at most 500 characters.",
            ));
        }
        let answer = if call.tool.name == HOLD_FACT {
            operator.set_aside(&event, &reason).await
        } else {
            operator.put_back(&event, &reason).await
        };
        // A refusal is an answer like any other.
        Ok(answer.map_err(stopped)?.body)
    }

    async fn release(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let operator = self.operator(call)?;
        let seen = call.arguments.get("holdVersion").and_then(Value::as_f64);
        let seen = seen.filter(|seen| seen.fract() == 0.0 && seen.abs() <= support_holds::LARGEST);
        let seen = seen.ok_or_else(|| told("holdVersion must be an integer."))?;
        let account = needed(call, "accountId")?;
        let request = needed(call, "supportRequestId")?;
        let reason = needed(call, "reason")?;
        if js::length(&reason) > support_holds::LONGEST_REASON {
            return Err(told(support_holds::TOO_LONG));
        }
        let done = operator.release(&account, &request, seen, &reason).await;
        Ok(done
            .map_err(stopped)?
            .unwrap_or_else(|kept| json!({ "outcome": "refused", "reason": kept.word() })))
    }

    /// What a seller's agent has Stripe do. As in `createActorEventStoreContext`, what is stored has no trace.
    async fn asks_stripe(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let caller = call.caller.as_ref().ok_or_else(|| told(SIGNED_OUT))?;
        let account = caller.account_id.as_str();
        let context = Context {
            tenant_id: caller.tenant_id.clone(),
            performed_by_user_id: caller.user_id.clone(),
            for_account_id: account.to_owned(),
            trace: None,
        };
        let commits = Commits::default();
        let books = Books {
            db: &self.db,
            stripe: stripe()?,
            context: &context,
            commits: &commits,
        };
        let seller = Seller { account, books };
        let is_dry = call.arguments.get("dryRun") == Some(&Value::Bool(true));
        if call.tool.name == REQUEST_PAYOUT {
            if is_dry {
                return Err(told(NO_DRY_PAYOUT));
            }
            let body = json!({ "amount": needed(call, "amount")?, "note": call.text("reason") });
            let asked = request::Asked::read(&body, Some(&needed(call, KEY)?)).map_err(stopped)?;
            room::sends();
            let done = Requester { seller, books }.request(&asked).await;
            return Ok(receipt(account, done.map_err(unpaid)?.body));
        }
        if is_dry {
            return Err(told(NO_DRY_SETUP));
        }
        let applicant = Applicant { seller };
        if call.tool.name == REFRESH_SETUP {
            let asked =
                Asked::by_an_agent(call.text("contactEmail"), call.text("providerReference"));
            room::sends();
            let readiness = applicant.looked_at(&asked).await.map_err(troubled)?;
            return Ok(json!({
                "accountId": account,
                "id": account,
                "status": readiness.get("status"),
                "readiness": readiness.as_recorded(),
                "resourceUri": address(&[account, "wallet"]),
            }));
        }
        let mut key = key_for_stripe(call)?;
        let mut email = call.text("contactEmail");
        if call.is_repeat {
            // Under the key of the first call Stripe would tell its link again, which opens once. That call also said
            // where the seller is reached, which may be another place by now.
            key = format!("{key}:{}", create_id("setup"));
            email = None;
        }
        let asked = Asked::by_an_agent(email, None);
        let (back, again) = (page_at(call, "returnUrl")?, page_at(call, "refreshUrl")?);
        room::sends();
        let onward = Onward {
            back: back.as_str(),
            again: again.as_str(),
            key: &key,
        };
        let opened = applicant.open_page(&asked, &onward).await;
        let opened = opened.map_err(troubled)?;
        Ok(json!({
            "accountId": account,
            "id": opened.reference,
            "providerReference": opened.reference,
            "status": opened.readiness.get("status"),
            "url": opened.url.0,
            "expiresAt": opened.expires_at,
            "readiness": opened.readiness.as_recorded(),
        }))
    }

    async fn session(&self) -> Result<Session, Failed> {
        Ok(self.db.session().await?)
    }

    /// `getWallet`, which does not say what of it could be spent.
    async fn wallet(&self, account: &str) -> Result<Value, Stopped> {
        let mut session = self.session().await?;
        let wallet = wallet::read(&mut session, account).await;
        Ok(wallet.map_err(Failed::from)?)
    }

    async fn payout(&self, account: &str, id: &str) -> Result<Value, Stopped> {
        let mut session = self.session().await?;
        let payout = payouts::told(&mut session, account, id).await;
        let payout = payout.map_err(Failed::from)?;
        payout.ok_or_else(|| told(payouts::NO_PAYOUT))
    }
}

/// `payoutReceipt`, of what the route tells.
fn receipt(account: &str, mut done: Value) -> Value {
    let id = done["id"].as_str().unwrap_or_default().to_owned();
    json!({
        "accountId": account,
        "id": id,
        "payoutId": id,
        "version": done["version"],
        "status": done["status"],
        "resourceUri": address(&[account, "payouts", &id]),
        "payout": done["payout"].take(),
    })
}

fn address(parts: &[&str]) -> String {
    let parts = parts.iter().map(|part| coerce::encode_uri_component(part));
    let parts: Vec<_> = parts.collect();
    format!("chase-sets://settlement/{}", parts.join("/"))
}

/// `readHostedUrl`
fn page_at(call: &ToolCall, name: &str) -> Result<Url, Stopped> {
    let url = Url::parse(&needed(call, name)?).ok();
    let url = url.filter(|url| url.scheme() == "https");
    url.ok_or_else(|| told(&format!("{name} must be an absolute HTTPS URL.")))
}

/// `readProviderCommandKey`
fn key_for_stripe(call: &ToolCall) -> Result<String, Stopped> {
    let key = call
        .text(KEY)
        .ok_or_else(|| told("The idempotency key is required."))?;
    let why = if js::length(&key) > LONGEST_KEY {
        "The idempotency key must be 200 characters or fewer."
    } else if key.contains(char::is_control) {
        "The idempotency key contains characters that cannot be used."
    } else if !key.bytes().all(|byte| (b' '..=b'~').contains(&byte)) {
        "The idempotency key can use only letters without accents, digits, spaces and common punctuation."
    } else {
        return Ok(key);
    };
    Err(told(why))
}

fn may_request(caller: &Caller) -> bool {
    caller.may("payouts.request")
}

/// Whether an address has nothing in a place where it has to name something.
fn names_nothing(call: &ToolCall) -> bool {
    call.arguments.values().any(|named| named == "")
}

/// `readRequiredString`
fn needed(call: &ToolCall, name: &str) -> Result<String, Stopped> {
    let text = call.text(name);
    text.ok_or_else(|| told(&format!("{name} is required.")))
}

fn stopped(stop: Stop) -> Stopped {
    match stop {
        Stop::Refused(answer) => match answer.body["error"]["message"].as_str() {
            Some(words) => told(words),
            None => rows::unread().into(),
        },
        Stop::Failed(failed) => failed.into(),
    }
}

/// `payoutRefusalForAgent`: the host answers a key that was used with the refusal it got, so what may pass by itself
/// needs another one.
fn unpaid(stop: Stop) -> Stopped {
    match stop {
        Stop::Refused(answer) if answer.body["error"]["code"] == request::UNCHECKED.0 => {
            told(&format!(
                "{} Use a new idempotencyKey: this one repeats this answer.",
                request::UNCHECKED.1
            ))
        }
        stop => stopped(stop),
    }
}

/// What keeps the payout account from being set up. The host tells the agent where that leaves them, if Stripe may have
/// done what it was asked.
fn troubled(trouble: Trouble) -> Stopped {
    let words = onboarding::words(&trouble);
    match &trouble {
        Trouble::Stripe(error) => Stopped::Provider {
            words: Some(words),
            is_unclear: error.is_unclear(),
            why: Failed(trouble.category()),
        },
        // Stripe answered, but not what it was asked.
        Trouble::Unsaid => Stopped::Provider {
            words: Some(words),
            is_unclear: true,
            why: Failed(trouble.category()),
        },
        _ => told(words),
    }
}

fn told(words: &str) -> Stopped {
    Stopped::Told(words.to_owned())
}

/// `readOptionalPositiveInteger`
fn from_one(call: &ToolCall, name: &str) -> Result<Option<f64>, Stopped> {
    let number = call.whole(name, 1.0);
    number.map_err(|NotWhole| told(&format!("{name} must be a positive integer.")))
}

/// `readOptionalNonNegativeInteger`
fn from_none(call: &ToolCall, name: &str) -> Result<Option<f64>, Stopped> {
    let number = call.whole(name, 0.0);
    number.map_err(|NotWhole| told(&format!("{name} must be a non-negative integer.")))
}

/// Fifty of a list unless the caller says how many, and never more than 250.
fn page(call: &ToolCall) -> Result<Page, Stopped> {
    let limit = from_one(call, "limit")?.unwrap_or(50.0).min(250.0);
    let offset = from_none(call, "offset")?.unwrap_or(0.0);
    Ok(Page {
        limit: limit as i64,
        // One that no table reaches is refused by the database.
        offset: rows::whole(offset).ok_or_else(rows::unread)?,
    })
}

/// What is told of an account, which is named first.
fn of<const N: usize>(account: &str, fields: [(&str, Value); N]) -> Value {
    let mut told = Map::new();
    told.insert("accountId".into(), account.into());
    told.extend(fields.map(|(name, value)| (name.to_owned(), value)));
    told.into()
}

fn with(account: &str, fields: Value) -> Value {
    let mut told = Map::new();
    told.insert("accountId".into(), account.into());
    if let Value::Object(fields) = fields {
        told.extend(fields);
    }
    told.into()
}
