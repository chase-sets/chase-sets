//! The words that a search stands for besides themselves, as an operator sets them at the policy console:
//! `queryVocabularyPolicy` of `query-vocabulary-policy.ts`.

use crate::NAME;
use chase_sets_discovery_suggestions::judge_vocabulary;
use chase_sets_policy_documents::{Stop, governed::Governed};
use serde_json::{Map, Value, json};

pub static GOVERNED: &[Governed] = &[Governed {
    key: "discovery.query-vocabulary",
    source: NAME,
    decode: judged,
}];

fn judged(value: &Value) -> Result<Value, Stop> {
    let expansions = judge_vocabulary(value).map_err(Stop::Refused)?;
    let expansions = expansions
        .into_iter()
        .map(|(word, more)| (word, more.into()));
    Ok(json!({ "expansions": expansions.collect::<Map<_, _>>() }))
}
