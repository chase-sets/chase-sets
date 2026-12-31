//! What a request to start a payment says: the `POST /payments` and `POST /checkout/recover` of `route.ts`, with what
//! `createAccountPayment` asks of it before anything is read.

use super::{Halt, refused};
use crate::{checkout, orders};
use chase_sets_api_mounts::{Call, coerce, sites::Sites};
use chase_sets_projection_runner::js;
use chase_sets_stripe::creation::is_card_token;
use serde_json::Value;
use std::collections::HashSet;

pub(super) const CHECKOUT: &str = "checkout";
const NOT_CONFIRMED: (&str, &str) = (
    "invalid_payment_confirmation",
    "Invalid new-card confirmation.",
);

const NO_REQUEST: &str = "Cannot read properties of null (reading 'orderIds')";

/// Who asks, and from where.
#[derive(Clone, Debug, Default)]
pub(crate) struct Buyer {
    pub(super) is_guest: bool,
    pub(super) site: String,
    pub(super) has_address: bool,
    pub(super) has_agent: bool,
}

impl Buyer {
    pub fn of(call: &Call, sites: Sites, is_guest: bool) -> Self {
        Self {
            is_guest,
            site: sites.public(call),
            has_address: sites.tells_address(call),
            has_agent: call.header("user-agent").is_some_and(|it| !it.is_empty()),
        }
    }
}

/// What the payment is started for, by names that the caller chose.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(super) struct Source {
    pub context: Option<String>,
    pub reference: Option<String>,
}

impl Source {
    /// Both names, where there are both.
    pub fn whole(&self) -> Option<(&str, &str)> {
        self.context.as_deref().zip(self.reference.as_deref())
    }

    /// Whether what was found is of this source, or nothing names one.
    pub fn is_met_by(&self, found: [&Value; 2]) -> bool {
        match (self.whole(), &self.context, &self.reference) {
            (Some((context, reference)), ..) => found[0] == context && found[1] == reference,
            (None, None, None) => true,
            _ => false,
        }
    }
}

/// How it is to be paid.
#[derive(Clone, Eq, PartialEq)]
pub(super) struct Asked {
    /// Each once, in the order they were named.
    pub orders: Vec<String>,
    pub currency: String,
    /// What to take from the balance, in cents.
    pub credit: i64,
    pub method: &'static str,
    /// The fee that was agreed to.
    pub fingerprint: Option<String>,
    pub saved: Option<String>,
    /// Whether to save the method it is paid with.
    pub saves: bool,
    pub page: Option<String>,
    pub source: Source,
    /// The new card that was typed into Checkout's form.
    pub token: Option<String>,
    /// What an agent was given to pay with.
    pub granted: Option<String>,
}

/// `String(value)` where there is a value.
fn given(value: &Value) -> Result<Option<String>, Halt> {
    if value.is_null() {
        return Ok(None);
    }
    let text = coerce::string(value);
    text.map(Some)
        .ok_or_else(|| Halt::Failed("a field of the request has no text".into()))
}

/// The text without the space around it, where any is left.
fn kept(text: Option<String>) -> Option<String> {
    let text = text?;
    let text = js::trim(&text);
    (!text.is_empty()).then(|| text.to_owned())
}

/// `Boolean(value)`
fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(is) => *is,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `readAgenticPayment`
fn granted(value: &Value) -> Option<String> {
    let token = value["sharedPaymentGrantedToken"].as_str().map(js::trim);
    let token = token.filter(|token| !token.is_empty());
    let token = token.filter(|_| value["kind"] == "stripe-shared-payment-token");
    token.map(str::to_owned)
}

/// `normalizeOrderIds`
fn named(ids: Vec<String>) -> Result<Vec<String>, Halt> {
    if ids.is_empty() {
        return Err(refused(orders::NONE_ASKED));
    }
    let ids: Vec<&str> = ids.iter().map(|id| js::trim(id)).collect();
    if ids.contains(&"") {
        return Err(refused(orders::NOT_AN_ORDER));
    }
    let mut seen = HashSet::new();
    let ids = ids.into_iter().filter(|id| seen.insert(*id));
    Ok(ids.map(str::to_owned).collect())
}

impl Asked {
    /// `is_checkout` for a payment that names what it is started for and can be made with a new card.
    pub fn of(body: &Value, is_guest: bool, is_checkout: bool) -> Result<Self, Halt> {
        // Only `POST /checkout/recover` still gets here with one, where it is a request that says nothing.
        if body.is_null() {
            return Err(refused(NO_REQUEST));
        }
        let mut ids = Vec::new();
        for id in body["orderIds"].as_array().into_iter().flatten() {
            ids.push(
                coerce::string(id).ok_or_else(|| Halt::Failed("an order has no name".into()))?,
            );
        }
        let method = given(&body["paymentMethodCategory"])?;
        let saved = given(&body["savedCheckoutInstrumentId"])?;
        let granted = granted(&body["agenticPayment"]);
        let mut source = Source::default();
        let mut token = None;
        if is_checkout {
            let context = given(&body["sourceContext"])?.filter(|text| !text.is_empty());
            let reference = given(&body["sourceReferenceId"])?.filter(|text| !text.is_empty());
            if let Some((context, reference)) = context.zip(reference) {
                source = Source {
                    context: kept(Some(context)),
                    reference: kept(Some(reference)),
                };
            }
            token = given(&body["confirmationTokenId"])?;
        }
        if let Some(token) = &token {
            let is_right = is_card_token(token)
                && source
                    .whole()
                    .is_some_and(|(context, _)| context == CHECKOUT)
                && saved.as_ref().is_none_or(String::is_empty)
                && granted.is_none()
                && method.as_deref() == Some("card");
            if !is_right {
                return Err(Halt::Rule(NOT_CONFIRMED.0, NOT_CONFIRMED.1.into()));
            }
        }
        let currency = given(&body["currencyCode"])?;
        let credit = kept(given(&body["requestedBalanceCreditAmount"])?);
        Ok(Self {
            orders: named(ids)?,
            currency: js::trim(currency.as_deref().unwrap_or("usd")).to_lowercase(),
            credit: checkout::asked_money(
                "Balance credit amount",
                credit.as_deref().unwrap_or("0.00"),
            )?,
            method: checkout::method(method.as_deref()),
            fingerprint: given(&body["marketplaceCheckoutFeeQuoteFingerprint"])?,
            saved: kept(saved),
            saves: !is_guest && is_truthy(&body["savePaymentMethodForFuture"]),
            page: given(&body["returnUrlPath"])?,
            source,
            token,
            granted,
        })
    }

    /// `paymentCreationOrderSetKey`
    pub fn set(&self) -> String {
        set_of(self.orders.iter().map(String::as_str))
    }
}

/// The same text for the same orders, in whatever order they are told.
pub(super) fn set_of<'a>(orders: impl IntoIterator<Item = &'a str>) -> String {
    let mut orders: Vec<&str> = orders.into_iter().collect();
    orders.sort_by(|one, other| one.encode_utf16().cmp(other.encode_utf16()));
    orders.dedup();
    js::stringify(&orders.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn body(more: Value) -> Value {
        let mut body = json!({ "orderIds": ["ord_2", " ord_1", "ord_2"] });
        let more = more.as_object().unwrap().clone();
        body.as_object_mut().unwrap().extend(more);
        body
    }

    fn asked(more: Value) -> Result<Asked, Halt> {
        Asked::of(&body(more), false, true)
    }

    #[test]
    fn what_is_left_out_has_its_usual_value() {
        let asked = asked(json!({})).ok().unwrap();
        assert_eq!(asked.orders, ["ord_2", "ord_1"]);
        assert_eq!(asked.set(), r#"["ord_1","ord_2"]"#);
        assert_eq!(
            (&*asked.currency, asked.credit, asked.method),
            ("usd", 0, "card")
        );
        assert_eq!(asked.source, Source::default());
        let texts = [
            &asked.fingerprint,
            &asked.saved,
            &asked.page,
            &asked.token,
            &asked.granted,
        ];
        assert!(texts.iter().all(|text| text.is_none()) && !asked.saves);
    }

    #[test]
    fn the_fields_are_read_as_text() {
        let all = json!({
            "currencyCode": " USD ", "requestedBalanceCreditAmount": 1.5, "paymentMethodCategory": "bank",
            "savedCheckoutInstrumentId": " sci_1 ", "savePaymentMethodForFuture": "no",
            "sourceContext": " checkout ", "sourceReferenceId": " chk_1", "returnUrlPath": 1,
            "marketplaceCheckoutFeeQuoteFingerprint": " a ",
            "agenticPayment": { "kind": "stripe-shared-payment-token", "sharedPaymentGrantedToken": " spt " },
        });
        let told = asked(all.clone()).ok().unwrap();
        assert_eq!(
            (&*told.currency, told.credit, told.method),
            ("usd", 150, "bank-account")
        );
        assert_eq!(told.saved.as_deref(), Some("sci_1"));
        assert_eq!(told.source.whole(), Some((CHECKOUT, "chk_1")));
        assert_eq!(told.fingerprint.as_deref(), Some(" a "));
        assert_eq!(told.page.as_deref(), Some("1"));
        assert_eq!(told.granted.as_deref(), Some("spt"));
        assert!(told.saves);
        let guest = Asked::of(&body(all.clone()), true, true).ok().unwrap();
        assert!(!guest.saves);
        // A payment that is tried again is named after what it is for, whatever its request names.
        let again = Asked::of(&body(all), false, false).ok().unwrap();
        assert_eq!(again.source, Source::default());
    }

    #[test]
    fn a_new_card_only_pays_for_a_checkout() {
        let right = json!({
            "confirmationTokenId": "ctoken_1", "sourceContext": "checkout", "sourceReferenceId": "chk_1",
            "paymentMethodCategory": "card",
        });
        let with = |field: &str, value: Value| {
            let mut body = right.clone();
            body[field] = value;
            asked(body).map(|asked| asked.token)
        };
        assert_eq!(
            with("orderIds", json!(["ord_1"])).ok().unwrap().as_deref(),
            Some("ctoken_1")
        );
        for (field, value) in [
            ("confirmationTokenId", json!("pm_1")),
            ("sourceContext", json!("order")),
            ("sourceReferenceId", json!(null)),
            ("savedCheckoutInstrumentId", json!("sci_1")),
            ("paymentMethodCategory", json!(null)),
            ("paymentMethodCategory", json!(" card")),
            (
                "agenticPayment",
                json!({ "kind": "stripe-shared-payment-token", "sharedPaymentGrantedToken": "spt" }),
            ),
        ] {
            let refused = with(field, value).err();
            let expected = Halt::Rule(NOT_CONFIRMED.0, NOT_CONFIRMED.1.into());
            assert_eq!(refused, Some(expected), "{field}");
        }
    }

    #[test]
    fn what_is_wrong_is_refused_in_its_words() {
        for (more, why) in [
            (json!({ "orderIds": [] }), orders::NONE_ASKED),
            (json!({ "orderIds": "ord_1" }), orders::NONE_ASKED),
            (json!({ "orderIds": ["ord_1", " "] }), orders::NOT_AN_ORDER),
            (
                json!({ "requestedBalanceCreditAmount": "-1" }),
                "Balance credit amount must be a valid decimal.",
            ),
        ] {
            assert_eq!(asked(more).err(), Some(refused(why)));
        }
    }

    #[test]
    fn a_source_is_met_by_its_own_names_alone() {
        let source = |context: Option<&str>, reference: Option<&str>| Source {
            context: context.map(str::to_owned),
            reference: reference.map(str::to_owned),
        };
        let found = [&json!("checkout"), &json!("chk_1")];
        assert!(source(Some("checkout"), Some("chk_1")).is_met_by(found));
        assert!(source(None, None).is_met_by(found));
        assert!(!source(Some("checkout"), Some("chk_2")).is_met_by(found));
        assert!(!source(Some("order"), Some("chk_1")).is_met_by(found));
        assert!(!source(None, Some("chk_1")).is_met_by(found));
    }
}
