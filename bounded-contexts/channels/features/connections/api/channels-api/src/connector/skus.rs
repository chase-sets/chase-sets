//! What an extension has read of the SKUs it was asked about (`sku-reads.ts` and `sku-read-claims.ts` of the connector
//! feed). Each question is answered once, by the pairing and the grant it was given to. Inventory makes of it what the
//! SKU is.

pub mod due;

use super::{
    Connector, INVENTORY, Identity, Refusal, finish, grants::Grant, ingest::closed, pairings::Held,
};
use crate::{configuration::Which, inbound::on, manual::bind::Said as Text, safe};
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{Param, Session, Type, column, now};
use chase_sets_inventory_channel_sku_rematch_runner::postgres::record::{Read, Said, record};
use chase_sets_inventory_channel_sku_rematch_runner::vocabulary::Facts;
use chase_sets_projection_runner::postgres::Handler;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

/// How it is sent.
pub const KIND: &str = "sku-facts/v1";
/// `skuReadsPerClaim`
pub const MOST: usize = 20;
/// `skuReadCooldownMs` and `skuReadMaxRetryAfterSeconds`
pub const COOLDOWN_MS: i64 = 10_000;
pub const LONGEST_RETRY_SECONDS: i64 = 3_600;
/// The longest wait TCGplayer may have asked for.
const LONGEST_ASKED_SECONDS: i64 = 86_400;

/// Whether the pairing may read SKUs.
pub const GRANTED: &str = "SELECT sku_reads_granted FROM channel_connector_pairings WHERE connection_id=$1 AND pairing_id=$2";
pub const ACTIVE: &str = "SELECT 1 FROM channel_connections WHERE connection_id=$1 AND account_id=$2 AND provider_key='tcgplayer' AND status='active'";
/// Takes the questions that are answered, while they last.
pub const TAKE: &str = "DELETE FROM channel_connector_sku_read_claims AS issued
     USING unnest($5::text[],$6::bigint[],$7::text[]) AS answered(sku_id,claim,evidence_digest)
     WHERE issued.connection_id=$1 AND issued.pairing_id=$2 AND issued.grant_id=$3 AND issued.account_id=$4
       AND issued.sku_id=answered.sku_id AND issued.claim=answered.claim
       AND issued.evidence_digest=answered.evidence_digest AND issued.lease_until>$8::timestamptz
     RETURNING issued.sku_id,issued.product_id,issued.lease::text";
/// The next question may be given from then on.
pub const REST: &str = "UPDATE channel_connector_dispatch_windows
     SET completed = true, not_before = $5::timestamptz + $6::integer * interval '1 millisecond'
     WHERE connection_id = $1 AND pairing_id = $2 AND reservation_id = $3 AND nonce = $4
       AND NOT completed AND not_before > $5::timestamptz
     RETURNING nonce";

/// Whom the questions were given to.
#[derive(Clone, Copy)]
pub struct Scope<'a> {
    pub connection: &'a str,
    pub pairing: &'a str,
    pub grant: &'a str,
    pub account: &'a str,
}

/// `SkuReadAdmission`
#[derive(Debug, Eq, PartialEq)]
pub struct Answers {
    read: Vec<Read>,
    retry_seconds: Option<i64>,
}

impl Answers {
    /// `parseSkuReadAdmission`
    pub fn of(value: &Value) -> Option<Self> {
        let sent = closed(value, &["inboundKind", "results", "retryAfterSeconds"])?;
        let retry_seconds = match sent.get("retryAfterSeconds") {
            None => None,
            Some(asked) => {
                Some(whole(asked).filter(|asked| (1..=LONGEST_ASKED_SECONDS).contains(asked))?)
            }
        };
        let results = sent.get("results")?.as_array()?;
        if !(1..=MOST).contains(&results.len()) {
            return None;
        }
        let read: Vec<_> = results.iter().map(answer).collect::<Option<_>>()?;
        let skus: HashSet<_> = read.iter().map(|read| &read.sku).collect();
        (skus.len() == read.len()).then_some(())?;
        Some(Self {
            read,
            retry_seconds,
        })
    }

    /// How long nothing is asked after this. An answer about one SKU is enough to go on at once.
    fn rests(&self) -> i64 {
        let is_answer = |read: &Read| read.said != Said::Nothing;
        match self.retry_seconds {
            Some(asked) => COOLDOWN_MS.max(asked.min(LONGEST_RETRY_SECONDS) * 1000),
            None if self.read.iter().any(is_answer) => 0,
            None => COOLDOWN_MS,
        }
    }

    /// `consumeSkuReadClaims`, by who may: what there was a question for. What was read of another product than the one
    /// that was asked for is left out.
    pub async fn take(self, held: &mut Held, of: Scope<'_>) -> Result<Vec<Read>, Refusal> {
        if !held.standing.is_active() || !may_read(&mut held.db, of).await? {
            return Err(Refusal::NotAllowed);
        }
        let (db, at) = (&mut held.db, now());
        let skus: Vec<_> = self.read.iter().map(|read| &*read.sku).collect();
        let claims: Vec<_> = self.read.iter().map(|read| read.claim).collect();
        let evidence: Vec<_> = self.read.iter().map(|read| &*read.evidence).collect();
        let params: [Param<'_>; 8] = [
            (&of.connection, Type::TEXT),
            (&of.pairing, Type::TEXT),
            (&of.grant, Type::TEXT),
            (&of.account, Type::TEXT),
            (&skus, Type::TEXT_ARRAY),
            (&claims, Type::INT8_ARRAY),
            (&evidence, Type::TEXT_ARRAY),
            (&at, Type::TEXT),
        ];
        let mut products = HashMap::new();
        let mut leases = HashSet::new();
        for row in db.query(TAKE, &params).await? {
            let (sku, product): (String, String) = (column(&row, 0)?, column(&row, 1)?);
            products.insert(sku, product);
            leases.insert(column::<String>(&row, 2)?);
        }
        if products.is_empty() {
            return Err(Refusal::Conflict);
        }
        let rests = i32::try_from(self.rests()).map_err(|_| Refusal::Unavailable)?;
        for lease in leases {
            rest(db, of, (&format!("sku-reads:{lease}"), &lease), rests, &at).await?;
        }
        let is_asked = |read: &Read| match (products.get(&read.sku), &read.said) {
            (Some(product), Said::Facts(facts)) => facts.product == *product,
            (product, _) => product.is_some(),
        };
        Ok(self.read.into_iter().filter(is_asked).collect())
    }
}

impl Connector {
    /// Takes what an extension has read, and then has Inventory keep it. What Inventory could not keep is due again once
    /// its lease is over.
    pub async fn answered(
        &self,
        which: Which<'_>,
        by: (&str, &Grant),
        answers: Answers,
        identity: &mut Identity,
    ) -> Result<(), Refusal> {
        let of = Scope {
            connection: which.id,
            pairing: by.1.binding()?.pairing,
            grant: by.1.id()?,
            account: which.account,
        };
        let mut held = self.hold(which).await?;
        let taken = async {
            self.let_in(&mut held, which, by, identity).await?;
            answers.take(&mut held, of).await
        };
        let taken = taken.await;
        let read = finish(held.db, taken).await?;
        self.keep(which.account, read).await
    }

    async fn keep(&self, account: &str, read: Vec<Read>) -> Result<(), Refusal> {
        for read in read {
            let account = account.to_owned();
            let keep =
                async move |handler: &mut Handler<'_>| record(handler, &account, &read).await;
            on(&self.inventory, INVENTORY, keep).await?;
        }
        Ok(())
    }
}

/// `completeReadWindow`: ends the turn a read was given. One that is over, or that somebody else has by now, is not
/// ended, which is told.
pub async fn rest(
    db: &mut Session,
    of: Scope<'_>,
    (reservation, nonce): (&str, &str),
    rests: i32,
    at: &str,
) -> Result<bool, Failed> {
    let nonce = Text::from(nonce);
    let params: [Param<'_>; 6] = [
        (&of.connection, Type::TEXT),
        (&of.pairing, Type::TEXT),
        (&reservation, Type::TEXT),
        (&nonce, Type::UNKNOWN),
        (&at, Type::TEXT),
        (&rests, Type::INT4),
    ];
    Ok(!db.query(REST, &params).await?.is_empty())
}

/// `pairingGrantsSkuReads`, for a connection that still is the account's
async fn may_read(db: &mut Session, of: Scope<'_>) -> Result<bool, Failed> {
    let params: [Param<'_>; 2] = [(&of.connection, Type::TEXT), (&of.pairing, Type::TEXT)];
    let granted = db.query(GRANTED, &params).await?;
    let granted = granted.first().map(|row| column::<bool>(row, 0));
    Ok(granted.transpose()? == Some(true) && is_ours(db, of).await?)
}

/// `activeTcgplayerConnection`
pub async fn is_ours(db: &mut Session, of: Scope<'_>) -> Result<bool, Failed> {
    let params: [Param<'_>; 2] = [(&of.connection, Type::TEXT), (&of.account, Type::TEXT)];
    Ok(!db.query(ACTIVE, &params).await?.is_empty())
}

/// A number that is whole.
pub fn whole(value: &Value) -> Option<i64> {
    value.as_f64().and_then(safe)
}

/// `/^[1-9]\d{0,15}$/`
fn is_sku(text: &str) -> bool {
    (1..=16).contains(&text.len())
        && !text.starts_with('0')
        && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// `/^[0-9a-f]{64}$/`
pub fn is_digest(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn answer(value: &Value) -> Option<Read> {
    let sent = closed(value, &["skuId", "evidenceDigest", "claim", "outcome"])?;
    let text = |fields: &Map<String, Value>, name: &str| {
        fields.get(name).and_then(Value::as_str).map(str::to_owned)
    };
    let sku = text(sent, "skuId").filter(|sku| is_sku(sku))?;
    let evidence = text(sent, "evidenceDigest").filter(|digest| is_digest(digest))?;
    let claim = whole(sent.get("claim")?).filter(|claim| *claim >= 1)?;
    let outcome = closed(sent.get("outcome")?, &["kind", "facts"])?;
    let facts = outcome.get("facts");
    let said = match (outcome.get("kind")?.as_str()?, facts) {
        ("observed", Some(facts)) => {
            Said::Facts(Facts::read(facts).filter(|facts| facts.sku == sku)?)
        }
        ("sku-absent", None) => Said::Absent,
        ("unreadable" | "incomplete", None) => Said::Nothing,
        _ => return None,
    };
    Some(Read {
        sku,
        evidence,
        claim,
        said,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn of(sku: &str, outcome: Value) -> Value {
        json!({ "skuId": sku, "evidenceDigest": "a".repeat(64), "claim": 1, "outcome": outcome })
    }

    fn seen(sku: &str) -> Value {
        let facts = json!({
            "skuId": sku, "productId": "7", "condition": "Near Mint", "printing": "Foil", "language": "English",
        });
        json!({ "kind": "observed", "facts": facts })
    }

    fn sent(results: impl Into<Value>) -> Value {
        json!({ "inboundKind": "sku-facts/v1", "results": results.into() })
    }

    fn kind(kind: &str) -> Value {
        json!({ "kind": kind })
    }

    #[test]
    fn an_answer_names_the_question() {
        let whole = Answers::of(&sent(vec![
            of("1", seen("1")),
            of("2", kind("sku-absent")),
            of("3", kind("unreadable")),
            of("4", kind("incomplete")),
        ]));
        let said: Vec<_> = whole
            .unwrap()
            .read
            .into_iter()
            .map(|read| read.said)
            .collect();
        assert!(matches!(&said[0], Said::Facts(facts) if facts.product == "7"));
        assert_eq!(said[1..], [Said::Absent, Said::Nothing, Said::Nothing]);

        let with = |name: &str, is: Value| {
            let mut one = of("1", kind("incomplete"));
            one[name] = is;
            one
        };
        let many = |count: usize| -> Vec<_> {
            (1..=count)
                .map(|n| of(&n.to_string(), kind("incomplete")))
                .collect()
        };
        assert!(Answers::of(&sent(many(MOST))).is_some());
        assert!(Answers::of(&sent(vec![with("claim", json!(2.0))])).is_some());
        for results in [
            json!(many(MOST + 1)),
            json!([]),
            json!({}),
            json!(null),
            json!([null]),
            json!([with("more", json!(1))]),
            json!([with("skuId", json!("0"))]),
            json!([with("skuId", json!(1))]),
            json!([with("skuId", json!("1".repeat(17)))]),
            json!([with("evidenceDigest", json!("A".repeat(64)))]),
            json!([with("evidenceDigest", json!("a"))]),
            json!([with("claim", json!(0))]),
            json!([with("claim", json!(1.5))]),
            json!([with("claim", json!("1"))]),
            json!([of("1", kind("seen"))]),
            json!([of("1", kind("observed"))]),
            json!([of("1", seen("2"))]),
            json!([of("1", json!({ "kind": "sku-absent", "facts": null }))]),
            json!([of("1", json!({ "kind": "incomplete", "more": 1 }))]),
            json!([of("1", kind("incomplete")), of("1", kind("sku-absent"))]),
        ] {
            assert_eq!(Answers::of(&sent(results.clone())), None, "{results}");
        }
    }

    #[test]
    fn what_is_no_answer_is_followed_by_a_rest() {
        let rests = |outcome: Value, asked: Option<Value>| {
            let mut sent = sent(vec![of("1", outcome), of("2", kind("incomplete"))]);
            if let Some(asked) = asked {
                sent["retryAfterSeconds"] = asked;
            }
            Answers::of(&sent).map(|answers| answers.rests())
        };
        assert_eq!(rests(seen("1"), None), Some(0));
        assert_eq!(rests(kind("sku-absent"), None), Some(0));
        assert_eq!(rests(kind("unreadable"), None), Some(10_000));
        for (asked, rest) in [
            (1, 10_000),
            (11, 11_000),
            (3_601, 3_600_000),
            (86_400, 3_600_000),
        ] {
            assert_eq!(rests(seen("1"), Some(json!(asked))), Some(rest), "{asked}");
        }
        for asked in [json!(0), json!(86_401), json!(1.5), json!("1"), json!(null)] {
            assert_eq!(rests(seen("1"), Some(asked.clone())), None, "{asked}");
        }
    }
}
