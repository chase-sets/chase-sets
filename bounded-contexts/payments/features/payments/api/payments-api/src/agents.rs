//! What agents read of an account's payments at `/mcp`, and how they have it save another way to pay: `mcp.ts`.

use crate::{
    NAME, Row,
    changes::{Changer, Stop},
    payments, renamed,
    resumed::now_ms,
    routes::{PUBLISHABLE_KEY, SETUP_OVER, SETUPS, TIMELINE, stripe},
    setups::{Desk, NOT_CONFIRMED, Shown},
};
use chase_sets_api_mounts::{
    Acting, Caller, Failed,
    agent_tools::{Admitting, Running, Runs, Stopped, Tool, ToolCall, Tools},
    coerce::encode_uri_component,
    sites::{MARKETPLACE, is_local},
};
use chase_sets_event_store::{Context, Pool, room};
use chase_sets_projection_runner::js;
use http::Method;
use serde_json::{Value, json};
use std::sync::Arc;
use url::Url;

const GET: &str = "payments.get-payment";
const GET_REFUND: &str = "payments.get-refund-status";
const START_SETUP: &str = "payments.start-payment-method-setup";
const FINISH_SETUP: &str = "payments.confirm-payment-method-setup";
const RESOURCE: &str = "chase-sets://payments/{accountId}/payments/{paymentId}";

const SIGNED_OUT: &str = "An account-scoped actor is required.";
const NO_DRY_RUN: &str = "dryRun is not supported for payment method setup MCP writes yet.";
const NO_PAGE: &str = "A hosted payment-method setup URL is not available for this account.";
const PAGE_OVER: &str = "This card setup page was already used or has expired. Confirm the setup to see whether the card was saved, or start another one with a new idempotency key.";
/// Stripe keeps a page open for 24 hours. The last one is left out, so that whoever is given it can finish.
const PAGE_OPEN_MS: i64 = 23 * 60 * 60 * 1000;
/// `savedCheckoutInstrumentAttemptUnconfirmed` and `savedCheckoutInstrumentAttemptConflict`, which the routes tell in
/// other words.
const UNCONFIRMED: &str =
    "The saved payment method request could not be confirmed. Check again with the same request.";
const CONFLICT: &str =
    "This saved payment method request id was already used for a different request.";

/// How a payment stands, by the names an agent is told it in.
const STATUS: [(&str, &str); 7] = [
    ("paymentStatus", "status"),
    ("processorStatus", "processor_status"),
    ("refundedAmount", "refunded_amount"),
    ("refundedAt", "refunded_at"),
    ("disputedAt", "disputed_at"),
    ("failureCode", "failure_code"),
    ("failureMessage", "failure_message"),
];

/// What an agent is told of a method that was saved, which is nothing that Stripe calls it.
const METHOD: [(&str, &str); 5] = [
    ("instrumentId", "instrument_id"),
    ("displayLabel", "display_label"),
    ("paymentMethodCategory", "payment_method_category"),
    ("isDefault", "is_default"),
    ("readiness", "readiness"),
];

/// Each tells a payment as it is recorded. The read of a payment also asks Stripe, so it can be left to the
/// TypeScript API where these need not be.
const fn read(name: &'static str) -> Tool {
    Tool {
        name,
        same_as: (Method::GET, TIMELINE),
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
        read(GET),
        read(GET_REFUND),
        read(RESOURCE),
        change(START_SETUP, SETUPS),
        change(FINISH_SETUP, SETUP_OVER),
    ],
    runs: |hosted| {
        Arc::new(Payments {
            db: hosted.database(NAME),
            publishable_key: hosted.setting(PUBLISHABLE_KEY).map(str::to_owned),
            marketplace: hosted.setting(MARKETPLACE.name).and_then(page_origin),
        })
    },
};

struct Payments {
    db: Pool,
    /// What a browser needs to confirm a payment with the provider.
    publishable_key: Option<String>,
    /// Where the page of a payment is.
    marketplace: Option<String>,
}

impl Runs for Payments {
    fn admit<'a>(&'a self, call: &'a ToolCall) -> Admitting<'a> {
        let is_dry = call.arguments.get("dryRun") == Some(&Value::Bool(true));
        let is_refused = call.tool.name == START_SETUP && is_dry;
        let admitted = if is_refused {
            Err(told(NO_DRY_RUN))
        } else {
            Ok(())
        };
        Box::pin(std::future::ready(admitted))
    }

    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move {
            match call.tool.name {
                START_SETUP => self.starts_setup(&call).await,
                FINISH_SETUP => self.finishes_setup(&call).await,
                _ => self.reads(&call).await,
            }
        })
    }
}

impl Payments {
    fn desk(&self) -> Result<Desk<'_>, Stopped> {
        Ok(Desk {
            db: &self.db,
            stripe: stripe()?,
        })
    }

    /// As in `createActorEventStoreContext`, what is stored has no trace.
    fn changer(&self, caller: &Caller) -> Changer<'_> {
        Changer {
            db: &self.db,
            context: Context {
                tenant_id: caller.tenant_id.clone(),
                performed_by_user_id: caller.user_id.clone(),
                for_account_id: caller.account_id.clone(),
                trace: None,
            },
        }
    }

    /// Stripe's own page, on which the account's owner enters another way to pay. The key is the id of the attempt.
    async fn starts_setup(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let caller = call.caller.as_ref().ok_or_else(|| told(SIGNED_OUT))?;
        let page = needed(call, "returnUrl")?;
        let page = Url::parse(&page).ok().filter(is_secure);
        let page = page.ok_or_else(|| told("returnUrl must be an absolute HTTPS URL."))?;
        let site = page.origin().ascii_serialization();
        let query = page.query().filter(|query| !query.is_empty());
        let query = query.map(|query| format!("?{query}")).unwrap_or_default();
        let shown = Shown {
            site: &site,
            page: &format!("{}{query}", page.path()),
            is_hosted: true,
        };
        room::sends();
        let grant = call
            .acting
            .as_ref()
            .and_then(|acting: &Acting| acting.grant_id.as_deref());
        let changer = self.changer(caller);
        let setup = self.desk()?.begun(&changer, shown, call.key(), grant).await;
        let setup = setup.map_err(stopped)?;
        // The same call again finds the page of the first one.
        if is_over(&setup.status, now_ms() - setup.created_at) {
            return Err(told(PAGE_OVER));
        }
        let url = setup.redirect_url.as_deref().map(Url::parse);
        let url = url.and_then(Result::ok).filter(is_secure);
        let url = url.ok_or_else(|| told(NO_PAGE))?;
        Ok(json!({
            "accountId": caller.account_id,
            "id": setup.id,
            "setupReferenceId": setup.id,
            "status": setup.status,
            "url": url.as_str(),
            "consentText": setup.consent_text,
        }))
    }

    /// What came of it, which is asked until the owner is done.
    async fn finishes_setup(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let caller = call.caller.as_ref().ok_or_else(|| told(SIGNED_OUT))?;
        let id = needed(call, "setupReferenceId")?;
        room::sends();
        let changer = self.changer(caller);
        let method = self.desk()?.finished(&changer, &id).await;
        let method = method.map_err(|stop| match stop {
            Stop::Unconfirmed(why) => Failed(why).into(),
            Stop::Provider(error) => Stopped::Provider {
                words: Some(NOT_CONFIRMED),
                is_unclear: error.is_unclear(),
                why: Failed(stop.why()),
            },
            stop => stopped(stop),
        })?;
        let is_ready = method.as_ref().is_some_and(|it| it["readiness"] == "ready");
        Ok(json!({
            "accountId": caller.account_id,
            "setupReferenceId": id,
            "attached": is_ready,
            "status": if is_ready { "attached" } else { "pending" },
            "paymentMethod": method.map(|method| renamed(&method, &METHOD)),
        }))
    }

    /// The host has seen that the caller may, and that the account they name is their own. What is for the buyer's own
    /// browser it takes out of the answer, so an agent is told the page where its buyer goes on with a payment.
    async fn reads(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let caller = call.caller.as_ref().ok_or_else(|| told(SIGNED_OUT))?;
        let account = caller.account_id.as_str();
        let id = match call.tool.name {
            RESOURCE => {
                if call.arguments.values().any(|named| named == "") {
                    return Err(told("Unsupported payments payment resource URI."));
                }
                let named = call.arguments.get("paymentId").and_then(Value::as_str);
                named.unwrap_or_default().to_owned()
            }
            _ => call.id("paymentId", "pay")?,
        };
        let key = self.publishable_key.as_deref();
        let payment = payments::told(&self.db, None, key, account, &id).await?;
        let mut payment = payment.ok_or_else(|| told(payments::NOT_FOUND))?;
        if payment.get("status").and_then(Value::as_str) == Some("pending-confirmation") {
            let site = self.marketplace.as_ref().unwrap_or(&call.origin);
            let id = payment.get("payment_id").and_then(Value::as_str);
            let id = encode_uri_component(id.unwrap_or_default());
            let page = format!("{site}/account/payments/{id}");
            payment.insert("payment_page_url".into(), page.into());
        }
        let timeline = payments::happened(&self.db, account, &id).await?;
        let mut said = Row::new();
        said.insert("accountId".into(), account.into());
        let status = renamed(&Value::Object(payment.clone()), &STATUS);
        if call.tool.name == GET_REFUND {
            let payment = Value::Object(payment);
            let of_payment = [("paymentId", "payment_id"), ("orderIds", "order_ids")];
            said.extend(renamed(&payment, &of_payment));
            said.insert("status".into(), status.into());
            let of_orders = [
                ("orderRefundCaps", "order_refund_caps"),
                ("orderRefundedAmounts", "order_refunded_amounts"),
            ];
            said.extend(renamed(&payment, &of_orders));
            said.insert("moneyTimeline".into(), timeline.into());
        } else {
            said.insert("payment".into(), payment.into());
            said.insert("moneyTimeline".into(), timeline.into());
            said.insert("status".into(), status.into());
        }
        Ok(said.into())
    }
}

fn told(words: &str) -> Stopped {
    Stopped::Told(words.to_owned())
}

fn needed(call: &ToolCall, name: &str) -> Result<String, Stopped> {
    let text = call.text(name);
    text.ok_or_else(|| told(&format!("{name} is required.")))
}

/// `resolveMarketplacePageOrigin`: the origin of the marketplace's pages. Where none that can be used is set, a link leads
/// to the site that was asked.
fn page_origin(set: &str) -> Option<String> {
    let url = Url::parse(js::trim(set)).ok()?;
    let is_usable = match url.scheme() {
        "https" => true,
        "http" => is_local(url.host_str()?),
        _ => false,
    };
    is_usable.then(|| url.origin().ascii_serialization())
}

fn is_secure(url: &Url) -> bool {
    url.scheme() == "https"
}

fn stopped(stop: Stop) -> Stopped {
    told(match stop {
        Stop::Refused(words) => words,
        Stop::Another => CONFLICT,
        Stop::Unconfirmed(_) | Stop::Provider(_) => {
            let why = stop.why();
            tracing::error!(%why, "Payment method change not confirmed.");
            UNCONFIRMED
        }
    })
}

/// `requireOpenSetupPage`: whether nobody can fill in a page any more, by its status and its age in milliseconds.
fn is_over(status: &str, age: i64) -> bool {
    ["complete", "expired"].contains(&status) || age >= PAGE_OPEN_MS
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_link_leads_to_the_marketplace_where_it_has_a_site() {
        for (set, origin) in [
            (
                " https://Shop.example:443/sell?x=1 ",
                Some("https://shop.example"),
            ),
            ("http://localhost:6173", Some("http://localhost:6173")),
            ("http://[::1]:80/", Some("http://[::1]")),
            ("http://shop.test", Some("http://shop.test")),
            ("http://shop.example", None),
            ("ftp://localhost", None),
            ("shop.example", None),
            (" ", None),
        ] {
            assert_eq!(page_origin(set).as_deref(), origin, "{set:?}");
        }
    }

    #[test]
    fn a_page_is_open_until_it_is_used_or_almost_a_day_old() {
        let last = PAGE_OPEN_MS - 1;
        for (status, age, right) in [
            ("open", 0, false),
            ("open", last, false),
            ("open", PAGE_OPEN_MS, true),
            ("complete", 0, true),
            ("expired", 0, true),
            ("Complete", 0, false),
            (" expired ", 0, false),
            ("", last, false),
            // A clock that is behind the one the page was stored by.
            ("open", -1, false),
        ] {
            assert_eq!(is_over(status, age), right, "{status:?} after {age}");
        }
    }
}
