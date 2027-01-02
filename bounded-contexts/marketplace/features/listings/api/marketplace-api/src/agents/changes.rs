//! What agents change of Marketplace at `/mcp`: the `mcp.ts` of its features. Each tool ends in the change of a
//! route, and refuses before it in the order and the words of its `mcp.ts`. The host keeps the keys.

mod evidence;
mod listings;
mod offers;

use super::issues;
use crate::{
    IDENTITY, INVENTORY, NAME, ORDERING, PRICING, TERMS,
    changes::{Maker, TOO_LARGE, UNREADABLE},
    outside::Outside,
    previews::Terms,
    routes::{
        ACCEPT, DECLINE, DRAFTS, LISTINGS, OFFER_PRICE, PAUSE_LISTING, PRICE, PUBLISH,
        PUT_IN_FORCE, REJECT, ROLLBACK, SUBMITTED, UNLISTED, UNLISTED_CONFIRM, UNLISTED_PRICES,
        VALIDATE,
    },
    unlisted_changes::{self, Step},
};
use chase_sets_api_mounts::{
    Answer, Commits, Failed,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
    coerce,
};
use chase_sets_event_store::Pool;
use http::Method;
use serde_json::{Value, json};
use std::sync::Arc;

const SUBMIT: &str = "marketplace.submit-offer";
const COUNTER: &str = "marketplace.counter-offer";
const BID: &str = "marketplace.update-offer-price";
const TAKE: &str = "marketplace.accept-offer";
const TURN_DOWN: &str = "marketplace.decline-offer";
const CREATE: &str = "marketplace.create-listing";
const REPRICE: &str = "marketplace.update-listing-price";
const PUT_ON_SALE: &str = "marketplace.publish-listing";
const TAKE_OFF_SALE: &str = "marketplace.unpublish-listing";
const START: &str = "marketplace.start-unlisted-stock-review";
const SET_PRICES: &str = "marketplace.set-unlisted-stock-prices";
const CONFIRM: &str = "marketplace.confirm-unlisted-stock-listings";
const DRAFT: &str = "marketplace.create-listing-evidence-policy-draft";
const ROLL_BACK: &str = "marketplace.create-listing-evidence-policy-rollback-draft";
const CHECK: &str = "marketplace.validate-listing-evidence-policy-draft";
const DROP: &str = "marketplace.reject-listing-evidence-policy-draft";
const ACTIVATE: &str = "marketplace.activate-listing-evidence-policy-draft";

const fn tool(name: &'static str, path: &'static str) -> Tool {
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
        tool(SUBMIT, SUBMITTED),
        tool(COUNTER, SUBMITTED),
        Tool {
            name: BID,
            same_as: (Method::PATCH, OFFER_PRICE),
            answers_once: false,
            reads_too: &[],
        },
        tool(TAKE, ACCEPT),
        tool(TURN_DOWN, DECLINE),
        tool(CREATE, LISTINGS),
        tool(REPRICE, PRICE),
        tool(PUT_ON_SALE, PUBLISH),
        tool(TAKE_OFF_SALE, PAUSE_LISTING),
        tool(START, UNLISTED),
        tool(SET_PRICES, UNLISTED_PRICES),
        tool(CONFIRM, UNLISTED_CONFIRM),
        tool(DRAFT, DRAFTS),
        tool(ROLL_BACK, ROLLBACK),
        tool(CHECK, VALIDATE),
        tool(DROP, REJECT),
        tool(ACTIVATE, PUT_IN_FORCE),
    ],
    runs: |hosted| {
        Arc::new(Changes {
            db: hosted.database(NAME),
            market: hosted.database(PRICING),
            stock: hosted.database(INVENTORY),
            orders: hosted.database(ORDERING),
            terms: Terms {
                db: hosted.database(TERMS),
                accounts: hosted.database(IDENTITY),
            },
            outside: Outside::new(hosted),
        })
    },
};

/// The databases of the changes, as their routes have them.
struct Changes {
    db: Pool,
    market: Pool,
    stock: Pool,
    orders: Pool,
    terms: Terms,
    outside: Outside,
}

impl Runs for Changes {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.make(&call).await })
    }
}

impl Changes {
    async fn make(&self, call: &ToolCall) -> Result<Value, Stopped> {
        match call.tool.name {
            SUBMIT | COUNTER | BID | TAKE | TURN_DOWN => self.of_an_offer(call).await,
            CREATE | REPRICE | PUT_ON_SALE | TAKE_OFF_SALE => self.of_a_listing(call).await,
            START | SET_PRICES | CONFIRM => self.of_unlisted_stock(call).await,
            DRAFT | ROLL_BACK | CHECK | DROP | ACTIVATE => evidence::change(&self.db, call).await,
            _ => Err(Failed("a tool nobody runs".into()).into()),
        }
    }

    async fn of_unlisted_stock(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let maker = &own(call)?;
        let (step, asked) = match call.tool.name {
            START => (Step::Start, json!({})),
            SET_PRICES => {
                let revision = revision(call)?;
                (
                    Step::Price,
                    json!({ "revision": revision, "prices": prices(call)? }),
                )
            }
            _ => (Step::Confirm, json!({ "revision": revision(call)? })),
        };
        let done = unlisted_changes::made(&self.db, maker, step, &asked).await?;
        done.map_err(|refused| Stopped::told(refused.says().1))
    }
}

/// `createActorEventStoreContext` of the caller, whose account the call names.
fn own(call: &ToolCall) -> Result<Maker, Stopped> {
    call.own_account()?;
    let caller = call.caller.as_ref();
    let caller = caller.ok_or_else(|| Failed("an account has no caller".into()))?;
    Ok(Maker::new(caller, None, Commits::default()))
}

/// Whether something is only to be tried, which no tool here can.
fn is_dry_run(call: &ToolCall) -> bool {
    call.arguments.get("dryRun") == Some(&Value::Bool(true))
}

/// `readRequiredString`
fn required(call: &ToolCall, name: &str) -> Result<String, Stopped> {
    let text = call.text(name);
    text.ok_or_else(|| Stopped::Told(format!("{name} is required.")))
}

/// A text as it was sent.
fn given<'a>(call: &'a ToolCall, name: &str) -> &'a str {
    let text = call.arguments.get(name).and_then(Value::as_str);
    text.unwrap_or_default()
}

fn fits(issues: &[Value]) -> Result<(), Stopped> {
    issues::told(issues).map_or(Ok(()), |words| Err(Stopped::Told(words)))
}

/// `unlistedStockRevisionSchema`
fn revision(call: &ToolCall) -> Result<Value, Stopped> {
    let revision = call.arguments.get("revision").unwrap_or(&Value::Null);
    fits(&issues::positive(revision.as_f64().unwrap_or_default()))?;
    Ok(revision.clone())
}

/// `unlistedStockPricesSchema`
fn prices(call: &ToolCall) -> Result<Value, Stopped> {
    let prices = call.arguments.get("prices").and_then(Value::as_array);
    let prices = prices.map(Vec::as_slice).unwrap_or_default();
    let mut issues = Vec::new();
    if prices.is_empty() {
        issues.push(issues::empty("array", &json!([])));
    }
    for (at, price) in prices.iter().enumerate() {
        let empty = ["inventoryItemId", "priceAmount"]
            .into_iter()
            .filter(|name| price[name] == "");
        issues.extend(empty.map(|name| issues::empty("string", &json!([at, name]))));
    }
    fits(&issues)?;
    Ok(prices.into())
}

/// The words of a route's refusal, which are told here where the route says that it cannot answer now, too.
/// What cannot be stored is a failure, whatever a route says of it.
fn words(answer: &Answer) -> Result<&str, Stopped> {
    match answer.body["error"]["message"].as_str() {
        Some(TOO_LARGE | UNREADABLE) => Err(Failed("a change cannot be stored".into()).into()),
        Some(words) => Ok(words),
        None => Err(Failed("a refusal has no words".into()).into()),
    }
}

/// What is told of a change: what was changed, its version then, and where it can be read.
fn receipt(
    account: &str,
    [kind, named]: [&str; 2],
    (id, version): (&str, i64),
    status: &str,
) -> Value {
    let [account_part, part] = [account, id].map(coerce::encode_uri_component);
    json!({
        "accountId": account,
        "id": id,
        named: id,
        "version": version,
        "status": status,
        "resourceUri": format!("chase-sets://marketplace/{account_part}/{kind}/{part}"),
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use chase_sets_api_mounts::Caller;

    pub fn call(name: &str, arguments: Value) -> ToolCall {
        let Value::Object(arguments) = arguments else {
            unreachable!("arguments are named")
        };
        let mut tools = TOOLS.tools.iter();
        ToolCall {
            tool: tools.find(|tool| tool.name == name).unwrap(),
            arguments,
            caller: Some(Caller {
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: "acc_1".into(),
                permissions: Vec::new(),
            }),
            acting: None,
            is_operators: false,
            is_repeat: false,
            address: None,
            origin: String::new(),
            trace: None,
        }
    }

    #[test]
    fn a_revision_and_prices_say_what_does_not_fit() {
        let of = |given: Value| call(SET_PRICES, given);
        assert_eq!(revision(&of(json!({ "revision": 3 }))), Ok(json!(3)));
        assert!(revision(&of(json!({ "revision": 0 }))).is_err());
        let one = json!([{ "inventoryItemId": "inv_1", "priceAmount": null }]);
        assert_eq!(prices(&of(json!({ "prices": one }))), Ok(one));
        assert!(prices(&of(json!({ "prices": [] }))).is_err());
        let both = json!([
            { "inventoryItemId": "", "priceAmount": "" },
            { "inventoryItemId": "inv_1", "priceAmount": "" },
        ]);
        let Err(Stopped::Told(words)) = prices(&of(json!({ "prices": both }))) else {
            panic!("an empty text fits")
        };
        let issues: Vec<Value> = serde_json::from_str(&words).unwrap();
        let at: Vec<_> = issues.iter().map(|issue| issue["path"].clone()).collect();
        assert_eq!(
            at,
            [
                json!([0, "inventoryItemId"]),
                json!([0, "priceAmount"]),
                json!([1, "priceAmount"])
            ]
        );
    }

    #[test]
    fn what_cannot_be_stored_is_no_refusal() {
        let of = |words: &str| Answer::error(http::StatusCode::BAD_REQUEST, "any", words);
        assert_eq!(words(&of("No.")), Ok("No."));
        for one in [TOO_LARGE, UNREADABLE] {
            assert!(matches!(words(&of(one)), Err(Stopped::Failed(_))));
        }
    }

    #[test]
    fn a_receipt_says_where_to_read_it() {
        let told = receipt("acc_1", ["offers", "offerId"], ("off_a|b", 2), "accepted");
        assert_eq!(
            told,
            json!({
                "accountId": "acc_1",
                "id": "off_a|b",
                "offerId": "off_a|b",
                "version": 2,
                "status": "accepted",
                "resourceUri": "chase-sets://marketplace/acc_1/offers/off_a%7Cb",
            })
        );
    }
}
