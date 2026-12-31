//! What a buyer changes of a policy of theirs, under a name given to the change: a buyer makes one, is shown what
//! it would come to, allows just that, pauses it and stops it. `route.ts`, `runtime.ts` and `domain.ts` of the
//! offer policies, and `offer-targets` of Pricing.
//!
//! What is shown is decided from the offers and the prices as they are read. The append names the version of
//! every offer in it, so none of them is another by the time it is stored.

use crate::{
    attempts::{Attempt, Done, OFFER_POLICY, is_name},
    batches::sha256,
    changes::{Maker, Stop, event, odd, sent, too_large},
    offer::{self, MOST_EVENTS, Offers, Standing, standing},
    offer_changes::{earlier, history, incomplete, suits},
    offer_policies::{self, Policy, is_identity},
    refused, streams, text,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Append, Expected, NewEvent, Pool, now};
use chase_sets_marketplace_managed_offer_work_runner::{
    offer::BOUND,
    policy::Policy as Authority,
    target::{Price, evaluate},
};
use chase_sets_marketplace_offer_policy_runner::{
    AUTHORIZED, CREATED, PAUSED, PREVIEWED, STOPPED,
    schema::{hex64, identity, safe_integer, terms},
};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    slice,
};

pub const TOO_MANY: &str =
    "That's too many offers to choose at once, so nothing was changed. Choose fewer and try again.";
/// `loadBuyerOfferMarketPrices`
const PRICES: &str = "SELECT estimate.catalog_catalog_item_id AS catalog_item_id, estimate.product_id, \
    estimate.estimate_version::text AS estimate_version, estimate.amount::text AS amount, \
    estimate.currency_code, estimate.estimated_at, estimate.fresh_until \
    FROM (SELECT DISTINCT catalog_item_id, product_id \
    FROM unnest($1::text[], $2::text[]) AS selected(catalog_item_id, product_id)) AS selected \
    JOIN pricing_market_price_estimates AS estimate \
    ON estimate.catalog_catalog_item_id = selected.catalog_item_id \
    AND estimate.product_id = selected.product_id";

/// What a buyer does with a policy.
#[derive(Debug, PartialEq)]
enum Step {
    Create,
    /// Asks what these terms would come to.
    Preview(Value),
    /// Allows what the preview of this name showed.
    Authorize(String),
    Pause,
    Stop,
}

/// `buyerOfferPolicyRequestSchema`
#[derive(Debug, PartialEq)]
struct Asked {
    step: Step,
    name: String,
    operation: String,
    expected: i64,
    /// All of it but the name, in the order it is hashed in.
    request: Value,
}

impl Asked {
    /// None for what is no request.
    fn read(body: &Value) -> Option<Self> {
        let sent = body.as_object()?;
        let kind = body["type"].as_str()?;
        let operation = identity(sent.get("operationId"))?;
        let expected = safe_integer(sent.get("expectedVersion")).filter(|version| *version >= 0)?;
        let name = body["attemptId"].as_str().filter(|name| is_name(name))?;
        let mut request = json!({
            "type": kind,
            "operationId": operation,
            "expectedVersion": expected,
        });
        let step = match kind {
            "CreateBuyerOfferPolicy" => Step::Create,
            "PreviewBuyerOfferPolicy" => {
                let named = sent.get("terms");
                let shown = terms(named)?;
                // Only what was stored long ago has it.
                if named?.get("itemCommitmentAllowance").is_some() {
                    return None;
                }
                request["terms"] = shown.clone();
                Step::Preview(shown)
            }
            "AuthorizeBuyerOfferPolicy" => {
                let preview = hex64(sent.get("previewId"))?;
                request["previewId"] = preview.into();
                request["consent"] = body["consent"].as_bool().filter(|consent| *consent)?.into();
                Step::Authorize(preview.to_owned())
            }
            "PauseBuyerOfferPolicy" => Step::Pause,
            "StopBuyerOfferPolicy" => Step::Stop,
            _ => return None,
        };
        let is_known = |name: &String| name == "attemptId" || request.get(name).is_some();
        sent.keys().all(is_known).then(|| Self {
            step,
            name: name.to_owned(),
            operation: operation.to_owned(),
            expected,
            request,
        })
    }
}

pub fn told(status: StatusCode, code: &str) -> Stop {
    Stop::Told(Box::new(refused(status, code)))
}

pub fn invalid() -> Answer {
    refused(StatusCode::BAD_REQUEST, "invalid_authority")
}

/// The policy, or an offer in it, does not allow what is asked.
fn unfit() -> Stop {
    told(StatusCode::CONFLICT, "invalid_authority")
}

/// What the caller saw is no longer so.
pub fn stale() -> Stop {
    told(StatusCode::CONFLICT, "stale_preview")
}

/// `POST /account/offer-policies/{id}/commands`
pub async fn command(
    db: &Pool,
    market: &Pool,
    maker: &Maker,
    id: &str,
    body: Body,
) -> Result<Answer, Failed> {
    let body = match sent(body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let asked = body.as_ref().and_then(Asked::read);
    let Some(asked) = asked.filter(|_| is_identity(id)) else {
        return Ok(invalid());
    };
    match commanded(db, market, maker, id, &asked).await {
        Ok(done) => Ok(Answer::ok(done.whole.unwrap_or_default())),
        Err(stop) => refusal(stop),
    }
}

/// `app.onError`: a code without a word.
pub fn refusal(stop: Stop) -> Result<Answer, Failed> {
    match stop {
        Stop::Told(answer) => Ok(*answer),
        Stop::Overtaken => refusal(stale()),
        Stop::Attempt(trouble) => Ok(refused(StatusCode::CONFLICT, trouble.told().0)),
        Stop::Failed(failed) => Err(failed),
        _ => Err(Failed("a policy has no such refusal".into())),
    }
}

/// An offer that a change of a policy is decided from, and what the change does to it.
struct Guard {
    id: String,
    stream: String,
    version: i64,
    events: Vec<NewEvent>,
}

/// `execute`
async fn commanded(
    db: &Pool,
    market: &Pool,
    maker: &Maker,
    id: &str,
    asked: &Asked,
) -> Result<Done, Stop> {
    let buyer = maker.account();
    let attempt = Attempt::named(&OFFER_POLICY, buyer, id, &asked.name, &asked.request)?;
    if let Some(first) = earlier(db, maker, &attempt).await? {
        return Ok(first);
    }
    let stream = offer_policies::stream(id);
    let facts = history(db, &stream).await?;
    let policy = Policy::read(&facts).ok_or_else(incomplete)?;
    let is_unmade = asked.step == Step::Create && policy.id.is_none();
    if !is_unmade && !policy.is_of(buyer) {
        return Err(told(StatusCode::NOT_FOUND, "not_found"));
    }
    let actor = &maker.context.performed_by_user_id;
    let hash = sha256(&js::stringify(&json!({
        "policyId": id,
        "actorUserId": actor,
        "buyerAccountId": buyer,
        "request": asked.request,
    })));
    let version = policy.version;
    let is_same = |payload: &Value| payload["operationId"] == *asked.operation;
    let prior = facts.iter().find(|fact| is_same(&fact.payload));
    let (next, events, guards) = match prior {
        Some(prior) if prior.payload["requestHash"] != *hash => {
            return Err(told(StatusCode::CONFLICT, "operation_conflict"));
        }
        // It is done, and only its name is new.
        Some(_) => (policy, Vec::new(), Vec::new()),
        None if asked.expected != version => return Err(stale()),
        None => {
            let at = now();
            let audit = json!({
                "schemaVersion": 1,
                "policyId": id,
                "buyerAccountId": buyer,
                "actorUserId": actor,
                "operationId": asked.operation,
                "requestHash": hash,
                "recordedAt": at,
            });
            let (change, guards) =
                decided(db, market, &policy, id, buyer, &asked.step, &at).await?;
            match change {
                Some((kind, more)) => {
                    let data = with(audit, more);
                    let next = policy.after(kind, &data);
                    // No price of an offer is one that no command writes, and every other part was read.
                    let next = next.ok_or_else(|| Stop::Told(Box::new(invalid())))?;
                    (next, vec![event(kind, data)], guards)
                }
                None => (policy, Vec::new(), guards),
            }
        }
    };
    let after = next.version;
    let seen = offer_policies::told(db, buyer, &[next], &mut Offers::default()).await;
    let mut seen = seen
        .map_err(|refused| Stop::Told(Box::new(refused)))?
        .remove(0);
    for guard in guards.iter().filter(|guard| !guard.events.is_empty()) {
        seen["offerVersions"][&guard.id] = (guard.version + guard.events.len() as i64).into();
    }
    let guarded = guards
        .iter()
        .map(|guard| (&guard.stream, guard.version, &guard.events));
    let change: Vec<Append<'_>> = [(&stream, version, &events)]
        .into_iter()
        .chain(guarded)
        .map(|(stream, version, events)| Append {
            stream,
            expected: Expected::Version(version),
            context: &maker.context,
            events,
        })
        .collect();
    let done = Done {
        id: id.to_owned(),
        whole: Some(seen),
        version: after,
        ..Done::default()
    };
    let made = attempt.commit(db, maker, &change, done).await;
    // An event says every offer that is chosen, with all that is known of it.
    made.map_err(|stop| match stop == too_large() {
        true => Stop::told(StatusCode::BAD_REQUEST, "validation_failed", TOO_MANY),
        false => stop,
    })
}

/// What an event says beside who asked for it.
fn with(mut audit: Value, more: Value) -> Value {
    if let (Some(data), Value::Object(more)) = (audit.as_object_mut(), more) {
        data.extend(more);
    }
    audit
}

type Change = Option<(&'static str, Value)>;

/// The event a step comes to, none where the policy stands so already, and the offers it is decided from.
async fn decided(
    db: &Pool,
    market: &Pool,
    policy: &Policy,
    id: &str,
    buyer: &str,
    step: &Step,
    at: &str,
) -> Result<(Change, Vec<Guard>), Stop> {
    let terms = match step {
        Step::Preview(terms) => terms,
        Step::Authorize(_) => Some(&policy.preview["terms"])
            .filter(|terms| !terms.is_null())
            .ok_or_else(stale)?,
        _ => return Ok((settled(policy, step, at)?, Vec::new())),
    };
    if !is_consistent(policy, terms) {
        return Err(unfit());
    }
    let offers = selected(db, id, buyer, terms).await?;
    let outcomes = outcomes(market, policy, terms, &offers).await?;
    let is_shown = is_same(&outcomes, &policy.preview["outcomes"]);
    if matches!(step, Step::Authorize(_)) && !is_shown {
        return Err(stale());
    }
    let guards = offers.iter().map(|Standing { offer, .. }| {
        let bound = json!({ "offerId": offer.id, "buyerAccountId": buyer, "policyId": id });
        let is_new = matches!(step, Step::Authorize(_)) && offer.policy.is_none();
        Guard {
            id: offer.id.clone(),
            stream: offer::stream(&offer.id),
            version: offer.version,
            events: is_new.then(|| event(BOUND, bound)).into_iter().collect(),
        }
    });
    let guards = guards.collect();
    let change = match step {
        Step::Preview(terms) if policy.status != "stopped" => {
            let version = policy.version + 1;
            let mut shown = json!({
                "policyId": id,
                "policyVersion": version,
                "terms": terms,
                "outcomes": outcomes,
            });
            shown["previewId"] = sha256(&js::stringify(&shown)).into();
            Some((PREVIEWED, shown))
        }
        _ => settled(policy, step, at)?,
    };
    Ok((change, guards))
}

/// `decideBuyerOfferPolicy`, for a policy of the caller's. A preview is given to one that is not stopped.
fn settled(policy: &Policy, step: &Step, at: &str) -> Result<Change, Stop> {
    let change = |kind| Ok(Some((kind, json!({}))));
    match (step, policy.status) {
        (Step::Create, _) if policy.id.is_none() => change(CREATED),
        (Step::Create, _) => Err(unfit()),
        (Step::Stop, "stopped") | (Step::Pause, "paused") => Ok(None),
        (_, "stopped") => Err(unfit()),
        (Step::Stop, _) => change(STOPPED),
        (Step::Pause, "active") => change(PAUSED),
        (Step::Authorize(preview), _) => {
            let shown = &policy.preview;
            if shown["previewId"] != **preview || shown["policyVersion"] != policy.version {
                return Err(stale());
            }
            let mut allowed = shown.clone();
            allowed["revision"] = (policy.revision + 1).into();
            allowed["consentedAt"] = at.into();
            Ok(Some((AUTHORIZED, allowed)))
        }
        _ => Err(unfit()),
    }
}

fn listed(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

/// `validateBuyerOfferPolicyTerms`, for terms that were read as such.
fn is_consistent(policy: &Policy, terms: &Value) -> bool {
    let is_unique = |items: &Value, name: &str| {
        let mut seen = HashSet::new();
        listed(items)
            .iter()
            .all(|item| seen.insert(item[name].as_str()))
    };
    let offers = &terms["offers"];
    is_unique(offers, "offerId")
        && listed(offers)
            .iter()
            .all(|offer| is_unique(&offer["selectedOptions"], "dimensionId"))
        && (policy.currency.is_null() || policy.currency == terms["currency"])
}

/// The offers of the terms, in their order, where each is what the terms say it is:
/// `assertBuyerOfferPolicySelection`.
async fn selected(db: &Pool, id: &str, buyer: &str, terms: &Value) -> Result<Vec<Standing>, Stop> {
    let named = listed(&terms["offers"]);
    let names: Vec<String> = named
        .iter()
        .map(|named| offer::stream(named["offerId"].as_str().unwrap_or_default()))
        .collect();
    let read: Vec<&str> = names.iter().map(String::as_str).collect();
    let found = streams::several(db, &read, MOST_EVENTS).await;
    let mut found = found.map_err(|_| incomplete())?;
    let mut offers = Vec::new();
    for name in &names {
        // One without events is no offer.
        let facts = found.remove(name).unwrap_or_else(|| Some(Vec::new()));
        let offer = facts.and_then(|facts| standing(&facts));
        offers.push(offer.ok_or_else(incomplete)?);
    }
    fitting(id, buyer, terms, offers)
}

fn fitting(
    id: &str,
    buyer: &str,
    terms: &Value,
    offers: Vec<Option<Standing>>,
) -> Result<Vec<Standing>, Stop> {
    let named = listed(&terms["offers"]);
    let is_behind = offers.iter().zip(named).any(|(offer, named)| {
        let own = offer.as_ref().map(|standing| &standing.offer);
        let own = own.filter(|offer| offer.buyer == buyer);
        own.is_some_and(|offer| named["offerVersion"] != offer.version)
    });
    if is_behind {
        return Err(stale());
    }
    let mut fitting = Vec::new();
    for (standing, named) in offers.into_iter().zip(named) {
        let Standing { offer, status } = standing.as_ref().ok_or_else(unfit)?;
        let is_open = named["offerId"] == *offer.id
            && offer.buyer == buyer
            && *status == "submitted"
            && offer.policy.as_deref().is_none_or(|policy| policy == id)
            && terms["currency"].as_str() == offer.currency.as_deref();
        if !is_open {
            return Err(unfit());
        }
        suits(named, offer, &offer.price).map_err(|stop| match stop {
            Stop::Refused(_) => unfit(),
            stop => stop,
        })?;
        fitting.extend(standing);
    }
    Ok(fitting)
}

/// `evaluateTargets`, as a policy keeps it: what each offer would ask for at the price its product has now.
async fn outcomes(
    market: &Pool,
    policy: &Policy,
    terms: &Value,
    offers: &[Standing],
) -> Result<Value, Stop> {
    // One instant for all of them.
    let at = now();
    let part = |of: fn(&Standing) -> &str| offers.iter().map(of).collect::<Vec<_>>();
    let items = part(|standing| &standing.offer.catalog_item);
    let products = part(|standing| &standing.offer.product);
    let binds = [Bind::Texts(&items), Bind::Texts(&products)];
    let mut prices = HashMap::new();
    for row in rows::all(market, PRICES, &binds).await? {
        let key = (
            text(&row, "catalog_item_id")?.to_owned(),
            text(&row, "product_id")?.to_owned(),
        );
        prices.insert(key, price(&row)?);
    }
    let mut authority = Authority::default();
    authority.revision = policy.revision + 1;
    authority.terms = Some(terms.clone());
    let outcomes = offers.iter().zip(listed(&terms["offers"])).map(
        |(Standing { offer, .. }, named)| -> Result<Value, Stop> {
            let price = prices.get(&(offer.catalog_item.clone(), offer.product.clone()));
            let target = evaluate(offer, &authority, named, price, &at).map_err(|_| odd())?;
            let result = match target.amount {
                Ok(amount) => json!({ "status": "target", "unitItemAmount": amount, "evidence": target.evidence }),
                Err(reason) => json!({ "status": "held", "reason": reason, "evidence": target.evidence }),
            };
            Ok(json!({
                "offerId": offer.id,
                "currentUnitItemAmount": offer.price,
                "result": result,
            }))
        },
    );
    outcomes.collect()
}

/// The amount an offer of an active policy would ask for now, or none while it is held.
pub async fn target(
    market: &Pool,
    policy: &Policy,
    offer: &Standing,
) -> Result<Option<String>, Stop> {
    let mut terms = policy.authority.clone();
    // The policy may name other offers too, each at its own maximum.
    if let Some(offers) = terms["offers"].as_array_mut() {
        offers.retain(|named| named["offerId"] == *offer.offer.id);
    }
    let outcomes = outcomes(market, policy, &terms, slice::from_ref(offer)).await?;
    let amount = &outcomes[0]["result"]["unitItemAmount"];
    Ok(amount.as_str().map(str::to_owned))
}

fn price(row: &crate::Row) -> Result<Price, Failed> {
    let at = |column| match time::parse(text(row, column)?) {
        Parsed::Ms(ms) => Ok(ms),
        _ => Err(rows::unread()),
    };
    let text = |column| text(row, column).map(str::to_owned);
    Ok(Price {
        version: text("estimate_version")?,
        amount: text("amount")?,
        currency: text("currency_code")?,
        estimated: at("estimated_at")?,
        fresh: at("fresh_until")?,
    })
}

/// Whether two previews come to the same, whenever each was made: `stableEvidence`.
fn is_same(one: &Value, other: &Value) -> bool {
    js::identity(&timeless(one)) == js::identity(&timeless(other))
}

fn timeless(value: &Value) -> Value {
    match value {
        Value::Array(items) => items.iter().map(timeless).collect(),
        Value::Object(fields) => {
            let kept = fields.iter().filter(|(name, _)| *name != "evaluatedAt");
            let kept = kept.map(|(name, value)| (name.clone(), timeless(value)));
            Value::Object(kept.collect())
        }
        value => value.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_marketplace_managed_offer_work_runner::offer::Offer;

    const PREVIEW: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    fn body(kind: &str) -> Value {
        json!({
            "type": kind,
            "operationId": "op_1",
            "expectedVersion": 1,
            "attemptId": "a_name_of_22_characters",
        })
    }

    fn wanted() -> Value {
        json!({
            "currency": "USD",
            "offers": [{
                "offerId": "off_1",
                "offerVersion": 3,
                "catalogItemId": "cat_1",
                "productId": "prd_1",
                "selectedOptions": [{ "dimensionId": "a", "optionId": "b" }],
                "quantity": 2,
                "maximumUnitItemAmount": "12.00",
            }],
        })
    }

    fn asked_for() -> Value {
        terms(Some(&wanted())).unwrap()
    }

    #[test]
    fn a_request_is_read_whole_or_not_at_all() {
        for (kind, step) in [
            ("CreateBuyerOfferPolicy", Step::Create),
            ("PauseBuyerOfferPolicy", Step::Pause),
            ("StopBuyerOfferPolicy", Step::Stop),
        ] {
            assert_eq!(Asked::read(&body(kind)).unwrap().step, step);
            for (name, value) in [
                ("operationId", json!("an id")),
                ("operationId", Value::Null),
                ("expectedVersion", json!(-1)),
                ("expectedVersion", json!(0.5)),
                ("expectedVersion", json!("1")),
                ("attemptId", json!("short")),
                ("consent", json!(true)),
                ("terms", wanted()),
                ("more", Value::Null),
            ] {
                let mut body = body(kind);
                body[name] = value;
                assert_eq!(Asked::read(&body), None, "{kind} {name}");
            }
        }
        for body in [json!([]), json!(1), body("Accept"), json!({})] {
            assert_eq!(Asked::read(&body), None);
        }
    }

    #[test]
    fn a_request_is_hashed_in_its_own_order() {
        let mut shown = body("PreviewBuyerOfferPolicy");
        assert_eq!(Asked::read(&shown), None);
        shown["terms"] = wanted();
        shown["expectedVersion"] = json!(1.0);
        let asked = Asked::read(&shown).unwrap();
        assert_eq!(asked.step, Step::Preview(asked_for()));
        assert_eq!(
            js::stringify(&asked.request),
            r#"{"type":"PreviewBuyerOfferPolicy","operationId":"op_1","expectedVersion":1,"terms":{"currency":"USD","adjustmentBps":0,"offers":[{"offerId":"off_1","offerVersion":3,"catalogItemId":"cat_1","productId":"prd_1","selectedOptions":[{"dimensionId":"a","optionId":"b"}],"quantity":2,"maximumUnitItemAmount":"12.00"}]}}"#
        );
        shown["terms"]["itemCommitmentAllowance"] = "1.00".into();
        assert_eq!(Asked::read(&shown), None);
        let mut allowed = body("AuthorizeBuyerOfferPolicy");
        allowed["previewId"] = PREVIEW.into();
        for consent in [Value::Null, json!(false), json!("true")] {
            allowed["consent"] = consent;
            assert_eq!(Asked::read(&allowed), None);
        }
        allowed["consent"] = true.into();
        let asked = Asked::read(&allowed).unwrap();
        assert_eq!(asked.request["consent"], true);
        assert_eq!(asked.step, Step::Authorize(PREVIEW.into()));
    }

    fn policy(status: &'static str) -> Policy {
        let mut policy = Policy::read(&[]).unwrap();
        policy.id = Some("bop_1".into());
        policy.buyer = Some("acc_1".into());
        policy.status = status;
        policy.version = 4;
        policy.revision = 2;
        policy
    }

    #[test]
    fn a_policy_goes_where_its_step_leads_or_nowhere() {
        let after = |status, step: Step| {
            let settled = settled(&policy(status), &step, "now");
            settled.map(|change| change.map(|(kind, _)| kind))
        };
        for (status, pause, stop) in [
            ("draft", Err(unfit()), Ok(Some(STOPPED))),
            ("active", Ok(Some(PAUSED)), Ok(Some(STOPPED))),
            ("paused", Ok(None), Ok(Some(STOPPED))),
            ("stopped", Err(unfit()), Ok(None)),
        ] {
            assert_eq!(after(status, Step::Pause), pause, "{status}");
            assert_eq!(after(status, Step::Stop), stop, "{status}");
            assert_eq!(after(status, Step::Create), Err(unfit()));
        }
        let none = Policy::read(&[]).unwrap();
        assert_eq!(
            settled(&none, &Step::Create, "now"),
            Ok(Some((CREATED, json!({}))))
        );
    }

    #[test]
    fn a_buyer_allows_only_what_was_shown_last() {
        let allow = |policy: &Policy, preview: &str| {
            settled(policy, &Step::Authorize(preview.into()), "now")
        };
        let mut shown = policy("active");
        assert_eq!(allow(&shown, PREVIEW), Err(stale()));
        shown.preview = json!({ "previewId": PREVIEW, "policyVersion": 4, "terms": asked_for() });
        let (kind, data) = allow(&shown, PREVIEW).unwrap().unwrap();
        assert_eq!((kind, &data["revision"]), (AUTHORIZED, &json!(3)));
        assert_eq!(data["terms"], asked_for());
        assert_eq!(data["consentedAt"], "now");
        assert_eq!(allow(&shown, &"a".repeat(64)), Err(stale()));
        shown.version = 5;
        assert_eq!(allow(&shown, PREVIEW), Err(stale()));
        shown.status = "stopped";
        assert_eq!(allow(&shown, PREVIEW), Err(unfit()));
    }

    #[test]
    fn terms_name_each_offer_once_and_keep_their_currency() {
        let mut held = policy("active");
        assert!(is_consistent(&held, &asked_for()));
        held.currency = "USD".into();
        assert!(is_consistent(&held, &asked_for()));
        held.currency = "CAD".into();
        assert!(!is_consistent(&held, &asked_for()));
        let open = policy("draft");
        let mut twice = asked_for();
        let first = twice["offers"][0].clone();
        twice["offers"].as_array_mut().unwrap().push(first);
        assert!(!is_consistent(&open, &twice));
        let mut twice = asked_for();
        let options = &mut twice["offers"][0]["selectedOptions"];
        *options = json!([{ "dimensionId": "a", "optionId": "b" }, { "dimensionId": "a", "optionId": "c" }]);
        assert!(!is_consistent(&open, &twice));
    }

    fn offered() -> Standing {
        Standing {
            offer: Offer {
                id: "off_1".into(),
                buyer: "acc_1".into(),
                catalog_item: "cat_1".into(),
                product: "prd_1".into(),
                options: json!([{ "dimensionId": "a", "optionId": "b" }]),
                quantity: 2,
                price: "12.00".into(),
                currency: Some("USD".into()),
                open: true,
                version: 3,
                ..Offer::default()
            },
            status: "submitted",
        }
    }

    #[test]
    fn an_offer_is_taken_only_as_the_terms_have_it() {
        let taken = |offer| fitting("bop_1", "acc_1", &asked_for(), vec![offer]);
        assert_eq!(taken(Some(offered())), Ok(vec![offered()]));
        assert_eq!(taken(None), Err(unfit()));
        type Change = fn(&mut Standing);
        let cases: [(Change, Result<(), Stop>); 11] = [
            (|own| own.offer.policy = Some("bop_1".into()), Ok(())),
            (|own| own.offer.policy = Some("bop_2".into()), Err(unfit())),
            (|own| own.offer.version = 4, Err(stale())),
            // Of another's nothing is told.
            (
                |other| {
                    other.offer.version = 4;
                    other.offer.buyer = "acc_2".into();
                },
                Err(unfit()),
            ),
            (|own| own.status = "paused", Err(unfit())),
            (|own| own.offer.currency = None, Err(unfit())),
            (|own| own.offer.price = "12.01".into(), Err(unfit())),
            (|own| own.offer.quantity = 1, Err(unfit())),
            (|own| own.offer.product = "prd_2".into(), Err(unfit())),
            (|own| own.offer.options = json!([]), Err(unfit())),
            (|own| own.offer.price = "twelve".into(), Err(odd())),
        ];
        for (n, (change, right)) in cases.into_iter().enumerate() {
            let mut offer = offered();
            change(&mut offer);
            assert_eq!(taken(Some(offer)).map(|_| ()), right, "{n}");
        }
    }

    #[test]
    fn two_previews_are_the_same_whenever_they_were_made() {
        let one = json!([{ "result": { "evidence": { "evaluatedAt": "a", "amount": "1.00" } } }]);
        let mut other =
            json!([{ "result": { "evidence": { "amount": "1.00", "evaluatedAt": "b" } } }]);
        assert!(is_same(&one, &other));
        other[0]["result"]["evidence"]["amount"] = "1.01".into();
        assert!(!is_same(&one, &other));
        assert!(!is_same(&one, &Value::Null));
    }

    #[test]
    fn a_refusal_is_a_code_without_a_word() {
        let answer = refusal(Stop::Overtaken).unwrap();
        assert_eq!(answer.status, 409);
        assert_eq!(answer.body, json!({ "error": { "code": "stale_preview" } }));
        let answer = refusal(incomplete()).unwrap();
        assert_eq!(answer.body["error"]["code"], "history_incomplete");
        assert!(refusal(odd()).is_err());
    }
}
