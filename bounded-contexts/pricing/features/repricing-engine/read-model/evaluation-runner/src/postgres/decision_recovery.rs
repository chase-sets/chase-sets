//! `pricing.evaluated-decision-recovery`: ends the Evaluated Decisions whose
//! preparation stopped, once their deadline has passed, and gives each one's
//! daily change back to its seller. `recoverExpiredDecisions` of
//! api/evaluation-authority.ts.
use chase_sets_projection_runner::{
    js,
    postgres::{
        Endpoint, Error, Handler,
        handoffs::{Handoffs, Stores, run_handoffs_fenced},
        job::Schedule,
        predicate::named as owner_predicate_key,
        sweeps::Done,
        terminal_recovery::{Advance, same_terminal},
    },
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::num::NonZeroU32;
use std::time::Duration;

const PRICING: &str = "pricing";
const MARKETPLACE: &str = "marketplace";
/// The databases a decision's recovery works on besides Pricing's.
pub const FURTHER: &[&str] = &["catalog", "inventory", MARKETPLACE];
/// `repricingPlatformSelector`.
pub(crate) const PLATFORM: &str = "repricing-platform-policy/pricing.repricing-engine";

pub(crate) const CURSOR: &str = "INSERT INTO pricing_evaluated_decision_recovery_cursor (singleton)
        VALUES (true) ON CONFLICT DO NOTHING";
pub(crate) const LAST: &str = "SELECT last_request_id FROM pricing_evaluated_decision_recovery_cursor WHERE singleton FOR UPDATE";
pub(crate) const FIRST_PAGE: &str =
    "SELECT request_id FROM pricing_evaluated_decisions WHERE status IN ('PREPARED', 'RECOVERING')
         ORDER BY request_id LIMIT 32";
pub(crate) const NEXT_PAGE: &str =
    "SELECT request_id FROM pricing_evaluated_decisions WHERE status IN ('PREPARED', 'RECOVERING')
         AND request_id > $1 ORDER BY request_id LIMIT 32";
pub(crate) const KEEP: &str =
    "UPDATE pricing_evaluated_decision_recovery_cursor SET last_request_id = $1 WHERE singleton";
pub(crate) const FIND: &str = "SELECT evaluation_id, terminal_binding, evidence, evidence_hash, command_fingerprint, seller_account_id,
         budget_day::text, terminal_witness_token::text, status FROM pricing_evaluated_decisions WHERE request_id = $1";
pub(crate) const TRANSITION: &str = "UPDATE pricing_evaluated_decisions SET status = $10
       WHERE request_id = $1 AND evaluation_id = $2 AND command_fingerprint = $3 AND seller_account_id = $4
         AND budget_day = $5::text::date AND terminal_binding = $6 AND evidence_hash = $7 AND terminal_witness_token = $8::text::uuid
         AND status = $9 AND evidence = $11";
pub(crate) const REFUND: &str = "UPDATE pricing_repricing_daily_change_budgets SET changes_reserved = changes_reserved - 1, updated_at = now()
           WHERE seller_account_id = $1 AND budget_day = $2::text::date AND changes_reserved > 0";

/// One leased pass over at most 32 decisions.
pub async fn run_decision_recovery(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    run_handoffs_fenced(&DecisionRecovery, interval_ms, target, control, owner).await
}

/// One stored Evaluated Decision.
#[derive(Debug, Clone)]
pub(crate) struct Decision {
    pub evaluation: String,
    pub terminal: Value,
    pub evidence: Value,
    pub hash: String,
    pub fingerprint: String,
    pub seller: String,
    pub day: String,
    pub token: Option<String>,
    pub status: String,
}

/// `evaluationDigest`.
pub(crate) fn digest(value: &Value) -> String {
    Sha256::digest(js::identity(value).as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// `categoryPredicateIds`: the categories an active policy that covers the listing
/// asks about.
fn categories<'a>(policies: &'a Value, listing: &str) -> Option<Vec<&'a str>> {
    let mut found = Vec::new();
    for policy in policies.as_array()? {
        let state = &policy["state"];
        let names = |list: &Value| Some(list.as_array()?.iter().any(|id| id == listing));
        let scope = &state["scope"];
        if state["status"] != "active"
            || names(&state["excludedListingIds"])?
            || (scope["kind"] == "listing-set" && !names(&scope["listingIds"])?)
        {
            continue;
        }
        if scope["kind"] == "catalog-filter" {
            for id in scope["categoryIds"].as_array()? {
                found.push(id.as_str()?);
            }
        }
        for rule in state["rules"].as_array()? {
            for condition in rule["conditions"].as_array()? {
                if condition["type"] == "category" {
                    found.push(condition["categoryId"].as_str()?);
                }
            }
        }
    }
    found.sort_unstable();
    found.dedup();
    Some(found)
}

/// `manifest`: the terminal the evidence asks for.
pub(crate) fn manifest(evidence: &Value) -> Option<Value> {
    let binding = &evidence["binding"];
    let request = binding["requestId"].as_str()?;
    let mut target = Map::new();
    for name in [
        "listingId",
        "productId",
        "accountId",
        "target",
        "decision",
        "priceAmount",
        "priceCurrencyCode",
    ] {
        target.insert(name.into(), binding.get(name)?.clone());
    }
    target.insert("evidenceHash".into(), digest(evidence).into());
    let mut consumer = binding["consumer"].as_object()?.clone();
    consumer.insert("requestId".into(), request.into());
    let mut reservations = Vec::new();
    for member in evidence["members"].as_array()? {
        let (owner, key) = (member["owner"].as_str()?, member["key"].as_str()?);
        let purpose = if key.starts_with("predicate:[\"repricing-decision\"") {
            "pricing-evaluated-decision"
        } else if key.starts_with("predicate:[\"repricing-budget\"") {
            "pricing-daily-change-budget"
        } else {
            "pricing-own-predicate"
        };
        reservations.push(json!({
            "reservationId": format!("{request}:{}", digest(&json!([owner, key]))),
            "operationId": request,
            "ownerStreamId": key,
            "resourceKey": key,
            "seal": member["seal"],
            "purpose": purpose,
            "consumer": consumer,
            "target": target,
            "commandFingerprint": binding["commandFingerprint"],
        }));
    }
    Some(json!({
        "consumerStoreId": binding["consumer"]["storeId"],
        "consumerIncarnation": binding["consumer"]["incarnation"],
        "requestId": request,
        "commandFingerprint": binding["commandFingerprint"],
        "target": target,
        "reservations": reservations,
        "preparationDeadline": evidence["deadline"],
        "preparationNotBefore": evidence["challengeTime"],
    }))
}

/// The day a decision's change counts against, from the time it was prepared.
fn day(evidence: &Value) -> Option<&str> {
    evidence["challengeTime"].as_str()?.get(..10)
}

/// Whether the evidence names every member the decision needs and no other, and
/// both of its grants. `validateEvidence`, but for the members' own schema.
fn whole(evidence: &Value) -> Option<bool> {
    let binding = &evidence["binding"];
    let text = |name: &str| binding[name].as_str();
    let (request, account) = (text("requestId")?, text("accountId")?);
    let (listing, item, product) = (
        text("listingId")?,
        text("catalogItemId")?,
        text("productId")?,
    );
    let stock = evidence["listing"]["inventoryItemId"].as_str()?;
    let named = |owner: &'static str, kind: &str, parts: &[&str]| {
        (owner.to_owned(), owner_predicate_key(kind, parts))
    };
    let mut expected = vec![
        named(MARKETPLACE, "repricing-listing", &[listing]),
        named("inventory", "repricing-stock", &[account, stock]),
        named(PRICING, "repricing-product-freeze", &[item, product]),
        named(PRICING, "repricing-decision", &[request]),
        named(
            PRICING,
            "repricing-budget",
            &[account, day(evidence)?, request],
        ),
    ];
    for category in categories(&evidence["inputs"]["standing"]["policies"], listing)? {
        expected.push(named(
            "catalog",
            "repricing-catalog-category",
            &[item, category],
        ));
    }
    let mut members = Vec::new();
    let mut seals = Vec::new();
    for member in evidence["members"].as_array()? {
        let owner = member["owner"].as_str()?;
        members.push((owner.to_owned(), member["key"].as_str()?.to_owned()));
        seals.push((owner, member["seal"]["storeIncarnation"].as_str()?));
    }
    expected.sort_unstable();
    members.sort_unstable();
    let [seller, platform] = evidence["grants"].as_array()?.as_slice() else {
        return Some(false);
    };
    let consumer = &binding["consumer"];
    let sealed = |owner: &str, by: &str| {
        seals
            .iter()
            .all(|(member, seal)| *member != owner || *seal == by)
    };
    let mut granted = true;
    for grant in [seller, platform] {
        granted &= js::identity(&grant["consumer"]) == js::identity(consumer)
            && sealed(PRICING, grant["sourceIncarnation"].as_str()?);
    }
    Some(
        members == expected
            && granted
            && seller["key"] == format!("repricing-account/{account}").as_str()
            && js::stringify(&seller["epoch"])
                == binding["decision"]["standingAuthorizationRevision"].as_str()?
            && platform["key"] == PLATFORM
            && sealed(MARKETPLACE, consumer["incarnation"].as_str()?),
    )
}

/// `check`: whether the row is still the decision its evidence proves.
pub(crate) fn intact(decision: &Decision) -> bool {
    let evidence = &decision.evidence;
    let binding = &evidence["binding"];
    evidence["version"].as_f64() == Some(1.0)
        && whole(evidence) == Some(true)
        && decision.hash == digest(evidence)
        && binding["accountId"] == decision.seller.as_str()
        && binding["commandFingerprint"] == decision.fingerprint.as_str()
        && manifest(evidence).is_some_and(|terminal| same_terminal(&decision.terminal, &terminal))
}

/// The reservations the decision made in `owner`'s store.
pub(crate) fn members(decision: &Decision, owner: &str) -> Vec<Value> {
    let empty = Vec::new();
    let reservations = decision.terminal["reservations"]
        .as_array()
        .unwrap_or(&empty);
    let owners = decision.evidence["members"].as_array().unwrap_or(&empty);
    reservations
        .iter()
        .zip(owners)
        .filter(|(_, member)| member["owner"] == owner)
        .map(|(reservation, _)| reservation.clone())
        .collect()
}

async fn find(handler: &mut Handler<'_>, id: &str) -> Result<Option<Decision>, Error> {
    let stmt = handler.prepare(FIND).await?;
    let rows = handler.query(&stmt, &[&id]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let failed = |_| Error::State;
    Ok(Some(Decision {
        evaluation: row.try_get(0).map_err(failed)?,
        terminal: row.try_get(1).map_err(failed)?,
        evidence: row.try_get(2).map_err(failed)?,
        hash: row.try_get(3).map_err(failed)?,
        fingerprint: row.try_get(4).map_err(failed)?,
        seller: row.try_get(5).map_err(failed)?,
        day: row.try_get(6).map_err(failed)?,
        token: row.try_get(7).map_err(failed)?,
        status: row.try_get(8).map_err(failed)?,
    }))
}

/// `transitionRecovery`: only while the row is exactly as it was read.
async fn transition(
    handler: &mut Handler<'_>,
    id: &str,
    decision: &Decision,
    from: &str,
    to: &str,
) -> Result<u64, Error> {
    let stmt = handler.prepare(TRANSITION).await?;
    handler
        .execute(
            &stmt,
            &[
                &id,
                &decision.evaluation,
                &decision.fingerprint,
                &decision.seller,
                &decision.day,
                &decision.terminal,
                &decision.hash,
                &decision.token,
                &from,
                &to,
                &decision.evidence,
            ],
        )
        .await
}

async fn keep(handler: &mut Handler<'_>, last: Option<&str>) -> Result<(), Error> {
    let stmt = handler.prepare(KEEP).await?;
    handler.execute(&stmt, &[&last]).await.map(drop)
}

async fn page(handler: &mut Handler<'_>, after: Option<&str>) -> Result<Vec<String>, Error> {
    let rows = match after {
        None => {
            let stmt = handler.prepare(FIRST_PAGE).await?;
            handler.query(&stmt, &[]).await?
        }
        Some(after) => {
            let stmt = handler.prepare(NEXT_PAGE).await?;
            handler.query(&stmt, &[&after]).await?
        }
    };
    rows.iter()
        .map(|row| row.try_get(0).map_err(|_| Error::State))
        .collect()
}

/// Public so the host's registry reads its schedule.
pub struct DecisionRecovery;

impl DecisionRecovery {
    pub const SCHEDULE: Schedule = <Self as Handoffs>::SCHEDULE;

    /// Everything the decision reserved is released. True once its change is given
    /// back too.
    async fn finish(
        &self,
        stores: &mut Stores<'_>,
        id: &str,
        decision: &Decision,
    ) -> Result<bool, Error> {
        for owner in ["catalog", "inventory", MARKETPLACE, PRICING] {
            let held = members(decision, owner);
            let drained = stores
                .run(owner, async |handler: &mut Handler<'_>| {
                    handler.drain_aborted(owner, &held, owner != PRICING).await
                })
                .await?;
            if !drained {
                return Ok(false);
            }
        }
        let held = members(decision, PRICING);
        stores
            .run(PRICING, async |handler: &mut Handler<'_>| {
                if !handler.drain_aborted(PRICING, &held, false).await?
                    || transition(handler, id, decision, "RECOVERING", "ABORTED").await? != 1
                {
                    return Ok(false);
                }
                let stmt = handler.prepare(REFUND).await?;
                let refunded = handler
                    .execute(&stmt, &[&decision.seller, &decision.day])
                    .await?;
                if refunded == 1 {
                    Ok(true)
                } else {
                    Err(Error::State)
                }
            })
            .await
    }
}

impl Handoffs for DecisionRecovery {
    const SCHEDULE: Schedule = Schedule {
        name: "pricing.evaluated-decision-recovery",
        target: PRICING,
        // `withConfigurationEpochTransaction`'s.
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(40),
    };
    const ITEM: &'static str = "decision";

    /// `selectRecoveryPage`: the page after the last one, from the start again
    /// after the end.
    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<String>, Error> {
        let stmt = handler.prepare(CURSOR).await?;
        handler.execute(&stmt, &[]).await?;
        let stmt = handler.prepare(LAST).await?;
        let rows = handler.query(&stmt, &[]).await?;
        let last: Option<String> = rows
            .first()
            .ok_or(Error::State)?
            .try_get(0)
            .map_err(|_| Error::State)?;
        let mut ids = page(handler, last.as_deref()).await?;
        if ids.is_empty() && last.is_some() {
            ids = page(handler, None).await?;
        }
        keep(handler, ids.last().map(String::as_str)).await?;
        Ok(ids)
    }

    /// The next pass goes on after the last decision this one reached.
    async fn cut_short(&self, handler: &mut Handler<'_>, last: &str) -> Result<(), Error> {
        keep(handler, Some(last)).await
    }

    async fn run(&self, stores: &mut Stores<'_>, id: &str) -> Result<bool, Error> {
        // The claim, Pricing's gate, the publication and the release each commit on
        // their own.
        for _ in 0..4 {
            let found = stores
                .run(PRICING, async |handler: &mut Handler<'_>| {
                    find(handler, id).await
                })
                .await?;
            let Some(decision) = found else {
                return Ok(false);
            };
            let recovering = match decision.status.as_str() {
                "PREPARED" => false,
                "RECOVERING" => true,
                _ => return Ok(false),
            };
            let Some(token) = decision.token.as_deref() else {
                return Ok(false);
            };
            if !intact(&decision) {
                return Err(Error::State);
            }
            let evidence = &decision.evidence;
            let binding = &evidence["binding"];
            if binding["requestId"] != id
                || binding["decision"]["evaluationId"] != decision.evaluation.as_str()
                || day(evidence) != Some(&decision.day)
            {
                return Ok(false);
            }
            let step = stores
                .run(MARKETPLACE, async |handler: &mut Handler<'_>| {
                    handler
                        .advance_terminal(&decision.terminal, token, recovering)
                        .await
                })
                .await?;
            match step {
                Some(Advance::Claimed) => {
                    // Another worker may have made this move already, or have gone
                    // further: the next turn reads what is there.
                    stores
                        .run(PRICING, async |handler: &mut Handler<'_>| {
                            transition(handler, id, &decision, "PREPARED", "RECOVERING").await
                        })
                        .await?;
                }
                Some(Advance::Published) => {}
                Some(Advance::Issued) => return self.finish(stores, id, &decision).await,
                None => return Ok(false),
            }
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const AUTHORITY_TS: &str = include_str!("../../../../api/evaluation-authority.ts");
    const INPUTS_TS: &str = include_str!("../../../evaluation-inputs.ts");

    fn between<'a>(text: &'a str, from: &str, to: &str) -> &'a str {
        let (_, rest) = text.split_once(from).unwrap();
        rest.split_once(to).unwrap().0
    }

    /// One space for every run of them, and no cast of a bound text.
    fn bare(sql: &str) -> String {
        sql.replace("::text::date", "")
            .replace("::text::uuid", "")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    }

    #[test]
    fn the_statements_are_the_incumbent_s() {
        let recovery = between(
            AUTHORITY_TS,
            "  function transitionRecovery(",
            "    async prepare(",
        );
        let text = bare(recovery);
        for sql in [CURSOR, LAST, KEEP, TRANSITION, REFUND] {
            assert!(text.contains(&bare(sql)), "{sql}");
        }
        let choice = "${after === null ? \"\" : \"AND request_id > $1\"} ";
        assert!(text.contains(choice));
        assert!(text.replace(choice, "").contains(&bare(FIRST_PAGE)));
        assert!(
            text.replace(choice, "AND request_id > $1 ")
                .contains(&bare(NEXT_PAGE))
        );
        let find = FIND.replace("terminal_witness_token::text", "terminal_witness_token");
        assert!(bare(AUTHORITY_TS).contains(&bare(&find)));
        assert_eq!(recovery.matches("db.query").count(), 6);
    }

    /// The rules ported by hand. A change to one of them fails here until the port
    /// has been read against it again.
    #[test]
    fn the_rules_are_the_ones_that_were_ported() {
        let rules = [
            between(
                AUTHORITY_TS,
                "  function manifest(",
                "  async function retain(",
            ),
            between(
                AUTHORITY_TS,
                "  function transitionRecovery(",
                "    async prepare(",
            ),
            between(
                INPUTS_TS,
                "export function categoryPredicateIds(",
                "export async function captureCompetitors(",
            ),
        ]
        .concat();
        let fnv = rules.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        });
        assert_eq!((rules.len(), fnv), (9650, 0xec35_c491_84c0_2eda));
    }

    fn policy(scope: Value, category: &str) -> Value {
        json!({ "version": 1, "state": {
            "status": "active",
            "excludedListingIds": [],
            "scope": scope,
            "rules": [{ "conditions": [{ "type": "category", "categoryId": category }] }],
        } })
    }

    fn evidence() -> Value {
        let request = "a".repeat(64);
        let consumer = json!({ "storeId": "marketplace", "incarnation": "m1" });
        let member = |owner: &str, kind: &str, parts: &[&str], incarnation: &str| {
            json!({
                "owner": owner,
                "key": owner_predicate_key(kind, parts),
                "seal": { "storeIncarnation": incarnation, "version": 3 },
            })
        };
        json!({
            "version": 1,
            "binding": {
                "requestId": request,
                "commandFingerprint": "b".repeat(64),
                "consumer": consumer,
                "accountId": "acc_1",
                "listingId": "lst_1",
                "catalogItemId": "cat_1",
                "productId": "prd_1",
                "target": { "kind": "channel-connection", "connectionId": "chn_1" },
                "priceAmount": "12.50",
                "priceCurrencyCode": "USD",
                "decision": { "evaluationId": "evd_1", "standingAuthorizationRevision": "4" },
            },
            "challengeTime": "2026-12-01T23:59:30.000Z",
            "deadline": "2026-12-02T00:00:00.000Z",
            "grants": [
                { "key": "repricing-account/acc_1", "epoch": 4, "consumer": consumer, "sourceIncarnation": "p1" },
                { "key": PLATFORM, "epoch": 1, "consumer": consumer, "sourceIncarnation": "p1" },
            ],
            "members": [
                member("pricing", "repricing-product-freeze", &["cat_1", "prd_1"], "p1"),
                member("pricing", "repricing-decision", &[&request], "p1"),
                member("pricing", "repricing-budget", &["acc_1", "2026-12-01", &request], "p1"),
                member("catalog", "repricing-catalog-category", &["cat_1", "a"], "c1"),
                member("catalog", "repricing-catalog-category", &["cat_1", "b"], "c1"),
                member("inventory", "repricing-stock", &["acc_1", "inv_1"], "i1"),
                member("marketplace", "repricing-listing", &["lst_1"], "m1"),
            ],
            "listing": { "inventoryItemId": "inv_1" },
            "inputs": { "standing": { "policies": [
                policy(json!({ "kind": "catalog-filter", "categoryIds": ["b"] }), "a"),
                policy(json!({ "kind": "listing-set", "listingIds": ["other"] }), "c"),
            ] } },
        })
    }

    fn decision(evidence: Value) -> Decision {
        Decision {
            evaluation: "evd_1".into(),
            terminal: manifest(&evidence).unwrap(),
            hash: digest(&evidence),
            evidence,
            fingerprint: "b".repeat(64),
            seller: "acc_1".into(),
            day: "2026-12-01".into(),
            token: None,
            status: "PREPARED".into(),
        }
    }

    #[test]
    fn a_decision_is_intact_only_as_its_evidence_proves_it() {
        let stored = decision(evidence());
        assert!(intact(&stored));
        let damage: [fn(&mut Decision); 5] = [
            |stored| stored.hash = "0".repeat(64),
            |stored| stored.seller = "acc_2".into(),
            |stored| stored.fingerprint = "c".repeat(64),
            |stored| stored.evidence["evaluation"] = json!({ "action": "other" }),
            |stored| stored.terminal["reservations"][0]["seal"]["version"] = 4.into(),
        ];
        for (at, change) in damage.into_iter().enumerate() {
            let mut stored = stored.clone();
            change(&mut stored);
            assert!(!intact(&stored), "{at}");
        }
    }

    /// Evidence that proves itself, but is not a whole decision's.
    #[test]
    fn evidence_names_every_member_and_both_grants() {
        let change = |change: &dyn Fn(&mut Value)| {
            let mut evidence = evidence();
            change(&mut evidence);
            intact(&decision(evidence))
        };
        assert!(change(&|_| {}));
        // A policy that is paused, or does not cover the listing, asks for nothing.
        let policies = |evidence: &mut Value, at: usize, name: &str, value: Value| {
            evidence["inputs"]["standing"]["policies"][at]["state"][name] = value;
        };
        assert!(change(&|e| policies(e, 1, "status", json!("paused"))));
        assert!(!change(&|e| policies(e, 0, "status", json!("paused"))));
        assert!(!change(&|e| policies(
            e,
            0,
            "excludedListingIds",
            json!(["lst_1"])
        )));
        assert!(!change(&|e| {
            policies(e, 1, "scope", json!({ "kind": "all" }));
        }));
        for (at, name, value) in [
            (0, "key", json!("repricing-account/acc_2")),
            (0, "epoch", json!(5)),
            (0, "sourceIncarnation", json!("p2")),
            (1, "key", json!("repricing-platform-policy/other")),
            (1, "sourceIncarnation", json!("p2")),
            (
                1,
                "consumer",
                json!({ "storeId": "marketplace", "incarnation": "m2" }),
            ),
        ] {
            assert!(
                !change(&|e| e["grants"][at][name] = value.clone()),
                "{at} {name}"
            );
        }
        assert!(!change(&|e| {
            e["grants"].as_array_mut().unwrap().pop();
        }));
        assert!(!change(&|e| {
            e["members"].as_array_mut().unwrap().pop();
        }));
        assert!(!change(&|e| {
            let extra = e["members"][0].clone();
            e["members"].as_array_mut().unwrap().push(extra);
        }));
        assert!(!change(&|e| {
            e["members"][6]["seal"]["storeIncarnation"] = json!("m2");
        }));
        assert!(!change(&|e| e["version"] = json!(2)));
    }

    #[test]
    fn a_member_s_purpose_and_owner_follow_its_key() {
        let stored = decision(evidence());
        let purposes = |owner: &str| -> Vec<String> {
            members(&stored, owner)
                .iter()
                .map(|member| member["purpose"].as_str().unwrap().to_owned())
                .collect()
        };
        assert_eq!(
            purposes(PRICING),
            [
                "pricing-own-predicate",
                "pricing-evaluated-decision",
                "pricing-daily-change-budget"
            ]
        );
        assert_eq!(purposes("catalog").len(), 2);
        assert_eq!(purposes("inventory"), ["pricing-own-predicate"]);
        let listing = &members(&stored, MARKETPLACE)[0];
        assert_eq!(
            listing["ownerStreamId"],
            "predicate:[\"repricing-listing\",\"lst_1\"]"
        );
        assert_eq!(listing["target"]["evidenceHash"], stored.hash.as_str());
    }
}
