//! What a buyer lets be done with some of the buyer's offers as prices move, and what the buyer is shown
//! before allowing it: `runtime.ts` and `domain.ts` of the offer policies. Each is told by its events and
//! those of its offers; the read model only says which there are.

use crate::{
    SAFE,
    offer::{MOST_EVENTS, Offers},
    refused, streams,
};
use chase_sets_api_mounts::{
    Answer, Failed, Query, coerce,
    rows::{self, Bind, whole},
};
use chase_sets_event_store::Pool;
use chase_sets_marketplace_offer_policy_runner::{
    AUTHORIZED, CREATED, PAUSED, PREVIEWED, STOPPED,
    schema::{self, decode, safe_integer},
};
use chase_sets_projection_runner::{Fact, js};
use http::StatusCode;
use serde_json::{Value, json};
use std::collections::HashSet;

/// How many policies a page has, and how many offers may be asked after.
const MOST: usize = 100;

const PAGE: &str = "SELECT state->>'policyId' AS named FROM marketplace_buyer_offer_policy_pages \
    WHERE buyer_account_id = $1 AND policy_id > $2 \
    AND (cardinality($4::text[]) = 0 OR policy_id IN ( \
    SELECT policy_id FROM marketplace_buyer_offer_policy_memberships WHERE offer_id = ANY($4::text[]) \
    ) OR EXISTS ( \
    SELECT 1 FROM jsonb_array_elements(state->'preview'->'terms'->'offers') AS selected \
    WHERE selected->>'offerId' = ANY($4::text[]))) \
    ORDER BY policy_id LIMIT $3";

/// A policy as its events leave it.
#[derive(Clone, Debug, PartialEq)]
pub struct Policy {
    pub id: Option<String>,
    pub buyer: Option<String>,
    pub status: &'static str,
    pub revision: i64,
    /// Of the terms last allowed, and kept for good.
    pub currency: Value,
    pub authority: Value,
    pub preview: Value,
    pub version: i64,
}

impl Policy {
    const NONE: Self = Self {
        id: None,
        buyer: None,
        status: "draft",
        revision: 0,
        currency: Value::Null,
        authority: Value::Null,
        preview: Value::Null,
        version: 0,
    };

    /// None for a history no command writes.
    pub fn read(facts: &[Fact]) -> Option<Self> {
        let mut policy = Self::NONE;
        for fact in facts {
            policy = policy.after(&fact.kind, &fact.payload)?;
            policy.version = fact.version;
        }
        Some(policy)
    }

    /// The policy after one event more, none for one that no command writes.
    pub fn after(self, kind: &str, payload: &Value) -> Option<Self> {
        let told = decode(kind, payload.as_object()?)?;
        let mut policy = Self {
            version: self.version + 1,
            ..self
        };
        match kind {
            CREATED => {
                policy = Self {
                    id: Some(told.policy_id.to_owned()),
                    buyer: Some(told.buyer_account_id.to_owned()),
                    version: policy.version,
                    ..Self::NONE
                }
            }
            PREVIEWED => policy.preview = shown(told.preview?),
            AUTHORIZED => {
                policy.status = "active";
                policy.revision = told.revision?;
                policy.authority = told.preview?.terms;
                policy.currency = policy.authority["currency"].clone();
                policy.preview = Value::Null;
            }
            PAUSED | STOPPED => {
                policy.status = if kind == PAUSED { "paused" } else { "stopped" };
                policy.preview = Value::Null;
            }
            // What was once counted as spent changes nothing now.
            _ => {}
        }
        Some(policy)
    }

    pub fn is_of(&self, buyer: &str) -> bool {
        self.buyer.as_deref() == Some(buyer)
    }

    /// The offers of the terms allowed and of those shown.
    fn offers(&self) -> Vec<&str> {
        let terms = [&self.authority, &self.preview["terms"]].into_iter();
        let offers = terms.filter_map(|terms| terms["offers"].as_array());
        offers
            .flatten()
            .filter_map(|offer| offer["offerId"].as_str())
            .collect()
    }

    /// `serializeBuyerOfferPolicy`
    fn told(&self, buyer: &str, offers: &Offers) -> Value {
        let currency = match &self.currency {
            Value::Null => &self.preview["terms"]["currency"],
            currency => currency,
        };
        json!({
            "policyId": self.id,
            "status": self.status,
            "version": self.version,
            "revision": self.revision,
            "currency": currency,
            "authority": self.authority,
            "preview": self.preview,
            "offerVersions": versions(offers, &self.offers(), buyer),
        })
    }
}

/// `BuyerOfferPolicyPreview`
fn shown(preview: schema::Preview<'_>) -> Value {
    let mut shown = json!({
        "previewId": preview.preview_id,
        "policyVersion": preview.policy_version,
        "terms": preview.terms,
    });
    if let Some(outcomes) = preview.outcomes {
        shown["outcomes"] = outcomes;
    }
    shown
}

/// `offerPolicyAttemptResultSchema`: a policy as it was told before, in the order it is told in. What else is
/// beside it is left out here.
pub fn stored(result: &Value) -> Option<Value> {
    const STATUSES: [&str; 4] = ["draft", "active", "paused", "stopped"];
    let count = |name: &str| safe_integer(result.get(name)).filter(|count| *count >= 0);
    let or_none = |name: &str, read: fn(&Value) -> Option<Value>| match result.get(name)? {
        Value::Null => Some(Value::Null),
        value => read(value),
    };
    let status = result.get("status")?.as_str()?;
    let versions = result.get("offerVersions")?.as_object()?;
    let is_whole = STATUSES.contains(&status)
        && versions
            .values()
            .all(|version| safe_integer(Some(version)).is_some_and(|version| version >= 0));
    let currency = |code: &Value| {
        let code = code.as_str()?;
        let is_code = code.len() == 3 && code.bytes().all(|one| one.is_ascii_uppercase());
        is_code.then(|| code.into())
    };
    is_whole.then_some(())?;
    Some(json!({
        "policyId": result.get("policyId")?.as_str()?,
        "status": status,
        "version": count("version")?,
        "revision": count("revision")?,
        "currency": or_none("currency", currency)?,
        "authority": or_none("authority", |terms| schema::terms(Some(terms)))?,
        "preview": or_none("preview", |preview| schema::preview(preview.as_object()?).map(shown))?,
        "offerVersions": versions,
    }))
}

/// The version of each of these offers that is the buyer's.
fn versions(offers: &Offers, ids: &[&str], buyer: &str) -> Value {
    let found = offers.of(ids, buyer).into_iter();
    found
        .map(|offer| (offer.id.clone(), offer.version.into()))
        .collect::<crate::Row>()
        .into()
}

/// The stream of a policy.
pub fn stream(id: &str) -> String {
    format!("marketplace.offer-policy-{id}")
}

/// `buyerOfferPolicyIdSchema`
pub fn is_identity(id: &str) -> bool {
    let is_known = |one: u8| one.is_ascii_alphanumeric() || matches!(one, b'_' | b'-');
    (1..=128).contains(&id.len()) && id.bytes().all(is_known)
}

fn invalid(status: StatusCode) -> Answer {
    refused(status, "invalid_authority")
}

/// Whatever keeps events from being read.
fn incomplete() -> Answer {
    refused(StatusCode::CONFLICT, "history_incomplete")
}

/// The policies of these identities, in their order, or why one is not told: its events cannot be read, or
/// it is not the caller's. A database that fails refuses them all.
async fn owned(
    db: &Pool,
    buyer: &str,
    ids: &[&str],
) -> Result<Vec<Result<Policy, Answer>>, Answer> {
    if !ids.iter().all(|id| is_identity(id)) {
        return Err(invalid(StatusCode::BAD_REQUEST));
    }
    let names: Vec<String> = ids.iter().map(|id| stream(id)).collect();
    let named: Vec<&str> = names.iter().map(String::as_str).collect();
    let mut found = Vec::new();
    for named in named.chunks(streams::AT_ONCE) {
        let read = streams::several(db, named, MOST_EVENTS).await;
        let read = read.map_err(|_| incomplete())?;
        found.extend(named.iter().map(|name| {
            let facts = match read.get(*name) {
                Some(facts) => facts.as_deref(),
                None => Some(&[][..]),
            };
            let policy = facts.and_then(Policy::read).ok_or_else(incomplete)?;
            match policy.is_of(buyer) {
                true => Ok(policy),
                false => Err(refused(StatusCode::NOT_FOUND, "not_found")),
            }
        }));
    }
    Ok(found)
}

/// `GET /account/offer-policies/{id}`
pub async fn single(db: &Pool, buyer: &str, id: &str) -> Answer {
    match one(db, buyer, id).await {
        Ok(told) => Answer::ok(told),
        Err(refused) => refused,
    }
}

async fn one(db: &Pool, buyer: &str, id: &str) -> Result<Value, Answer> {
    let found = owned(db, buyer, &[id]).await?.remove(0)?;
    let mut told = told(db, buyer, &[found], &mut Offers::default()).await?;
    Ok(told.remove(0))
}

/// Those of these policies that can be told: one that cannot must not hide the others.
async fn readable(
    db: &Pool,
    buyer: &str,
    ids: &[&str],
    offers: &mut Offers,
) -> Result<Vec<Value>, Answer> {
    let found = owned(db, buyer, ids).await?;
    let found: Vec<Policy> = found.into_iter().flatten().collect();
    told(db, buyer, &found, offers).await
}

/// What each of these policies is told as, with the versions its offers have now.
pub async fn told(
    db: &Pool,
    buyer: &str,
    policies: &[Policy],
    offers: &mut Offers,
) -> Result<Vec<Value>, Answer> {
    let selected: Vec<&str> = policies.iter().flat_map(Policy::offers).collect();
    let read = offers.read(db, &selected).await;
    read.map_err(|_| incomplete())?;
    let told = policies.iter().map(|policy| policy.told(buyer, offers));
    Ok(told.collect())
}

/// What a caller asks a page of policies for.
#[derive(Debug, PartialEq)]
struct Asked<'a> {
    after: &'a str,
    limit: usize,
    offers: Vec<&'a str>,
}

impl<'a> Asked<'a> {
    fn of(query: &'a Query) -> Result<Self, Answer> {
        let number = |name, usual| query.get(name).map_or(usual, coerce::number_of);
        let (limit, offset) = (number("limit", MOST as f64), number("offset", 0.0));
        // The page begins after a policy, and an offset must be a number all the same.
        if limit.fract() != 0.0 || offset.fract() != 0.0 || offset.abs() > SAFE {
            return Err(crate::unread());
        }
        let limit = whole(limit).filter(|limit| (1..=MOST as i64).contains(limit));
        let limit = limit.ok_or_else(|| invalid(StatusCode::CONFLICT))? as usize;
        let after = query.get("after").unwrap_or_default();
        if !after.is_empty() && !is_identity(after) {
            return Err(invalid(StatusCode::BAD_REQUEST));
        }
        let offers: Vec<&str> = query.all("offerId").collect();
        if offers.len() > MOST {
            return Err(invalid(StatusCode::CONFLICT));
        }
        if !offers.iter().all(|id| is_identity(id)) {
            return Err(invalid(StatusCode::BAD_REQUEST));
        }
        Ok(Self {
            after,
            limit,
            offers,
        })
    }

    /// The policies of a page, by what the read model has and what the offers asked after say themselves.
    fn page(&self, found: impl Iterator<Item = String>) -> Vec<String> {
        let is_after = |id: &String| id.encode_utf16().gt(self.after.encode_utf16());
        let found: HashSet<String> = found.filter(is_after).collect();
        let mut page: Vec<String> = found.into_iter().collect();
        js::sort(&mut page);
        page.truncate(self.limit);
        page
    }
}

/// `GET /account/offer-policies`
pub async fn list(db: &Pool, buyer: &str, query: &Query) -> Result<Answer, Failed> {
    let asked = match Asked::of(query) {
        Ok(asked) => asked,
        Err(refused) => return Ok(refused),
    };
    let binds = [
        Bind::Text(buyer),
        Bind::Text(asked.after),
        Bind::Whole(asked.limit as i64),
        Bind::Texts(&asked.offers),
    ];
    let found = rows::all(db, PAGE, &binds).await?;
    let mut offers = Offers::default();
    if offers.read(db, &asked.offers).await.is_err() {
        return Ok(incomplete());
    }
    let known = found.iter().filter_map(|row| row.get("named")?.as_str());
    let bound = offers.of(&asked.offers, buyer).into_iter();
    let bound = bound.filter_map(|offer| offer.policy.as_deref());
    let page = asked.page(known.chain(bound).map(str::to_owned));
    let versions = versions(&offers, &asked.offers, buyer);
    let ids: Vec<&str> = page.iter().map(String::as_str).collect();
    Ok(match readable(db, buyer, &ids, &mut offers).await {
        Ok(items) => Answer::ok(json!({
            "items": items,
            "offerVersions": versions,
            "nextCursor": page.last().filter(|_| page.len() == asked.limit),
        })),
        Err(refused) => refused,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::offer::tests::fact;

    fn audit() -> Value {
        json!({
            "schemaVersion": 1,
            "policyId": "bop_1",
            "buyerAccountId": "acc_1",
            "actorUserId": "usr_1",
            "operationId": "op_1",
            "requestHash": "a".repeat(64),
            "recordedAt": "2026-12-01T00:00:00.000Z",
        })
    }

    fn with(extra: Value) -> Value {
        let mut data = audit();
        let extra = extra.as_object().unwrap().clone();
        data.as_object_mut().unwrap().extend(extra);
        data
    }

    fn terms(offer: &str) -> Value {
        json!({
            "currency": "USD",
            "adjustmentBps": -100,
            "offers": [{
                "offerId": offer,
                "offerVersion": 1,
                "catalogItemId": "cat_1",
                "productId": "prd_1",
                "selectedOptions": [],
                "quantity": 1,
                "maximumUnitItemAmount": "12.50",
            }],
        })
    }

    fn preview(offer: &str) -> Value {
        json!({ "previewId": "b".repeat(64), "policyVersion": 2, "terms": terms(offer) })
    }

    fn outcomes() -> Value {
        json!([{
            "offerId": "off_1",
            "currentUnitItemAmount": "10.00",
            "result": { "status": "held", "reason": "no-price", "evidence": {} },
        }])
    }

    fn history() -> Vec<Fact> {
        let mut shown = with(preview("off_1"));
        shown["outcomes"] = outcomes();
        let mut allowed = shown.clone();
        allowed["revision"] = 1.into();
        allowed["consentedAt"] = "2026-12-01T00:00:00Z".into();
        vec![
            fact(CREATED, 1, audit()),
            fact(PREVIEWED, 2, shown),
            fact(AUTHORIZED, 3, allowed),
            fact(PREVIEWED, 4, with(preview("off_2"))),
            fact(PAUSED, 5, audit()),
            fact(STOPPED, 6, audit()),
        ]
    }

    #[test]
    fn a_policy_is_told_as_its_events_leave_it() {
        let offers = Offers::default();
        let told = |count: usize| {
            let policy = Policy::read(&history()[..count]).unwrap();
            assert_eq!(policy.is_of("acc_1"), count > 0);
            assert!(!policy.is_of("acc_2"));
            policy.told("acc_1", &offers)
        };
        assert_eq!(
            js::stringify(&told(1)),
            r#"{"policyId":"bop_1","status":"draft","version":1,"revision":0,"currency":null,"authority":null,"preview":null,"offerVersions":{}}"#
        );
        let mut shown = preview("off_1");
        shown["outcomes"] = outcomes();
        let drafted = told(2);
        assert_eq!(drafted["currency"], "USD");
        assert_eq!(js::stringify(&drafted["preview"]), js::stringify(&shown));
        let allowed = told(3);
        assert_eq!(allowed["status"], "active");
        assert_eq!(allowed["revision"], 1);
        assert_eq!(
            js::stringify(&allowed["authority"]),
            js::stringify(&terms("off_1"))
        );
        assert_eq!(allowed["preview"], Value::Null);
        let again = told(4);
        assert_eq!(again["preview"], preview("off_2"));
        assert_eq!(again["status"], "active");
        for (count, status) in [(5, "paused"), (6, "stopped")] {
            let ended = told(count);
            assert_eq!(ended["status"], status);
            assert_eq!(ended["preview"], Value::Null);
            assert_eq!(ended["authority"], terms("off_1"));
        }
    }

    #[test]
    fn a_policy_asks_for_the_offers_allowed_and_shown() {
        let policy = Policy::read(&history()[..4]).unwrap();
        assert_eq!(policy.offers(), ["off_1", "off_2"]);
        assert_eq!(Policy::NONE.offers(), [""; 0]);
    }

    #[test]
    fn a_policy_made_again_starts_again() {
        let mut facts = history();
        facts.push(fact(CREATED, 7, audit()));
        let policy = Policy::read(&facts).unwrap();
        assert_eq!(
            (policy.status, policy.revision, policy.version),
            ("draft", 0, 7)
        );
        assert_eq!(policy.authority, Value::Null);
    }

    #[test]
    fn a_history_no_command_writes_is_not_read() {
        let mut facts = history();
        facts.push(fact(PAUSED, 7, json!({})));
        assert_eq!(Policy::read(&facts), None);
        let unknown = fact("marketplace.offer-policy.renamed", 1, audit());
        assert_eq!(Policy::read(&[unknown]), None);
        // Nobody's until it is made.
        let shown = Policy::read(&history()[1..2]).unwrap();
        assert!(!shown.is_of("acc_1"));
    }

    #[test]
    fn a_page_is_asked_for_in_full() {
        let long = "a".repeat(129);
        let many = "offerId=off_1&".repeat(101);
        for (query, refusal) in [
            ("limit=0", 409),
            ("limit=101", 409),
            ("limit=1e300", 409),
            ("limit=", 409),
            ("limit=0&offset=-3", 409),
            ("limit=0&after=a%20b", 409),
            ("after=a%20b", 400),
            (&format!("after={long}"), 400),
            ("offerId=", 400),
            ("offerId=off_1&offerId=off%2F2", 400),
            (&many, 409),
        ] {
            let query = Query::parse(Some(query));
            let refused = Asked::of(&query).unwrap_err();
            assert_eq!(refused.status, refusal);
            assert_eq!(
                refused.body,
                json!({ "error": { "code": "invalid_authority" } })
            );
        }
        for query in [
            "limit=1.5",
            "limit=ten",
            "limit=Infinity&after=a%20b",
            "offset=0.5",
            "offset=9007199254740992",
        ] {
            let refused = Asked::of(&Query::parse(Some(query))).unwrap_err();
            assert_eq!(refused, crate::unread(), "{query}");
        }
        let query = Query::parse(Some("limit=1e1&after=bop_1&offerId=off_2&offerId=off_1"));
        let asked = Asked::of(&query).unwrap();
        assert_eq!((asked.limit, asked.after), (10, "bop_1"));
        assert_eq!(asked.offers, ["off_2", "off_1"]);
        assert_eq!(Asked::of(&Query::parse(None)).unwrap().limit, 100);
    }

    #[test]
    fn a_page_begins_after_the_last_one() {
        let query = Query::parse(Some("limit=3&after=b"));
        let asked = Asked::of(&query).unwrap();
        let found = ["d", "b", "c", "a", "c", "e", "f"];
        let page = asked.page(found.into_iter().map(str::to_owned));
        assert_eq!(page, ["c", "d", "e"]);
    }
}
