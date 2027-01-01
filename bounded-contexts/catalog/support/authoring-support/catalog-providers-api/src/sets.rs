//! Makes sets of many proposals: `POST /canonical-scope-record-proposals/create`. TCGdex's list of sets says
//! neither when a set came out nor what its code is, so it is asked about each set first:
//! `provider-scope-discovery/api/proposal-set-facts.ts` and `fetchTcgdexSetFacts` of
//! `providers/tcgdex-client.ts`. It needs no key and costs nothing.

use crate::routes::Asking;
use chase_sets_api_mounts::{Answer, Caller, Commits, Failed, coerce, rows};
use chase_sets_catalog_api::requests::{By, Creation, LAST, Question, Said, Stop};
use chase_sets_catalog_provider_scope_refresh_runner::{Tcgdex, http::Providers};
use chase_sets_event_store::{Pool, Trace, room::changes_only_databases};
use chase_sets_projection_runner::js;
use serde::Deserialize;
use serde_json::Value;
use std::{collections::HashMap, time::Duration};
use tokio::{task::JoinSet, time::Instant};

/// All that is asked of TCGdex is below it.
pub const HOST: &str = "https://api.tcgdex.net/";
const PROVIDER: &str = "tcgdex";
const UNIT: &str = "tcgdex:pokemon:single-card:source-observation-import";
/// The sets of the cards of the Pokemon TCG Pocket app. They were never printed.
const APP_ONLY: &str = "tcgp";

const AT_ONCE: usize = 5;
/// The longest that one set is waited for.
const LONGEST: Duration = Duration::from_secs(8);
/// No set is asked about later than this after the request, so that there is time to make those that were.
const READING: Duration = Duration::from_secs(10);
/// Far above a set with all of its cards, of which five are read at once.
const LARGEST: usize = 1 << 20;

pub async fn create(
    asking: &Asking,
    caller: &Caller,
    trace: Option<&Trace>,
    commits: &Commits,
    sent: &Value,
) -> Result<Answer, Stop> {
    // To ask TCGdex once more changes nothing.
    changes_only_databases();
    let began = Instant::now();
    let creation = Creation::read(&asking.catalog, sent).await?;
    // Before the lease, so that a slow provider keeps nobody else from making sets.
    let said = said(asking, creation.questions(), began + READING).await?;
    let by = By {
        db: &asking.catalog,
        caller,
        trace,
        commits,
    };
    creation.carry_out(&by, &said, (began + LAST).into()).await
}

/// What TCGdex says of each, by its proposal. One that there was no time to ask about is not there.
async fn said(
    asking: &Asking,
    questions: Vec<Question>,
    until: Instant,
) -> Result<HashMap<String, Said>, Failed> {
    if questions.is_empty() {
        return Ok(HashMap::new());
    }
    let all = |said: Said| {
        let all = questions
            .iter()
            .map(|one| (one.proposal.clone(), said.clone()));
        Ok(all.collect())
    };
    let stopping = asking
        .controls
        .stopping("provider-option-query", PROVIDER, UNIT);
    if !stopping.is_empty() {
        return all(Said::Stopped);
    }
    let Some(tcgdex) = connector(&asking.catalog).await? else {
        return all(Said::Unavailable);
    };
    let (mut said, mut asked) = (HashMap::new(), JoinSet::new());
    let mut waiting = questions.into_iter();
    loop {
        while asked.len() < AT_ONCE && Instant::now() < until {
            let Some(question) = waiting.next() else {
                break;
            };
            let (url, providers) = (address(&tcgdex, &question), asking.tcgdex.clone());
            asked.spawn(async move {
                let Question { proposal, set, .. } = question;
                (proposal, read(&providers, &url, &set).await)
            });
        }
        match asked.join_next().await {
            Some(Ok((proposal, one))) => _ = said.insert(proposal, one),
            // It is told as one that was not asked about.
            Some(Err(_)) => {}
            None => return Ok(said),
        }
    }
}

/// How the one version in force reaches TCGdex. `requireCatalogImportProfileVersion`
const CONNECTOR: &str = "SELECT profile->'connector' AS connector,
        profile->>'status' = 'active' AND profile->'capabilities' ? 'source-observation-import'
            AND profile->'connector'->>'kind' = 'tcgdex-json' AS imports
     FROM (
        SELECT CASE jsonb_typeof(profile_json) WHEN 'string' THEN (profile_json #>> '{}')::jsonb ELSE profile_json END AS profile
        FROM catalog_provider_integration_profile_versions
        WHERE provider_key = 'tcgdex' AND active AND lifecycle = 'active'
     ) AS stored";

async fn connector(db: &Pool) -> Result<Option<Tcgdex>, Failed> {
    let rows = rows::all(db, CONNECTOR, &[]).await?;
    let [row] = rows.as_slice() else {
        return Ok(None);
    };
    let connector = row.get("connector").filter(|_| row["imports"] == true);
    Ok(connector.and_then(|connector| Tcgdex::deserialize(connector).ok()))
}

fn address(tcgdex: &Tcgdex, question: &Question) -> String {
    let language = js::trim(&question.language).to_lowercase();
    let holes = [
        ("language", language.as_str()),
        ("expansionId", js::trim(&question.set)),
    ];
    tcgdex.url(&tcgdex.endpoints.expansion_detail, &holes)
}

async fn read(providers: &Providers, url: &str, set: &str) -> Said {
    let until = Instant::now() + LONGEST;
    let reply = providers.read(url, LARGEST, until, |_| false).await;
    let facts = reply.ok().and_then(|(_, body)| facts(&body, set));
    facts.unwrap_or(Said::Unavailable)
}

/// None for what is not the set that was asked for, as TCGdex writes one.
fn facts(body: &[u8], set: &str) -> Option<Said> {
    let told = coerce::parse(body)?;
    let id = told["id"].as_str()?;
    if id.to_lowercase() != js::trim(set).to_lowercase() {
        return None;
    }
    let text = |value: &Value| match value {
        Value::Null => Some(None),
        Value::String(text) => {
            Some(Some(js::trim(text).to_owned()).filter(|text| !text.is_empty()))
        }
        _ => None,
    };
    let released = text(&told["releaseDate"])?.filter(|day| is_day(day));
    let official = &told["abbreviation"]["official"];
    let code = text(if official.is_null() {
        &told["tcgOnline"]
    } else {
        official
    })?;
    if told["serie"]["id"] == APP_ONLY {
        return Some(Said::NeverPrinted);
    }
    Some(Said::Facts { code, released })
}

/// `^\d{4}-\d{2}-\d{2}$`
fn is_day(text: &str) -> bool {
    text.len() == 10
        && text.bytes().enumerate().all(|(at, byte)| match at {
            4 | 7 => byte == b'-',
            _ => byte.is_ascii_digit(),
        })
}

#[cfg(test)]
mod tests;
