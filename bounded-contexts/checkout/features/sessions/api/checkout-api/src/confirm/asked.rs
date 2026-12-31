//! What a buyer confirms: the body of `confirm`, read as the TypeScript reads it, and the hashes by which a
//! session knows it again (`confirmation-binding.ts`).

use crate::{
    Row,
    attempts::digest,
    cart_attempt::canonical,
    session_preview,
    session_state::{ORDER_HASH, PAYMENT_HASH, State, Stop, says},
};
use chase_sets_api_mounts::{Failed, coerce};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

/// Nobody can pay with these yet: `unsupportedCustomerEconomicsInputKeys`.
pub(crate) const DISCOUNTS: [&str; 12] = [
    "promoCode",
    "promo_code",
    "promotionCode",
    "promotion_code",
    "couponCode",
    "coupon_code",
    "discountCode",
    "discount_code",
    "giftCardCode",
    "gift_card_code",
    "storeCreditCode",
    "store_credit_code",
];
/// What of an address counts, and not where it is kept or whether it was checked.
pub(crate) const ADDRESS: [&str; 10] = [
    "name",
    "company",
    "line1",
    "line2",
    "city",
    "state",
    "postalCode",
    "country",
    "phone",
    "email",
];
const METHODS: [&str; 3] = ["card", "bank-account", "platform-credit"];
const FEE_POLICY: &str = "marketplace-checkout-fee-v1";
pub(crate) const ORDER_SCHEMA: &str = "checkout-confirmation-order/v1";
pub(crate) const PAYMENT_SCHEMA: &str = "checkout-confirmation-payment/v1";

#[derive(Debug)]
pub struct Asked<'a> {
    address: Option<Value>,
    pub revision: Option<&'a str>,
    /// The buyer takes what has changed since.
    pub is_acknowledged: bool,
    pub method: &'static str,
    /// A saved way to pay.
    pub instrument: Option<String>,
    /// How much to take from a balance.
    pub credit: Option<String>,
    pub fingerprint: Option<&'a str>,
    /// Asked to keep the card, whether or not that can be done.
    pub wants_saving: bool,
    pub saves: bool,
    /// Chosen with the confirmation: how it is sent, and whether the cards are checked.
    pub shipping: Option<&'a str>,
    pub check: Option<&'a Value>,
    pub token: Option<&'a Value>,
}

impl<'a> Asked<'a> {
    /// It fails for what cannot be made a text, of which its sender is told nothing. An address with a name that is
    /// none is refused.
    pub fn of(body: &'a Value, is_guest: bool) -> Result<Self, Stop> {
        let part = |name: &str| body.get(name).filter(|part| !part.is_null());
        let text = |name: &str| body.get(name).and_then(Value::as_str);
        let is = |name: &str| body.get(name) == Some(&Value::Bool(true));
        let trimmed = |name: &str| {
            let said = part(name).map(|said| coerce::string(said).ok_or_else(unread));
            let said = said.transpose()?;
            let said = said
                .as_deref()
                .map(js::trim)
                .filter(|said| !said.is_empty());
            Ok::<_, Failed>(said.map(str::to_owned))
        };
        let address = part("shippingAddress").map(session_preview::address);
        let address = address.transpose()?;
        let method = text("paymentMethodCategory");
        let method = METHODS.into_iter().find(|known| method == Some(known));
        let instrument = trimmed("savedCheckoutInstrumentId")?;
        let wants_saving = is("savePaymentMethodForFuture");
        Ok(Self {
            address,
            revision: text("fulfillmentPreviewRevision"),
            is_acknowledged: is("acknowledgedMaterialChanges"),
            method: method.unwrap_or(METHODS[0]),
            saves: wants_saving && !is_guest && instrument.is_none(),
            instrument,
            credit: trimmed("requestedBalanceCreditAmount")?,
            fingerprint: text("marketplaceCheckoutFeeQuoteFingerprint"),
            wants_saving,
            shipping: text("shippingOption"),
            check: part("authenticityCheckOptIn").filter(|it| it.is_object() || it.is_array()),
            token: part("confirmationTokenId"),
        })
    }

    /// `selectedPaymentMethodMatchesQuote`: a quote for another way to pay is none for this one.
    pub fn is_quoted(&self) -> bool {
        let mut parts = self.fingerprint.unwrap_or_default().split('|');
        if parts.next() != Some(FEE_POLICY) {
            return true;
        }
        let quoted = parts.next().filter(|quoted| METHODS.contains(quoted));
        quoted.is_none_or(|quoted| quoted == self.method)
    }

    /// `checkoutConfirmationBinding`, of what orders are made from, with what the session says of the check.
    pub fn order_hash(&self, session: &Row) -> String {
        let content = |address: &Value| {
            let parts = ADDRESS.map(|name| (name.to_owned(), address[name].clone()));
            Value::from(Map::from_iter(parts))
        };
        let check = session.get("authenticity_check_opt_in");
        let check = check.filter(|check| says(check.get("selected")));
        let check = check.map(|check| {
            let mut chosen = json!({ "selected": true });
            if let Some(quote) = check.get("quoteFingerprint") {
                chosen["quoteFingerprint"] = quote.clone();
            }
            chosen
        });
        hashed(
            ORDER_SCHEMA,
            &json!({
                "shippingAddress": self.address.as_ref().map(content),
                "fulfillmentPreviewRevision": self.revision,
                "acknowledgedMaterialChanges": self.is_acknowledged,
                "authenticityCheckOptIn": check,
            }),
        )
    }

    /// The same of what a payment is made from.
    pub fn payment_hash(&self) -> String {
        hashed(
            PAYMENT_SCHEMA,
            &json!({
                "paymentMethodCategory": self.method,
                "savedCheckoutInstrumentId": self.instrument,
                "requestedBalanceCreditAmount": self.credit,
                "marketplaceCheckoutFeeQuoteFingerprint": self.fingerprint,
                "savePaymentMethodForFuture": self.saves,
            }),
        )
    }

    /// `changedCheckoutConfirmationBinding`: whether this is another confirmation than the one the session's
    /// orders or its payment came from. A session from before the hashes were kept says nothing of it.
    pub fn is_another(&self, session: &Row, state: &State) -> bool {
        let kept = |name: &str| {
            let hash = state.get(name).and_then(Value::as_str);
            hash.filter(|hash| !hash.is_empty())
        };
        let orders = session.get("order_ids").and_then(Value::as_array);
        let is_ordered = orders.is_some_and(|orders| !orders.is_empty());
        let is_other = |name: &str, hash: String| kept(name).is_some_and(|kept| kept != hash);
        (is_ordered && is_other(ORDER_HASH, self.order_hash(session)))
            || (says(session.get("payment_id")) && is_other(PAYMENT_HASH, self.payment_hash()))
    }
}

/// `findUnsupportedCustomerEconomicsInput`
pub fn names_a_discount(body: &Value) -> bool {
    DISCOUNTS.iter().any(|name| match body.get(name) {
        None | Some(Value::Null | Value::Bool(false)) => false,
        Some(Value::String(text)) => !js::trim(text).is_empty(),
        Some(Value::Array(list)) => !list.is_empty(),
        Some(Value::Object(fields)) => !fields.is_empty(),
        Some(_) => true,
    })
}

/// `isPaymentConfirmationTokenId`
pub fn is_token(token: &Value) -> bool {
    let token = token
        .as_str()
        .and_then(|token| token.strip_prefix("ctoken_"));
    token.is_some_and(|token| {
        let is_part = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
        (1..=200).contains(&token.len()) && token.bytes().all(is_part)
    })
}

fn hashed(schema: &str, value: &Value) -> String {
    let mut text = String::new();
    canonical(value, None, &mut text);
    digest(&[schema, &text])
}

fn unread() -> Failed {
    Failed("a part of a confirmation cannot be read".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_change::INVALID;

    #[test]
    fn a_confirmation_is_read_as_javascript_reads_it() {
        let body = json!({
            "paymentMethodCategory": "cash", "savedCheckoutInstrumentId": " ", "requestedBalanceCreditAmount": 5,
            "savePaymentMethodForFuture": true, "acknowledgedMaterialChanges": "true", "shippingOption": 1,
            "authenticityCheckOptIn": "yes", "confirmationTokenId": null, "marketplaceCheckoutFeeQuoteFingerprint": "",
        });
        let asked = Asked::of(&body, false).unwrap();
        assert_eq!((asked.method, &asked.instrument), ("card", &None));
        assert_eq!(asked.credit.as_deref(), Some("5"));
        assert!(asked.saves && !asked.is_acknowledged && asked.is_quoted());
        assert_eq!(
            (asked.shipping, asked.check, asked.token),
            (None, None, None)
        );
        assert!(!Asked::of(&body, true).unwrap().saves);
        let saved =
            json!({ "savedCheckoutInstrumentId": "pmi_1", "savePaymentMethodForFuture": true });
        let saved = Asked::of(&saved, false).unwrap();
        assert!(saved.wants_saving && !saved.saves);
        assert!(Asked::of(&json!([1]), false).is_ok());
        let odd = json!({ "shippingAddress": { "shippingAddressId": "acc_1" } });
        let told = Stop::refused(INVALID, session_preview::NO_ADDRESS_ID);
        assert_eq!(Asked::of(&odd, false).unwrap_err(), told);
        let odd = json!({ "requestedBalanceCreditAmount": { "toString": 1 } });
        let told = Asked::of(&odd, false);
        assert!(matches!(told, Err(Stop::Failed(_))));
    }

    #[test]
    fn a_quote_is_for_the_way_it_was_asked_for() {
        for (fingerprint, method, is_quoted) in [
            ("marketplace-checkout-fee-v1|card|1", "card", true),
            ("marketplace-checkout-fee-v1|bank-account|1", "card", false),
            (
                "marketplace-checkout-fee-v1|bank-account|1",
                "bank-account",
                true,
            ),
            ("marketplace-checkout-fee-v1|cash|1", "card", true),
            ("marketplace-checkout-fee-v2|bank-account", "card", true),
            ("marketplace-checkout-fee-v1", "card", true),
        ] {
            let body = json!({ "paymentMethodCategory": method, "marketplaceCheckoutFeeQuoteFingerprint": fingerprint });
            assert_eq!(
                Asked::of(&body, false).unwrap().is_quoted(),
                is_quoted,
                "{fingerprint}"
            );
        }
    }

    #[test]
    fn a_discount_is_named_by_anything_that_says_something() {
        for (said, is_named) in [
            (json!(null), false),
            (json!(false), false),
            (json!(" "), false),
            (json!([]), false),
            (json!({}), false),
            (json!(0), true),
            (json!(true), true),
            (json!("A"), true),
            (json!([0]), true),
        ] {
            assert_eq!(
                names_a_discount(&json!({ "gift_card_code": said })),
                is_named,
                "{said}"
            );
        }
        assert!(
            !names_a_discount(&json!({ "code": "A" })) && !names_a_discount(&json!("promoCode"))
        );
    }

    #[test]
    fn a_token_is_one_of_stripe_s() {
        let long = |length: usize| json!(format!("ctoken_{}", "a".repeat(length)));
        for (token, is_one) in [
            (json!("ctoken_1Ab_"), true),
            (json!("ctoken_"), false),
            (json!("ctoken_a-b"), false),
            (json!("pm_1"), false),
            (json!(1), false),
            (long(200), true),
            (long(201), false),
        ] {
            assert_eq!(is_token(&token), is_one, "{token}");
        }
    }

    /// The texts are the ones `canonicalJson` makes of the same confirmation.
    #[test]
    fn a_session_knows_what_it_was_confirmed_with() {
        let body = json!({
            "shippingAddress": { "shippingAddressId": "adr_1", "name": "Ada", "line1": "1 Main St", "city": "Bend",
                "state": "OR", "postalCode": "97701" },
            "fulfillmentPreviewRevision": "rev_1", "marketplaceCheckoutFeeQuoteFingerprint": "q",
        });
        let asked = Asked::of(&body, false).unwrap();
        let row = |more: Value| more.as_object().unwrap().clone();
        let checked = row(
            json!({ "authenticity_check_opt_in": { "selected": true, "quoteFingerprint": "f" } }),
        );
        let order = concat!(
            r#"{"acknowledgedMaterialChanges":false,"authenticityCheckOptIn":{"quoteFingerprint":"f","selected":true},"#,
            r#""fulfillmentPreviewRevision":"rev_1","shippingAddress":{"city":"Bend","company":null,"country":"US","#,
            r#""email":null,"line1":"1 Main St","line2":null,"name":"Ada","phone":null,"postalCode":"97701","state":"OR"}}"#
        );
        assert_eq!(asked.order_hash(&checked), digest(&[ORDER_SCHEMA, order]));
        let payment = concat!(
            r#"{"marketplaceCheckoutFeeQuoteFingerprint":"q","paymentMethodCategory":"card","#,
            r#""requestedBalanceCreditAmount":null,"savePaymentMethodForFuture":false,"savedCheckoutInstrumentId":null}"#
        );
        assert_eq!(asked.payment_hash(), digest(&[PAYMENT_SCHEMA, payment]));

        let ordered = |hash: Option<&str>| {
            let mut data = json!({ "orderIds": ["ord_1"] });
            if let Some(hash) = hash {
                data["orderHash"] = hash.into();
            }
            crate::session_change::tests::session("buy-now", &[("orders-created", data)])
        };
        let session = row(json!({ "order_ids": ["ord_1"], "payment_id": null }));
        let same = asked.order_hash(&session);
        for (hash, is_another) in [
            (None, false),
            (Some(same.as_str()), false),
            (Some("other"), true),
        ] {
            assert_eq!(
                asked.is_another(&session, &ordered(hash)),
                is_another,
                "{hash:?}"
            );
        }
        let paid = row(json!({ "order_ids": ["ord_1"], "payment_id": "pay_1" }));
        let mut state = ordered(None);
        let started = json!({ "paymentId": "pay_1", "paymentHash": "other" });
        state
            .take(
                "checkout.session.payment-started",
                started.as_object().unwrap(),
            )
            .unwrap();
        assert!(asked.is_another(&paid, &state) && !asked.is_another(&session, &state));
    }
}
