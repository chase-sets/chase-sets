//! The listings that differ on a sales channel (Channels' `listing-differences`): each one whose
//! price or quantity there is not Chase Sets' own, with both sides and one choice, use the Chase
//! Sets values or leave it as it is. Listings with fewer for sale on the channel may have sold, so
//! they are apart from the rest and no action on several at once includes them. Listings that ended on
//! the channel come last: the seller lists them again themselves, or says that they have seen it.
//!
//! Channels decides what differs and whether an answer still applies: each row's key names the
//! difference the seller saw, and one that changed since is left alone and counted as such.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/channels/{id}/differences` | the listings that differ, at most fifty |
//! | `POST /account/channels/{id}/differences` | settle the listings named: the list as it is now, in place or after a redirect; 409 when every one had changed |
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};

use crate::{
    api::{ChannelCalls as _, ListingDifferences, SettledDifferences},
    app::{CHANNELS_MANAGE, Shared, read_failed, sign_in, url::ChannelDifferences},
    auth::{ChannelsMember, Viewer},
    channels::{noindex, refusal_status},
    clock::Clock,
    text::{ChannelsMsg, Pilot},
    views::{Layout, ListingDifferencesPage, provider_word},
};

/// An answer: `restore` or `keep`, for each difference in `keys`.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct DifferencesForm {
    pub decision: String,
    pub keys: Vec<String>,
}

pub struct DifferencesScreen {
    pub id: String,
    pub differences: ListingDifferences,
    /// The seller may answer (`channels.manage`).
    pub manage: bool,
    /// What the last answer did, and whether all of it was saved.
    pub said: Option<(bool, String)>,
    /// The layout shows a one-time notice over the page's foot.
    pub noticed: bool,
}

pub(crate) async fn page(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<ChannelDifferences<'_>>,
) -> HtmlResult {
    show(&req, &viewer, &config, &headers, &route.id, StatusCode::OK, None).await
}

async fn show(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    status: StatusCode,
    said: Option<(bool, String)>,
) -> HtmlResult {
    let clock = Clock::of(req);
    let differences = match config.platform.caller(headers, config.proto, None).listing_differences(id).await {
        Ok(differences) => differences,
        Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => {
            return Err(corten::Error::new(error).with_status(StatusCode::NOT_FOUND));
        }
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    let (t, p): (ChannelsMsg, Pilot) = (req.t(), req.t());
    let title = p.listing_differences_title(provider_word(t, &differences.provider_key)).to_string();
    let screen = DifferencesScreen {
        id: id.to_owned(),
        differences,
        manage: viewer.actor.can(CHANNELS_MANAGE),
        said,
        noticed: req.notice().is_some(),
    };
    if let Some(script) = req.action() {
        return script.patch_with_status(status, html! { <ListingDifferencesPage t={t} p={p} clock={clock} screen={&screen} /> });
    }
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={&title} head={noindex()}>
            <ListingDifferencesPage t={t} p={p} clock={clock} screen={&screen} />
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

pub(crate) async fn settle(
    req: Req,
    Caller(ChannelsMember(viewer)): Caller<ChannelsMember>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<ChannelDifferences<'_>>,
    Form(form): Form<DifferencesForm>,
) -> HtmlResult {
    let p: Pilot = req.t();
    let id: &str = &route.id;
    let refused =
        |status| show(&req, &viewer, &config, &headers, id, status, Some((false, p.listing_differences_refused().to_owned())));
    if !matches!(form.decision.as_str(), "restore" | "keep") || form.keys.is_empty() {
        return refused(StatusCode::UNPROCESSABLE_ENTITY).await;
    }
    let caller = config.platform.caller(&headers, config.proto, None);
    match caller.settle_listing_differences(id, &form.decision, &form.keys).await {
        Ok(done) => {
            let words = outcome(p, form.decision == "restore", done);
            if done.settled == 0 {
                return show(&req, &viewer, &config, &headers, id, StatusCode::CONFLICT, Some((false, words))).await;
            }
            if req.action().is_none() {
                return req.redirect_with_notice(&ChannelDifferences { id }, words);
            }
            show(&req, &viewer, &config, &headers, id, StatusCode::OK, Some((done.changed == 0, words))).await
        }
        Err(error) => match error.status() {
            Some(StatusCode::UNAUTHORIZED) => sign_in(&req),
            Some(StatusCode::FORBIDDEN) => Err(crate::app::api_refused(error)),
            Some(StatusCode::NOT_FOUND) => Err(corten::Error::new(error).with_status(StatusCode::NOT_FOUND)),
            status => {
                tracing::warn!("settling listing differences was refused: {error}");
                refused(refusal_status(status)).await
            }
        },
    }
}

/// What an answer did, and how many listings it left alone because they had changed.
fn outcome(p: Pilot, restore: bool, done: SettledDifferences) -> String {
    let mut words = Vec::new();
    if done.settled > 0 {
        words.push(if restore && done.sending {
            p.listing_differences_sending(done.settled).to_string()
        } else if restore {
            p.listing_differences_restored(done.settled).to_string()
        } else {
            p.listing_differences_kept(done.settled).to_string()
        });
    }
    if done.changed > 0 {
        words.push(p.listing_differences_moved(done.changed).to_string());
    }
    words.join(" ")
}
