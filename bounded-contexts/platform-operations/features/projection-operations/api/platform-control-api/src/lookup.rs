//! What a reference that a person quotes to support is of. `support-reference-lookup`, with the lookups
//! of Ordering, Fulfillment, Settlement and Checkout and `contracts/primitives/support-reference.ts`.

use chase_sets_api_mounts::{
    Answer, Failed, Hosted, coerce,
    rows::{self, Bind, unread},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

/// A thing with a reference and an id of its own, and the page that is read of it.
#[derive(Debug, PartialEq)]
struct Kind {
    /// What its reference begins with, and in lower case its id.
    prefix: &'static str,
    context: &'static str,
    entity: &'static str,
    name: &'static str,
    table: &'static str,
    id: &'static str,
}

const KINDS: [Kind; 5] = [
    Kind {
        prefix: "ORD",
        context: "ordering",
        entity: "order",
        name: "Order",
        table: "ordering_order_pages",
        id: "order_id",
    },
    Kind {
        prefix: "SHP",
        context: "fulfillment",
        entity: "shipment",
        name: "Shipment",
        table: "fulfillment_shipment_pages",
        id: "shipment_id",
    },
    Kind {
        prefix: "PYO",
        context: "settlement",
        entity: "payout",
        name: "Payout",
        table: "settlement_payout_pages",
        id: "payout_id",
    },
    Kind {
        prefix: "SUP",
        context: "platform-operations",
        entity: "support-case",
        name: "Support case",
        table: "support_request_pages",
        id: "support_request_id",
    },
    Kind {
        prefix: "WAD",
        context: "settlement",
        entity: "wallet-adjustment",
        name: "Wallet adjustment",
        table: "settlement_wallet_adjustment_pages",
        id: "adjustment_id",
    },
];

/// Those of Checkout: a confirmed Sell List, and a purchase or one seller's part of it.
const SELL_LIST: &str = "CS-SL-";
const PURCHASE: &str = "CSG-";

const PURCHASES: &str = "SELECT order_ids, submitted_offer_id FROM checkout_session_pages \
    WHERE split_group_handoff ->> 'supportReference' = $1 \
      OR split_group_handoff @> jsonb_build_object( \
        'groups', jsonb_build_array(jsonb_build_object('supportReference', $1::text))) \
    ORDER BY updated_at DESC LIMIT 1";

const CONFIRMATIONS: &str = "SELECT handoff_summary FROM checkout_sell_list_confirmation_pages \
    WHERE confirmation_id = ANY($1::text[]) ORDER BY confirmed_at DESC LIMIT 1";

/// `parseSupportReference`
#[derive(Debug, PartialEq)]
enum Asked {
    Id(&'static Kind, String),
    Reference(&'static Kind, String),
    Checkout(String),
}

impl Asked {
    fn of(given: &str) -> Option<Self> {
        if let Some((kind, rest)) = with_id(given) {
            let rest = js::trim(rest);
            let id = || {
                format!(
                    "{}_{}",
                    kind.prefix.to_ascii_lowercase(),
                    rest.to_uppercase()
                )
            };
            return (!rest.is_empty()).then(|| Self::Id(kind, id()));
        }
        let given = given.to_uppercase().replace('-', "");
        for prefix in [SELL_LIST, PURCHASE] {
            if let Some(rest) = given.strip_prefix(&prefix.replace('-', "")) {
                return (!rest.is_empty()).then(|| Self::Checkout(format!("{prefix}{rest}")));
            }
        }
        let kind = KINDS.iter().find(|kind| given.starts_with(kind.prefix))?;
        let rest = &given[kind.prefix.len()..];
        (!rest.is_empty()).then(|| Self::Reference(kind, format!("{}-{rest}", kind.prefix)))
    }
}

/// `TYPED_ID_INPUT_PATTERN`
fn with_id(given: &str) -> Option<(&'static Kind, &str)> {
    let (prefix, rest) = given.split_once('_')?;
    let kind = KINDS
        .iter()
        .find(|kind| kind.prefix.eq_ignore_ascii_case(prefix))?;
    let is_line = !rest.is_empty() && !rest.contains(['\n', '\r', '\u{2028}', '\u{2029}']);
    is_line.then_some((kind, rest))
}

/// The databases it is looked for in.
pub struct Lookup {
    support: Pool,
    ordering: Pool,
    fulfillment: Pool,
    settlement: Pool,
    checkout: Pool,
}

impl Lookup {
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            support: hosted.database("platform-operations"),
            ordering: hosted.database("ordering"),
            fulfillment: hosted.database("fulfillment"),
            settlement: hosted.database("settlement"),
            checkout: hosted.database("checkout"),
        }
    }

    /// `GET /support-reference-lookup/{reference}`
    pub async fn find(&self, given: &str) -> Result<Answer, Failed> {
        let given = js::trim(given);
        if given.is_empty() {
            return Ok(Answer::error(
                StatusCode::BAD_REQUEST,
                "invalid_support_reference",
                "Enter an order, shipment, payout, or checkout reference.",
            ));
        }
        let found = match Asked::of(given) {
            None => None,
            Some(Asked::Id(kind, id)) => self.page(kind, kind.id, &id).await?,
            Some(Asked::Reference(kind, reference)) => {
                self.page(kind, "display_reference", &reference).await?
            }
            Some(Asked::Checkout(reference)) => match self.purchase(&reference).await? {
                None => self.sell_list(&reference).await?,
                found => found,
            },
        };
        Ok(match found {
            Some(found) => Answer::ok(json!({ "result": found })),
            None => Answer::error(
                StatusCode::NOT_FOUND,
                "support_reference_not_found",
                "No record was found for that reference.",
            ),
        })
    }

    async fn page(&self, kind: &Kind, by: &str, value: &str) -> Result<Option<Value>, Failed> {
        let db = match kind.context {
            "ordering" => &self.ordering,
            "fulfillment" => &self.fulfillment,
            "settlement" => &self.settlement,
            _ => &self.support,
        };
        let sql = format!(
            "SELECT {} AS id, display_reference AS reference, status FROM {} WHERE {by} = $1",
            kind.id, kind.table
        );
        let row = rows::all(db, &sql, &[Bind::Text(value)]).await?;
        row.first().map(|row| paged(kind, row)).transpose()
    }

    async fn purchase(&self, reference: &str) -> Result<Option<Value>, Failed> {
        let rows = rows::all(&self.checkout, PURCHASES, &[Bind::Text(reference)]).await?;
        Ok(rows.first().map(|row| {
            let state = if is_bought(row) {
                "committed"
            } else {
                "pending"
            };
            of_checkout("buy-checkout-session", "Checkout session", reference, state)
        }))
    }

    async fn sell_list(&self, reference: &str) -> Result<Option<Value>, Failed> {
        let Some(part) = confirmation(reference) else {
            return Ok(None);
        };
        let ids = confirmed(part);
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        let rows = rows::all(&self.checkout, CONFIRMATIONS, &[Bind::Texts(&ids)]).await?;
        Ok(rows.first().map(|row| {
            let state = handed_off(&row["handoff_summary"]);
            let reference = format!("{SELL_LIST}{part}");
            of_checkout(
                "sell-list-confirmation",
                "Sell list confirmation",
                &reference,
                state,
            )
        }))
    }
}

fn paged(kind: &Kind, row: &Map<String, Value>) -> Result<Value, Failed> {
    let id = row["id"].as_str().ok_or_else(unread)?;
    let reference = row["reference"].as_str().filter(|text| !text.is_empty());
    let href = (kind.entity == "support-case")
        .then(|| format!("/support/requests/{}", coerce::encode_uri_component(id)));
    Ok(json!({
        "contextName": kind.context,
        "entityType": kind.entity,
        "displayReference": reference,
        "status": row["status"],
        "summary": format!("{} {}", kind.name, reference.unwrap_or(id)),
        "adminHref": href,
    }))
}

fn of_checkout(entity: &str, name: &str, reference: &str, state: &str) -> Value {
    json!({
        "contextName": "checkout",
        "entityType": entity,
        "displayReference": reference,
        "status": state,
        "summary": format!("{name} {reference}"),
        "adminHref": null,
    })
}

/// Whether orders were made of it, or an offer.
fn is_bought(row: &Map<String, Value>) -> bool {
    let says = |value: &Value| {
        value
            .as_str()
            .is_some_and(|text| !js::trim(text).is_empty())
    };
    let mut orders = row["order_ids"].as_array().into_iter().flatten();
    orders.any(says) || says(&row["submitted_offer_id"])
}

/// The ids it may be of. It is shown in capitals, and its id is written small throughout, or with a ULID at its
/// end in capitals.
fn confirmed(part: &str) -> Vec<String> {
    let mut ids = vec![format!("slc_{}", part.to_ascii_lowercase())];
    let cut = part.len().checked_sub(26).map(|at| part.split_at(at));
    if let Some((kind, ulid)) = cut {
        let is_digit = |byte: u8| byte.is_ascii_digit() || byte.is_ascii_uppercase();
        let is_ulid = matches!(ulid.as_bytes()[0], b'0'..=b'7')
            && ulid
                .bytes()
                .all(|byte| is_digit(byte) && !b"ILOU".contains(&byte));
        if is_ulid && (kind.is_empty() || kind.ends_with('_')) {
            ids.push(format!("slc_{}{ulid}", kind.to_ascii_lowercase()));
        }
    }
    ids
}

/// `confirmationIdsFromSellListSupportReference`, without what its ids begin with.
fn confirmation(reference: &str) -> Option<&str> {
    let part = js::trim(reference.strip_prefix(SELL_LIST)?);
    let is_known = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
    ((1..=80).contains(&part.len()) && part.bytes().all(is_known)).then_some(part)
}

/// `sellListState`
fn handed_off(summary: &Value) -> &'static str {
    const EFFECTS: [&str; 6] = [
        "sale",
        "label",
        "payout",
        "settlement",
        "notification",
        "accountHistory",
    ];
    let effect = |name: &str| &summary["sideEffects"][name];
    let is_some = |name: &str| {
        let count = summary[name].as_f64();
        count.is_some_and(|count| count > 0.0 && count.fract() == 0.0)
    };
    let mut lines = summary["lineOutcomes"].as_array().into_iter().flatten();
    if EFFECTS.iter().any(|name| effect(name) == "failed") {
        "failed"
    } else if is_some("acceptedOfferCount")
        || is_some("publishedListingCount")
        || effect("sale") == "handoff-recorded"
    {
        "committed"
    } else if is_some("skippedLineCount") || lines.any(|line| line.is_object() || line.is_array()) {
        "no-side-effect"
    } else {
        "pending"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reference(prefix: &str, reference: &str) -> Option<Asked> {
        let kind = KINDS.iter().find(|kind| kind.prefix == prefix)?;
        Some(Asked::Reference(kind, reference.into()))
    }

    fn id(prefix: &str, id: &str) -> Option<Asked> {
        let kind = KINDS.iter().find(|kind| kind.prefix == prefix)?;
        Some(Asked::Id(kind, id.into()))
    }

    fn checkout(reference: &str) -> Option<Asked> {
        Some(Asked::Checkout(reference.into()))
    }

    #[test]
    fn a_reference_is_read_as_people_type_it() {
        for kind in &KINDS {
            let whole = format!("{}-A1B2C3D4", kind.prefix);
            let expected = reference(kind.prefix, &whole);
            assert_eq!(Asked::of(&whole), expected);
            assert_eq!(Asked::of(&whole.to_lowercase()), expected);
            assert_eq!(Asked::of(&whole.replace('-', "")), expected);
        }
        assert_eq!(Asked::of("ord-a1-b2"), reference("ORD", "ORD-A1B2"));
        assert_eq!(Asked::of("ord a1"), reference("ORD", "ORD- A1"));
        assert_eq!(Asked::of("ord_"), reference("ORD", "ORD-_"));
        for (given, read) in [
            ("CSG-CARDVAULT", "CSG-CARDVAULT"),
            ("csgcardvault", "CSG-CARDVAULT"),
            ("cssla1b2c3d4", "CS-SL-A1B2C3D4"),
            ("CS-SL-A1B2C3D4", "CS-SL-A1B2C3D4"),
        ] {
            assert_eq!(Asked::of(given), checkout(read), "{given}");
        }
    }

    #[test]
    fn an_id_keeps_its_prefix_small_and_the_rest_large() {
        for kind in &KINDS {
            let small = format!("{}_01jz6dkp7s", kind.prefix.to_lowercase());
            let read = format!("{}_01JZ6DKP7S", kind.prefix.to_lowercase());
            assert_eq!(Asked::of(&small), id(kind.prefix, &read));
            assert_eq!(Asked::of(&small.to_uppercase()), id(kind.prefix, &read));
        }
        assert_eq!(Asked::of("ord_ a_b"), id("ORD", "ord_A_B"));
    }

    #[test]
    fn anything_else_is_of_nothing() {
        for given in [
            "",
            "not-a-reference",
            "ORD-",
            "CSG-",
            "CS-SL-",
            "acc_01JZ6DKP7S",
        ] {
            assert_eq!(Asked::of(given), None, "{given}");
        }
    }

    #[test]
    fn a_page_is_told_with_its_reference_or_its_id() {
        let row = |value: Value| value.as_object().unwrap().clone();
        let kind = |prefix| KINDS.iter().find(|kind| kind.prefix == prefix).unwrap();
        let order = row(json!({"id": "ord_1", "reference": "ORD-1", "status": "paid"}));
        assert_eq!(
            paged(kind("ORD"), &order).unwrap(),
            json!({
                "contextName": "ordering",
                "entityType": "order",
                "displayReference": "ORD-1",
                "status": "paid",
                "summary": "Order ORD-1",
                "adminHref": null,
            })
        );
        let case = row(json!({"id": "sup_a/b", "reference": null, "status": "open"}));
        let told = paged(kind("SUP"), &case).unwrap();
        assert_eq!(told["displayReference"], Value::Null);
        assert_eq!(told["summary"], "Support case sup_a/b");
        assert_eq!(told["adminHref"], "/support/requests/sup_a%2Fb");
        assert!(paged(kind("SUP"), &row(json!({"id": null, "reference": null}))).is_err());
    }

    #[test]
    fn a_purchase_is_made_with_an_order_or_an_offer() {
        for (orders, offer, is) in [
            (json!([]), json!(null), false),
            (json!(null), json!(null), false),
            (json!([" ", 7]), json!(" "), false),
            (json!(["", "ord_1"]), json!(null), true),
            (json!([]), json!("ofr_1"), true),
        ] {
            let row = json!({"order_ids": orders, "submitted_offer_id": offer});
            assert_eq!(is_bought(row.as_object().unwrap()), is, "{row}");
        }
    }

    #[test]
    fn a_confirmation_has_letters_digits_and_lines_below() {
        assert_eq!(confirmation("CS-SL-A1_B2"), Some("A1_B2"));
        assert_eq!(confirmation("CS-SL- A1 "), Some("A1"));
        let longest = "A".repeat(80);
        assert_eq!(
            confirmation(&format!("CS-SL-{longest}")),
            Some(longest.as_str())
        );
        for given in ["CSG-A1", "CS-SL- ", "CS-SL-A1.B", "CS-SL-\u{c9}"] {
            assert_eq!(confirmation(given), None, "{given}");
        }
        assert_eq!(confirmation(&format!("CS-SL-{longest}A")), None);
    }

    #[test]
    fn a_ulid_at_the_end_may_be_in_capitals() {
        let ulid = "01JZ6DKP7S7Z4AZ5N5E6K7M8N9";
        let small = ulid.to_lowercase();
        let both = |kind: &str| vec![format!("slc_{kind}{small}"), format!("slc_{kind}{ulid}")];
        assert_eq!(confirmed(ulid), both(""));
        assert_eq!(confirmed(&format!("CHK_{ulid}")), both("chk_"));
        assert_eq!(confirmed("CHK_SELL_1"), ["slc_chk_sell_1"]);
        for part in [
            format!("CHK{ulid}"),
            format!("8{}", &ulid[1..]),
            format!("{}U", &ulid[..25]),
            format!("{}_", &ulid[..25]),
        ] {
            assert_eq!(confirmed(&part).len(), 1, "{part}");
        }
    }

    #[test]
    fn a_sell_list_is_what_became_of_it() {
        for (summary, state) in [
            (json!(null), "pending"),
            (json!({}), "pending"),
            (
                json!({"acceptedOfferCount": 0, "lineOutcomes": [null, 1]}),
                "pending",
            ),
            (json!({"acceptedOfferCount": 1.5}), "pending"),
            (json!({"acceptedOfferCount": "1"}), "pending"),
            (json!({"acceptedOfferCount": 2}), "committed"),
            (
                json!({"publishedListingCount": 1, "skippedLineCount": 1}),
                "committed",
            ),
            (
                json!({"sideEffects": {"sale": "handoff-recorded"}}),
                "committed",
            ),
            (json!({"skippedLineCount": 1}), "no-side-effect"),
            (json!({"lineOutcomes": [{}]}), "no-side-effect"),
            (
                json!({"acceptedOfferCount": 2, "sideEffects": {"label": "failed"}}),
                "failed",
            ),
        ] {
            assert_eq!(handed_off(&summary), state, "{summary}");
        }
    }
}
