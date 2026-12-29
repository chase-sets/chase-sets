//! A seller's repricing policies, their halt, and what they last asked of either: the reads of
//! `repricing-policies/api/route.ts`, with `getPolicyConfigurationStatus` and `getHaltConfigurationStatus` of
//! its `runtime.ts`.

use crate::{
    Row, budget,
    configuration::{self, Status, halt_key, policy_key},
    history::{self, Loaded},
    refused, shipping_terms, text,
};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use http::StatusCode;
use serde_json::Value;

const OWN: &str = "SELECT policy_id FROM pricing_repricing_policies \
    WHERE seller_account_id = $1 AND status <> 'deleted' ORDER BY updated_at DESC, policy_id DESC";
const ONE: &str = "SELECT policy_id FROM pricing_repricing_policies WHERE policy_id = $1 AND seller_account_id = $2";

/// `GET /account/repricing-policies`
pub async fn all(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let listed = rows::all(db, OWN, &[Bind::Text(account)]).await?;
    let used = budget::used(db, account, &now()[..10]).await?;
    let mut loaded = Vec::with_capacity(listed.len());
    if !listed.is_empty() {
        let mut session = db.session().await?;
        for row in &listed {
            let id = text(row, "policy_id")?;
            let policy = history::policy(&mut session, id).await?;
            if is_of(&policy, account) {
                loaded.push((policy_key(account, id), policy));
            }
        }
    }
    let keys: Vec<&str> = loaded.iter().map(|(key, _)| key.as_str()).collect();
    let mut found = configuration::read(db, &keys).await?;
    let mut told = Vec::with_capacity(loaded.len());
    for (key, Loaded { state, version }) in loaded {
        let status = Status::of(found.remove(&key), state.into(), version);
        let mut policy = in_force(&status)?;
        policy.insert("changesUsedToday".into(), used.clone());
        policy.insert("configuration".into(), status.told());
        told.push(Value::Object(policy));
    }
    Ok(Answer::ok(told.into()))
}

/// `GET /account/repricing-policies/{policyId}`
pub async fn one(db: &Pool, account: &str, id: &str) -> Result<Answer, Failed> {
    let missing = || Ok(refused(StatusCode::NOT_FOUND, "not_found"));
    let of = [Bind::Text(id), Bind::Text(account)];
    if rows::all(db, ONE, &of).await?.is_empty() {
        return missing();
    }
    let Loaded { state, version } = {
        let mut session = db.session().await?;
        let policy = history::policy(&mut session, id).await?;
        if !is_of(&policy, account) {
            return missing();
        }
        policy
    };
    let found = configuration::read_one(db, &policy_key(account, id)).await?;
    let status = Status::of(found, state.into(), version);
    let terms = shipping_terms::terms(db, account, &status.state(), status.installed).await?;
    let mut policy = in_force(&status)?;
    policy.insert("configuration".into(), status.told());
    policy.insert("shippingTerms".into(), terms.into());
    Ok(Answer::ok(policy.into()))
}

/// `GET /account/repricing-policies/halt`
pub async fn halt(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let Loaded { state, version } = history::halt(&mut db.session().await?, account).await?;
    let found = configuration::read_one(db, &halt_key(account)).await?;
    let status = Status::of(found, state.into(), version);
    let mut halt = in_force(&status)?;
    halt.insert("configuration".into(), status.told());
    Ok(Answer::ok(halt.into()))
}

/// `GET /account/repricing-policies/configuration-requests`
pub async fn requests(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let requests = configuration::waiting(db, account).await?;
    Ok(Answer::ok(requests.into()))
}

pub fn is_of(policy: &Loaded, account: &str) -> bool {
    policy
        .state
        .get("accountId")
        .is_some_and(|it| it == account)
}

fn in_force(status: &Status) -> Result<Row, Failed> {
    match status.state() {
        Value::Object(state) => Ok(state),
        _ => Err(rows::unread()),
    }
}
