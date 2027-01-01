//! What agents read of Marketplace at `/mcp`: the `mcp.ts` of its features. Each tool tells what a route tells, and
//! the read of that route finds it. What there is no route for here is left to the TypeScript.

use crate::{
    NAME, SAFE, account, evidence_policy, listing, listings, offers, reviews,
    routes::{
        AVAILABILITY, EVIDENCE, FEE_LOCKS, LISTING, LISTINGS, LISTINGS_VIEW, MATCH, MATCHES, RATED,
        RECEIVED, REVIEW, REVIEWS, SELECTORS, STOCK, SUBMITTED, SUBMITTED_ONE, UNLISTED,
        UNLISTED_ITEMS, WRITTEN,
    },
    supply, unlisted,
};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
};
use chase_sets_event_store::Pool;
use chase_sets_marketplace_public_gallery::Base;
use http::Method;
use serde_json::{Value, json};
use std::sync::Arc;

const LIST_LISTINGS: &str = "marketplace.list-listings";
const GET_INSIGHTS: &str = "marketplace.get-seller-insights";
const ONE_LISTING: &str = "chase-sets://marketplace/{accountId}/listings/{listingId}";
const LIST_OFFERS: &str = "marketplace.list-offers";
const ONE_OFFER: &str = "chase-sets://marketplace/{accountId}/offers/{offerId}";
const GET_REPUTATION: &str = "marketplace.get-reputation-summary";
const REPUTATION: &str =
    "chase-sets://marketplace/{accountId}/reputation/summaries/{subjectAccountId}";
const LIST_REVIEWS: &str = "marketplace.list-reviews";
const ONE_REVIEW: &str = "chase-sets://marketplace/{accountId}/reviews/{reviewId}";
const GET_UNLISTED: &str = "marketplace.get-unlisted-stock-review";
const GET_POLICY: &str = "marketplace.get-listing-evidence-policy-overview";
const GET_SELECTORS: &str = "marketplace.get-listing-evidence-policy-selectors";

/// What is told of an address with nothing in one of its places.
pub(crate) const NO_LISTING: &str = "Unsupported marketplace listing resource URI.";
pub(crate) const NO_OFFER: &str = "Unsupported marketplace offer resource URI.";
pub(crate) const NO_REPUTATION: &str = "Unsupported marketplace reputation summary resource URI.";
pub(crate) const NO_REVIEW: &str = "Unsupported marketplace review resource URI.";

/// `readListingStatus`
pub(crate) const NO_STATUS: &str = "status must be one of draft, active, paused, withdrawn or all.";
pub(crate) const OFFERS_OF_NOBODY: &str = "side must be submitted or matched.";
pub(crate) const REVIEWS_OF_NOBODY: &str = "side must be written, received, or public.";

const fn tool(name: &'static str, path: &'static str, reads_too: &'static [&'static str]) -> Tool {
    Tool {
        name,
        same_as: (Method::GET, path),
        answers_once: false,
        reads_too,
    }
}

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[
        tool(LIST_LISTINGS, LISTINGS, &[]),
        tool(GET_INSIGHTS, LISTINGS, &[AVAILABILITY, FEE_LOCKS, STOCK]),
        tool(ONE_LISTING, LISTING, &[]),
        tool(LIST_OFFERS, SUBMITTED, &[MATCHES]),
        tool(ONE_OFFER, SUBMITTED_ONE, &[MATCH]),
        tool(GET_REPUTATION, RATED, &[]),
        tool(REPUTATION, RATED, &[]),
        tool(LIST_REVIEWS, RECEIVED, &[WRITTEN, REVIEWS]),
        tool(ONE_REVIEW, REVIEW, &[]),
        tool(GET_UNLISTED, UNLISTED, &[UNLISTED_ITEMS]),
        tool(GET_POLICY, EVIDENCE, &[]),
        tool(GET_SELECTORS, SELECTORS, &[]),
    ],
    runs: |hosted| {
        Arc::new(Agents {
            db: hosted.database(NAME),
            photos: Base::configured(|name| hosted.setting(name)),
        })
    },
};

struct Agents {
    db: Pool,
    photos: Option<Base>,
}

impl Runs for Agents {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.answer(&call).await })
    }
}

impl Agents {
    async fn answer(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let db = &self.db;
        match call.tool.name {
            LIST_LISTINGS => {
                let account = call.own_account()?;
                let query = call.asked(50, &[("status", status(call)?)])?;
                let listings = listings::list(db, self.photos.as_ref(), &account, &query).await?;
                let Page { items, total } = page(listings)?;
                let count = items.len();
                Ok(json!({ "accountId": account, "items": items, "total": total, "count": count }))
            }
            GET_INSIGHTS => self.insights(call).await,
            ONE_LISTING => {
                let [account, id] = addressed(call, "listingId", NO_LISTING)?;
                let listing = listings::stored(db, account, id).await?;
                listing.ok_or_else(|| Stopped::told(listing::NOT_FOUND))
            }
            LIST_OFFERS => self.offers(call).await,
            ONE_OFFER => {
                let [account, id] = addressed(call, "offerId", NO_OFFER)?;
                let offer = offers::of_party(db, account, id, sees_listings(call)).await?;
                offer.ok_or_else(|| Stopped::told(offers::MISSING))
            }
            GET_REPUTATION => {
                let account = call.own_account()?;
                let subject = self.subject(call, &account).await?;
                let summary = Stopped::of(reviews::summary(db, &subject).await?)?;
                Ok(json!({ "accountId": account, "subjectAccountId": subject, "summary": summary }))
            }
            REPUTATION => {
                let [_, subject] = addressed(call, "subjectAccountId", NO_REPUTATION)?;
                Stopped::of(reviews::summary(db, subject).await?)
            }
            LIST_REVIEWS => self.reviews(call).await,
            ONE_REVIEW => {
                let [account, id] = addressed(call, "reviewId", NO_REVIEW)?;
                Stopped::of(reviews::single(db, account, id).await?)
            }
            GET_UNLISTED => self.unlisted(call).await,
            GET_POLICY => Stopped::of(evidence_policy::overview(db).await?),
            GET_SELECTORS => Stopped::of(evidence_policy::selectors(db).await?),
            _ => Err(Failed("a tool nobody runs".into()).into()),
        }
    }

    /// How a seller stands: whether they are away, what they sell, at what fees, and what they could sell.
    async fn insights(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let db = &self.db;
        let account = call.own_account()?;
        let query = call.asked(25, &[])?;
        let card = call.id_if_any("catalogItemId", "cat")?;
        let of_card = card.as_deref().map(|card| ("catalogItemId", card));
        let in_stock = call.asked(25, of_card.as_slice())?;
        let availability = Stopped::of(account::availability(db, &account).await?)?;
        let listings = listings::list(db, self.photos.as_ref(), &account, &query).await?;
        let fees = listings::fee_locks(db, &account, &query).await?;
        let supply = supply::list(db, &account, &in_stock).await?;
        let told = |answer| {
            let Page { items, total } = page(answer)?;
            let count = items.len();
            Ok::<_, Stopped>(json!({ "items": items, "total": total, "count": count }))
        };
        Ok(json!({
            "accountId": account,
            "availability": availability,
            "listings": told(listings)?,
            "feeLockReport": told(fees)?,
            "supply": told(supply)?,
        }))
    }

    /// The offers an account made, or those its listings could fill.
    async fn offers(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let db = &self.db;
        let account = call.own_account()?;
        let side = call.text("side");
        let side = side.as_deref().unwrap_or("submitted");
        let query = call.asked(50, &[])?;
        let answer = match side {
            "matched" => {
                if !sees_listings(call) {
                    let words = format!("Missing required permission: {LISTINGS_VIEW}.");
                    return Err(Stopped::Told(words));
                }
                let given = |name| call.arguments.get(name);
                let products = given("productIds").and_then(Value::as_str);
                let mut narrowed = vec![("productIds", products.unwrap_or_default())];
                if given("canFulfill") == Some(&Value::Bool(true)) {
                    narrowed.push(("canFulfill", "true"));
                }
                offers::matched(db, &account, &call.asked(50, &narrowed)?).await?
            }
            "submitted" => offers::submitted(db, &account, &query).await?,
            _ => return Err(Stopped::told(OFFERS_OF_NOBODY)),
        };
        let Page { mut items, total } = page(answer)?;
        items.iter_mut().for_each(offers::without_standing);
        let count = items.len();
        Ok(json!({
            "accountId": account,
            "side": side,
            "items": items,
            "total": total,
            "count": count,
        }))
    }

    /// The reviews an account wrote or was given, or those that anybody may read of some account.
    async fn reviews(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let db = &self.db;
        let account = call.own_account()?;
        let side = call.text("side");
        let side = side.as_deref().unwrap_or("received");
        let query: Query = call.asked(50, &[])?;
        let mut told = json!({ "accountId": account });
        let answer = match side {
            "written" => reviews::written(db, &account, &query).await?,
            "received" => reviews::received(db, &account, &query).await?,
            "public" => {
                let subject = self.subject(call, &account).await?;
                // Also of the caller's own as anybody reads them.
                let answer = reviews::public(db, None, &subject, &query).await?;
                told["subjectAccountId"] = subject.into();
                answer
            }
            _ => return Err(Stopped::told(REVIEWS_OF_NOBODY)),
        };
        let Page { items, total } = page(answer)?;
        told["side"] = side.into();
        told["count"] = items.len().into();
        told["items"] = items.into();
        told["total"] = total;
        Ok(told)
    }

    /// `resolveSubjectAccountId`: whose reputation is asked for, which without a word is the caller's own.
    async fn subject(&self, call: &ToolCall, account: &str) -> Result<String, Stopped> {
        if let Some(id) = call.id_if_any("subjectAccountId", "acc")? {
            return Ok(id);
        }
        let Some(slug) = call.text("subjectAccountSlug") else {
            return Ok(account.to_owned());
        };
        let found = reviews::named(&self.db, &slug).await?;
        found.ok_or_else(|| {
            let words = format!("No account found for subjectAccountSlug \"{slug}\".");
            Stopped::Told(words)
        })
    }

    /// The review of stock that is not on sale, and one page of what is in it.
    async fn unlisted(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let db = &self.db;
        let account = call.own_account()?;
        if let Some(words) = misfits(call) {
            return Err(Stopped::Told(words));
        }
        let view = call.arguments.get("view").and_then(Value::as_str);
        let view = view.unwrap_or(unlisted::VIEWS[0]);
        let query = call.asked(50, &[("view", view)])?;
        // The revision first: items that changed after it are refused when it is sent back.
        let mut told = unlisted::read(db, &account).await?;
        let mut items = Stopped::of(unlisted::list(db, &account, &query).await?)?;
        told["view"] = view.into();
        told["items"] = items["items"].take();
        Ok(told)
    }
}

/// Whether the caller may see the listings of the account, which decides what is told of offers.
fn sees_listings(call: &ToolCall) -> bool {
    let caller = call.caller.as_ref();
    caller.is_some_and(|caller| caller.may(LISTINGS_VIEW))
}

/// `readListingStatus`: which listings are listed. Every one where nothing or `all` is asked for.
fn status(call: &ToolCall) -> Result<&str, Stopped> {
    match call.arguments.get("status") {
        None | Some(Value::Null) => Ok(""),
        Some(Value::String(status)) if status.is_empty() || status == "all" => Ok(""),
        Some(Value::String(status)) if listings::STATUSES.contains(&status.as_str()) => Ok(status),
        Some(_) => Err(Stopped::told(NO_STATUS)),
    }
}

/// Whose something is and which, as an address names them. The host has seen that the account is the caller's.
fn addressed<'a>(
    call: &'a ToolCall,
    name: &str,
    unsupported: &str,
) -> Result<[&'a str; 2], Stopped> {
    let part = |name| {
        let part = call.arguments.get(name).and_then(Value::as_str);
        let part = part.filter(|part| !part.is_empty());
        part.ok_or_else(|| Stopped::told(unsupported))
    };
    Ok([part("accountId")?, part(name)?])
}

/// A page of a list, as its route tells it.
struct Page {
    items: Vec<Value>,
    total: Value,
}

fn page(answer: Answer) -> Result<Page, Stopped> {
    let mut told = Stopped::of(answer)?;
    let total = told["total"].take();
    match told["items"].take() {
        Value::Array(items) => Ok(Page { items, total }),
        _ => Err(Failed("a list has no items".into()).into()),
    }
}

/// The most and the least of a number, as they are told: a name, and how a number beyond it is.
const MOST: [&str; 3] = ["too_big", "maximum", "Too big: expected"];
const LEAST: [&str; 3] = ["too_small", "minimum", "Too small: expected"];

/// `unlistedStockPageSchema`, whose issues an agent is told as they are. None for a page there can be.
fn misfits(call: &ToolCall) -> Option<String> {
    let mut issues = Vec::new();
    for (name, least, most) in [("limit", 1, Some(200)), ("offset", 0, None)] {
        let number = call.arguments.get(name).and_then(Value::as_f64);
        let Some(number) = number else { continue };
        if number.abs() > SAFE {
            let ([code, bound, words], sign, limit) = match number > 0.0 {
                true => (MOST, "<=", SAFE as i64),
                false => (LEAST, ">=", -(SAFE as i64)),
            };
            issues.push(json!({
                "code": code,
                bound: limit,
                "note": "Integers must be within the safe integer range.",
                "origin": "int",
                "inclusive": true,
                "path": [name],
                "message": format!("{words} int to be {sign}{limit}"),
            }));
        }
        let beyond = match most {
            _ if number < f64::from(least) => Some((LEAST, ">=", least)),
            Some(most) if number > f64::from(most) => Some((MOST, "<=", most)),
            _ => None,
        };
        if let Some(([code, bound, words], sign, limit)) = beyond {
            issues.push(json!({
                "origin": "number",
                "code": code,
                bound: limit,
                "inclusive": true,
                "path": [name],
                "message": format!("{words} number to be {sign}{limit}"),
            }));
        }
    }
    let told = (!issues.is_empty()).then(|| serde_json::to_string_pretty(&issues));
    told?.ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(name: &str, arguments: Value) -> ToolCall {
        let Value::Object(arguments) = arguments else {
            unreachable!("arguments are named")
        };
        let mut tools = TOOLS.tools.iter();
        ToolCall {
            tool: tools.find(|tool| tool.name == name).unwrap(),
            arguments,
            caller: None,
            acting: None,
            is_operators: false,
            is_repeat: false,
            origin: String::new(),
            trace: None,
        }
    }

    #[test]
    fn an_address_names_an_account_and_something_of_it() {
        let named = |given: Value| {
            let call = call(ONE_LISTING, given);
            let parts = addressed(&call, "listingId", NO_LISTING);
            parts.map(|parts| parts.map(str::to_owned))
        };
        // The id is looked for as it was named.
        let given = json!({ "accountId": "acc_1", "listingId": " lst_1 " });
        assert_eq!(named(given), Ok(["acc_1", " lst_1 "].map(str::to_owned)));
        for given in [
            json!({ "accountId": "", "listingId": "lst_1" }),
            json!({ "accountId": "acc_1", "listingId": "" }),
            json!({ "accountId": "acc_1" }),
        ] {
            assert_eq!(named(given), Err(Stopped::told(NO_LISTING)));
        }
    }

    #[test]
    fn listings_are_of_one_status_or_of_all() {
        for (given, right) in [
            (json!({}), Some("")),
            (json!({ "status": null }), Some("")),
            (json!({ "status": "" }), Some("")),
            (json!({ "status": "all" }), Some("")),
            (json!({ "status": "paused" }), Some("paused")),
            (json!({ "status": "Paused" }), None),
            (json!({ "status": " all" }), None),
            (json!({ "status": 1 }), None),
        ] {
            let right = right.ok_or_else(|| Stopped::told(NO_STATUS));
            assert_eq!(status(&call(LIST_LISTINGS, given)), right);
        }
    }

    #[test]
    fn a_page_is_what_its_route_tells() {
        let told = json!({ "items": [1, 2], "total": 5, "count": 2, "statusCounts": {} });
        let Page { items, total } = page(Answer::ok(told)).unwrap_or_else(|_| unreachable!());
        assert_eq!((items.len(), total), (2, json!(5)));
        let failed = page(Answer::ok(json!({ "total": 5 })));
        assert!(matches!(failed, Err(Stopped::Failed(_))));
    }

    /// The words are those of the TypeScript's schema for the same pages.
    #[test]
    fn a_page_of_unlisted_stock_says_what_does_not_fit() {
        let said = |given| misfits(&call(GET_UNLISTED, given));
        for given in [
            json!({}),
            json!({ "limit": 200, "offset": 0 }),
            json!({ "limit": 1 }),
        ] {
            assert_eq!(said(given), None);
        }
        let below = r#"[
  {
    "origin": "number",
    "code": "too_small",
    "minimum": 1,
    "inclusive": true,
    "path": [
      "limit"
    ],
    "message": "Too small: expected number to be >=1"
  },
  {
    "origin": "number",
    "code": "too_small",
    "minimum": 0,
    "inclusive": true,
    "path": [
      "offset"
    ],
    "message": "Too small: expected number to be >=0"
  }
]"#;
        let given = json!({ "limit": 0, "offset": -1 });
        assert_eq!(said(given).as_deref(), Some(below));
        let above = r#"[
  {
    "code": "too_big",
    "maximum": 9007199254740991,
    "note": "Integers must be within the safe integer range.",
    "origin": "int",
    "inclusive": true,
    "path": [
      "limit"
    ],
    "message": "Too big: expected int to be <=9007199254740991"
  },
  {
    "origin": "number",
    "code": "too_big",
    "maximum": 200,
    "inclusive": true,
    "path": [
      "limit"
    ],
    "message": "Too big: expected number to be <=200"
  }
]"#;
        assert_eq!(said(json!({ "limit": 1e300 })).as_deref(), Some(above));
    }
}
