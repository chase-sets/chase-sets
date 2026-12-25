//! Pricing recommendations (marketplace's `account-repricing` route, `/account/repricing`): the
//! market signals across the first 100 recommendations, and the recommendations with Refresh,
//! Apply selected and Dismiss selected, each a job Pricing runs.
//!
//! Reads, as marketplace's loader makes them: the recommendations, and the job the address names
//! (`?jobId=`; one Pricing does not have is none). Every write posts to the page and goes to it
//! with the job. While the job runs its notice is relayed live from Pricing's job stream
//! (marketplace's `subscribeDurableJobStatus` on `/recommendation-jobs/{id}/events`); once it
//! finished the pilot reads the recommendations again and draws the page's part again, where
//! marketplace's page reloads itself. The page's actions are off while a job runs. Without a
//! script the page reads itself again every 2 s while the job runs
//! (`ReadAgain::without_javascript`, as bulk reprice).
//!
//! Refresh, Apply and Dismiss are for a seller with `pricing.manage`; a reader sees the page
//! without them, as the pilot's repricing desk does (marketplace shows them and its action refuses).
use corten::{
    LiveResponse,
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use futures_util::StreamExt;
use serde::Deserialize;

use crate::{
    api::{
        ApiError, ApprovedPrice, BulkRepriceCalls as _, PRICING_CONTEXT, Recommendation, RecommendationCalls as _,
        RecommendationJob, recommendation_job_events,
    },
    app::{PRICING_MANAGE, Shared, read_failed, sign_in, url},
    auth::{PricingManager, Viewer},
    text::{Pilot, RepricingMsg},
    views::{self, Layout},
};

/// The page's address: the job it follows.
#[derive(Clone, Debug, Default, Deserialize, Route)]
#[route(query)]
pub struct Place {
    #[serde(rename = "jobId")]
    pub job_id: Option<String>,
}

impl Place {
    fn job(&self) -> Option<&str> {
        self.job_id.as_deref().map(str::trim).filter(|id| !id.is_empty())
    }

    pub fn following(id: &str) -> Place {
        Place { job_id: Some(id.to_owned()) }
    }
}

/// A write: Refresh, Apply selected or Dismiss selected, and the recommendations picked.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct RecommendationsForm {
    pub intent: String,
    #[serde(rename = "recommendationId")]
    pub recommendation_id: Vec<String>,
    /// The prices of every recommendation on the page (`shown_price`).
    #[serde(rename = "approvedPrice")]
    pub approved_price: Vec<String>,
}

/// A recommendation's prices as the form carries them, `id|suggested|currency|current`; none without a suggested
/// price. `current` is empty for a listing still to be created.
pub fn shown_price(row: &Recommendation) -> Option<String> {
    let suggested = row.recommended_list_amount?;
    let current = row.current_price_amount.map(|amount| format!("{amount:.2}")).unwrap_or_default();
    Some(format!("{}|{suggested:.2}|{}|{current}", row.recommendation_id, row.market_currency.trim()))
}

/// The prices the page showed for the recommendations picked, or none when one of them has no prices.
fn approved(form: &RecommendationsForm, ids: &[String]) -> Option<Vec<ApprovedPrice>> {
    let shown = |id: &String| {
        form.approved_price.iter().find_map(|shown| {
            let mut prices = shown.trim().strip_prefix(id.as_str())?.strip_prefix('|')?.split('|');
            let (Some(suggested), Some(currency), Some(current), None) =
                (prices.next(), prices.next(), prices.next(), prices.next())
            else {
                return None;
            };
            Some(ApprovedPrice {
                recommendation_id: id.clone(),
                price_amount: suggested.to_owned(),
                price_currency_code: currency.to_owned(),
                current_price_amount: (!current.is_empty()).then(|| current.to_owned()),
            })
        })
    };
    ids.iter().map(shown).collect()
}

/// What the page shows.
pub struct RecommendationsScreen {
    pub items: Vec<Recommendation>,
    /// The job the address follows.
    pub job: Option<RecommendationJob>,
    /// What a write was refused for.
    pub error: Option<String>,
    /// The reader may Refresh, Apply and Dismiss (`pricing.manage`).
    pub manage: bool,
    /// Pricing has bulk reprice on, so the page offers it.
    pub bulk_reprice: bool,
}

impl RecommendationsScreen {
    /// A job is queued or running: the actions are off and its notice is live.
    pub fn active(&self) -> bool {
        self.job.as_ref().is_some_and(|job| !job.finished())
    }

    /// The job this page follows could not tell whether it applied `row`, and it is not known to be applied since.
    pub fn unconfirmed(&self, row: &Recommendation) -> bool {
        !row.settled() && self.job.as_ref().is_some_and(|job| job.left_unconfirmed(&row.recommendation_id))
    }

    /// Why `row` was not applied: what the job this page follows says, because the list can be read before it has the
    /// job's outcome, or else what the list says.
    pub fn refusal<'a>(&'a self, row: &'a Recommendation) -> Option<&'a str> {
        let from_job = self.job.as_ref().filter(|_| !row.settled()).and_then(|job| job.refusal(&row.recommendation_id));
        from_job.or(row.last_error.as_deref())
    }
}

async fn read_job(config: &Shared, headers: &HeaderMap, id: Option<&str>) -> Result<Option<RecommendationJob>, ApiError> {
    let Some(id) = id else { return Ok(None) };
    match config.platform.caller(headers, config.proto, None).recommendation_job(id).await {
        Ok(job) => Ok(Some(job)),
        Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => Ok(None),
        Err(error) => Err(error),
    }
}

/// The screen: the recommendations and the job `id` names.
async fn screen(
    config: &Shared,
    headers: &HeaderMap,
    viewer: &Viewer,
    id: Option<&str>,
    error: Option<String>,
) -> Result<RecommendationsScreen, ApiError> {
    let caller = config.platform.caller(headers, config.proto, None);
    let (items, job, bulk_reprice) =
        tokio::join!(caller.recommendations(), read_job(config, headers, id), caller.bulk_reprice_available());
    Ok(RecommendationsScreen {
        items: items?.items,
        job: job?,
        error,
        manage: viewer.actor.can(PRICING_MANAGE),
        bulk_reprice: bulk_reprice?,
    })
}

#[allow(clippy::too_many_arguments)]
async fn render(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    place: &Place,
    error: Option<String>,
    status: StatusCode,
) -> HtmlResult {
    let t: RepricingMsg = req.t();
    let screen = match screen(config, headers, viewer, place.job(), error).await {
        Ok(screen) => screen,
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    let active = screen.active();
    let head = html! {
        <meta name="description" content={t.recs_route_review_seller_pricing_recommendations()}>
        <meta name="robots" content="noindex">
        // Without a script, read again while the job runs; with one, its notice is live.
        if active {
            {ReadAgain { after: std::time::Duration::from_secs(2) }.without_javascript()}
        }
    };
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={t.recs_route_repricing_marketplace()} head={head}>
            <views::RecommendationsPage t={t} p={req.t()} screen={&screen} />
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

/// The page, following the job its address names.
pub(crate) async fn page(
    req: Req,
    Caller(PricingManager(viewer)): Caller<PricingManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::recommendations::Recommendations>,
) -> HtmlResult {
    render(&req, &viewer, &config, &headers, &route.place, None, StatusCode::OK).await
}

/// Refresh, Apply selected and Dismiss selected: the page following the job, or the page with what
/// Pricing refused (its words), as marketplace's action answers.
pub(crate) async fn write(
    req: Req,
    Caller(PricingManager(viewer)): Caller<PricingManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Form(form): Form<RecommendationsForm>,
) -> HtmlResult {
    let t: RepricingMsg = req.t();
    let command = match form.intent.as_str() {
        "refresh-recommendations" => "refresh",
        "apply-recommendations" => "apply",
        "dismiss-recommendations" => "dismiss",
        _ => {
            let error = Some(t.recs_route_unknown_action().to_owned());
            return render(&req, &viewer, &config, &headers, &Place::default(), error, StatusCode::UNPROCESSABLE_ENTITY).await;
        }
    };
    let ids: Vec<String> = form.recommendation_id.iter().map(|id| id.trim().to_owned()).filter(|id| !id.is_empty()).collect();
    let approved = if command == "apply" { approved(&form, &ids) } else { Some(Vec::new()) };
    let Some(approved) = approved else {
        let error = Some(req.t::<Pilot>().recommendations_prices_needed().to_owned());
        return render(&req, &viewer, &config, &headers, &Place::default(), error, StatusCode::UNPROCESSABLE_ENTITY).await;
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    match caller.recommendation_command(command, &ids, &approved).await {
        Ok(job) => req.redirect(&url::Recommendations { place: Place::following(&job.job_id) }),
        Err(error) => match error.status() {
            Some(StatusCode::UNAUTHORIZED) => sign_in(&req),
            Some(status) if status.is_client_error() => {
                let message = error.refusal().map_or_else(|| t.recs_route_action_failed().to_owned(), str::to_owned);
                let place = Place::default();
                render(&req, &viewer, &config, &headers, &place, Some(message), StatusCode::UNPROCESSABLE_ENTITY).await
            }
            _ => Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
        },
    }
}

/// The job's notice, drawn again on each event Pricing's job stream sends; once the job finished,
/// the page's part with the recommendations read again, and the end.
pub(crate) async fn live(
    req: Req,
    Caller(PricingManager(viewer)): Caller<PricingManager>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::recommendations::RecommendationsLive<'_>>,
) -> LiveResponse {
    let id = route.id.to_string();
    let (t, p): (RepricingMsg, Pilot) = (req.t(), req.t());
    let open = config
        .platform
        .caller(&headers, config.proto, None)
        .request(reqwest::Method::GET, &recommendation_job_events(&id), PRICING_CONTEXT)
        .header(reqwest::header::ACCEPT, "text/event-stream");
    let events = futures_util::stream::once(async move { open.send().await })
        .filter_map(|res| {
            std::future::ready(match res {
                Ok(res) if res.status().is_success() => Some(res),
                Ok(res) => {
                    tracing::warn!("a recommendation job's stream answered {}", res.status());
                    None
                }
                Err(error) => {
                    tracing::warn!("a recommendation job's stream is unreachable: {error}");
                    None
                }
            })
        })
        .flat_map(|res| platform::realtime::events(res.bytes_stream().map(|chunk| chunk.map_err(|_| ()))))
        .filter_map(|event| std::future::ready(event.ok()));
    let fragments = events
        .then(move |_| {
            let (config, headers, id, viewer) = (config.clone(), headers.clone(), id.clone(), viewer.clone());
            async move {
                let job = match read_job(&config, &headers, Some(&id)).await {
                    Ok(Some(job)) => job,
                    Ok(None) => return None,
                    Err(error) => {
                        tracing::warn!("a recommendation job's read for its event failed: {error}");
                        return None;
                    }
                };
                if !job.finished() {
                    let html = views::recommendations_notice(t, &job).to_html();
                    return Some((corten::Fragment::new(html), false));
                }
                // Finished: the recommendations as they are now, and the actions on again.
                let screen = match screen(&config, &headers, &viewer, Some(&id), None).await {
                    Ok(screen) => screen,
                    Err(error) => {
                        tracing::warn!("the recommendations' read after a job failed: {error}");
                        return None;
                    }
                };
                Some((corten::Fragment::new(views::recommendations_part(t, p, &screen).to_html()), true))
            }
        })
        .filter_map(std::future::ready)
        .scan(false, |done, (fragment, finished)| {
            let next = (!*done).then_some(fragment);
            *done = *done || finished;
            std::future::ready(next)
        });
    corten::live(fragments)
}
