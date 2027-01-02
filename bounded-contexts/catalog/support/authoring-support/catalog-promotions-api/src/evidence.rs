//! `GET /source-observations/integration-control-plane/rollout-evidence`: what this process was told may
//! run, for an operator who checks a deployment. It asks no database and no provider.

use chase_sets_api_mounts::{Answer, Failed, Hosted, Setting};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::rollout::{
    Controls, EVIDENCE_SETTINGS, evidence,
};
use chase_sets_catalog_scope_sync_batch_runner::postgres::Settings as Starts;
use chase_sets_projection_runner::postgres::append::now;
use http::{HeaderValue, header::CACHE_CONTROL};
use serde_json::Value;

/// Each may be missing, which has a meaning of its own.
pub const SETTINGS: [Setting; EVIDENCE_SETTINGS.len()] = {
    let mut settings = [Setting {
        name: "",
        is_needed: false,
    }; EVIDENCE_SETTINGS.len()];
    let mut at = 0;
    while at < settings.len() {
        settings[at].name = EVIDENCE_SETTINGS[at];
        at += 1;
    }
    settings
};

/// None where the settings cannot be read. The TypeScript API does not start with such.
pub fn of(hosted: &Hosted) -> Option<Value> {
    let since = now().ok()?;
    evidence(|name| hosted.setting(name).map(str::to_owned), &since).ok()
}

/// The same settings, for a route that goes by them.
pub fn controls(hosted: &Hosted) -> Option<Controls> {
    Controls::read(|name| hosted.setting(name).map(str::to_owned)).ok()
}

/// The same settings, for what starts imports.
pub fn imports(hosted: &Hosted) -> Option<Starts> {
    Starts::read(|name| hosted.setting(name).map(str::to_owned)).ok()
}

pub fn answer(evidence: Option<&Value>) -> Result<Answer, Failed> {
    let Some(evidence) = evidence else {
        return Ok(Answer::relayed());
    };
    let mut answer = Answer::ok(evidence.clone());
    let kept = HeaderValue::from_static("private, no-store");
    answer.headers.push((CACHE_CONTROL, kept));
    Ok(answer)
}
