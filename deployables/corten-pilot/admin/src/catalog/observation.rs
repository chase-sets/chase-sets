//! Catalog > a Source Observation (admin-web's `/catalog/source-observations/{id}`,
//! `SourceObservationDetailPage`): one provider record as the Catalog API observed it, with
//! Promote (an observed or changed one) and Reject (an observed one). Reject answers at once
//! (`/api/catalog/source-observations/{id}/reject`). Promote asks for a preview of this one
//! observation (`.../bulk-promote/preview`) and starts a job with it (`.../bulk-promote/jobs`), as
//! the workbench does for many; the page then says how that job stands (`.../bulk-jobs/{job}`).
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /catalog/source-observations/{id}?afterWrite&done&job` | the observation; `POST` promotes or rejects it |
//!
//! Reading needs `catalog.view` and a review `catalog.manage`, as the API asks. The workbench's rows
//! link here. A review the API refuses (a rollout control, an observation no longer reviewable) and
//! what a preview says stands in the way are the form's message, and nothing is stored then.
//! Reject without a reason sends admin-web's default one, "Rejected during review.".
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use platform::receipt::Receipt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{
    Sent,
    api::{Catalog as _, Kind, Written, under},
    command, manages, receipt, views,
};
use crate::{
    api::{ApiError, Caller, Method},
    app::{Shared, read_failed},
    auth::{CatalogAccess, Staff, Viewer},
    text::{Cat, Pilot},
};

#[corten::routes(state = crate::app::Shared, area = crate::catalog::url::Catalog, caller = crate::auth::Staff<crate::auth::CatalogAccess>)]
pub mod url {
    /// An observation, after the review whose receipt the address carries.
    #[route("/catalog/source-observations/{id}", get = crate::catalog::observation::page, post = crate::catalog::observation::review)]
    pub struct Observation<'a> {
        pub id: &'a str,
        #[serde(rename = "afterWrite")]
        pub after_write: Option<String>,
        pub done: Option<super::Reviewed>,
        /// The job that promotes it, after Promote.
        pub job: Option<String>,
    }
}

/// What a review did, for the page it redirects to (admin-web's toasts).
#[derive(Clone, Copy, Debug, PartialEq, Eq, corten::UrlValue)]
#[serde(rename_all = "snake_case")]
pub enum Reviewed {
    Rejected,
}

/// A provider product's SKU (`SourceObservationExternalProductReference`), by its key.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Sku {
    pub external_key: String,
}

/// The normalized record (`SourceObservationNormalized`): the fields the page shows. A Pokemon
/// card's and a provider product's own fields are read only for those kinds.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default, rename_all = "camelCase")]
pub struct Normalized {
    pub kind: String,
    pub name: String,
    pub set_name: Option<String>,
    pub expansion_name: Option<String>,
    pub card_number: Option<String>,
    pub card_variant_label: Option<String>,
    pub rarity: Option<String>,
    pub image_disclaimer: Option<String>,
    pub illustrator: Option<String>,
    pub release_date: Option<String>,
    pub provider_product_id: Option<String>,
    pub product_line_name: Option<String>,
    pub product_category_name: Option<String>,
    pub sku_references: Vec<Sku>,
}

/// The observation (`SourceObservationDetail`), without its redacted source payload, which the
/// page does not show.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Observation {
    pub observation_id: String,
    pub provider_key: String,
    pub external_key: String,
    #[serde(default)]
    pub source_url: String,
    #[serde(default)]
    pub language_code: String,
    #[serde(default)]
    pub source_record_hash: String,
    #[serde(default)]
    pub source_profile_key: String,
    #[serde(default)]
    pub source_profile_version: String,
    #[serde(default)]
    pub source_mapping_fingerprint: String,
    #[serde(default)]
    pub normalized: Normalized,
    /// The picture the page shows, when the record names one on a picture host Catalog knows. The
    /// record's own addresses can lead anywhere, so the page never sends a browser to them.
    #[serde(default)]
    pub picture_url: Option<String>,
    pub status: String,
    #[serde(default)]
    pub promoted_catalog_item_id: Option<String>,
    #[serde(default)]
    pub promotion_profile_key: Option<String>,
    #[serde(default)]
    pub promotion_profile_version: Option<String>,
    #[serde(default)]
    pub promotion_plan_fingerprint: Option<String>,
}

/// The job that promotes the observation (`SourceObservationBulkJob`), as far as the page tells it.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Promotion {
    pub job_id: String,
    pub status: String,
    #[serde(default)]
    pub observation_ids: Vec<String>,
    #[serde(default)]
    pub error_message: Option<String>,
    #[serde(default)]
    pub result: Option<PromotionResult>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default)]
pub struct PromotionResult {
    pub outcomes: Vec<PromotionOutcome>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct PromotionOutcome {
    /// Missing in a merge candidate's job, which an address can name too.
    #[serde(default)]
    pub observation_id: String,
    pub status: String,
    #[serde(default)]
    pub reason: Option<String>,
}

/// How a promotion stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Standing<'a> {
    UnderWay,
    Promoted,
    /// It ended without promoting the observation, for the reason the job gives, if it gives one.
    Stopped(Option<&'a str>),
}

impl Promotion {
    pub fn standing(&self, observation_id: &str) -> Standing<'_> {
        if matches!(self.status.as_str(), "queued" | "running") {
            return Standing::UnderWay;
        }
        let outcomes = self.result.as_ref().map_or(&[][..], |result| &result.outcomes);
        let outcome = outcomes.iter().find(|outcome| outcome.observation_id == observation_id);
        if outcome.is_some_and(|outcome| outcome.status == "promoted") {
            return Standing::Promoted;
        }
        let reason = outcome.and_then(|outcome| outcome.reason.as_deref()).or(self.error_message.as_deref());
        Standing::Stopped(reason.filter(|reason| !reason.trim().is_empty()))
    }
}

/// A promotion's preview (`SourceObservationPromotionPreview`): the token its job is started with,
/// and what stands in the way.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preview {
    #[serde(default)]
    eligible: u64,
    #[serde(default)]
    preview_token: Option<String>,
    #[serde(default)]
    validation: Validation,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
struct Validation {
    diagnostics: Vec<Diagnostic>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Diagnostic {
    diagnostic_text: String,
    blocking: bool,
}

impl Preview {
    /// The token to start the job with, or what the operator is told instead.
    fn token(&self, p: Pilot) -> Result<&str, String> {
        let mut reasons: Vec<&str> = Vec::new();
        for diagnostic in self.validation.diagnostics.iter().filter(|diagnostic| diagnostic.blocking) {
            let text = diagnostic.diagnostic_text.trim();
            if !text.is_empty() && !reasons.contains(&text) {
                reasons.push(text);
            }
        }
        if !reasons.is_empty() {
            return Err(reasons.join(" "));
        }
        let blocked = self.eligible == 0 || self.validation.diagnostics.iter().any(|diagnostic| diagnostic.blocking);
        let token = self.preview_token.as_deref().filter(|token| !blocked && !token.is_empty());
        token.ok_or_else(|| p.integrations_promote_one_not_possible().to_owned())
    }
}

/// Whether an observation of `status` may be promoted: observed or changed, as admin-web offers
/// Promote.
pub fn promotable(status: &str) -> bool {
    matches!(status, "observed" | "changed")
}

/// Whether an observation of `status` may be rejected: observed only, as admin-web offers Reject.
pub fn rejectable(status: &str) -> bool {
    status == "observed"
}

/// The review form: the button's action, the reason a reject sends, and the status the form was
/// drawn for (only to draw it again after a refusal; the API decides what the status allows).
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct ReviewInput {
    pub action: String,
    pub reason: String,
    pub status: String,
}

/// What the page shows and what a data client gets.
#[derive(Serialize, ToJson)]
pub struct ObservationScreen {
    pub observation: Observation,
    /// Whether the viewer may review it (`catalog.manage`).
    pub manage: bool,
    /// The job that promotes it, when the address names one of the viewer's for this observation.
    pub promotion: Option<Promotion>,
}

pub(crate) async fn page(
    req: Req,
    corten::Caller(staff): corten::Caller<Staff<CatalogAccess>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::Observation<'_>>,
) -> HtmlResult {
    let receipt = Receipt::from_param(route.after_write.as_deref());
    let notice = route.done.map(|done| notice(req.t(), done));
    render(&req, &staff.viewer, &config, &headers, &route.id, receipt, notice, route.job.as_deref(), None).await
}

fn notice(t: Cat, done: Reviewed) -> String {
    match done {
        Reviewed::Rejected => t.obs_rejected().into(),
    }
}

/// The page; `refused` is a review the API refused, its form drawn with the message (422).
#[expect(
    clippy::too_many_arguments,
    reason = "a page's inputs and who is asking (the handler's `Caller`), which its layout shows"
)]
async fn render(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    receipt: Option<Receipt>,
    notice: Option<String>,
    job: Option<&str>,
    refused: Option<(&ReviewInput, &Errors)>,
) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, receipt.as_ref());
    let observation = match caller.read_at::<Observation>(Kind::SourceObservations, &under(id, &[])).await {
        Ok(observation) => observation,
        Err(error) => return read_failed(req, error, receipt.is_some()),
    };
    let promotion = match job {
        // Only its owner is told a job, and an address can name any: without one the page says nothing.
        Some(job) => match caller.read_at::<Promotion>(Kind::SourceObservations, &format!("/bulk-jobs{}", under(job, &[]))).await
        {
            Ok(promotion) => Some(promotion).filter(|p| p.observation_ids.iter().any(|o| o == &observation.observation_id)),
            Err(error) if matches!(error.status(), Some(StatusCode::NOT_FOUND | StatusCode::FORBIDDEN)) => None,
            Err(error) => return read_failed(req, error, receipt.is_some()),
        },
        None => None,
    };
    let screen = ObservationScreen { observation, manage: manages(viewer), promotion };
    let t: Cat = req.t();
    let title = if screen.observation.normalized.name.is_empty() {
        t.route_obs().to_string()
    } else {
        t.route_obs_named(&screen.observation.normalized.name).to_string()
    };
    let view = views::observation_page(req, t, req.t(), &screen, notice.as_ref(), refused);
    req.screen(
        &screen,
        html! {
            <crate::views::OwnToastLayout req={req} viewer={Some(viewer)} title={&title} head="">
                {view}
            </crate::views::OwnToastLayout>
        },
    )
}

/// What the API is asked: Promote as a published item, with this one observation as the selection of
/// the preview and of the job, or Reject with its reason.
enum Review {
    Promote(Value),
    Reject(Value),
}

fn asked(t: Cat, id: &str, input: &ReviewInput) -> Option<Review> {
    match input.action.as_str() {
        "promote" => Some(Review::Promote(json!({ "observationIds": [id], "promoteAsDraft": false }))),
        "reject" => {
            let reason = input.reason.trim();
            let reason = if reason.is_empty() { t.obs_rejected_reason() } else { reason };
            Some(Review::Reject(json!({ "reason": reason })))
        }
        _ => None,
    }
}

/// The job that promotes the observation, started with a fresh preview's token; what the preview
/// says stands in the way is refused before anything is stored.
async fn promote(caller: &Caller<'_>, p: Pilot, mut body: Value) -> Result<(Promotion, Written), Refusal> {
    let preview: Preview = caller.post(Kind::SourceObservations, "/bulk-promote/preview", &body).await.map_err(Refusal::Api)?;
    body["previewToken"] = json!(preview.token(p).map_err(Refusal::Preview)?);
    caller.post_written(Kind::SourceObservations, "/bulk-promote/jobs", &body).await.map_err(Refusal::Api)
}

/// Why a promotion was not started.
enum Refusal {
    Api(ApiError),
    Preview(String),
}

pub(crate) async fn review(
    req: Req,
    corten::Caller(staff): corten::Caller<Staff<CatalogAccess>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::Observation<'_>>,
    Form(input): Form<ReviewInput>,
) -> HtmlResult {
    let id = route.id.as_str();
    let t: Cat = req.t();
    let caller = config.platform.caller(&headers, config.proto, None);
    let errors = match asked(t, id, &input) {
        Some(Review::Promote(body)) => match promote(&caller, req.t(), body).await {
            Ok((job, written)) => {
                let to = url::Observation { id, after_write: receipt(&written), done: None, job: Some(job.job_id) };
                return req.redirect(&to);
            }
            Err(Refusal::Preview(message)) => {
                let mut errors = Errors::new();
                errors.add_form(message);
                errors
            }
            Err(Refusal::Api(error)) => match crate::app::refused(error) {
                Ok(errors) => errors,
                Err(denied) => return denied.answer(&req),
            },
        },
        Some(Review::Reject(body)) => {
            match command(&caller, Method::POST, Kind::SourceObservations, &under(id, &["reject"]), Some(&body)).await {
                Sent::Written(written) => {
                    let done = Some(Reviewed::Rejected);
                    return req.redirect(&url::Observation { id, after_write: receipt(&written), done, job: None });
                }
                Sent::Refused(errors) => errors,
                Sent::Denied(denied) => return denied.answer(&req),
            }
        }
        None => super::not_offered(req.t()),
    };
    let action = url::Observation { id, after_write: None, done: None, job: None }.href();
    let form = views::ReviewForm { t, action: &action, input: &input, errors: &errors };
    req.invalid(&errors, form, || render(&req, &staff.viewer, &config, &headers, id, None, None, None, Some((&input, &errors))))
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_record_reads_whatever_it_holds_for_its_image_urls() {
        for normalized in [
            json!({ "kind": "yugioh-set-reference", "name": "x" }),
            json!({ "kind": "x", "name": "x", "imageUrls": null }),
            json!({ "kind": "x", "name": "x", "imageUrls": [7, "https://a.example/1.png"] }),
        ] {
            assert_eq!(serde_json::from_value::<Normalized>(normalized).unwrap().name, "x");
        }
    }

    #[test]
    fn promote_and_reject_are_offered_as_admin_webs_page_offers_them() {
        let offered = |s: &str| (promotable(s), rejectable(s));
        assert_eq!(offered("observed"), (true, true));
        assert_eq!(offered("changed"), (true, false));
        assert_eq!(offered("promoted"), (false, false));
        assert_eq!(offered("rejected"), (false, false));
    }

    #[test]
    fn a_reject_without_a_reason_sends_admin_webs_default_and_promote_publishes() {
        let t = Cat::default();
        let input =
            |action: &str, reason: &str| ReviewInput { action: action.into(), reason: reason.into(), status: "observed".into() };
        let rejected = |reason: &str| match asked(t, "obs_1", &input("reject", reason)) {
            Some(Review::Reject(body)) => body["reason"].clone(),
            _ => Value::Null,
        };
        assert_eq!(rejected("  "), json!("Rejected during review."));
        assert_eq!(rejected(" duplicate "), json!("duplicate"));
        let Some(Review::Promote(body)) = asked(t, "obs_1", &input("promote", "")) else { panic!("a promotion") };
        assert_eq!(body, json!({ "observationIds": ["obs_1"], "promoteAsDraft": false }));
        assert!(asked(t, "obs_1", &input("archive", "")).is_none());
    }

    #[test]
    fn a_preview_gives_its_token_only_when_nothing_stands_in_the_way() {
        let p = Pilot::default();
        let told = |preview: Value| serde_json::from_value::<Preview>(preview).unwrap().token(p).map(str::to_owned);
        let finding =
            |text: &str, blocking: bool| json!({ "observationId": "obs_1", "diagnosticText": text, "blocking": blocking });
        let preview = |eligible: u64, token: Value, diagnostics: Vec<Value>| json!({ "eligible": eligible, "previewToken": token, "validation": { "diagnostics": diagnostics } });
        assert_eq!(told(preview(1, json!("tok"), vec![finding("Only a remark.", false)])), Ok("tok".to_owned()));
        let twice = vec![finding("No title.", true), finding("No title.", true), finding("No set.", true)];
        assert_eq!(told(preview(1, json!("tok"), twice)), Err("No title. No set.".to_owned()));
        let other = Err(p.integrations_promote_one_not_possible().to_owned());
        assert_eq!(told(preview(0, json!("tok"), vec![])), other);
        assert_eq!(told(preview(1, Value::Null, vec![])), other);
        assert_eq!(told(preview(1, json!("tok"), vec![finding(" ", true)])), other);
    }

    #[test]
    fn a_job_says_how_the_promotion_of_this_observation_stands() {
        let job = |status: &str, result: Value, error: Value| -> Promotion {
            let ids = json!(["obs_1"]);
            let job =
                json!({ "jobId": "job_1", "status": status, "observationIds": ids, "result": result, "errorMessage": error });
            serde_json::from_value(job).unwrap()
        };
        let came_to = |status: &str, reason: Value| {
            json!({ "outcomes": [
            { "observationId": "obs_2", "status": "promoted", "reason": null },
            { "observationId": "obs_1", "status": status, "reason": reason },
        ] })
        };
        for status in ["queued", "running"] {
            assert_eq!(job(status, Value::Null, Value::Null).standing("obs_1"), Standing::UnderWay);
        }
        assert_eq!(job("completed", came_to("promoted", Value::Null), Value::Null).standing("obs_1"), Standing::Promoted);
        let failed = job("completed", came_to("failed", json!("No category.")), Value::Null);
        assert_eq!(failed.standing("obs_1"), Standing::Stopped(Some("No category.")));
        assert_eq!(job("failed", Value::Null, json!("Stopped.")).standing("obs_1"), Standing::Stopped(Some("Stopped.")));
        assert_eq!(job("completed", came_to("skipped", Value::Null), Value::Null).standing("obs_1"), Standing::Stopped(None));
    }
}
