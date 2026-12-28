//! The notice an account gets when an operator's Wallet Adjustment moves its money
//! or is taken back (`wallet-adjustment-notification-intents.ts`), as the outbox
//! stores it: one row for the account's email address, when it has one, and one for
//! its notification center.
use crate::{POSTED, PROJECTION, REVERSED, Stop, ZERO, payout, wallet};
use chase_sets_projection_runner::{Fact, js};
use serde_json::Value;

/// The outbox's `DEFAULT_MAX_ATTEMPTS`; the handlers pass none.
pub const MAX_ATTEMPTS: &str = "5";
const CRITICALITY: &str = "commerce";

/// What the statement that posted or reversed an adjustment returned.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Adjustment {
    pub account: String,
    pub direction: String,
    pub amount: String,
    pub currency: String,
}

/// One outbox row's channel.
#[derive(Debug, PartialEq, Eq)]
pub struct Delivery {
    pub id: String,
    pub channel: &'static str,
    pub channel_json: String,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Notice {
    pub idempotency_key: String,
    pub message_type: &'static str,
    pub correlation_id: String,
    pub message_json: String,
    pub deliveries: Vec<Delivery>,
}

impl Notice {
    /// The binds of [`crate::sql::ENQUEUE`] for one delivery. `now` is the outbox
    /// clock's `toISOString()`.
    pub fn values(&self, delivery: &Delivery, row: &Fact, now: &str) -> Vec<Option<String>> {
        [
            delivery.id.as_str(),
            &self.idempotency_key,
            delivery.channel,
            self.message_type,
            CRITICALITY,
            &self.correlation_id,
            &self.message_json,
            &delivery.channel_json,
            &row.id,
            &row.position.to_string(),
            &row.occurred_at,
            PROJECTION,
            MAX_ATTEMPTS,
            now,
            now,
        ]
        .map(|text| Some(text.to_owned()))
        .into()
    }
}

/// `mapWalletAdjustmentPostedToNotification`, for an adjustment that takes nothing
/// back.
pub fn posted(
    row: &Fact,
    adjustment: &Adjustment,
    reason: &str,
    email: Option<&str>,
) -> Result<Notice, Stop> {
    let id = named(row, "adjustmentId")?;
    let reference = payout::display_reference(id);
    let href = href(&reference)?;
    let reason = reason_category(reason)?;
    let signed = format_money(&adjustment.amount, &adjustment.currency)?;
    // Formatting a balance that is not text throws.
    let balance = row
        .payload
        .get("availableBalanceAfter")
        .and_then(Value::as_str);
    let balance = balance.ok_or(Stop::Poison("availableBalanceAfter"))?;
    let balance = format_money(balance, &adjustment.currency)?;
    let title = if adjustment.direction == "credit" {
        format!("You received a {signed} wallet credit")
    } else {
        format!("A {signed} wallet debit was applied to your account")
    };
    let body =
        format!("{reason}. Your resulting wallet balance is {balance}. Reference: {reference}.");
    Ok(notice(Text {
        row,
        id,
        account: &adjustment.account,
        email,
        kind: POSTED,
        template: "wallet_adjustment_posted",
        title: &title,
        body: &body,
        href: &href,
        data: &[
            ("reasonCategory", text(reason)),
            ("signedAmount", text(&signed)),
            ("resultingBalance", text(&balance)),
            ("reference", text(&reference)),
            ("actionHref", text(&href)),
        ],
    }))
}

/// `mapWalletAdjustmentReversedToNotification`: it names the adjustment and the one
/// that took it back. `balance` is what the later one left available, when it has
/// been posted.
pub fn reversed(
    row: &Fact,
    adjustment: &Adjustment,
    balance: Option<&str>,
    email: Option<&str>,
) -> Result<Notice, Stop> {
    let id = named(row, "adjustmentId")?;
    let original = payout::display_reference(id);
    let href = href(&original)?;
    let reversal = row
        .payload
        .get("reversalAdjustmentId")
        .and_then(Value::as_str);
    let reversal = reversal.ok_or(Stop::Unrendered("reversalAdjustmentId"))?;
    let reversal = payout::display_reference(reversal);
    let balance = format_money(balance.unwrap_or(ZERO), &adjustment.currency)?;
    let title = format!("Wallet adjustment {original} was reversed");
    let body = format!(
        "The adjustment {original} was reversed by a new correcting entry, {reversal}. \
         Your resulting wallet balance is {balance}."
    );
    Ok(notice(Text {
        row,
        id,
        account: &adjustment.account,
        email,
        kind: REVERSED,
        template: "wallet_adjustment_reversed",
        title: &title,
        body: &body,
        href: &href,
        data: &[
            ("originalReference", text(&original)),
            ("reversalReference", text(&reversal)),
            ("resultingBalance", text(&balance)),
            ("actionHref", text(&href)),
        ],
    }))
}

/// An id the link builder accepts, which it throws on otherwise.
fn named<'a>(row: &'a Fact, name: &'static str) -> Result<&'a str, Stop> {
    let id = row.payload.get(name).and_then(Value::as_str);
    id.ok_or(Stop::Poison(name))
}

struct Text<'a> {
    row: &'a Fact,
    id: &'a str,
    account: &'a str,
    email: Option<&'a str>,
    kind: &'static str,
    template: &'static str,
    title: &'a str,
    body: &'a str,
    href: &'a str,
    data: &'a [(&'a str, String)],
}

fn notice(own: Text<'_>) -> Notice {
    let (title, body, href) = (text(own.title), text(own.body), text(own.href));
    let (account, template) = (text(own.account), text(own.template));
    let data = object(own.data);
    let web = object(&[
        ("channel", text("web")),
        ("recipient", object(&[("accountId", account.clone())])),
        ("title", title.clone()),
        ("body", body.clone()),
        ("actionHref", href.clone()),
    ]);
    // `targetAccountEmail?.trim()`, when it leaves anything.
    let email = own.email.map(js::trim).filter(|email| !email.is_empty());
    let email = email.map(|email| {
        let to = object(&[("email", text(email))]);
        object(&[
            ("channel", text("email")),
            ("to", format!("[{to}]")),
            ("subject", title.clone()),
            ("templateId", template.clone()),
            ("templateVersion", "1".to_owned()),
            ("templateData", data.clone()),
        ])
    });
    let key = format!("settlement:{}:{}", own.template, own.id);
    let correlation = own.row.trace_id.as_ref().unwrap_or(&own.row.id);
    let channels = email.map(|channel| ("email", channel)).into_iter();
    let channels = channels.chain([("web", web)]);
    let deliveries: Vec<Delivery> = channels
        .zip(1..)
        .map(|((channel, channel_json), at)| Delivery {
            // `createNotificationDeliveryId`: only an email that is a message's one
            // channel is delivered under its key, and this one never is.
            id: format!("notification-delivery:v1:{}:{channel}:{at}", encode(&key)),
            channel,
            channel_json,
        })
        .collect();
    let channels: Vec<&str> = deliveries
        .iter()
        .map(|own| own.channel_json.as_str())
        .collect();
    let message_json = object(&[
        ("messageType", text(own.kind)),
        ("criticality", text(CRITICALITY)),
        ("category", text("order-critical")),
        ("recipientAccountId", account.clone()),
        ("title", title),
        ("body", body),
        ("actionHref", href),
        ("templateId", template),
        ("templateVersion", "1".to_owned()),
        ("locale", text("en")),
        ("templateData", data),
        ("channels", format!("[{}]", channels.join(","))),
        ("idempotencyKey", text(&key)),
        ("correlationId", text(correlation)),
        (
            "actor",
            object(&[("userId", "null".to_owned()), ("accountId", account)]),
        ),
    ]);
    Notice {
        idempotency_key: key,
        message_type: own.kind,
        correlation_id: correlation.clone(),
        message_json,
        deliveries,
    }
}

/// `walletAdjustmentCustomerReasonCategoryLabel`. The group stalls on a reason that
/// has no label.
fn reason_category(code: &str) -> Result<&'static str, Stop> {
    Ok(match code {
        "transaction-correction" => "General transaction correction",
        "refund-correction" => "Refund correction",
        "fee-correction" => "Fee correction",
        "dispute-resolution" => "Dispute resolution",
        "fraud-recovery" => "Fraud recovery",
        "support-resolution" => "Support case resolution",
        "legal-obligation" => "Legal correction",
        "goodwill-cash-credit" => "Goodwill credit",
        "operational-error" => "Operational correction",
        "other-with-required-detail" => "Other correction",
        _ => return Err(Stop::Unrendered("reasonCode")),
    })
}

/// `formatMoney` in the worker's default locale. The group stalls on a currency
/// other than the dollar, the one a wallet has.
pub fn format_money(amount: &str, code: &str) -> Result<String, Stop> {
    let code = js::trim(code).to_uppercase();
    let Some(cents) = wallet::signed_cents(amount) else {
        return Ok(js::trim(&format!("{amount} {code}")).to_owned());
    };
    if code != "USD" {
        return Err(Stop::Unrendered("currencyCode"));
    }
    let absolute = cents.unsigned_abs();
    let whole = (absolute / 100).to_string();
    let mut grouped = String::new();
    for (at, digit) in whole.chars().enumerate() {
        if at > 0 && (whole.len() - at).is_multiple_of(3) {
            grouped.push(',');
        }
        grouped.push(digit);
    }
    let sign = if cents < 0 { "-" } else { "" };
    Ok(format!("{sign}${grouped}.{:02}", absolute % 100))
}

/// `links("account-wallet-adjustment", …).href`, which throws on a reference that
/// is not safe in a path.
fn href(reference: &str) -> Result<String, Stop> {
    let unsafe_in_path =
        |c: char| c <= '\u{20}' || c == '\u{7f}' || matches!(c, '\\' | '/' | '%' | '?' | '#');
    if reference.is_empty()
        || js::length(reference) > 256
        || reference.contains(unsafe_in_path)
        || matches!(reference, "." | "..")
    {
        return Err(Stop::Poison("adjustmentId"));
    }
    Ok(format!("/account/wallet/adjustments/{}", encode(reference)))
}

/// `encodeURIComponent`.
fn encode(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn text(text: &str) -> String {
    js::stringify(&Value::String(text.to_owned()))
}

/// `JSON.stringify` of an object literal, in its member order.
fn object(members: &[(&str, String)]) -> String {
    let members: Vec<String> = members
        .iter()
        .map(|(name, value)| format!("{}:{value}", text(name)))
        .collect();
    format!("{{{}}}", members.join(","))
}
