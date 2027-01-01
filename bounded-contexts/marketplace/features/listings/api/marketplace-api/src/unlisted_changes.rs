//! What a seller does with the stock that is not on sale: has it priced, sets prices of its own and puts it
//! on sale at them. The changes of `route.ts` and `runtime.ts` of the unlisted stock.
//!
//! None stores an event. Each changes the seller's one review, and the worker prices and lists after it.

use crate::{
    SAFE,
    changes::{Maker, sent},
    unlisted,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Context, Pool};
use chase_sets_marketplace_inventory_supply_runner::policy::cents;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

/// `UNLISTED_STOCK_PRICES_MAX`
const MOST: usize = 100;

/// A review that is priced or listed at the moment carries on.
const START: &str = "INSERT INTO marketplace_unlisted_stock_reviews AS review \
    (account_id, pricing_id, revision, status) \
    VALUES ($1, gen_random_uuid()::text, 1, 'pricing') \
    ON CONFLICT (account_id) DO UPDATE SET pricing_id = EXCLUDED.pricing_id, \
    revision = review.revision + 1, status = 'pricing', after_item_id = '', priced_at = NULL, \
    confirmed_revision = NULL, event_context = NULL, available_at = now(), updated_at = now() \
    WHERE review.status IN ('ready', 'completed')";

/// All the prices or none, on the review as the seller saw it.
const PRICE: &str = "WITH price AS ( \
    SELECT * FROM jsonb_to_recordset($3::jsonb) AS price(inventory_item_id text, price_amount numeric) \
    ), review AS ( \
    UPDATE marketplace_unlisted_stock_reviews AS review \
    SET revision = revision + 1, updated_at = now() \
    WHERE account_id = $1 AND revision = $2 AND status = 'ready' \
    AND NOT EXISTS ( \
    SELECT 1 FROM price \
    WHERE NOT EXISTS ( \
    SELECT 1 FROM marketplace_unlisted_stock_review_items AS item \
    WHERE item.account_id = review.account_id AND item.pricing_id = review.pricing_id \
    AND item.inventory_item_id = price.inventory_item_id)) \
    RETURNING account_id, pricing_id \
    ), changed AS ( \
    UPDATE marketplace_unlisted_stock_review_items AS item \
    SET price_amount = price.price_amount, price_basis = 'seller', \
    price_currency_code = COALESCE(item.price_currency_code, 'USD'), \
    reason = CASE WHEN item.blocked THEN item.reason END, updated_at = now() \
    FROM review, price \
    WHERE item.account_id = review.account_id AND item.pricing_id = review.pricing_id \
    AND item.inventory_item_id = price.inventory_item_id) \
    SELECT 1 AS done FROM review";

const CONFIRM: &str = "UPDATE marketplace_unlisted_stock_reviews AS review \
    SET status = 'listing', confirmed_revision = revision, revision = revision + 1, \
    event_context = $3::jsonb, available_at = now(), updated_at = now() \
    WHERE account_id = $1 AND revision = $2 AND status = 'ready' \
    AND priced_at > now() - interval '24 hours' \
    AND EXISTS ( \
    SELECT 1 FROM marketplace_unlisted_stock_review_items AS item \
    WHERE item.account_id = review.account_id AND item.pricing_id = review.pricing_id \
    AND item.outcome IS NULL AND NOT item.blocked AND item.price_amount IS NOT NULL) \
    RETURNING 1 AS done";

const CONFIRMED: &str = "SELECT 1 AS done FROM marketplace_unlisted_stock_reviews \
    WHERE account_id = $1 AND confirmed_revision = $2";

/// What a route does.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Step {
    Start,
    Price,
    Confirm,
}

/// What its caller asks for. A review is changed at the revision its seller saw.
#[derive(Debug, PartialEq)]
enum Asked {
    Start,
    /// The prices as the statement takes them.
    Price(i64, Value),
    Confirm(i64),
}

/// `UnlistedStockError`, and the body that cannot be read.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Refused {
    Unread,
    Count,
    Amount,
    Strange,
    Changed,
    Expired,
    Nothing,
}

impl Refused {
    /// Its code and words.
    pub const fn says(self) -> (&'static str, &'static str) {
        const INVALID: &str = "invalid-request";
        match self {
            Self::Unread => (INVALID, INVALID),
            Self::Count => (INVALID, "Send 1 to 100 prices, one for each item."),
            Self::Amount => (
                INVALID,
                "A price must be an amount above zero, such as 4.99.",
            ),
            Self::Strange => (INVALID, "Some of these items are not in this review."),
            Self::Changed => (
                "review-changed",
                "This review changed since it was read. Read it again first.",
            ),
            Self::Expired => (
                "prices-expired",
                "These prices are more than a day old. Check them again first.",
            ),
            Self::Nothing => ("nothing-ready", "Nothing in this review has a price yet."),
        }
    }

    fn told(self) -> Answer {
        let status = match self {
            Self::Unread | Self::Count | Self::Amount | Self::Strange => StatusCode::BAD_REQUEST,
            Self::Changed | Self::Expired | Self::Nothing => StatusCode::CONFLICT,
        };
        let (code, words) = self.says();
        Answer::error(status, code, words)
    }
}

pub async fn change(db: &Pool, maker: &Maker, step: Step, body: Body) -> Result<Answer, Failed> {
    let body = match sent(body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(refused) => return Ok(refused),
    };
    let made = made(db, maker, step, &body).await?;
    Ok(made.map_or_else(Refused::told, Answer::ok))
}

/// The same for a body that was read: the review as it is then.
pub async fn made(
    db: &Pool,
    maker: &Maker,
    step: Step,
    body: &Value,
) -> Result<Result<Value, Refused>, Failed> {
    let asked = match Asked::read(step, body) {
        Ok(asked) => asked,
        Err(refused) => return Ok(Err(refused)),
    };
    let account = maker.account();
    let is_done = match &asked {
        Asked::Start => {
            rows::all(db, START, &[Bind::Text(account)]).await?;
            true
        }
        Asked::Price(revision, prices) => does(db, PRICE, account, *revision, Some(prices)).await?,
        Asked::Confirm(revision) => {
            does(db, CONFIRM, account, *revision, Some(&kept(&maker.context))).await?
        }
    };
    let summary = unlisted::read(db, account).await?;
    if is_done {
        return Ok(Ok(summary));
    }
    if let Asked::Confirm(revision) = &asked
        && does(db, CONFIRMED, account, *revision, None).await?
    {
        return Ok(Ok(summary));
    }
    Ok(Err(asked.refused(&summary["review"])))
}

/// Whether the statement found a review at this revision.
async fn does(
    db: &Pool,
    sql: &str,
    account: &str,
    revision: i64,
    more: Option<&Value>,
) -> Result<bool, Failed> {
    let more = more.map(js::stringify);
    let mut binds = vec![Bind::Text(account), Bind::Whole(revision)];
    binds.extend(more.as_deref().map(Bind::Text));
    Ok(!rows::all(db, sql, &binds).await?.is_empty())
}

impl Asked {
    fn read(step: Step, body: &Value) -> Result<Self, Refused> {
        match step {
            Step::Start => exactly(body, &[]).map(|_| Self::Start),
            Step::Price => {
                let body = exactly(body, &["revision", "prices"])?;
                let revision = revision(body)?;
                Ok(Self::Price(revision, prices(&body["prices"])?))
            }
            Step::Confirm => Ok(Self::Confirm(revision(exactly(body, &["revision"])?)?)),
        }
    }

    /// Why nothing was changed, from the review as it is now.
    fn refused(&self, review: &Value) -> Refused {
        let (seen, otherwise) = match self {
            Self::Start => return Refused::Changed,
            Self::Price(seen, _) => (*seen, Refused::Strange),
            Self::Confirm(seen) if review["pricesExpired"] == true => (*seen, Refused::Expired),
            Self::Confirm(seen) => (*seen, Refused::Nothing),
        };
        let is_as_seen = review["revision"] == seen && review["status"] == "ready";
        if is_as_seen {
            otherwise
        } else {
            Refused::Changed
        }
    }
}

/// An object with these fields and no other.
fn exactly<'a>(value: &'a Value, fields: &[&str]) -> Result<&'a Map<String, Value>, Refused> {
    let object = value.as_object().filter(|object| {
        object.len() == fields.len() && fields.iter().all(|field| object.contains_key(*field))
    });
    object.ok_or(Refused::Unread)
}

/// `unlistedStockRevisionSchema`
fn revision(body: &Map<String, Value>) -> Result<i64, Refused> {
    let number = body["revision"].as_f64();
    let number = number.filter(|number| number.fract() == 0.0 && (1.0..=SAFE).contains(number));
    number.map(|number| number as i64).ok_or(Refused::Unread)
}

/// `unlistedStockPricesSchema`, and then what `setPrices` asks of them.
fn prices(prices: &Value) -> Result<Value, Refused> {
    let prices = prices.as_array().filter(|prices| !prices.is_empty());
    let prices = prices.ok_or(Refused::Unread)?.iter().map(|price| {
        let price = exactly(price, &["inventoryItemId", "priceAmount"])?;
        let text = |name: &str| price[name].as_str().filter(|text| !text.is_empty());
        let amount = text("priceAmount");
        if amount.is_none() && !price["priceAmount"].is_null() {
            return Err(Refused::Unread);
        }
        Ok((text("inventoryItemId").ok_or(Refused::Unread)?, amount))
    });
    let prices: Vec<_> = prices.collect::<Result<_, _>>()?;
    let items: HashSet<_> = prices.iter().map(|(item, _)| item).collect();
    if prices.len() > MOST || items.len() < prices.len() {
        return Err(Refused::Count);
    }
    let prices = prices.into_iter().map(|(item, amount)| {
        let amount = match amount {
            None => None,
            Some(amount) => {
                let cents = cents(amount).filter(|cents| *cents > 0);
                let cents = cents.ok_or(Refused::Amount)?;
                Some(format!("{}.{:02}", cents / 100, cents % 100))
            }
        };
        Ok(json!({ "inventory_item_id": item, "price_amount": amount }))
    });
    prices.collect()
}

/// Who confirmed a review, as the worker reads it when it lists: `EventStoreContext`.
fn kept(context: &Context) -> Value {
    let mut trace = Map::new();
    if let Some(of) = &context.trace {
        trace.insert("traceId".into(), of.trace_id.as_str().into());
        for (name, value) in [
            ("spanId", &of.span_id),
            ("parentSpanId", &of.parent_span_id),
            ("traceState", &of.trace_state),
        ] {
            if let Some(value) = value {
                trace.insert(name.into(), value.as_str().into());
            }
        }
    }
    json!({
        "tenantId": context.tenant_id,
        "audit": {
            "performedByUserId": context.performed_by_user_id,
            "forAccountId": context.for_account_id,
        },
        "trace": trace,
    })
}

/// The code and words of each refusal that is no body.
#[cfg(test)]
pub fn told() -> [(u16, &'static str, &'static str); 6] {
    [
        Refused::Count,
        Refused::Amount,
        Refused::Strange,
        Refused::Changed,
        Refused::Expired,
        Refused::Nothing,
    ]
    .map(|refused| {
        let (code, words) = refused.says();
        (refused.told().status.as_u16(), code, words)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_event_store::Trace;

    #[test]
    fn a_revision_is_a_whole_number_a_review_can_have() {
        let read = |body: &str| Asked::read(Step::Confirm, &serde_json::from_str(body).unwrap());
        for (revision, right) in [("1", 1), ("3.0", 3), ("1e2", 100)] {
            let body = format!("{{\"revision\":{revision}}}");
            assert_eq!(read(&body), Ok(Asked::Confirm(right)));
        }
        let last = format!("{{\"revision\":{SAFE}}}");
        assert_eq!(read(&last), Ok(Asked::Confirm(9_007_199_254_740_991)));
        for revision in ["0", "-1", "1.5", "9007199254740992", "\"1\"", "null", "[1]"] {
            let body = format!("{{\"revision\":{revision}}}");
            assert_eq!(read(&body), Err(Refused::Unread), "{revision}");
        }
    }

    #[test]
    fn a_body_has_its_fields_and_no_other() {
        let price = json!({ "inventoryItemId": "inv_1", "priceAmount": "1" });
        for (step, body, is_read) in [
            (Step::Start, json!({}), true),
            (Step::Start, json!({ "revision": 1 }), false),
            (Step::Start, json!([]), false),
            (Step::Start, Value::Null, false),
            (Step::Confirm, json!({}), false),
            (Step::Confirm, json!({ "revision": 1, "prices": [] }), false),
            (
                Step::Price,
                json!({ "revision": 1, "prices": [price] }),
                true,
            ),
            (Step::Price, json!({ "revision": 1, "prices": [] }), false),
            (
                Step::Price,
                json!({ "revision": 1, "prices": price }),
                false,
            ),
            (Step::Price, json!({ "prices": [price] }), false),
        ] {
            let read = Asked::read(step, &body);
            let refused = read.err();
            assert_eq!(refused, (!is_read).then_some(Refused::Unread), "{body}");
        }
    }

    #[test]
    fn prices_are_stored_to_the_cent_and_what_is_wrong_first_is_told_first() {
        let price =
            |item: &str, amount: Value| json!({ "inventoryItemId": item, "priceAmount": amount });
        let read = |given: Vec<Value>| prices(&given.into());
        assert_eq!(
            read(vec![
                price("a", json!(" 4.5 ")),
                price("b", Value::Null),
                price("c", json!("9999999999.99")),
            ]),
            Ok(json!([
                { "inventory_item_id": "a", "price_amount": "4.50" },
                { "inventory_item_id": "b", "price_amount": null },
                { "inventory_item_id": "c", "price_amount": "9999999999.99" },
            ]))
        );
        for amount in [
            "0",
            "0.00",
            "-1",
            "1.005",
            "10000000000",
            "1,00",
            "ten",
            " ",
        ] {
            let refused = read(vec![price("a", json!(amount))]);
            assert_eq!(refused, Err(Refused::Amount), "{amount}");
        }
        let many = |count: usize| (0..count).map(|n| price(&n.to_string(), json!("x")));
        assert_eq!(read(many(100).collect()), Err(Refused::Amount));
        assert_eq!(read(many(101).collect()), Err(Refused::Count));
        let twice = || many(1).chain(many(1));
        assert_eq!(read(twice().collect()), Err(Refused::Count));
        for odd in [
            json!(7),
            price("", json!("1")),
            price("a", json!("")),
            price("a", json!(1)),
            json!({ "inventoryItemId": "a" }),
            json!({ "inventoryItemId": "a", "priceAmount": "1", "currency": "USD" }),
        ] {
            let refused = read(twice().chain([odd]).collect());
            assert_eq!(refused, Err(Refused::Unread));
        }
    }

    #[test]
    fn why_nothing_changed_is_told_from_the_review_as_it_is() {
        let review = |status: &str, expired: bool| json!({ "status": status, "revision": 3, "pricesExpired": expired });
        let price = |seen| Asked::Price(seen, json!([]));
        for (asked, review, right) in [
            (price(3), review("ready", true), Refused::Strange),
            (price(2), review("ready", true), Refused::Changed),
            (price(3), review("listing", false), Refused::Changed),
            (price(3), Value::Null, Refused::Changed),
            (Asked::Confirm(3), review("ready", true), Refused::Expired),
            (Asked::Confirm(3), review("ready", false), Refused::Nothing),
            (Asked::Confirm(4), review("ready", true), Refused::Changed),
            (
                Asked::Confirm(3),
                review("pricing", false),
                Refused::Changed,
            ),
        ] {
            assert_eq!(asked.refused(&review), right, "{asked:?} {review}");
        }
    }

    #[test]
    fn who_confirmed_is_kept_as_the_worker_reads_it() {
        let mut context = Context {
            tenant_id: "tnt_1".into(),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
            trace: None,
        };
        let audit = json!({ "performedByUserId": "usr_1", "forAccountId": "acc_1" });
        let right = |trace: Value| json!({ "tenantId": "tnt_1", "audit": audit, "trace": trace });
        assert_eq!(kept(&context), right(json!({})));
        context.trace = Some(Trace {
            trace_id: "t".into(),
            span_id: Some("s".into()),
            ..Trace::default()
        });
        let trace = json!({ "traceId": "t", "spanId": "s" });
        assert_eq!(kept(&context), right(trace));
    }
}
