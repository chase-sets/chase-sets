//! A listing that an agent makes, prices, puts on sale or takes off it: `mcp.ts` of the listings.

use super::{
    CREATE, Changes, PUT_ON_SALE, REPRICE, fits, given, is_dry_run, issues, own, receipt, required,
    words,
};
use crate::{
    attempts::{self, Trouble, is_id},
    batches,
    changes::{BEHIND, Maker, currency},
    commands::Misnamed,
    listing_changes::{self, LIMITS, Refused, STILL_LOADING, Stop, answered},
    listing_create::{self, Sources},
    listing_stock,
};
use chase_sets_api_mounts::{
    Failed,
    agent_tools::{NotWhole, Stopped, ToolCall},
};
use chase_sets_marketplace_listing_command_runner::{Key, create, engine};
use http::HeaderMap;
use serde_json::{Map, Value, json};

const DRY: &str = "dryRun is not supported for marketplace listing MCP writes yet.";
/// The argument that two of the tools take only beside the others.
const CONFIRMED: &str = "confirmed";
/// What may be asked for again is not asked for under the same key.
pub const ASK_ANEW: &str = "Use a new idempotencyKey: this one repeats this answer.";
/// `CommercialTermsDomainError`, where the fee is more than the price.
pub const BELOW_FEE: &str = "Marketplace sales fee cannot exceed the basis amount.";
const FULL: &str = "Active listing quantity caps cannot exceed current sellable inventory.";
const NOT_READY: &str = "Listing evidence is incomplete.";
const NO_CODE: &str = "priceCurrencyCode must be a three-letter ISO-4217 code.";
const NO_LISTING_ID: &str =
    "Expected a 'lst_' id of at most 1024 letters, digits and _:.,=|%- characters.";

const NAME: &str = "/^[A-Za-z0-9_-]{22,128}$/";
const HASH: &str = "/^[a-f0-9]{64}$/";
const ID: &str = "/^[A-Za-z0-9_:.,=|%-]+$/";
/// `marketplaceRecoveryTargetSchema`
const LONGEST_ID: usize = 1024;

impl Changes {
    pub(super) async fn of_a_listing(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let tool = call.tool.name;
        if [CREATE, REPRICE].contains(&tool) && call.arguments.contains_key(CONFIRMED) {
            let words = format!("Unknown Marketplace listing argument '{CONFIRMED}'.");
            return Err(Stopped::Told(words));
        }
        if is_dry_run(call) {
            return Err(Stopped::told(DRY));
        }
        let maker = &own(call)?;
        if tool == CREATE {
            return self.listed(maker, call).await;
        }
        let mut body = named(call)?;
        let id = &call.id("listingId", "lst")?;
        if tool == REPRICE {
            priced(call, &mut body)?;
        }
        target(id)?;
        let (db, headers, body) = (&self.db, &HeaderMap::new(), &Value::from(body));
        let made = match tool {
            PUT_ON_SALE => {
                let (terms, step) = (&self.terms, listing_stock::Step::Publish);
                listing_stock::made(db, terms, maker, step, id, headers, body).await
            }
            _ => {
                let step = match tool {
                    REPRICE => listing_changes::Step::Price,
                    _ => listing_changes::Step::Pause,
                };
                listing_changes::made(db, maker, step, id, headers, body).await
            }
        };
        let version = version(&made.map_err(refused)?.body)?;
        let status = match tool {
            PUT_ON_SALE => "published",
            REPRICE => "price-updated",
            _ => "unpublished",
        };
        Ok(told(maker.account(), id, version, status))
    }

    async fn listed(&self, maker: &Maker, call: &ToolCall) -> Result<Value, Stopped> {
        let wanted = call.id_if_any("listingIdOverride", "lst")?;
        let mut body = named(call)?;
        let item = call.id("inventoryItemId", "inv")?;
        body.insert("inventoryItemId".into(), item.as_str().into());
        priced(call, &mut body)?;
        body.insert("quantityCap".into(), units(call, "quantityCap", "")?);
        if let Some(limits) = limits(call)? {
            body.insert("purchaseLimits".into(), limits);
        }
        if let Some(wanted) = wanted {
            if wanted.len() < 5 || !is_id(&wanted) {
                return Err(Stopped::told(NO_LISTING_ID));
            }
            body.insert("listingIdOverride".into(), wanted.into());
        }
        target(&item)?;
        let of = Sources {
            terms: &self.terms,
            stock: &self.stock,
        };
        let (headers, body) = (&HeaderMap::new(), &Value::from(body));
        let made = listing_create::made(&self.db, of, maker, headers, body).await;
        let mut made = made.map_err(refused)?.body;
        let id = made["id"].as_str().unwrap_or_default();
        let mut told = told(maker.account(), id, version(&made)?, "draft");
        told["inventoryItemId"] = item.into();
        told["feeQuoteFingerprint"] = made["feeQuoteFingerprint"].take();
        Ok(told)
    }
}

fn told(account: &str, id: &str, version: i64, status: &str) -> Value {
    receipt(account, ["listings", "listingId"], (id, version), status)
}

fn version(made: &Value) -> Result<i64, Failed> {
    let version = made["version"].as_i64();
    version.ok_or_else(|| Failed("a change of a listing has no version".into()))
}

/// `readListingAttempt`: the name of a change and its hash, as they were sent.
fn named(call: &ToolCall) -> Result<Map<String, Value>, Stopped> {
    let key = given(call, "idempotencyKey");
    if Key::given(key).is_none() {
        fits(&[issues::odd(NAME, &json!([]))])?;
    }
    let hash = given(call, "requestHash");
    if !batches::is_hash(hash) {
        fits(&[issues::odd(HASH, &json!([]))])?;
    }
    let named = [("idempotencyKey", key), ("requestHash", hash)];
    let named = named.map(|(name, text)| (name.to_owned(), text.into()));
    Ok(named.into_iter().collect())
}

/// `readRequiredPriceCurrencyCode`, after the amount.
fn priced(call: &ToolCall, body: &mut Map<String, Value>) -> Result<(), Stopped> {
    let amount = required(call, "priceAmount")?;
    let code = required(call, "priceCurrencyCode")?;
    if currency(Some(&code.as_str().into())).is_none() {
        return Err(Stopped::told(NO_CODE));
    }
    body.insert("priceAmount".into(), amount.into());
    body.insert("priceCurrencyCode".into(), code.into());
    Ok(())
}

/// `readOptionalPositiveInteger`: a number of units, or null for none.
fn units(call: &ToolCall, name: &str, of: &str) -> Result<Value, Stopped> {
    let units = call.whole(name, 1.0);
    let words = |NotWhole| Stopped::Told(format!("{of}{name} must be a positive integer."));
    Ok(json!(units.map_err(words)?))
}

/// `readPurchaseLimits`
fn limits(call: &ToolCall) -> Result<Option<Value>, Stopped> {
    let Some(Value::Object(limits)) = call.arguments.get("purchaseLimits") else {
        return Ok(None);
    };
    let limits = &ToolCall {
        tool: call.tool,
        arguments: limits.clone(),
        caller: None,
        acting: None,
        is_operators: false,
        origin: String::new(),
        trace: None,
    };
    let read = LIMITS.into_iter().map(|name| {
        let units = units(limits, name, "purchaseLimits.")?;
        Ok((name, units))
    });
    Ok(Some(read.collect::<Result<Value, Stopped>>()?))
}

/// `marketplaceRecoveryTargetSchema`: what a change is of.
fn target(id: &str) -> Result<(), Stopped> {
    let path = &json!(["target", "id"]);
    let mut issues = Vec::new();
    if id.chars().count() > LONGEST_ID {
        issues.push(issues::long(LONGEST_ID as i64, path));
    }
    if !attempts::is_plain(id, attempts::OF_AN_ID) {
        issues.push(issues::odd(ID, path));
    }
    fits(&issues)
}

/// Why a change was not made, as its command says it. A route tells some of it in other words, for a page.
fn refused(stop: Stop) -> Stopped {
    let words = match stop {
        Stop::Because(_, why) => return Stopped::Told(why.into_owned()),
        Stop::Overtaken => BEHIND,
        Stop::Awaited(why) => why,
        Stop::Failed(failed) => return failed.into(),
        Stop::Told(answer) if answer.body["error"]["code"] == "listing_evidence_incomplete" => {
            NOT_READY
        }
        Stop::Refused(Refused::Loading) => {
            return Stopped::Told(format!("{STILL_LOADING} {ASK_ANEW}"));
        }
        Stop::Refused(Refused::Fee) => BELOW_FEE,
        Stop::Refused(Refused::NoItem) => create::NO_ITEM,
        Stop::Refused(Refused::Unmeasured) => create::UNMEASURED,
        Stop::Refused(Refused::SoldOut) => engine::SOLD_OUT,
        Stop::Refused(Refused::Uncertified) => engine::UNCERTIFIED,
        Stop::Refused(Refused::Full) => FULL,
        Stop::Refused(Refused::Misnamed(misnamed)) => match misnamed {
            Misnamed::Unnamed => Trouble::Unnamed.told().1,
            Misnamed::Conflict => Trouble::Reused.told().1,
            Misnamed::Unmatched => Trouble::Unmatched.told().1,
            Misnamed::Incomplete => Trouble::HistoryIncomplete.told().1,
        },
        stop => {
            return match answered(Err(stop)) {
                Ok(answer) => words(&answer).map_or_else(|stopped| stopped, Stopped::told),
                Err(failed) => failed.into(),
            };
        }
    };
    Stopped::told(words)
}

#[cfg(test)]
mod tests {
    use super::{super::tests::call, *};

    const KEY: &str = "0123456789abcdefghijkl";

    fn issues_of(done: Result<(), Stopped>) -> Vec<Value> {
        let Err(Stopped::Told(words)) = done else {
            return Vec::new();
        };
        serde_json::from_str(&words).unwrap()
    }

    #[test]
    fn a_name_and_a_hash_are_taken_as_they_were_sent() {
        let of = |key: &str, hash: &str| {
            let given = json!({ "idempotencyKey": key, "requestHash": hash });
            named(&call(REPRICE, given)).map(Value::from)
        };
        let hash = "a".repeat(64);
        let sent = json!({ "idempotencyKey": KEY, "requestHash": hash });
        assert_eq!(of(KEY, &hash), Ok(sent));
        for (key, hash, pattern) in [
            (" 0123456789abcdefghijkl", &*hash, NAME),
            ("short", "", NAME),
            (KEY, "", HASH),
            (KEY, &"A".repeat(64), HASH),
        ] {
            let issues = issues_of(of(key, hash).map(|_| ()));
            assert_eq!((issues.len(), &issues[0]["pattern"]), (1, &json!(pattern)));
        }
    }

    #[test]
    fn an_id_can_be_too_long_and_odd_at_once() {
        assert_eq!(target("lst_1"), Ok(()));
        assert_eq!(target(&"a".repeat(1024)), Ok(()));
        for (id, codes) in [
            ("a".repeat(1025), &["too_big"][..]),
            ("a b".into(), &["invalid_format"]),
            ("\u{e9}".repeat(600), &["invalid_format"]),
            (" ".repeat(1025), &["too_big", "invalid_format"]),
        ] {
            let issues = issues_of(target(&id));
            let told: Vec<_> = issues.iter().map(|issue| &issue["code"]).collect();
            assert_eq!(told, codes);
        }
    }

    #[test]
    fn units_are_counted_from_one() {
        let of = |given: Value| limits(&call(CREATE, json!({ "purchaseLimits": given })));
        assert_eq!(limits(&call(CREATE, json!({}))), Ok(None));
        let none = json!({
            "maxUnitsPerOrder": null, "maxUnitsPerDay": 2.0, "maxUnitsPerCustomerAccount": null,
        });
        assert_eq!(of(json!({ "maxUnitsPerDay": 2 })), Ok(Some(none)));
        let words = "purchaseLimits.maxUnitsPerDay must be a positive integer.";
        assert_eq!(
            of(json!({ "maxUnitsPerDay": 0 })),
            Err(Stopped::told(words))
        );
    }

    #[test]
    fn a_refusal_has_the_words_of_its_command() {
        for (stop, words) in [
            (Refused::Rejected.because("Gone."), "Gone."),
            (Refused::Fee.into(), BELOW_FEE),
            (Refused::Missing.into(), "Listing not found."),
            (Refused::Full.into(), FULL),
            (Stop::Overtaken, BEHIND),
            (Stop::Awaited("It waits."), "It waits."),
            (
                Misnamed::Unmatched.into(),
                "The Marketplace request hash does not match the command.",
            ),
        ] {
            assert_eq!(refused(stop), Stopped::told(words));
        }
        let Stopped::Told(words) = refused(Refused::Loading.into()) else {
            panic!("it is told")
        };
        assert!(words.starts_with(STILL_LOADING) && words.ends_with(ASK_ANEW));
        let failed = refused(Stop::Failed(Failed("a connection was lost".into())));
        assert!(matches!(failed, Stopped::Failed(_)));
    }
}
